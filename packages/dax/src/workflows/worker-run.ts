import { Log } from "@/util/log"
import { RunLifecycle } from "@/state/run-lifecycle"
import { ApprovalTransitions } from "@/approval/approval-transitions"
import { appendEventOnly } from "@/state/events/event-transitions"
import { readRunEvents } from "@/state/events/run-event-store"
import type { WorkflowContext, WorkflowExecutionResult, WorkflowStepResult } from "./types"
import { Identifier } from "@/id/id"
import { createMutationReceipt } from "@/sdlc/mutation-receipt"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import {
  ExternalWorkerId,
  WorkerContract,
  assertWorkerBinaryAvailable,
  buildProviderInvocation,
  validateWorkerProcessOutput,
  missingWorkerAuthEnv,
  requireBuiltinWorkerInvocationCapability,
  requireBuiltinWorkerProfileCapability,
} from "@/worker/worker-adapter"
import type { WorkerInvocation } from "@/worker/worker-adapter"
import type { RuntimePolicy } from "@/execution/execution-contract"
import { verifyWorkerPatch } from "@/worker/worker-verification"
import type { CheckDefinition, CheckResult } from "@/sdlc/check-types"
import {
  registerTrustedCheckout,
  runSandboxedCommand,
  runSandboxedWorkerCheck,
  unregisterTrustedCheckout,
} from "@/worker/worker-sandbox"
import { startEgressProxy } from "@/worker/egress-proxy"
import {
  ApprovalSnapshotSchema,
  captureSnapshot,
  pathsChangedBetween,
  pinSnapshot,
  releaseSnapshotPins,
  renderSnapshot,
  SnapshotRefusal,
  type ApprovalSnapshot,
} from "@/worker/approval-snapshot"
import { recordRunOwner } from "@/worker/run-owner"
import {
  forgetCheckoutGit,
  hostGitEnv,
  recordCheckoutGit,
  removeCheckout,
} from "@/worker/checkout-git"
import { z } from "zod"
import { discoverAntigravityModels, requireAntigravityModel } from "@/worker/antigravity-models"
import { requireFixedWorkflowCapability, recordFixedWorkflowResolution } from "./capability-identity"
import { recordActionResolution } from "@/capability/record-resolution"
import { CapabilityIdentityError } from "@/capability/dynamic-identity"

const log = Log.create({ service: "worker-run-workflow" })

/**
 * worker_run — the BYOA workflow (docs/dax/byoa-strategy.md).
 *
 * DAX governs an external coding agent as a capability worker:
 *
 *   disposable checkout -> external worker executes inside it ->
 *   DAX computes the diff (kernel-owned, never worker-reported) ->
 *   approval gate -> patch artifact for the operator to apply.
 *
 * The worker is selected via the contract's providerHint ("worker:claude" |
 * "worker:codex" | "worker:gemini" | "worker:antigravity"). The workflow fails closed on a missing
 * or unknown worker, a missing repoPath, a failed worker process, or an
 * empty diff — a worker that produced nothing has nothing to approve.
 *
 * Effects (checkout, process run, diff) are injectable for tests via
 * WorkerRunEffects; the defaults use git worktrees and Bun.spawn.
 */

export type WorkerCheckout = { path: string; cleanup: () => Promise<void> }

export const WorkerPatchSchema = z
  .object({
    /** Patch text rendered from `snapshot`, binary content included. */
    content: z.string(),
    /** Repository-relative paths that differ between the base and the captured tree. */
    changedPaths: z.array(z.string()),
    /** The base commit and the captured tree the patch was rendered from. */
    snapshot: ApprovalSnapshotSchema,
  })
  .strict()
export type WorkerPatch = z.infer<typeof WorkerPatchSchema>

export const WorkerProcessResultSchema = z
  .object({
    exitCode: z.number().int(),
    stdout: z.string(),
    stderr: z.string(),
    timedOut: z.boolean().optional(),
    sandboxProvider: z.enum(["seatbelt", "bwrap"]).optional(),
    /** True when DAX had to kill descendants the worker left behind. */
    reapedDescendants: z.boolean().optional(),
    /** Hosts the egress proxy refused during the run (evidence of attempts). */
    deniedEgress: z.array(z.string()).optional(),
  })
  .strict()
export type WorkerProcessResult = z.infer<typeof WorkerProcessResultSchema>

export type WorkerRunEffectsShape = {
  runConversation: (
    invocation: WorkerInvocation,
    cwd: string,
    contract: WorkerContract,
    effort?: "low" | "medium" | "high",
  ) => Promise<WorkerProcessResult>
  createCheckout: (repoPath: string, runId: string) => Promise<WorkerCheckout>
  runWorker: (invocation: WorkerInvocation, cwd: string) => Promise<WorkerProcessResult>
  /** Kernel-owned capture: the checkout's tree, and the patch from the base to it. */
  computeDiff: (checkoutPath: string) => Promise<WorkerPatch>
  /** Paths that differ between two captured trees of the same checkout. */
  changedBetween: (checkoutPath: string, fromTree: string, toTree: string) => Promise<string[]>
  /** Keep the base and the tree presented for approval after the checkout is removed. */
  pinSnapshot: (checkoutPath: string, snapshot: ApprovalSnapshot) => Promise<void>
  /** Remove a run's pins if they still hold exactly this snapshot (from the user's repository). */
  releasePins: (repoPath: string, runId: string, snapshot: ApprovalSnapshot) => Promise<void>
  /** DAX-owned verification command runner; injectable for workflow tests. */
  runVerification: (check: CheckDefinition) => Promise<CheckResult>
}

const defaultEffects: WorkerRunEffectsShape = {
  async runConversation(invocation, cwd, contract, effort) {
    requireBuiltinWorkerInvocationCapability(invocation)
    if (invocation.providerId !== "antigravity") throw new Error("Conversational workers currently require AGY.")
    requireAntigravityModel(contract.modelHint, await discoverAntigravityModels({ forceRefresh: true }))
    const { AntigravityConversation } = await import("@/worker/antigravity-conversation")
    requireBuiltinWorkerInvocationCapability(invocation)
    return AntigravityConversation.run({ invocation, cwd, contract, effort })
  },
  async createCheckout(repoPath, runId) {
    const root = path.join(repoPath, ".dax", "worker-checkouts")
    const checkoutPath = path.join(root, runId)
    // Resolve the shared git dir from the user's repository before any worker
    // runs. Sandbox plans mount it from this record, never from the checkout's
    // `.git` file, which the worker can rewrite.
    const commonDir = Bun.spawn(["git", "-C", repoPath, "rev-parse", "--git-common-dir"], {
      env: hostGitEnv(),
      stdout: "pipe",
      stderr: "pipe",
    })
    if ((await commonDir.exited) !== 0) {
      throw new Error(`git rev-parse --git-common-dir failed: ${await new Response(commonDir.stderr).text()}`)
    }
    const gitCommonDir = path.resolve(repoPath, (await new Response(commonDir.stdout).text()).trim())
    // Resolve the base once, and create the checkout from that exact commit, so
    // a HEAD that moves during setup cannot change what the run is measured against.
    const head = Bun.spawn(["git", "-C", repoPath, "rev-parse", "--verify", "HEAD^{commit}"], {
      env: hostGitEnv(),
      stdout: "pipe",
      stderr: "pipe",
    })
    if ((await head.exited) !== 0) {
      throw new Error(`git rev-parse HEAD failed: ${await new Response(head.stderr).text()}`)
    }
    const baseCommit = (await new Response(head.stdout).text()).trim()
    await mkdir(root, { recursive: true })
    const add = Bun.spawn(["git", "-C", repoPath, "worktree", "add", "--detach", checkoutPath, baseCommit], {
      env: hostGitEnv(),
      stdout: "pipe",
      stderr: "pipe",
    })
    if ((await add.exited) !== 0) {
      throw new Error(`git worktree add failed: ${await new Response(add.stderr).text()}`)
    }
    // Both records are made here, before the caller launches any worker: the
    // common git dir for sandbox mounts, and the worktree's own git dir and
    // work tree for every host-side git call in computeDiff.
    try {
      registerTrustedCheckout(checkoutPath, gitCommonDir)
      await recordCheckoutGit({ checkoutPath, gitCommonDir, baseCommit, runId })
    } catch (error) {
      unregisterTrustedCheckout(checkoutPath)
      forgetCheckoutGit(checkoutPath)
      // No worker has run, so git's plain removal applies; if even that fails,
      // report both problems rather than hiding either.
      const cleanupError = await removeCheckout({ repoPath, checkoutPath }).then(
        () => undefined,
        (cleanup: unknown) => cleanup,
      )
      if (!cleanupError) throw error
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        { cause: error },
      )
    }
    return {
      path: checkoutPath,
      async cleanup() {
        // Remove first: the fallback needs the record of what git wrote.
        try {
          await removeCheckout({ repoPath, checkoutPath })
        } finally {
          unregisterTrustedCheckout(checkoutPath)
          forgetCheckoutGit(checkoutPath)
        }
      },
    }
  },
  async runWorker(invocation, cwd) {
    requireBuiltinWorkerInvocationCapability(invocation)
    assertWorkerBinaryAvailable(invocation)
    const network = invocation.network === "none" ? "none" : "full"
    const baseEnv = { ...invocation.env, PATH: process.env.PATH ?? "" }
    const writableStatePaths = invocation.writableStatePaths

    // Unconfined (operator opted out) or no network: run without a proxy.
    if (invocation.egress.mode !== "filtered" || network === "none") {
      return runSandboxedCommand({
        command: invocation.command,
        cwd,
        env: baseEnv,
        timeoutMs: invocation.timeoutMs,
        network,
        writableStatePaths,
      })
    }

    // Filtered: stand up the loopback egress proxy, inject its env, and tear it
    // down whatever happens. Denied targets ride back as evidence.
    const proxy = await startEgressProxy({ allowHosts: invocation.egress.allowHosts })
    try {
      requireBuiltinWorkerInvocationCapability(invocation)
      const result = await runSandboxedCommand({
        command: invocation.command,
        cwd,
        env: { ...baseEnv, ...proxy.proxyEnv },
        timeoutMs: invocation.timeoutMs,
        network,
        writableStatePaths,
      })
      return { ...result, deniedEgress: proxy.deniedHosts() }
    } finally {
      await proxy.close()
    }
  },
  async computeDiff(checkoutPath) {
    // Stage everything in the checkout (untracked files included) and write it
    // as a tree, then render the patch from the recorded base to that tree.
    // Every git call goes through the checkout's recorded git dir and work
    // tree; without a record this fails before git starts.
    const snapshot = await captureSnapshot(checkoutPath)
    const rendered = await renderSnapshot(checkoutPath, snapshot)
    return { ...rendered, snapshot }
  },
  changedBetween: pathsChangedBetween,
  pinSnapshot,
  releasePins: releaseSnapshotPins,
  runVerification: runSandboxedWorkerCheck,
}

/** Test seam: swap effects, always restore. */
export const WorkerRunEffects = {
  current: defaultEffects,
  set(effects: Partial<WorkerRunEffectsShape>) {
    WorkerRunEffects.current = { ...defaultEffects, ...effects }
  },
  reset() {
    WorkerRunEffects.current = defaultEffects
  },
}

/**
 * Build a WorkerContract from the compiled ExecutionContract's runtimePolicy.
 * writeScope/forbiddenPaths/verification are empty when runtimePolicy is absent —
 * the kernel diff and approval gate remain the authority regardless.
 */
export function workerContractFromPolicy(
  intent: string,
  runId: string,
  runtimePolicy?: RuntimePolicy,
  modelHint?: string,
): WorkerContract {
  return WorkerContract.parse({
    task: intent,
    writeScope: runtimePolicy?.scope.targetFiles ?? [],
    forbiddenPaths: runtimePolicy?.sensitivity.forbiddenPatterns ?? [],
    verification: runtimePolicy?.postconditions.validationCommands ?? [],
    runId,
    modelHint,
  })
}

export function workerIdFromProviderHint(providerHint: string | undefined): ExternalWorkerId | null {
  if (!providerHint?.startsWith("worker:")) return null
  const parsed = ExternalWorkerId.safeParse(providerHint.slice("worker:".length))
  return parsed.success ? parsed.data : null
}

export type WorkerScopeViolation = {
  path: string
  kind: "forbidden" | "outside_write_scope"
  patterns: string[]
}

function normalizeRepoPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "")
}

function pathMatchesPattern(path: string, pattern: string): boolean {
  const normalizedPath = normalizeRepoPath(path)
  const normalizedPattern = normalizeRepoPath(pattern)
  return (
    normalizedPath === normalizedPattern ||
    normalizedPath.startsWith(`${normalizedPattern.replace(/\/$/, "")}/`) ||
    new Bun.Glob(normalizedPattern).match(normalizedPath)
  )
}

/**
 * Enforce the operator-visible contract against DAX's own Git-derived paths.
 * Empty write scope is intentionally unrestricted; forbidden paths always win.
 */
export function validateWorkerPatchScope(paths: string[], contract: WorkerContract): WorkerScopeViolation[] {
  const violations: WorkerScopeViolation[] = []
  for (const path of paths) {
    const forbidden = contract.forbiddenPaths.filter((pattern) => pathMatchesPattern(path, pattern))
    if (forbidden.length > 0) {
      violations.push({ path, kind: "forbidden", patterns: forbidden })
      continue
    }

    if (contract.writeScope.length > 0 && !contract.writeScope.some((pattern) => pathMatchesPattern(path, pattern))) {
      violations.push({ path, kind: "outside_write_scope", patterns: contract.writeScope })
    }
  }
  return violations
}

function formatScopeViolations(violations: WorkerScopeViolation[]): string {
  return violations
    .map((violation) =>
      violation.kind === "forbidden"
        ? `forbidden path ${violation.path} (matched ${violation.patterns.join(", ")})`
        : `out-of-scope path ${violation.path} (allowed: ${violation.patterns.join(", ")})`,
    )
    .join("; ")
}

export class WorkerRunWorkflow {
  #identity = true
  private runId: string
  private contract: WorkflowContext["contract"]

  constructor(context: WorkflowContext) {
    this.runId = context.runId
    this.contract = context.contract
  }

  async execute(): Promise<WorkflowExecutionResult> {
    if (
      !this ||
      !(#identity in this) ||
      Object.getPrototypeOf(this) !== WorkerRunWorkflow.prototype ||
      this.execute !== WorkerRunWorkflow.prototype.execute
    )
      throw new CapabilityIdentityError("changed")
    const workflowCapability = requireFixedWorkflowCapability({
      workflowClass: "worker_run",
      phase: "execute",
      contract: this.contract,
      runId: this.runId,
    })
    await recordFixedWorkflowResolution({ descriptor: workflowCapability, phase: "execute", runId: this.runId })
    const stepResults: WorkflowStepResult[] = []

    const workerId = workerIdFromProviderHint(this.contract.providerHint)
    if (!workerId) {
      const error = `worker_run requires providerHint "worker:<claude|codex|gemini|antigravity>", got "${this.contract.providerHint ?? "none"}"`
      await this.failRun("invalid_worker", error)
      return { success: false, stepResults, error }
    }
    if (!this.contract.repoPath) {
      const error = "worker_run requires contract.repoPath"
      await this.failRun("missing_repo_path", error)
      return { success: false, stepResults, error }
    }

    const workerResult = await this.executeRunWorker(workerId, this.contract.repoPath)
    stepResults.push(workerResult)
    if (!workerResult.success) {
      return { success: false, stepResults, error: workerResult.error ?? "run_worker failed" }
    }

    const approvalResult = await this.executeRequestApproval(workerId)
    if (!approvalResult.success) await this.releasePins()
    stepResults.push(approvalResult)
    if (!approvalResult.success) {
      return { success: false, stepResults, error: approvalResult.error ?? "request_approval failed" }
    }

    // Halt at the gate; resumeAfterApproval finishes the run.
    return { success: true, stepResults }
  }

  private diffContent: string | null = null
  /** Set once this run's snapshot is pinned; cleared when the pins are released. */
  private pinned: { repoPath: string; snapshot: ApprovalSnapshot } | null = null

  /**
   * Release this run's pins after a failure, but only when the run's event log
   * proves no approval request was durably recorded. A pinned run always has a
   * log holding its capture (mutation_recorded with the pinned base and tree,
   * written before pinning), so that event is required as evidence the log is
   * the real, complete one. A missing or empty log (a missing journal reads as
   * empty), a log without that capture, a log that cannot be read, or a log
   * with an approval request: in every such case the pins stay, for recovery,
   * and the reason is logged. Release failures are logged too; those pins are
   * then left for an explicit action.
   */
  private async releasePins(): Promise<void> {
    const pinned = this.pinned
    if (!pinned) return
    this.pinned = null
    const keep = (reason: string, error?: unknown) =>
      log.error(`worker_run kept pins: ${reason}`, {
        runId: this.runId,
        ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
      })
    let events: Awaited<ReturnType<typeof readRunEvents>>
    try {
      events = await readRunEvents(this.runId)
    } catch (error) {
      keep("could not read the run's events to rule out an approval request", error)
      return
    }
    const captureRecorded = events.some((event) => {
      if (event.type !== "mutation_recorded") return false
      const snapshot = (event.payload as { snapshot?: ApprovalSnapshot }).snapshot
      return snapshot?.baseCommit === pinned.snapshot.baseCommit && snapshot.tree === pinned.snapshot.tree
    })
    if (!captureRecorded) {
      keep(
        events.length === 0
          ? "the run's event log is missing or empty, so it cannot rule out an approval request"
          : "the run's event log does not hold the pinned capture, so it cannot rule out an approval request",
      )
      return
    }
    if (events.some((event) => event.type === "approval_requested")) {
      keep("an approval request was recorded before the failure")
      return
    }
    await WorkerRunEffects.current.releasePins(pinned.repoPath, this.runId, pinned.snapshot).catch((error: unknown) => {
      log.error("worker_run pin release failed", {
        runId: this.runId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  private async executeRunWorker(workerId: ExternalWorkerId, repoPath: string): Promise<WorkflowStepResult> {
    const stepId = `step_${Identifier.create("part", false)}`
    let activeStepId = stepId
    await RunLifecycle.addStep(this.runId, stepId, `Run governed worker (${workerId})`, "executed")
    await RunLifecycle.startStep(this.runId, stepId)

    let checkout: WorkerCheckout | null = null
    try {
      requireBuiltinWorkerProfileCapability(workerId)
      const contract = workerContractFromPolicy(
        this.contract.intent,
        this.runId,
        this.contract.runtimePolicy,
        this.contract.modelHint,
      )

      // Auth-lane readiness is enforced before any checkout is created or the
      // worker is spawned: a missing required credential must fail the run
      // fast rather than execute a worker that can only fail noisily or fall
      // back to a different lane. Same contract surface as the CLI pre-flight
      // and the future `dax worker doctor`.
      const missingAuthEnv = missingWorkerAuthEnv(workerId, process.env)
      if (missingAuthEnv.length > 0) {
        throw new Error(`worker ${workerId} is not ready: missing ${missingAuthEnv.join(", ")} — set it and retry`)
      }

      // Scope provenance is part of the receipt. Event ordering is mandatory:
      // an unrecorded contract must never race later evidence or review state.
      await appendEventOnly(this.runId, "contract_refined", {
        writeScope: contract.writeScope,
        forbiddenPaths: contract.forbiddenPaths,
        verification: contract.verification,
        provenance: this.contract.runtimePolicy?.provenance ?? {
          writeScope: "inferred-unreviewed",
          forbiddenPaths: "inferred-unreviewed",
          verification: "inferred-unreviewed",
        },
      })

      // Before any checkout or pin exists: recovery uses this to tell a quiet
      // run from one whose process is gone.
      await recordRunOwner(this.runId)
      checkout = await WorkerRunEffects.current.createCheckout(repoPath, this.runId)

      // Routed through the registry rather than the legacy external-CLI
      // helper, so the run path resolves an approved provider adapter and the
      // identity it reports is the one recorded as evidence below. The
      // checkout path is explicit because some workers otherwise choose a
      // private scratch workspace instead of DAX's governed directory.
      const invocation = buildProviderInvocation({
        providerId: workerId,
        contract,
        workingDirectory: checkout.path,
        hostEnv: process.env,
        timeoutMs: this.contract.timeoutMs,
        egress: this.contract.runtimePolicy?.egress,
      })

      // Record only, before the worker is launched: what the shared lookup
      // concludes for the profile that will actually run. The workflow's own
      // approval gate and the sandbox still decide.
      await recordActionResolution({
        governedBy: { runId: this.runId },
        subject: `worker_${workerId}`,
        path: "worker",
        initiator: "system",
        executor: { kind: "builtin", descriptor: requireBuiltinWorkerInvocationCapability(invocation) },
      })
      requireBuiltinWorkerInvocationCapability(invocation)

      const result = WorkerProcessResultSchema.parse(
        this.contract.runtimePolicy?.workerConversation
          ? await WorkerRunEffects.current.runConversation(
              invocation,
              checkout.path,
              contract,
              this.contract.runtimePolicy.workerConversation.effort,
            )
          : await WorkerRunEffects.current.runWorker(invocation, checkout.path),
      )
      // Recorded before the failure throws below. Isolation and process
      // ownership held regardless of how the worker exited, and a timeout is
      // precisely when the operator needs to see that nothing was left behind.
      if (result.sandboxProvider) {
        await appendEventOnly(this.runId, "worker_sandbox_recorded", {
          provider: result.sandboxProvider,
          providerId: invocation.providerId,
          filesystem: "checkout-write-only",
          network: invocation.network,
          reapedDescendants: result.reapedDescendants ?? false,
          // Precise, not aspirational: "filtered" means a cooperative proxy
          // narrowed egress to the allowlist; enforcement binds a worker that
          // honors the proxy env, not one that opens a raw socket.
          egress: invocation.egress.mode,
          egressEnforcement: invocation.egress.mode === "filtered" ? "cooperative-proxy" : "none",
          egressAllowHosts: invocation.egress.mode === "filtered" ? invocation.egress.allowHosts : [],
        })
      }
      // A refused CONNECT is an attempted reach beyond the allowlist — evidence
      // in its own right, recorded whether or not the run ultimately succeeds.
      if (result.deniedEgress && result.deniedEgress.length > 0) {
        await appendEventOnly(this.runId, "worker_egress_denied", {
          providerId: invocation.providerId,
          hosts: result.deniedEgress,
        })
      }
      if (result.timedOut) {
        throw new Error(`worker ${workerId} timed out after ${invocation.timeoutMs}ms`)
      }
      validateWorkerProcessOutput(invocation, result)
      if (result.exitCode !== 0) {
        throw new Error(`worker ${workerId} exited ${result.exitCode}: ${result.stderr.slice(0, 2000)}`)
      }

      // Kernel-owned diff: the worker's own account of its changes is never
      // consulted.
      const patch = WorkerPatchSchema.parse(await WorkerRunEffects.current.computeDiff(checkout.path))
      if (!patch.content.trim()) {
        throw new Error(`worker ${workerId} produced no changes — nothing to review`)
      }
      const scopeViolations = validateWorkerPatchScope(patch.changedPaths, contract)
      if (scopeViolations.length > 0) {
        throw new Error(`worker ${workerId} violated its governed scope: ${formatScopeViolations(scopeViolations)}`)
      }
      this.diffContent = patch.content

      // The change becomes durable here, before review and before verification.
      // Recorded after the scope check so a patch that escaped its writeScope is
      // refused rather than attested, and recorded from the kernel-computed diff
      // rather than the worker's account of it.
      const mutationReceipt = createMutationReceipt({
        runId: this.runId,
        changedPaths: patch.changedPaths,
        diff: patch.content,
      })
      await appendEventOnly(this.runId, "mutation_recorded", {
        receiptIds: [mutationReceipt.receiptId],
        changedPaths: mutationReceipt.changedPaths,
        snapshot: patch.snapshot,
      })

      await RunLifecycle.completeStep(this.runId, stepId, [
        `worker:${workerId}`,
        `diff:${patch.changedPaths.length}`,
        ...(result.sandboxProvider ? [`sandbox:${result.sandboxProvider}`] : []),
      ])

      const verification = await this.executeVerifyWorkerPatch(checkout.path, contract)
      if (!verification.success) {
        return verification
      }

      // Verification must have run against exactly the tree that will be
      // presented. Capture again for every worker; if anything in the checkout
      // changed (a formatter, a generated file, a snapshot update), the change
      // that passed verification is not the change that was reviewed, so the
      // run fails instead of asking for approval.
      const confirmStepId = `step_${Identifier.create("part", false)}`
      await RunLifecycle.addStep(this.runId, confirmStepId, "Confirm verified change", "executed")
      await RunLifecycle.startStep(this.runId, confirmStepId)
      activeStepId = confirmStepId
      const after = WorkerPatchSchema.parse(await WorkerRunEffects.current.computeDiff(checkout.path))
      if (after.snapshot.tree !== patch.snapshot.tree || after.snapshot.baseCommit !== patch.snapshot.baseCommit) {
        const changed = await WorkerRunEffects.current.changedBetween(
          checkout.path,
          patch.snapshot.tree,
          after.snapshot.tree,
        )
        const message = `Verification changed the checkout (${changed.join(", ") || "tree differs"}); the verified change is not the captured one, so DAX will not ask for approval.`
        log.error("worker_run verification changed checkout", { runId: this.runId, workerId, changed })
        await RunLifecycle.failStep(this.runId, confirmStepId, { code: "verification_changed_checkout", message })
        await this.failRun("verification_changed_checkout", message)
        return { stepId: confirmStepId, success: false, outputs: [], error: message }
      }

      // Pin, then persist the draft. If anything fails between the two, the
      // catch below releases the pins (compare-and-delete), so a change that
      // was never presented does not stay pinned.
      await WorkerRunEffects.current.pinSnapshot(checkout.path, patch.snapshot)
      this.pinned = { repoPath, snapshot: patch.snapshot }

      const draftId = `draft_${Identifier.create("session", false)}`
      await RunLifecycle.createDraft(this.runId, draftId, "patch", patch.content, undefined)
      await RunLifecycle.completeStep(this.runId, confirmStepId, [`tree:${patch.snapshot.tree}`])

      log.info("run_worker completed", { runId: this.runId, workerId, diffBytes: patch.content.length })
      return {
        stepId,
        success: true,
        outputs: [
          {
            type: "summary",
            content: `External worker ${workerId} produced a kernel-computed patch (${patch.content.length} bytes).`,
          },
        ],
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error("run_worker failed", { runId: this.runId, workerId, error: message })
      await this.releasePins()
      // A refusal to present the change keeps its own code; anything else is a worker failure.
      const refusal = error instanceof SnapshotRefusal ? error.code : undefined
      await RunLifecycle.failStep(this.runId, activeStepId, { code: refusal ?? "worker_failed", message })
      await this.failRun(refusal ?? "execution_error", message)
      return { stepId: activeStepId, success: false, outputs: [], error: message }
    } finally {
      // A failed cleanup leaves the checkout in the repository; say so rather
      // than swallowing it. The run's own outcome is already settled.
      await checkout?.cleanup().catch((error: unknown) => {
        log.error("worker checkout cleanup failed", {
          runId: this.runId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }
  }

  private async executeVerifyWorkerPatch(checkoutPath: string, contract: WorkerContract): Promise<WorkflowStepResult> {
    const stepId = `step_${Identifier.create("part", false)}`
    try {
      await RunLifecycle.addStep(this.runId, stepId, "Verify worker patch", "executed")
      await RunLifecycle.startStep(this.runId, stepId)

      const verification = await verifyWorkerPatch({
        runId: this.runId,
        cwd: checkoutPath,
        commands: contract.verification,
        run: WorkerRunEffects.current.runVerification,
      })
      const artifactId = `verification_${Identifier.create("session", false)}`

      // The event log retains the exact DAX-run check results and receipt digests.
      // It is required evidence: a run must not reach human review without it.
      await appendEventOnly(this.runId, "verification_recorded", {
        status: verification.passed ? "passed" : "failed",
        receipts: verification.receipts,
        checks: verification.checks,
      })
      await appendEventOnly(this.runId, "artifact_created", {
        artifactId,
        artifactType: "verification_report",
      })

      const receiptIds = verification.receipts.map((receipt) => receipt.receiptId)
      if (!verification.passed) {
        const message = verification.failureSummary ?? "DAX verification failed"
        await RunLifecycle.failStep(this.runId, stepId, { code: "verification_failed", message })
        await this.failRun("verification_failed", message)
        return { stepId, success: false, outputs: [], error: message }
      }

      await RunLifecycle.completeStep(this.runId, stepId, [artifactId, ...receiptIds])
      return {
        stepId,
        success: true,
        outputs: [
          {
            type: "report",
            artifactId,
            content: `DAX verification passed: ${verification.checks.map((check) => check.command).join(", ")}.`,
          },
        ],
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await RunLifecycle.failStep(this.runId, stepId, { code: "verification_error", message })
      await this.failRun("verification_error", message)
      return { stepId, success: false, outputs: [], error: message }
    }
  }

  private async failRun(code: string, message: string): Promise<void> {
    await RunLifecycle.transition(this.runId, "failed", "run_failed", {
      error: { code, message, retryable: false },
    })
  }

  private async executeRequestApproval(workerId: ExternalWorkerId): Promise<WorkflowStepResult> {
    const stepId = `step_${Identifier.create("part", false)}`
    try {
      await RunLifecycle.addStep(this.runId, stepId, "Request Approval", "approved")
      await RunLifecycle.startStep(this.runId, stepId)

      const approval = await ApprovalTransitions.create({
        runId: this.runId,
        stepId,
        type: "patch_apply",
        risk: this.contract.riskLevel ?? "medium",
        title: `Approve governed ${workerId} changes`,
        reason: `External worker ${workerId} produced a kernel-computed diff that requires human approval.`,
        context: { stepId },
        expectedConsequence: "The reviewed patch becomes an approved artifact for the operator to apply.",
        source: "workflow",
      })

      await RunLifecycle.completeStep(this.runId, stepId, [approval.approvalId])

      return { stepId, success: true, outputs: [] }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error("request_approval failed", { runId: this.runId, error: message })
      return { stepId, success: false, outputs: [], error: message }
    }
  }

  async resumeAfterApproval(approvalId: string, decision: "approved" | "denied"): Promise<WorkflowExecutionResult> {
    if (
      !this ||
      !(#identity in this) ||
      Object.getPrototypeOf(this) !== WorkerRunWorkflow.prototype ||
      this.resumeAfterApproval !== WorkerRunWorkflow.prototype.resumeAfterApproval
    )
      throw new CapabilityIdentityError("changed")
    const workflowCapability = requireFixedWorkflowCapability({
      workflowClass: "worker_run",
      phase: "resume_after_approval",
      contract: this.contract,
      runId: this.runId,
    })
    await recordFixedWorkflowResolution({ descriptor: workflowCapability, phase: "resume_after_approval", runId: this.runId })
    if (decision === "denied") {
      await RunLifecycle.transition(this.runId, "failed", "approval_denied")
      return { success: false, stepResults: [], error: "Approval was denied" }
    }

    const stepId = `step_${Identifier.create("part", false)}`
    await RunLifecycle.addStep(this.runId, stepId, "Finalize Outcome", "executed")
    await RunLifecycle.startStep(this.runId, stepId)
    await RunLifecycle.completeStep(this.runId, stepId, ["approved:patch"])
    await RunLifecycle.transition(this.runId, "completed", "workflow_completed")

    log.info("worker_run completed after approval", { runId: this.runId, approvalId })
    return { success: true, stepResults: [{ stepId, success: true, outputs: [] }] }
  }
}
