// Load the registry first: entering through worker-run alone hits an existing
// circular import (registry -> worker-run).
import "./registry"
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"
import os from "os"
import path from "path"
import { randomBytes, randomUUID } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "fs"
import { WorkerRunEffects, WorkerRunWorkflow } from "./worker-run"
import { createWorkflow } from "./registry"
import { Instance } from "@/project/instance"
import { RunLifecycle } from "@/state/run-lifecycle"
import * as RunEventStore from "@/state/events/run-event-store"
import { ApprovalTransitions } from "@/approval/approval-transitions"
import { cleanupHarnessRuns, firstEventByType, runWorkflowAndCaptureEvents } from "./workflow-event-harness"
import { ExecutionContract } from "@/execution/execution-contract"
import type { RuntimePolicy } from "@/execution/execution-contract"
import type { CheckDefinition, CheckResult } from "@/sdlc/check-types"

/**
 * What a worker run presents for approval is pinned as git objects: the base
 * commit the checkout was created from and the exact tree after the worker.
 * These run the real worker_run workflow with the real createCheckout,
 * capture and pinning against real repositories; only the worker process and
 * the verification command are scripted.
 */

const testHome = mkdtempSync(path.join(os.tmpdir(), "dax-snapshot-"))
const workspace = path.join(testHome, "workspace")
const previousHome = process.env.DAX_TEST_HOME

beforeAll(() => {
  process.env.DAX_TEST_HOME = testHome
  mkdirSync(workspace, { recursive: true })
})
afterEach(() => WorkerRunEffects.reset())
afterAll(async () => {
  await cleanupHarnessRuns()
  if (previousHome === undefined) delete process.env.DAX_TEST_HOME
  else process.env.DAX_TEST_HOME = previousHome
  rmSync(testHome, { recursive: true, force: true })
})

function gitRaw(cwd: string, args: string[], env: Record<string, string> = {}): Buffer {
  const result = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    env: { ...process.env, ...env },
  })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return Buffer.from(result.stdout)
}
const git = (cwd: string, ...args: string[]) => gitRaw(cwd, args).toString().trim()

// Bytes that are not text: NUL bytes and every byte value.
const ORIGINAL_BINARY = Buffer.concat([
  Buffer.from([0, 1, 2, 0, 255]),
  Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
])

function newRepo(): string {
  const repo = path.join(mkdtempSync(path.join(testHome, "repo-")), "repo")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  git(repo, "init", "-q")
  writeFileSync(path.join(repo, ".gitignore"), ".cache/\n")
  writeFileSync(path.join(repo, "src", "math.ts"), "export const add = (a: number, b: number) => a + b\n")
  writeFileSync(path.join(repo, "src", "logo.bin"), ORIGINAL_BINARY)
  writeFileSync(path.join(repo, "src", "old.txt"), "to be deleted\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  return repo
}

function policy(targetFiles: string[] = ["src/**"]): RuntimePolicy {
  return {
    scope: { targetFiles, targetSubsystems: [], avoidAreas: [] },
    budgets: { maxFilesTouched: 12, maxMutatingCommands: 6, maxApprovalRequests: 4, maxRepeatedFailures: 3 },
    postconditions: { verificationRequired: true, validationPlan: [], validationCommands: ["bun test"] },
    sensitivity: { sensitivePatterns: [], forbiddenPatterns: [] },
    provenance: {
      writeScope: "operator-confirmed",
      forbiddenPaths: "operator-authored",
      verification: "operator-authored",
    },
  }
}

function contract(repoPath: string, targetFiles?: string[]) {
  const runId = `run_snapshot_${randomUUID().replace(/-/g, "").slice(0, 12)}`
  return ExecutionContract.parse({
    schemaVersion: "v1",
    contractId: `ctr_${runId}`,
    runId,
    workflowClass: "worker_run",
    intent: "update the assets",
    executionMode: "approval_gated",
    riskLevel: "medium",
    toolAllowlist: [],
    toolBlocklist: [],
    approvalPolicy: { mode: "approval_gated", toolCategories: ["edit"] },
    expectedOutputs: [{ type: "patch", description: "a kernel-computed patch" }],
    timeoutMs: 60_000,
    providerHint: "worker:codex",
    repoPath,
    createdAt: new Date().toISOString(),
    runtimePolicy: policy(targetFiles),
  })
}

function passed(check: CheckDefinition): CheckResult {
  const now = new Date().toISOString()
  return {
    id: check.id,
    kind: check.kind,
    label: check.label,
    command: [check.command, ...check.args].join(" "),
    cwd: check.cwd,
    required: check.required,
    risk: check.risk,
    exitCode: 0,
    status: "passed",
    startedAt: now,
    finishedAt: now,
    durationMs: 1,
    stdoutPreview: "",
    stderrPreview: "",
  }
}

const workerResult = {
  exitCode: 0,
  stdout: "ok",
  stderr: "",
  sandboxProvider: "bwrap" as const,
  reapedDescendants: false,
}

type Snapshot = { baseCommit: string; tree: string }
function recordedSnapshot(events: Awaited<ReturnType<typeof runWorkflowAndCaptureEvents>>["events"]) {
  return (firstEventByType(events, "mutation_recorded")?.payload as { snapshot?: Snapshot } | undefined)?.snapshot
}
function pins(repo: string, runId: string) {
  return git(repo, "for-each-ref", "--format=%(refname) %(objectname) %(objecttype)", `refs/dax/runs/${runId}/`)
}

describe("worker_run approval snapshot", () => {
  test("pins the original base and the exact reviewed tree, binary files included", async () => {
    const repo = newRepo()
    const base = git(repo, "rev-parse", "HEAD")
    const newBinary = Buffer.concat([randomBytes(4096), Buffer.from([0, 0, 0])])
    const changedBinary = Buffer.concat([ORIGINAL_BINARY, Buffer.from([0, 7, 0])])
    const run = contract(repo)

    WorkerRunEffects.set({
      async runWorker(_invocation, cwd) {
        writeFileSync(
          path.join(cwd, "src", "math.ts"),
          "export const add = (a: number, b: number) => a + b\nexport const two = 2\n",
        )
        writeFileSync(path.join(cwd, "src", "new.bin"), newBinary)
        writeFileSync(path.join(cwd, "src", "logo.bin"), changedBinary)
        unlinkSync(path.join(cwd, "src", "old.txt"))
        writeFileSync(path.join(cwd, "src", "run.sh"), "#!/bin/sh\necho hi\n")
        chmodSync(path.join(cwd, "src", "run.sh"), 0o755)
        symlinkSync("math.ts", path.join(cwd, "src", "alias.ts"))
        // Meanwhile the user commits in their own checkout; the run's base must not move.
        writeFileSync(path.join(repo, "README.md"), "user work\n")
        git(repo, "add", "README.md")
        git(repo, "commit", "-q", "-m", "user commit during the run")
        return workerResult
      },
      runVerification: async (check) => passed(check),
    })
    const result = await runWorkflowAndCaptureEvents({
      workflowClass: "worker_run",
      contract: run,
      directory: workspace,
    })

    expect(result.state?.status).toBe("waiting_approval")
    const snapshot = recordedSnapshot(result.events)!
    expect(snapshot.baseCommit).toBe(base)
    expect(git(repo, "rev-parse", "HEAD")).not.toBe(base)

    // Pinned: one ref to the base commit, one to the reviewed tree.
    expect(pins(repo, run.runId).split("\n").sort()).toEqual(
      [
        `refs/dax/runs/${run.runId}/base ${base} commit`,
        `refs/dax/runs/${run.runId}/reviewed ${snapshot.tree} tree`,
      ].sort(),
    )

    // The tree holds exactly what the worker left: bytes, modes, a symlink, a deletion.
    expect(gitRaw(repo, ["cat-file", "blob", `${snapshot.tree}:src/new.bin`]).equals(newBinary)).toBeTrue()
    expect(gitRaw(repo, ["cat-file", "blob", `${snapshot.tree}:src/logo.bin`]).equals(changedBinary)).toBeTrue()
    const listing = git(repo, "ls-tree", "-r", snapshot.tree)
    expect(listing).toMatch(
      process.platform === "win32" ? /^100644 blob [0-9a-f]+\tsrc\/run\.sh$/m : /^100755 blob [0-9a-f]+\tsrc\/run\.sh$/m,
    )
    expect(listing).toMatch(/^120000 blob [0-9a-f]+\tsrc\/alias\.ts$/m)
    expect(listing).not.toContain("src/old.txt")
    // The user's commit made during the run is not part of the run's base or tree.
    expect(git(repo, "ls-tree", snapshot.tree, "README.md")).toBe("")

    // The patch presented for review rebuilds the same tree from the base, binary hunks included.
    const draft = (firstEventByType(result.events, "draft_created")!.payload as { content: string }).content
    expect(draft).toContain("GIT binary patch")
    const index = path.join(mkdtempSync(path.join(testHome, "index-")), "index")
    const env = { GIT_INDEX_FILE: index }
    gitRaw(repo, ["read-tree", base], env)
    const patchFile = path.join(path.dirname(index), "draft.patch")
    writeFileSync(patchFile, draft)
    gitRaw(repo, ["apply", "--cached", "--binary", patchFile], env)
    expect(gitRaw(repo, ["write-tree"], env).toString().trim()).toBe(snapshot.tree)

    // The pins keep both objects after the base becomes unreachable and git collects garbage.
    git(repo, "checkout", "-q", "--orphan", "elsewhere")
    git(repo, "commit", "-q", "-m", "unrelated history")
    git(
      repo,
      "branch",
      "-D",
      git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/")
        .split("\n")
        .find((b) => b !== "elsewhere")!,
    )
    git(repo, "reflog", "expire", "--expire=now", "--all")
    git(repo, "gc", "-q", "--prune=now")
    expect(git(repo, "cat-file", "-t", base)).toBe("commit")
    expect(gitRaw(repo, ["cat-file", "blob", `${snapshot.tree}:src/new.bin`]).equals(newBinary)).toBeTrue()
  })

  for (const [name, change, expectedPath] of [
    [
      "rewrites a tracked file",
      (cwd: string) =>
        writeFileSync(path.join(cwd, "src", "math.ts"), "export const add = (a: number, b: number) =>  a + b\n"),
      "src/math.ts",
    ],
    [
      "creates a new file",
      (cwd: string) => writeFileSync(path.join(cwd, "src", "__snapshots__.txt"), "generated by a test\n"),
      "src/__snapshots__.txt",
    ],
  ] as const) {
    test(`verification that ${name} stops the run before approval`, async () => {
      const repo = newRepo()
      const run = contract(repo)
      WorkerRunEffects.set({
        async runWorker(_invocation, cwd) {
          writeFileSync(path.join(cwd, "src", "sub.ts"), "export const sub = (a: number, b: number) => a - b\n")
          return workerResult
        },
        async runVerification(check) {
          change(check.cwd)
          return passed(check)
        },
      })
      const result = await runWorkflowAndCaptureEvents({
        workflowClass: "worker_run",
        contract: run,
        directory: workspace,
      })

      expect(result.state?.status).toBe("failed")
      const failed = firstEventByType(result.events, "run_failed")!.payload as {
        error: { code: string; message: string }
      }
      expect(failed.error.code).toBe("verification_changed_checkout")
      expect(failed.error.message).toContain(expectedPath)
      expect(firstEventByType(result.events, "approval_requested")).toBeUndefined()
      expect(firstEventByType(result.events, "draft_created")).toBeUndefined()
      // Nothing is pinned for a change that was never presented.
      expect(pins(repo, run.runId)).toBe("")
    })
  }

  test("verification output that git ignores does not count as a change", async () => {
    const repo = newRepo()
    const run = contract(repo)
    WorkerRunEffects.set({
      async runWorker(_invocation, cwd) {
        writeFileSync(path.join(cwd, "src", "sub.ts"), "export const sub = (a: number, b: number) => a - b\n")
        return workerResult
      },
      async runVerification(check) {
        mkdirSync(path.join(check.cwd, ".cache"), { recursive: true })
        writeFileSync(path.join(check.cwd, ".cache", "results.json"), "{}\n")
        return passed(check)
      },
    })
    const result = await runWorkflowAndCaptureEvents({
      workflowClass: "worker_run",
      contract: run,
      directory: workspace,
    })

    expect(result.state?.status).toBe("waiting_approval")
    expect(pins(repo, run.runId)).toContain("/reviewed ")
  })
})

/** Apply a review patch to the base in a scratch index and return the tree it builds. */
function rebuild(repo: string, base: string, patch: string): string {
  const scratch = mkdtempSync(path.join(testHome, "rebuild-"))
  const env = { GIT_INDEX_FILE: path.join(scratch, "index") }
  gitRaw(repo, ["read-tree", base], env)
  const file = path.join(scratch, "draft.patch")
  writeFileSync(file, patch)
  gitRaw(repo, ["apply", "--cached", "--binary", file], env)
  return gitRaw(repo, ["write-tree"], env).toString().trim()
}

/** Whether this filesystem accepts and preserves a raw non-UTF-8 byte file name (Linux does; APFS and Win32 UTF-8 decoding do not). */
const nonUtf8NamesSupported = (() => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dax-name-probe-"))
  try {
    writeFileSync(Buffer.concat([Buffer.from(dir + "/caf"), Buffer.from([0xe9])]), "x")
    const entries = readdirSync(dir, { encoding: "buffer" })
    return entries.some((entry) => entry.equals(Buffer.concat([Buffer.from("caf"), Buffer.from([0xe9])])))
  } catch {
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})()

describe("worker_run review patch encoding", () => {
  test("accepts UTF-8 text and file names, and the patch rebuilds the pinned tree", async () => {
    const repo = newRepo()
    const run = contract(repo)
    WorkerRunEffects.set({
      async runWorker(_invocation, cwd) {
        writeFileSync(path.join(cwd, "src", "naïve-ü.txt"), "café crème ☕ 日本\n")
        writeFileSync(path.join(cwd, "src", "math.ts"), "export const add = (a: number, b: number) => a + b // ½\n")
        return workerResult
      },
      runVerification: async (check) => passed(check),
    })
    const result = await runWorkflowAndCaptureEvents({
      workflowClass: "worker_run",
      contract: run,
      directory: workspace,
    })

    expect(result.state?.status).toBe("waiting_approval")
    const snapshot = recordedSnapshot(result.events)!
    expect(
      (firstEventByType(result.events, "mutation_recorded")!.payload as { changedPaths: string[] }).changedPaths,
    ).toContain("src/naïve-ü.txt")
    const draft = (firstEventByType(result.events, "draft_created")!.payload as { content: string }).content
    expect(draft).not.toContain("\uFFFD")
    expect(rebuild(repo, snapshot.baseCommit, draft)).toBe(snapshot.tree)
  })

  test("refuses Latin-1 text before approval instead of substituting characters", async () => {
    const repo = newRepo()
    const run = contract(repo)
    WorkerRunEffects.set({
      async runWorker(_invocation, cwd) {
        // "café crème" in ISO-8859-1: 0xE9 and 0xE8 are not valid UTF-8 on their own.
        writeFileSync(path.join(cwd, "src", "legacy.txt"), Buffer.from("caf\xe9 cr\xe8me\n", "latin1"))
        return workerResult
      },
      runVerification: async (check) => passed(check),
    })
    const result = await runWorkflowAndCaptureEvents({
      workflowClass: "worker_run",
      contract: run,
      directory: workspace,
    })

    expect(result.state?.status).toBe("failed")
    const failed = firstEventByType(result.events, "run_failed")!.payload as {
      error: { code: string; message: string }
    }
    expect(failed.error.code).toBe("unsupported_encoding")
    expect(failed.error.message).toContain("src/legacy.txt")
    expect(firstEventByType(result.events, "mutation_recorded")).toBeUndefined()
    expect(firstEventByType(result.events, "draft_created")).toBeUndefined()
    expect(firstEventByType(result.events, "approval_requested")).toBeUndefined()
    expect(pins(repo, run.runId)).toBe("")
  })

  test.skipIf(!nonUtf8NamesSupported)("refuses a file name that is not UTF-8 before approval", async () => {
    const repo = newRepo()
    const run = contract(repo)
    WorkerRunEffects.set({
      async runWorker(_invocation, cwd) {
        writeFileSync(
          Buffer.concat([Buffer.from(path.join(cwd, "src", "caf")), Buffer.from([0xe9, 0x2e, 0x74, 0x78, 0x74])]),
          "hello\n",
        )
        return workerResult
      },
      runVerification: async (check) => passed(check),
    })
    const result = await runWorkflowAndCaptureEvents({
      workflowClass: "worker_run",
      contract: run,
      directory: workspace,
    })

    expect(result.state?.status).toBe("failed")
    const failed = firstEventByType(result.events, "run_failed")!.payload as {
      error: { code: string; message: string }
    }
    expect(failed.error.code).toBe("unsupported_encoding")
    expect(failed.error.message).toContain("src/caf\\xe9.txt")
    expect(failed.error.message).not.toContain("\uFFFD")
    expect(firstEventByType(result.events, "approval_requested")).toBeUndefined()
    expect(pins(repo, run.runId)).toBe("")
  })
})

describe("worker_run file names with a leading U+FEFF", () => {
  test("a.txt and \\uFEFFa.txt in the same change are recorded as two distinct paths", async () => {
    const repo = newRepo()
    const run = contract(repo, ["*.txt", "src/**"])
    WorkerRunEffects.set({
      async runWorker(_invocation, cwd) {
        writeFileSync(path.join(cwd, "a.txt"), "plain name\n")
        writeFileSync(path.join(cwd, "\uFEFFa.txt"), "name starts with U+FEFF\n")
        return workerResult
      },
      runVerification: async (check) => passed(check),
    })
    const result = await runWorkflowAndCaptureEvents({
      workflowClass: "worker_run",
      contract: run,
      directory: workspace,
    })

    expect(result.state?.status).toBe("waiting_approval")
    const recorded = (firstEventByType(result.events, "mutation_recorded")!.payload as { changedPaths: string[] })
      .changedPaths
    expect([...recorded].sort()).toEqual(["a.txt", "\uFEFFa.txt"].sort())
    expect(new Set(recorded).size).toBe(2)
    const snapshot = recordedSnapshot(result.events)!
    const draft = (firstEventByType(result.events, "draft_created")!.payload as { content: string }).content
    expect(rebuild(repo, snapshot.baseCommit, draft)).toBe(snapshot.tree)
  })
})

describe("worker_run pins across failures", () => {
  function workerWithOneFile() {
    return {
      async runWorker(_invocation: unknown, cwd: string) {
        writeFileSync(path.join(cwd, "src", "sub.ts"), "export const sub = (a: number, b: number) => a - b\n")
        return workerResult
      },
      runVerification: async (check: CheckDefinition) => passed(check),
    }
  }

  test("a failure after pinning, before the draft is saved, releases the pins", async () => {
    const repo = newRepo()
    const run = contract(repo)
    const createDraft = spyOn(RunLifecycle, "createDraft").mockRejectedValueOnce(new Error("draft store unavailable"))
    let pinsBeforeDraft = ""
    const pin = WorkerRunEffects.current.pinSnapshot
    WorkerRunEffects.set({
      ...workerWithOneFile(),
      async pinSnapshot(checkoutPath, snapshot) {
        await pin(checkoutPath, snapshot)
        pinsBeforeDraft = pins(repo, run.runId)
      },
    })
    try {
      const result = await runWorkflowAndCaptureEvents({
        workflowClass: "worker_run",
        contract: run,
        directory: workspace,
      })
      expect(pinsBeforeDraft).toContain("/reviewed ")
      expect(result.state?.status).toBe("failed")
      expect(
        (firstEventByType(result.events, "run_failed")!.payload as { error: { message: string } }).error.message,
      ).toContain("draft store unavailable")
      expect(firstEventByType(result.events, "draft_created")).toBeUndefined()
      expect(firstEventByType(result.events, "approval_requested")).toBeUndefined()
      expect(pins(repo, run.runId)).toBe("")
    } finally {
      createDraft.mockRestore()
    }
  })

  test("a failure requesting approval after the draft releases the pins", async () => {
    const repo = newRepo()
    const run = contract(repo)
    WorkerRunEffects.set(workerWithOneFile())
    const create = spyOn(ApprovalTransitions, "create").mockRejectedValueOnce(new Error("approval store unavailable"))
    try {
      const result = await runWorkflowAndCaptureEvents({
        workflowClass: "worker_run",
        contract: run,
        directory: workspace,
      })
      expect(firstEventByType(result.events, "approval_requested")).toBeUndefined()
      expect(pins(repo, run.runId)).toBe("")
    } finally {
      create.mockRestore()
    }
  })

  test("an approval request recorded before a later failure keeps the request and both pins", async () => {
    const repo = newRepo()
    const run = contract(repo)
    WorkerRunEffects.set(workerWithOneFile())
    // The real approval request is written; the operation right after it fails.
    const completeStep = RunLifecycle.completeStep.bind(RunLifecycle)
    const spy = spyOn(RunLifecycle, "completeStep").mockImplementation(async (runId, stepId, outputs) => {
      if (outputs?.some((output) => output.startsWith("apr_"))) throw new Error("step store unavailable")
      return completeStep(runId, stepId, outputs)
    })
    try {
      const result = await runWorkflowAndCaptureEvents({
        workflowClass: "worker_run",
        contract: run,
        directory: workspace,
      })
      const requested = firstEventByType(result.events, "approval_requested")
      expect(requested).toBeDefined()
      expect(result.result.success).toBeFalse()
      const snapshot = recordedSnapshot(result.events)!
      expect(pins(repo, run.runId).split("\n").sort()).toEqual(
        [
          `refs/dax/runs/${run.runId}/base ${snapshot.baseCommit} commit`,
          `refs/dax/runs/${run.runId}/reviewed ${snapshot.tree} tree`,
        ].sort(),
      )
    } finally {
      spy.mockRestore()
    }
  })

  test("pins stay when the run's events cannot be read to rule out an approval request", async () => {
    const repo = newRepo()
    const run = contract(repo)
    let armed = false
    const createDraft = spyOn(RunLifecycle, "createDraft").mockImplementationOnce(async () => {
      armed = true
      throw new Error("draft store unavailable")
    })
    const readRunEvents = RunEventStore.readRunEvents
    const read = spyOn(RunEventStore, "readRunEvents").mockImplementation(async (...args) => {
      if (armed) {
        armed = false
        throw new Error("event log unreadable")
      }
      return readRunEvents(...args)
    })
    WorkerRunEffects.set(workerWithOneFile())
    try {
      const result = await runWorkflowAndCaptureEvents({
        workflowClass: "worker_run",
        contract: run,
        directory: workspace,
      })
      expect(result.state?.status).toBe("failed")
      expect(firstEventByType(result.events, "approval_requested")).toBeUndefined()
      expect(pins(repo, run.runId)).toContain("/reviewed ")
      expect(pins(repo, run.runId)).toContain("/base ")
    } finally {
      createDraft.mockRestore()
      read.mockRestore()
    }
  })

  test("pins stay when the run's journal is missing at release time", async () => {
    const repo = newRepo()
    const run = contract(repo)
    // Find this run's real journal file under the test home.
    const journalFile = () => {
      const found = Array.from(
        new Bun.Glob(`**/run_events/*/${run.runId}/events.json*`).scanSync({
          cwd: testHome,
          absolute: true,
          dot: true,
        }),
      )
      return found.find((file) => !file.endsWith(".tmp")) ?? null
    }
    let moved: { from: string; to: string } | null = null
    const createDraft = spyOn(RunLifecycle, "createDraft").mockImplementationOnce(async () => {
      // The journal disappears, then the draft save fails.
      const from = journalFile()!
      moved = { from, to: `${from}.hidden` }
      renameSync(moved.from, moved.to)
      throw new Error("draft store unavailable")
    })
    const realRead = RunEventStore.readRunEvents
    const readsWhileMissing: number[] = []
    const read = spyOn(RunEventStore, "readRunEvents").mockImplementation(async (...args) => {
      const events = await realRead(...args)
      if (moved && args[0] === run.runId) {
        // This is the real read of the missing journal: no mock of its result.
        readsWhileMissing.push(events.length)
        renameSync(moved.to, moved.from)
        moved = null
      }
      return events
    })
    WorkerRunEffects.set(workerWithOneFile())
    try {
      const result = await runWorkflowAndCaptureEvents({
        workflowClass: "worker_run",
        contract: run,
        directory: workspace,
      })
      // The real journal read an absent file as an empty log.
      expect(readsWhileMissing).toEqual([0])
      expect(result.state?.status).toBe("failed")
      expect(firstEventByType(result.events, "approval_requested")).toBeUndefined()
      expect(pins(repo, run.runId)).toContain("/reviewed ")
      expect(pins(repo, run.runId)).toContain("/base ")
    } finally {
      createDraft.mockRestore()
      read.mockRestore()
    }
  })

  test("pins of a pending run and of an approved, unbranched run stay in place", async () => {
    const repo = newRepo()
    const run = contract(repo)
    WorkerRunEffects.set(workerWithOneFile())
    const result = await runWorkflowAndCaptureEvents({
      workflowClass: "worker_run",
      contract: run,
      directory: workspace,
    })
    expect(result.state?.status).toBe("waiting_approval")
    const pending = pins(repo, run.runId)
    expect(pending).toContain("/reviewed ")

    const approvalId = (firstEventByType(result.events, "approval_requested")!.payload as { approvalId: string })
      .approvalId
    await Instance.provide({
      directory: workspace,
      fn: async () => {
        await ApprovalTransitions.approve(run.runId, approvalId, "tester")
        const workflow = createWorkflow("worker_run", { runId: run.runId, contract: run }) as WorkerRunWorkflow
        await workflow.resumeAfterApproval(approvalId, "approved")
      },
    })
    expect(pins(repo, run.runId)).toBe(pending)
  })
})
