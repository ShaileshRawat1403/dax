/**
 * `dax recover` for worker runs that stopped between pinning their snapshot
 * and recording an approval request.
 *
 * A worker run records its capture (mutation_recorded with the base commit
 * and reviewed tree) before it creates refs/dax/runs/<runId>/{base,reviewed},
 * and only then asks for approval. A process that dies in between leaves the
 * pins behind and the run reading "running", and nothing else would ever
 * remove them: in-process cleanup died with the process.
 *
 * Recovery releases those pins only when all of this holds:
 * - the run's event log is readable and holds exactly one capture;
 * - no approval request was recorded;
 * - the run has recorded nothing for longer than the stranded-run threshold,
 *   which only starts the check: the process recorded as the run's owner must
 *   be positively gone (machine restarted, pid gone or exited, or pid reused).
 *   A live owner, or one DAX cannot check, leaves the run and its pins alone;
 * - recovery closes the run out with a compare-and-swap append, so the closing
 *   event lands only on the history it checked. A closed run cannot record an
 *   approval request afterwards: the run log refuses one for a terminal run,
 *   under the same lock every append takes;
 * - both pins are absent or hold exactly the recorded base and tree, read by
 *   exact name (a symbolic pin is never followed).
 * The delete is the existing literal compare-and-delete transaction. In every
 * other case the pins stay and the reason is reported. A run recovery already
 * closed out is checked again on the next pass, so a release that failed can
 * be retried, and a pass after a successful release finds nothing to do.
 */
import { Instance } from "@/project/instance"
import { Storage } from "@/storage/storage"
import { getContractForRun } from "@/execution/run-factory"
import { appendRunEvent, getRunAuthority, readRunEvents, StaleAppendError } from "@/state/events/run-event-store"
import { reduceRunState } from "@/state/events/run-reducer"
import { INTERRUPTED_RUN_THRESHOLD_MS, RUN_INTERRUPTED, interruptedRunError } from "@/state/recovery"
import { isTerminalStatus } from "@/state/run-state"
import {
  ApprovalSnapshotSchema,
  describeRef,
  readPinsLiterally,
  releaseSnapshotPins,
  repoRunner,
  snapshotRefs,
  type ApprovalSnapshot,
} from "./approval-snapshot"
import type { RefState } from "./literal-ref"
import { ownerLiveness, readRunOwner } from "./run-owner"

export type SnapshotPinOutcome =
  /** Listing only: --apply would close the run out and release its pins. */
  | { action: "would_release"; base: string; reviewed: string }
  | { action: "released"; base: string; reviewed: string }
  | { action: "kept"; reason: string }

export type SnapshotPinReport = {
  runId: string
  /** The run's status after this pass, or null when its event log could not be read. */
  status: string | null
  /** When the run last recorded anything, or null when unknown. */
  lastActivityAt: number | null
  /** True when this pass closed the run out as interrupted. */
  closedOut: boolean
  /** Why the run's process was judged gone, when this pass closed it out. */
  ownerGone?: string
  snapshotPins: SnapshotPinOutcome
}

type RunEvents = Awaited<ReturnType<typeof readRunEvents>>
type Pins = { base: RefState; reviewed: RefState }

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

function anyPin(pins: Pins) {
  return pins.base.kind !== "absent" || pins.reviewed.kind !== "absent"
}

/** The run's one capture, or why there is not exactly one readable capture. */
function recordedCapture(events: RunEvents): ApprovalSnapshot | string {
  const captures = events.filter((event) => event.type === "mutation_recorded")
  const withSnapshot = captures.filter((event) => (event.payload as { snapshot?: unknown }).snapshot !== undefined)
  if (withSnapshot.length === 0) {
    return "The run's event log does not hold the captured base and tree, so DAX cannot show the pins are this run's."
  }
  if (withSnapshot.length > 1)
    return "The run's event log holds more than one capture; DAX will not choose between them."
  const parsed = ApprovalSnapshotSchema.safeParse((withSnapshot[0].payload as { snapshot: unknown }).snapshot)
  if (!parsed.success) return "The run's event log holds a capture DAX cannot read."
  return parsed.data
}

/** Why the pins do not hold exactly the recorded capture, or null when they do (or are absent). */
function pinConflict(runId: string, pins: Pins, capture: ApprovalSnapshot): string | null {
  const refs = snapshotRefs(runId)
  const expected = { base: capture.baseCommit, reviewed: capture.tree }
  const problems = (["base", "reviewed"] as const).flatMap((key) => {
    const state = pins[key]
    if (state.kind === "absent") return []
    if (state.kind === "direct" && state.oid === expected[key]) return []
    return [`${describeRef(refs[key], state)}, not the recorded ${expected[key]}`]
  })
  return problems.length === 0 ? null : `${problems.join("; ")}. DAX left both pins in place.`
}

async function workerRunIds(): Promise<string[]> {
  const keys = await Storage.list(["execution_contract", Instance.project.id])
  return keys.map((key) => key[key.length - 1]!).filter((id) => /^[A-Za-z0-9_-]+$/.test(id))
}

/**
 * The run's workflow class and repository. The governing-contract read also
 * consults the run's event log, so when that log cannot be read, fall back to
 * the stored contract file: these two fields are all recovery needs from it.
 */
async function workerContract(runId: string): Promise<{ repoPath: string } | null> {
  const contract: unknown = await getContractForRun(runId).catch(() =>
    Storage.read<unknown>(["execution_contract", Instance.project.id, runId]).catch(() => undefined),
  )
  const fields = contract as { workflowClass?: unknown; repoPath?: unknown } | undefined
  if (fields?.workflowClass !== "worker_run" || typeof fields.repoPath !== "string" || !fields.repoPath) return null
  return { repoPath: fields.repoPath }
}

/** The run's state from its log, or why the log does not replay. */
function replay(events: RunEvents) {
  try {
    const state = reduceRunState(events)
    return state ?? "The run's event log has no starting record, so DAX cannot rule out an approval request."
  } catch (error) {
    return `The run's event log does not replay (${describe(error)}), so DAX cannot rule out an approval request.`
  }
}

async function readEvents(runId: string): Promise<RunEvents | Error> {
  try {
    return await readRunEvents(runId)
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

/**
 * Find worker runs whose snapshot pins recovery is responsible for, and,
 * with `apply`, close out the stranded ones and release their pins.
 *
 * Runs that asked for approval, and runs that ended on their own, are left
 * alone and not reported: their pins are held for review or for
 * `dax worker branch`. Only runs that still hold a pin are reported.
 */
export async function recoverSnapshotPins(input: { apply: boolean; now?: number }): Promise<SnapshotPinReport[]> {
  const now = input.now ?? Date.now()
  const reports: SnapshotPinReport[] = []
  for (const runId of await workerRunIds()) {
    // One run DAX cannot check never stops the others from being checked.
    const report = await recoverRunPins(runId, input.apply, now).catch(
      (error: unknown): SnapshotPinReport => ({
        runId,
        status: null,
        lastActivityAt: null,
        closedOut: false,
        snapshotPins: { action: "kept", reason: `DAX could not check this run's pins: ${describe(error)}` },
      }),
    )
    if (report) reports.push(report)
  }
  return reports
}

async function recoverRunPins(runId: string, apply: boolean, now: number): Promise<SnapshotPinReport | null> {
  const contract = await workerContract(runId)
  if (!contract) return null
  const repoPath = contract.repoPath

  const readPins = async (): Promise<Pins | string> => {
    try {
      return await readPinsLiterally(repoRunner(repoPath), runId)
    } catch (error) {
      return `DAX could not read the pins in ${repoPath}: ${describe(error)}`
    }
  }
  const kept = (
    reason: string,
    status: string | null = null,
    lastActivityAt: number | null = null,
    closedOut = false,
    ownerGone?: string,
  ): SnapshotPinReport => ({
    runId,
    status,
    lastActivityAt,
    closedOut,
    ...(ownerGone ? { ownerGone } : {}),
    snapshotPins: { action: "kept", reason },
  })

  const events = await readEvents(runId)
  if (events instanceof Error || events.length === 0) {
    // Without the log there is no evidence either way, so only say why the
    // pins stay, and only when there are pins.
    const pins = await readPins()
    if (typeof pins !== "string" && !anyPin(pins)) return null
    const why =
      events instanceof Error
        ? `The run's event log could not be read (${events.message}), so DAX cannot rule out an approval request.`
        : "The run's event log is missing or empty, so DAX cannot rule out an approval request."
    return kept(typeof pins === "string" ? `${why} ${pins}` : why)
  }

  const lastActivityAt = Date.parse(events[events.length - 1]!.occurredAt)
  const state = replay(events)
  if (typeof state === "string") {
    const pins = await readPins()
    if (typeof pins !== "string" && !anyPin(pins)) return null
    return kept(typeof pins === "string" ? `${state} ${pins}` : state, null, lastActivityAt)
  }
  if (events.some((event) => event.type === "approval_requested")) return null
  const closedByRecovery = isTerminalStatus(state.status) && state.error?.code === RUN_INTERRUPTED
  if (isTerminalStatus(state.status) && !closedByRecovery) return null

  const pins = await readPins()
  if (typeof pins === "string") return kept(pins, state.status, lastActivityAt)
  if (!anyPin(pins)) return null

  if ((await getRunAuthority(runId).catch(() => null)) !== "event-log") {
    return kept(
      "The run is not recorded in an event log DAX can close out, so DAX cannot rule out a later approval request.",
      state.status,
      lastActivityAt,
    )
  }
  let ownerGone: string | undefined
  if (!closedByRecovery) {
    // Silence only starts the check. The run is closed out only when its
    // recorded owner process is positively gone.
    const quietMs = now - lastActivityAt
    if (!(quietMs > INTERRUPTED_RUN_THRESHOLD_MS)) {
      return kept(
        `The run recorded activity ${Math.max(0, Math.round(quietMs / 1000))}s ago and may still be running, so it can still ask for approval. Recovery looks into a run after ${INTERRUPTED_RUN_THRESHOLD_MS / 60_000} quiet minutes.`,
        state.status,
        lastActivityAt,
      )
    }
    const quiet = `The run has recorded nothing for ${Math.round(quietMs / 60_000)} minutes`
    const owner = await readRunOwner(runId)
    if (owner === null || owner instanceof Error) {
      const why = owner === null ? "it has no owner record" : `its owner record could not be read (${owner.message})`
      return kept(
        `${quiet}, and DAX cannot tell whether its process is still running: ${why}. DAX left the run and its pins alone.`,
        state.status,
        lastActivityAt,
      )
    }
    const liveness = ownerLiveness(owner)
    if (liveness.state === "live") {
      return kept(
        `${quiet}, but ${liveness.detail}, so it can still ask for approval. DAX left the run and its pins alone.`,
        state.status,
        lastActivityAt,
      )
    }
    if (liveness.state === "unknown") {
      return kept(
        `${quiet}, and DAX cannot tell whether its process is still running: ${liveness.detail}. DAX left the run and its pins alone.`,
        state.status,
        lastActivityAt,
      )
    }
    ownerGone = liveness.detail
  }

  const capture = recordedCapture(events)
  if (typeof capture === "string") return kept(capture, state.status, lastActivityAt)
  const conflict = pinConflict(runId, pins, capture)
  if (conflict) return kept(conflict, state.status, lastActivityAt)

  const pinned = { base: capture.baseCommit, reviewed: capture.tree }
  if (!apply) {
    return {
      runId,
      status: state.status,
      lastActivityAt,
      closedOut: false,
      snapshotPins: { action: "would_release", ...pinned },
    }
  }

  let closedOut = false
  if (!closedByRecovery) {
    // Compare-and-swap on the exact history checked above: if anything was
    // appended since (an approval request included), this fails and the pins stay.
    try {
      await appendRunEvent(runId, events.length, {
        type: "run_failed",
        payload: { error: interruptedRunError(state.status) },
      })
      closedOut = true
    } catch (error) {
      const why =
        error instanceof StaleAppendError
          ? "The run recorded something new while recovery was checking it, so DAX left it and its pins alone. Run `dax recover` again."
          : `DAX could not close the run out (${describe(error)}), so its pins stay.`
      return kept(why, state.status, lastActivityAt)
    }
  }

  // Confirm from the log as it now stands: closed by recovery, still no approval request, same capture.
  const after = await readEvents(runId)
  const replayed = after instanceof Error ? null : replay(after)
  const afterState = typeof replayed === "string" ? null : replayed
  const afterCapture = after instanceof Error ? null : recordedCapture(after)
  if (
    after instanceof Error ||
    !afterState ||
    !isTerminalStatus(afterState.status) ||
    afterState.error?.code !== RUN_INTERRUPTED ||
    after.some((event) => event.type === "approval_requested") ||
    typeof afterCapture === "string" ||
    afterCapture?.baseCommit !== capture.baseCommit ||
    afterCapture.tree !== capture.tree
  ) {
    return kept(
      "After closing the run out, DAX could not confirm from its event log that no approval request was recorded, so its pins stay.",
      afterState?.status ?? state.status,
      lastActivityAt,
      closedOut,
      closedOut ? ownerGone : undefined,
    )
  }

  try {
    await releaseSnapshotPins(repoPath, runId, capture)
  } catch (error) {
    return kept(describe(error), afterState.status, lastActivityAt, closedOut, closedOut ? ownerGone : undefined)
  }
  return {
    runId,
    status: afterState.status,
    lastActivityAt,
    closedOut,
    ...(closedOut && ownerGone ? { ownerGone } : {}),
    snapshotPins: { action: "released", ...pinned },
  }
}
