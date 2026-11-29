// Load the registry first: entering through worker-run alone hits an existing
// circular import (registry -> worker-run).
import "@/workflows/registry"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import path from "path"
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "fs"
import { WorkerRunEffects } from "@/workflows/worker-run"
import { cleanupHarnessRuns } from "@/workflows/workflow-event-harness"
import { PINNED_MARK, fixtureHome, git, sessionWorkerRun } from "@/workflows/worker-run.test-fixtures"

/**
 * `dax recover` and the snapshot pins of a worker run that stopped between
 * pinning and asking for approval. Every run here is a real worker_run in a
 * real repository; the crash-window runs are interrupted in their own process
 * right after the pins are created, and recovery is exercised through the
 * actual `dax recover` command in another process.
 */

const { home, workspace } = fixtureHome("dax-recover-pins-")
const previousHome = process.env.DAX_TEST_HOME
beforeAll(() => {
  process.env.DAX_TEST_HOME = home
})
afterAll(async () => {
  WorkerRunEffects.reset()
  await cleanupHarnessRuns()
  if (previousHome === undefined) delete process.env.DAX_TEST_HOME
  else process.env.DAX_TEST_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

const PACKAGE = path.resolve(import.meta.dir, "../../..")
const FIXTURE = path.join(PACKAGE, "src/workflows/worker-run.pin-window.fixture.ts")
const ENTRY = path.join(PACKAGE, "src/index.ts")
const env = () => ({ ...process.env, DAX_TEST_HOME: home, DAX_DISABLE_RUN_NOTICE: "1" })

type Pinned = { runId: string; repo: string; snapshot: { baseCommit: string; tree: string } }

function pinnedLine(stdout: string): Pinned {
  const line = stdout.split("\n").find((item) => item.startsWith(PINNED_MARK))
  if (!line) throw new Error(`fixture never reached the pins:\n${stdout}`)
  return JSON.parse(line.slice(PINNED_MARK.length))
}

/** A real worker run, killed with SIGKILL right after its pins exist. */
function crashAfterPin(): Pinned {
  const result = Bun.spawnSync(["bun", "run", FIXTURE, workspace, home, "crash_after_pin"], {
    cwd: PACKAGE,
    env: env(),
  })
  expect(result.signalCode).toBe("SIGKILL")
  return pinnedLine(result.stdout.toString())
}

/** A real worker run paused right after its pins exist; resume() lets it carry on. */
async function pauseAfterPin() {
  const resumeFile = path.join(home, `resume-${Date.now().toString(36)}`)
  const proc = Bun.spawn(["bun", "run", FIXTURE, workspace, home, "pause_after_pin"], {
    cwd: PACKAGE,
    env: { ...env(), DAX_FIXTURE_RESUME_FILE: resumeFile },
    stdout: "pipe",
    stderr: "pipe",
  })
  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let seen = ""
  while (!seen.includes(PINNED_MARK) || !seen.slice(seen.indexOf(PINNED_MARK)).includes("\n")) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error(`fixture exited before pinning:\n${seen}`)
    seen += decoder.decode(chunk.value)
  }
  const pinned = pinnedLine(seen)
  return {
    pinned,
    /** Let the process carry on; returns everything it printed after the pins. */
    async resume() {
      writeFileSync(resumeFile, "go")
      let rest = ""
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
        rest += decoder.decode(chunk.value)
      await proc.exited
      return rest
    },
  }
}

type RecoverRow = {
  runId: string
  status: string | null
  closedOut?: boolean
  snapshotPins?: { action: string; reason?: string; base?: string; reviewed?: string }
}

/** `dax recover [--apply]` in its own process, as an operator would run it. */
function recover(...args: string[]) {
  const result = Bun.spawnSync(["bun", "run", "--conditions=browser", ENTRY, "recover", ...args], {
    cwd: workspace,
    env: env(),
  })
  const stdout = result.stdout.toString()
  if (result.exitCode !== 0)
    throw new Error(`dax recover ${args.join(" ")} exited ${result.exitCode}:\n${stdout}\n${result.stderr}`)
  return stdout
}

function recoverJson(...args: string[]): RecoverRow[] {
  return JSON.parse(recover(...args, "--format", "json"))
}

const rowFor = (rows: RecoverRow[], runId: string) => rows.find((row) => row.runId === runId)

function eventsFile(runId: string): string {
  const [match] = Array.from(
    new Bun.Glob(`.local/share/dax/storage/run_events/*/${runId}/events.json.json`).scanSync({ cwd: home, dot: true }),
  )
  if (!match) throw new Error(`no event log for ${runId}`)
  return path.join(home, match)
}

type Event = { type: string; occurredAt: string; payload: Record<string, unknown> }
const events = (runId: string): Event[] => JSON.parse(readFileSync(eventsFile(runId), "utf8"))

/** Make the run look like its last activity was `minutes` ago, as if its process had died then. */
function age(runId: string, minutes = 30) {
  const file = eventsFile(runId)
  const shifted = events(runId).map((event) => ({
    ...event,
    occurredAt: new Date(Date.parse(event.occurredAt) - minutes * 60_000).toISOString(),
  }))
  writeFileSync(file, JSON.stringify(shifted))
}

/** Every ref under the run's pin namespace, by exact name, with symbolic refs shown as such. */
function pins(repo: string, runId: string) {
  const read = (name: string) => {
    const ref = `refs/dax/runs/${runId}/${name}`
    const symbolic = Bun.spawnSync(["git", "-C", repo, "symbolic-ref", "-q", ref])
    if (symbolic.exitCode === 0) return `-> ${symbolic.stdout.toString().trim()}`
    const direct = Bun.spawnSync(["git", "-C", repo, "show-ref", "--verify", "--hash", ref])
    return direct.exitCode === 0 ? direct.stdout.toString().trim() : null
  }
  return { base: read("base"), reviewed: read("reviewed") }
}

const lastEvent = (runId: string) => events(runId).at(-1)!
const typesOf = (runId: string) => events(runId).map((event) => event.type)

describe("dax recover releases the pins of a worker run interrupted before it asked for approval", () => {
  test("an interrupted run is listed, closed out, its exact pins released, and a second pass is harmless", async () => {
    const { runId, repo, snapshot } = crashAfterPin()
    const mainBefore = git(repo, "rev-parse", "refs/heads/main")

    // The crash window: capture recorded, pins created, no draft and no approval request.
    expect(pins(repo, runId)).toEqual({ base: snapshot.baseCommit, reviewed: snapshot.tree })
    expect(typesOf(runId)).toContain("mutation_recorded")
    expect(typesOf(runId)).not.toContain("approval_requested")
    expect(typesOf(runId)).not.toContain("run_failed")

    age(runId)
    const logLength = events(runId).length

    // Listing is read-only.
    const listed = rowFor(recoverJson(), runId)
    expect(listed?.snapshotPins).toEqual({
      action: "would_release",
      base: snapshot.baseCommit,
      reviewed: snapshot.tree,
    })
    expect(recover()).toContain(`${runId} (running): --apply closes the run out and releases its pins.`)
    expect(pins(repo, runId)).toEqual({ base: snapshot.baseCommit, reviewed: snapshot.tree })
    expect(events(runId).length).toBe(logLength)

    const applied = rowFor(recoverJson("--apply"), runId)
    expect(applied).toMatchObject({ status: "failed", closedOut: true })
    expect(applied?.snapshotPins).toEqual({ action: "released", base: snapshot.baseCommit, reviewed: snapshot.tree })
    expect(pins(repo, runId)).toEqual({ base: null, reviewed: null })
    expect(lastEvent(runId).type).toBe("run_failed")
    expect((lastEvent(runId).payload.error as { code: string }).code).toBe("run_interrupted")
    expect(events(runId).length).toBe(logLength + 1)
    // Only the pins went: the branch and the objects are untouched.
    expect(git(repo, "rev-parse", "refs/heads/main")).toBe(mainBefore)
    expect(git(repo, "cat-file", "-t", snapshot.tree)).toBe("tree")

    // Again: nothing to do, nothing changes.
    expect(rowFor(recoverJson("--apply"), runId)).toBeUndefined()
    expect(recover("--apply")).not.toContain(runId)
    expect(events(runId).length).toBe(logLength + 1)
    expect(pins(repo, runId)).toEqual({ base: null, reviewed: null })
  }, 120_000)

  test("a live run keeps its pins; once recovery closes it out, it can no longer ask for approval", async () => {
    const run = await pauseAfterPin()
    const { runId, repo, snapshot } = run.pinned
    let after: string | undefined
    try {
      // Still within the quiet threshold: left alone, with the reason.
      const live = rowFor(recoverJson("--apply"), runId)
      expect(live?.snapshotPins?.action).toBe("kept")
      expect(live?.snapshotPins?.reason).toContain("may still be running")
      expect(live?.closedOut).toBe(false)
      expect(pins(repo, runId)).toEqual({ base: snapshot.baseCommit, reviewed: snapshot.tree })
      expect(typesOf(runId)).not.toContain("run_failed")

      // The process hangs past the threshold; recovery treats it as stranded.
      age(runId)
      const closed = rowFor(recoverJson("--apply"), runId)
      expect(closed).toMatchObject({ closedOut: true, snapshotPins: { action: "released" } })
      expect(pins(repo, runId)).toEqual({ base: null, reviewed: null })
    } finally {
      after = await run.resume()
    }
    // The process carried on to its approval request, which the closed run refused.
    // It finished without hanging, and nothing it did after the close-out recorded an approval request.
    expect(after ?? "").toMatch(/DAX_FIXTURE_(DONE|ERROR)/)
    expect(typesOf(runId)).not.toContain("approval_requested")
    const failed = events(runId).filter((event) => event.type === "run_failed")
    expect((failed[0]!.payload.error as { code: string }).code).toBe("run_interrupted")
    expect(pins(repo, runId)).toEqual({ base: null, reviewed: null })
    expect(rowFor(recoverJson("--apply"), runId)).toBeUndefined()
  }, 120_000)

  test("pending and approved runs keep their pins and are not reported", async () => {
    const pending = await sessionWorkerRun(workspace, home, "pending")
    const approved = await sessionWorkerRun(workspace, home, "approved")
    for (const run of [pending, approved]) age(run.runId)
    const before = [pending, approved].map((run) => ({
      pins: pins(run.repo, run.runId),
      log: events(run.runId).length,
    }))
    expect(before[0]!.pins.base).not.toBeNull()
    expect(before[1]!.pins.reviewed).not.toBeNull()

    const rows = recoverJson("--apply")
    for (const [index, run] of [pending, approved].entries()) {
      expect(rowFor(rows, run.runId)).toBeUndefined()
      expect(pins(run.repo, run.runId)).toEqual(before[index]!.pins)
      expect(events(run.runId).length).toBe(before[index]!.log)
    }
    expect(lastEvent(approved.runId).type).not.toBe("run_failed")
    expect(typesOf(pending.runId)).not.toContain("run_failed")
  }, 120_000)

  test("a missing or unreadable event log keeps the pins and says why", async () => {
    const missing = crashAfterPin()
    const unreadable = crashAfterPin()
    rmSync(eventsFile(missing.runId))
    writeFileSync(eventsFile(unreadable.runId), "{ not json")

    const rows = recoverJson("--apply")
    expect(rowFor(rows, missing.runId)).toMatchObject({ status: null, closedOut: false })
    expect(rowFor(rows, missing.runId)?.snapshotPins?.reason).toContain("event log is missing or empty")
    expect(rowFor(rows, unreadable.runId)?.snapshotPins?.reason).toContain("event log could not be read")
    for (const run of [missing, unreadable]) {
      expect(rowFor(rows, run.runId)?.snapshotPins?.action).toBe("kept")
      expect(pins(run.repo, run.runId)).toEqual({ base: run.snapshot.baseCommit, reviewed: run.snapshot.tree })
    }
    expect(recover()).toContain(`${missing.runId} (unknown): Pins kept.`)
  }, 120_000)

  test("conflicting refs keep both pins and leave the run as it is", async () => {
    const moved = crashAfterPin()
    const symbolic = crashAfterPin()
    // A pin that holds something else, and a pin that is a symbolic ref to the user's branch.
    git(moved.repo, "update-ref", `refs/dax/runs/${moved.runId}/reviewed`, moved.snapshot.baseCommit)
    git(symbolic.repo, "symbolic-ref", `refs/dax/runs/${symbolic.runId}/base`, "refs/heads/main")
    const mainBefore = git(symbolic.repo, "rev-parse", "refs/heads/main")
    for (const run of [moved, symbolic]) age(run.runId)
    const logs = [moved, symbolic].map((run) => events(run.runId).length)

    const rows = recoverJson("--apply")
    const movedRow = rowFor(rows, moved.runId)
    expect(movedRow).toMatchObject({ status: "running", closedOut: false, snapshotPins: { action: "kept" } })
    expect(movedRow?.snapshotPins?.reason).toContain(
      `holds ${moved.snapshot.baseCommit}, not the recorded ${moved.snapshot.tree}`,
    )
    expect(pins(moved.repo, moved.runId)).toEqual({
      base: moved.snapshot.baseCommit,
      reviewed: moved.snapshot.baseCommit,
    })

    const symbolicRow = rowFor(rows, symbolic.runId)
    expect(symbolicRow).toMatchObject({ closedOut: false, snapshotPins: { action: "kept" } })
    expect(symbolicRow?.snapshotPins?.reason).toContain("is a symbolic ref to refs/heads/main")
    expect(pins(symbolic.repo, symbolic.runId)).toEqual({
      base: "-> refs/heads/main",
      reviewed: symbolic.snapshot.tree,
    })
    expect(git(symbolic.repo, "rev-parse", "refs/heads/main")).toBe(mainBefore)

    for (const [index, run] of [moved, symbolic].entries()) expect(events(run.runId).length).toBe(logs[index]!)
  }, 120_000)

  test("a release that git refuses is retried on the next pass, then nothing is left to do", async () => {
    const run = crashAfterPin()
    age(run.runId)
    const hook = path.join(git(run.repo, "rev-parse", "--absolute-git-dir"), "hooks", "reference-transaction")
    writeFileSync(
      hook,
      `#!/bin/sh\nif [ "$1" = prepared ] && grep -q "refs/dax/runs/" ; then echo "pins are frozen" >&2; exit 1; fi\nexit 0\n`,
    )
    chmodSync(hook, 0o755)

    const refused = rowFor(recoverJson("--apply"), run.runId)
    expect(refused).toMatchObject({ status: "failed", closedOut: true, snapshotPins: { action: "kept" } })
    expect(refused?.snapshotPins?.reason).toContain("git did not delete the pins")
    expect(pins(run.repo, run.runId)).toEqual({ base: run.snapshot.baseCommit, reviewed: run.snapshot.tree })
    const logLength = events(run.runId).length
    expect((lastEvent(run.runId).payload.error as { code: string }).code).toBe("run_interrupted")

    rmSync(hook)
    const retried = rowFor(recoverJson("--apply"), run.runId)
    expect(retried).toMatchObject({ status: "failed", closedOut: false, snapshotPins: { action: "released" } })
    expect(pins(run.repo, run.runId)).toEqual({ base: null, reviewed: null })
    // The run was closed out once; the retry only released the pins.
    expect(events(run.runId).length).toBe(logLength)

    expect(rowFor(recoverJson("--apply"), run.runId)).toBeUndefined()
    expect(existsSync(hook)).toBe(false)
  }, 120_000)
})
