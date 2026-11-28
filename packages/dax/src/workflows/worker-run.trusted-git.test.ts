// Load the registry first: entering through worker-run alone hits an existing
// circular import (registry -> worker-run).
import "./registry"
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"
import os from "os"
import path from "path"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { randomUUID } from "node:crypto"
import { WorkerRunEffects } from "./worker-run"
import { cleanupHarnessRuns, firstEventByType, runWorkflowAndCaptureEvents } from "./workflow-event-harness"
import { ExecutionContract } from "@/execution/execution-contract"
import type { RuntimePolicy } from "@/execution/execution-contract"
import type { CheckDefinition, CheckResult } from "@/sdlc/check-types"
import { checkoutGit, forgetCheckoutGit } from "@/worker/checkout-git"

/**
 * Host-side git in a worker run uses only the checkout's recorded git dir and
 * work tree. These run the real worker_run workflow with the real
 * createCheckout and computeDiff against real repositories; only the worker
 * process and the verification command are scripted.
 */

const testHome = mkdtempSync(path.join(os.tmpdir(), "dax-trusted-git-"))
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

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args])
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString()
}

function newRepo(name: string): string {
  const repo = path.join(mkdtempSync(path.join(testHome, `${name}-`)), name)
  mkdirSync(path.join(repo, "src"), { recursive: true })
  git(repo, "init", "-q")
  writeFileSync(path.join(repo, "src", "math.ts"), "export const add = (a: number, b: number) => a + b\n")
  writeFileSync(path.join(repo, "README.md"), "hello\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  return repo
}

/** Everything that would show a change to a repository's main index. */
function indexState(repo: string) {
  const index = path.join(repo, ".git", "index")
  return {
    indexSha: createHash("sha256").update(readFileSync(index)).digest("hex"),
    staged: git(repo, "diff", "--cached"),
    status: git(repo, "status", "--porcelain"),
  }
}

/** The user's main checkout has work in progress: a staged edit and an untracked file. */
function withUserWorkInProgress(repo: string) {
  writeFileSync(path.join(repo, "README.md"), "hello, staged by the user\n")
  git(repo, "add", "README.md")
  writeFileSync(path.join(repo, "notes.txt"), "untracked user notes\n")
}

function makeContract(repoPath: string, runtimePolicy: RuntimePolicy, overrides: Partial<ExecutionContract> = {}) {
  const runId = `run_trusted_git_${randomUUID().replace(/-/g, "").slice(0, 12)}`
  return ExecutionContract.parse({
    schemaVersion: "v1",
    contractId: `ctr_${runId}`,
    runId,
    workflowClass: "worker_run",
    intent: "add a sub helper",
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
    runtimePolicy,
    ...overrides,
  })
}

function policy(): RuntimePolicy {
  return {
    scope: { targetFiles: ["src/**"], targetSubsystems: [], avoidAreas: [] },
    budgets: { maxFilesTouched: 8, maxMutatingCommands: 6, maxApprovalRequests: 4, maxRepeatedFailures: 3 },
    postconditions: { verificationRequired: true, validationPlan: [], validationCommands: ["bun test"] },
    sensitivity: { sensitivePatterns: [], forbiddenPatterns: [] },
    provenance: {
      writeScope: "operator-confirmed",
      forbiddenPaths: "operator-authored",
      verification: "operator-authored",
    },
  }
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

/** What a scripted worker leaves in the checkout: one new file and one edit. */
function workerEdits(checkout: string) {
  writeFileSync(path.join(checkout, "src", "sub.ts"), "export const sub = (a: number, b: number) => a - b\n")
  writeFileSync(
    path.join(checkout, "src", "math.ts"),
    "export const add = (a: number, b: number) => a + b\nexport const twice = (a: number) => a * 2\n",
  )
}

const workerResult = {
  exitCode: 0,
  stdout: "ok",
  stderr: "",
  sandboxProvider: "bwrap" as const,
  reapedDescendants: false,
}

function mutationPaths(events: Awaited<ReturnType<typeof runWorkflowAndCaptureEvents>>["events"]) {
  const mutation = firstEventByType(events, "mutation_recorded")
  return mutation ? [...(mutation.payload as { changedPaths: string[] }).changedPaths].sort() : undefined
}

describe("worker_run host-side git uses the recorded checkout git dir and work tree", () => {
  test("captures new and edited files and leaves the user's staged changes alone", async () => {
    const repo = newRepo("repo")
    withUserWorkInProgress(repo)
    const before = indexState(repo)

    WorkerRunEffects.set({
      async runWorker(_invocation, cwd) {
        // The record exists before the worker is launched.
        expect(checkoutGit(cwd)?.gitDir).toContain(path.join(".git", "worktrees"))
        workerEdits(cwd)
        return workerResult
      },
      runVerification: async (check) => passed(check),
    })
    const run = await runWorkflowAndCaptureEvents({
      workflowClass: "worker_run",
      contract: makeContract(repo, policy()),
      directory: workspace,
    })

    expect(run.state?.status).toBe("waiting_approval")
    expect(mutationPaths(run.events)).toEqual(["src/math.ts", "src/sub.ts"])
    expect(indexState(repo)).toEqual(before)
  })

  test("a worker that rewrites the checkout's .git file cannot redirect DAX's staging", async () => {
    const repo = newRepo("repo")
    const victim = newRepo("victim")
    withUserWorkInProgress(repo)
    const repoBefore = indexState(repo)
    const victimBefore = indexState(victim)

    WorkerRunEffects.set({
      async runWorker(_invocation, cwd) {
        workerEdits(cwd)
        // Point the checkout at another repository's git dir.
        writeFileSync(path.join(cwd, ".git"), `gitdir: ${path.join(victim, ".git")}\n`)
        return workerResult
      },
      runVerification: async (check) => passed(check),
    })
    const run = await runWorkflowAndCaptureEvents({
      workflowClass: "worker_run",
      contract: makeContract(repo, policy()),
      directory: workspace,
    })

    expect(run.state?.status).toBe("waiting_approval")
    // The rewritten .git file is in the work tree but git never stages a path named .git.
    expect(mutationPaths(run.events)).toEqual(["src/math.ts", "src/sub.ts"])
    expect(indexState(victim)).toEqual(victimBefore)
    expect(indexState(repo)).toEqual(repoBefore)
  })

  test("the capture after verification uses the same record", async () => {
    const repo = newRepo("repo")
    const victim = newRepo("victim")
    const victimBefore = indexState(victim)
    const order: string[] = []
    const base = WorkerRunEffects.current

    WorkerRunEffects.set({
      async runConversation(_invocation, cwd) {
        order.push("worker")
        workerEdits(cwd)
        return {
          ...workerResult,
          stdout: JSON.stringify({
            conversation_id: "c",
            status: "SUCCESS",
            response: "done",
            duration_seconds: 1,
            num_turns: 1,
            usage: { input_tokens: 1, output_tokens: 1, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 2 },
          }),
        }
      },
      async computeDiff(checkoutPath) {
        order.push("diff")
        return base.computeDiff(checkoutPath)
      },
      async runVerification(check) {
        order.push("verify")
        // Something running in the checkout during verification rewrites .git.
        writeFileSync(path.join(check.cwd, ".git"), `gitdir: ${path.join(victim, ".git")}\n`)
        return passed(check)
      },
    })
    const run = await runWorkflowAndCaptureEvents({
      workflowClass: "worker_run",
      contract: makeContract(
        repo,
        { ...policy(), workerConversation: {} },
        { providerHint: "worker:antigravity", modelHint: "selected-model" },
      ),
      directory: workspace,
    })

    expect(order).toEqual(["worker", "diff", "verify", "diff"])
    expect(run.state?.status).toBe("waiting_approval")
    expect(indexState(victim)).toEqual(victimBefore)
  })

  test("fails before running git when the checkout's record is unavailable", async () => {
    const repo = newRepo("repo")
    const victim = newRepo("victim")
    withUserWorkInProgress(repo)
    const repoBefore = indexState(repo)
    const victimBefore = indexState(victim)
    const base = WorkerRunEffects.current
    let worktreeGitDir = ""
    const worktreeIndex: string[] = []
    const gitCalls: string[][] = []
    const hashIndex = () =>
      createHash("sha256")
        .update(readFileSync(path.join(worktreeGitDir, "index")))
        .digest("hex")

    WorkerRunEffects.set({
      async createCheckout(repoPath, runId) {
        const checkout = await base.createCheckout(repoPath, runId)
        worktreeGitDir = checkoutGit(checkout.path)!.gitDir
        // The record goes missing before capture.
        forgetCheckoutGit(checkout.path)
        return checkout
      },
      async runWorker(_invocation, cwd) {
        workerEdits(cwd)
        writeFileSync(path.join(cwd, ".git"), `gitdir: ${path.join(victim, ".git")}\n`)
        return workerResult
      },
      async computeDiff(checkoutPath) {
        const spawn = spyOn(Bun, "spawn").mockImplementation(((argv: unknown) => {
          const cmd = Array.isArray(argv) ? (argv as string[]) : (argv as { cmd: string[] }).cmd
          if (cmd[0] === "git") gitCalls.push(cmd)
          throw new Error("git must not start")
        }) as unknown as typeof Bun.spawn)
        worktreeIndex.push(hashIndex())
        try {
          return await base.computeDiff(checkoutPath)
        } finally {
          spawn.mockRestore()
          worktreeIndex.push(hashIndex())
        }
      },
      runVerification: async (check) => passed(check),
    })
    const run = await runWorkflowAndCaptureEvents({
      workflowClass: "worker_run",
      contract: makeContract(repo, policy()),
      directory: workspace,
    })

    expect(run.state?.status).toBe("failed")
    const failed = firstEventByType(run.events, "run_failed")
    expect((failed!.payload as { error: { message: string } }).error.message).toContain("No trusted git record")
    expect(gitCalls).toEqual([])
    expect(firstEventByType(run.events, "mutation_recorded")).toBeUndefined()
    expect(firstEventByType(run.events, "approval_requested")).toBeUndefined()
    // Nothing was staged anywhere: not in the worktree's own index, the user's, or the victim's.
    expect(worktreeIndex).toHaveLength(2)
    expect(worktreeIndex[1]).toBe(worktreeIndex[0])
    const repoAfter = indexState(repo)
    expect(repoAfter.indexSha).toBe(repoBefore.indexSha)
    expect(repoAfter.staged).toBe(repoBefore.staged)
    // Without a record DAX cannot tell why git refused to remove the tampered
    // checkout, so git's refusal stands and the checkout is left for the operator.
    const lines = (status: string) => status.split("\n").filter(Boolean).sort()
    expect(lines(repoAfter.status)).toEqual(lines(repoBefore.status + "?? .dax/\n"))
    expect(indexState(victim)).toEqual(victimBefore)
  })
})
