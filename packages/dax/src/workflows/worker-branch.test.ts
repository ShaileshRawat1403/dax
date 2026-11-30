// Load the registry first: entering through worker-run alone hits an existing
// circular import (registry -> worker-run).
import "./registry"
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import os from "os"
import path from "path"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { WorkerRunEffects, type WorkerRunWorkflow } from "./worker-run"
import { createWorkflow } from "./registry"
import { cleanupHarnessRuns, firstEventByType, runWorkflowAndCaptureEvents } from "./workflow-event-harness"
import { ExecutionContract } from "@/execution/execution-contract"
import type { RuntimePolicy } from "@/execution/execution-contract"
import type { CheckDefinition, CheckResult } from "@/sdlc/check-types"
import { Instance } from "@/project/instance"
import { ApprovalTransitions } from "@/approval/approval-transitions"
import { writeContractIfNotStarted } from "@/execution/contract-guardian"
import { appendEventOnly, createEventAuthorityRun, transitionEventAuthority } from "@/state/events/event-transitions"
import {
  branchResultLines,
  createWorkerBranch,
  defaultBranchName,
  listWorkerBranches,
  WorkerBranchRefusal,
} from "@/worker/worker-branch"

/**
 * `dax worker branch` against real repositories and real worker_run records:
 * the real workflow, capture, pinning, approval and resume; only the worker
 * process and the verification command are scripted.
 */

const testHome = mkdtempSync(path.join(os.tmpdir(), "dax-worker-branch-"))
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

const inProject = <T>(fn: () => Promise<T>) => Instance.provide({ directory: workspace, fn })

function gitRaw(cwd: string, args: string[]): Buffer {
  const result = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args])
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return Buffer.from(result.stdout)
}
const git = (cwd: string, ...args: string[]) => gitRaw(cwd, args).toString().trim()

const NEW_BINARY = Buffer.concat([randomBytes(2048), Buffer.from([0, 0, 255])])

function newRepo(): string {
  const repo = path.join(mkdtempSync(path.join(testHome, "repo-")), "repo")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "user@example.com")
  git(repo, "config", "user.name", "Repo User")
  writeFileSync(path.join(repo, "src", "math.ts"), "export const add = (a: number, b: number) => a + b\n")
  writeFileSync(path.join(repo, "README.md"), "hello\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  return repo
}

/** The user's main checkout has work in progress: staged, unstaged and untracked. */
function userWorkInProgress(repo: string) {
  writeFileSync(path.join(repo, "README.md"), "hello, staged\n")
  git(repo, "add", "README.md")
  writeFileSync(path.join(repo, "src", "math.ts"), "export const add = (a: number, b: number) => a + b // unstaged\n")
  writeFileSync(path.join(repo, "notes.txt"), "untracked\n")
}

/** Everything that would show a change to the user's checkout. */
function checkoutState(repo: string) {
  return {
    head: git(repo, "symbolic-ref", "-q", "HEAD"),
    headCommit: git(repo, "rev-parse", "HEAD"),
    index: createHash("sha256")
      .update(readFileSync(path.join(repo, ".git", "index")))
      .digest("hex"),
    status: git(repo, "status", "--porcelain=v1"),
    staged: git(repo, "diff", "--cached"),
    unstaged: git(repo, "diff"),
    math: readFileSync(path.join(repo, "src", "math.ts"), "utf8"),
  }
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

function contract(repoPath: string) {
  const runId = `ses_branch${randomUUID().replace(/-/g, "").slice(0, 16)}`
  return ExecutionContract.parse({
    schemaVersion: "v1",
    contractId: `ctr_${runId}`,
    runId,
    workflowClass: "worker_run",
    intent: "Add a sub() helper and an asset",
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
    runtimePolicy: policy(),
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

type Snapshot = { baseCommit: string; tree: string }

/** A real worker run that reached approval, optionally approved or denied. */
async function workerRun(decision: "approve" | "deny" | "pending" = "approve") {
  const repo = newRepo()
  const run = contract(repo)
  await inProject(() => writeContractIfNotStarted(run.runId, run))
  WorkerRunEffects.set({
    async runWorker(_invocation, cwd) {
      writeFileSync(
        path.join(cwd, "src", "math.ts"),
        "export const add = (a: number, b: number) => a + b\nexport const sub = (a: number, b: number) => a - b\n",
      )
      writeFileSync(path.join(cwd, "src", "asset.bin"), NEW_BINARY)
      return { exitCode: 0, stdout: "ok", stderr: "", sandboxProvider: "bwrap" as const, reapedDescendants: false }
    },
    runVerification: async (check) => passed(check),
  })
  const result = await runWorkflowAndCaptureEvents({ workflowClass: "worker_run", contract: run, directory: workspace })
  expect(result.state?.status).toBe("waiting_approval")
  const snapshot = (firstEventByType(result.events, "mutation_recorded")!.payload as { snapshot: Snapshot }).snapshot
  const approvalId = (firstEventByType(result.events, "approval_requested")!.payload as { approvalId: string })
    .approvalId
  if (decision !== "pending") {
    await inProject(async () => {
      if (decision === "approve") await ApprovalTransitions.approve(run.runId, approvalId, "tester")
      else await ApprovalTransitions.deny(run.runId, approvalId, "tester")
      const workflow = createWorkflow("worker_run", { runId: run.runId, contract: run }) as WorkerRunWorkflow
      await workflow.resumeAfterApproval(approvalId, decision === "approve" ? "approved" : "denied")
    })
  }
  return { repo, run, snapshot, approvalId }
}

async function branch(runId: string, name?: string) {
  return inProject(() => createWorkerBranch({ runId, name }))
}

async function refusal(promise: Promise<unknown>): Promise<WorkerBranchRefusal> {
  return promise.then(
    () => {
      throw new Error("expected a refusal")
    },
    (error: unknown) => {
      if (!(error instanceof WorkerBranchRefusal)) throw error
      return error
    },
  )
}

const pins = (repo: string, runId: string) =>
  git(repo, "for-each-ref", "--format=%(refname)", `refs/dax/runs/${runId}/`)

describe("dax worker branch --list", () => {
  test("finds custom and renamed branches without touching refs, checkout, or pins", async () => {
    const { repo, run, snapshot } = await workerRun()
    const list = () => inProject(() => listWorkerBranches(run.runId))
    const originalPins = pins(repo, run.runId)
    expect((await list()).branches).toEqual([])
    expect(pins(repo, run.runId)).toBe(originalPins)

    const { commit } = await branch(run.runId, "review/custom")
    git(repo, "branch", "-m", "review/custom", "review/renamed")
    git(repo, "branch", "review/café", commit)
    git(repo, "symbolic-ref", "refs/heads/review/link", "refs/heads/review/renamed")
    git(repo, "update-ref", "refs/remotes/origin/review", commit)
    git(repo, "tag", "dax-review", commit)
    userWorkInProgress(repo)
    const checkout = checkoutState(repo)
    const refs = git(repo, "for-each-ref")

    // Exercise the public command from a separate CLI process, with JSON output.
    const entry = path.resolve(import.meta.dir, "../index.ts")
    const child = Bun.spawn([process.execPath, entry, "worker", "branch", run.runId, "--list", "--json"], {
      cwd: workspace,
      env: { ...process.env, DAX_DISABLE_RUN_NOTICE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(stderr || stdout)
    expect(JSON.parse(stdout)).toEqual({
      runId: run.runId,
      repoPath: repo,
      ...snapshot,
      branches: [
        { branch: "review/café", commit },
        { branch: "review/renamed", commit },
      ],
    })
    expect(git(repo, "for-each-ref")).toBe(refs)
    expect(checkoutState(repo)).toEqual(checkout)
    expect(pins(repo, run.runId)).toBe("")
  }, 30_000)

  test("checks the original tree, only parent, and both trailers at the current local tip", async () => {
    const { repo, run, snapshot, approvalId } = await workerRun()
    const message = `Change\n\nDAX-Run: ${run.runId}\nDAX-Approval: ${approvalId}`
    const { branch: reviewed, commit } = await branch(run.runId)
    const wrongApproval = git(repo, "commit-tree", snapshot.tree, "-p", snapshot.baseCommit, "-m", message + "-other")
    const missingTrailers = git(repo, "commit-tree", snapshot.tree, "-p", snapshot.baseCommit, "-m", "Manual commit")
    const wrongParent = git(repo, "commit-tree", snapshot.tree, "-p", commit, "-m", message)
    const baseTree = git(repo, "rev-parse", `${snapshot.baseCommit}^{tree}`)
    const wrongTree = git(repo, "commit-tree", baseTree, "-p", snapshot.baseCommit, "-m", message)
    git(repo, "branch", "wrong-approval", wrongApproval)
    git(repo, "branch", "manual", missingTrailers)
    git(repo, "branch", "wrong-tree", wrongTree)
    git(repo, "update-ref", `refs/heads/${reviewed}`, wrongParent, commit)
    git(repo, "replace", missingTrailers, commit)

    expect((await inProject(() => listWorkerBranches(run.runId))).branches).toEqual([])
  })

  test("refuses runs without an approved patch and preserves their pins", async () => {
    const { repo, run } = await workerRun("pending")
    const originalPins = pins(repo, run.runId)
    expect((await refusal(inProject(() => listWorkerBranches(run.runId)))).code).toBe("not_approved")
    expect(pins(repo, run.runId)).toBe(originalPins)
  })
})

describe("dax worker branch", () => {
  test("creates a branch holding exactly the pinned base and reviewed tree, and leaves the checkout alone", async () => {
    const { repo, run, snapshot, approvalId } = await workerRun()
    // After the run the user keeps working: new commit, staged, unstaged, untracked.
    writeFileSync(path.join(repo, "later.txt"), "user commit after the run\n")
    git(repo, "add", "later.txt")
    git(repo, "commit", "-q", "-m", "later")
    userWorkInProgress(repo)
    const before = checkoutState(repo)

    const result = await branch(run.runId)

    expect(result.status).toBe("created")
    expect(result.branch).toBe(defaultBranchName(run.runId, run.intent))
    expect(result.branch).toMatch(/^dax\/[a-z0-9]{8}-add-a-sub-helper-and-an-asset$/)
    expect(git(repo, "rev-parse", `${result.branch}^{tree}`)).toBe(snapshot.tree)
    expect(git(repo, "rev-list", "--parents", "-n", "1", result.branch).split(" ").slice(1)).toEqual([
      snapshot.baseCommit,
    ])
    expect(gitRaw(repo, ["cat-file", "blob", `${result.branch}:src/asset.bin`]).equals(NEW_BINARY)).toBeTrue()
    expect(git(repo, "diff", "--name-only", snapshot.baseCommit, result.branch).split("\n").sort()).toEqual([
      "src/asset.bin",
      "src/math.ts",
    ])

    const message = git(repo, "log", "-1", "--format=%B", result.branch)
    expect(message).toContain("dax: Add a sub() helper and an asset")
    expect(message).toContain(`DAX-Run: ${run.runId}`)
    expect(message).toContain(`DAX-Approval: ${approvalId}`)
    expect(git(repo, "log", "-1", "--format=%an <%ae>", result.branch)).toBe("Repo User <user@example.com>")

    expect(checkoutState(repo)).toEqual(before)
    // The branch now keeps the objects; the run's pins are released.
    expect(pins(repo, run.runId)).toBe("")
  })

  test("running it again is safe: the same branch and commit are reported, nothing new is made", async () => {
    const { repo, run } = await workerRun()
    const first = await branch(run.runId)
    const before = checkoutState(repo)
    const refsBefore = git(repo, "for-each-ref")

    const second = await branch(run.runId)
    const third = await branch(run.runId)

    expect(second).toMatchObject({ status: "already_created", branch: first.branch, commit: first.commit })
    expect(third).toMatchObject({ status: "already_created", commit: first.commit })
    expect(git(repo, "for-each-ref")).toBe(refsBefore)
    expect(checkoutState(repo)).toEqual(before)
  })

  test("refuses a branch name that already holds something else, and leaves it untouched", async () => {
    const { repo, run, snapshot } = await workerRun()
    const name = defaultBranchName(run.runId, run.intent)
    git(repo, "branch", name, snapshot.baseCommit)
    const before = checkoutState(repo)

    const refused = await refusal(branch(run.runId))

    expect(refused.code).toBe("branch_conflict")
    expect(git(repo, "rev-parse", name)).toBe(snapshot.baseCommit)
    expect(pins(repo, run.runId)).not.toBe("")
    expect(checkoutState(repo)).toEqual(before)
    // Another name works.
    const result = await branch(run.runId, "review/sub-helper")
    expect(git(repo, "rev-parse", `${result.branch}^{tree}`)).toBe(snapshot.tree)
  })

  test("refuses when a pin holds something other than the run's record", async () => {
    const { repo, run, snapshot } = await workerRun()
    const other = git(repo, "rev-parse", `${snapshot.baseCommit}^{tree}`)
    git(repo, "update-ref", `refs/dax/runs/${run.runId}/reviewed`, other)

    const refused = await refusal(branch(run.runId))

    expect(refused.code).toBe("pin_conflict")
    expect(git(repo, "for-each-ref", "refs/heads/dax/")).toBe("")
    expect(git(repo, "rev-parse", `refs/dax/runs/${run.runId}/reviewed`)).toBe(other)
  })

  test("refuses a run whose change is pending or was denied", async () => {
    const pending = await workerRun("pending")
    expect((await refusal(branch(pending.run.runId))).code).toBe("not_approved")
    const denied = await workerRun("deny")
    const refused = await refusal(branch(denied.run.runId))
    expect(refused.code).toBe("not_approved")
    expect(refused.message).toContain("rejected")
    expect(git(denied.repo, "for-each-ref", "refs/heads/dax/")).toBe("")
  })

  test("refuses an older run recorded without a pinned snapshot", async () => {
    const repo = newRepo()
    const run = contract(repo)
    await inProject(async () => {
      await writeContractIfNotStarted(run.runId, run)
      await createEventAuthorityRun(run.runId, run.contractId)
      await transitionEventAuthority(run.runId, "queued", "execution_queued", {})
      await transitionEventAuthority(run.runId, "running", "workflow_started", {})
      // What runs recorded before pinning looked like: paths and a receipt, no base or tree.
      await appendEventOnly(run.runId, "mutation_recorded", { receiptIds: ["legacy"], changedPaths: ["src/math.ts"] })
      const approval = await ApprovalTransitions.create({
        runId: run.runId,
        type: "patch_apply",
        risk: "medium",
        title: "legacy",
        reason: "legacy",
        source: "workflow",
      })
      await ApprovalTransitions.approve(run.runId, approval.approvalId, "tester")
    })

    const refused = await refusal(branch(run.runId))

    expect(refused.code).toBe("no_snapshot")
    expect(refused.message).toContain("dax session show")
    expect(git(repo, "for-each-ref", "refs/heads/dax/")).toBe("")
  })

  test("refuses when the reviewed tree is no longer in the repository", async () => {
    const { repo, run } = await workerRun()
    git(repo, "update-ref", "-d", `refs/dax/runs/${run.runId}/reviewed`)
    git(repo, "update-ref", "-d", `refs/dax/runs/${run.runId}/base`)
    git(repo, "reflog", "expire", "--expire=now", "--all")
    git(repo, "gc", "-q", "--prune=now")

    const refused = await refusal(branch(run.runId))

    expect(refused.code).toBe("snapshot_unavailable")
    expect(git(repo, "for-each-ref", "refs/heads/dax/")).toBe("")
  })

  test("refuses a name that is checked out (even unborn) or not a valid branch name", async () => {
    const { repo, run } = await workerRun()
    expect((await refusal(branch(run.runId, "bad..name"))).code).toBe("invalid_branch_name")
    expect((await refusal(branch(run.runId, "-x"))).code).toBe("invalid_branch_name")

    // Another worktree sits on an unborn branch with the target name.
    const other = path.join(path.dirname(repo), "other")
    git(repo, "worktree", "add", "-q", "--detach", other, "HEAD")
    git(other, "symbolic-ref", "HEAD", "refs/heads/review/unborn")
    const refused = await refusal(branch(run.runId, "review/unborn"))
    expect(refused.code).toBe("branch_checked_out")
    expect(git(other, "symbolic-ref", "HEAD")).toBe("refs/heads/review/unborn")
    expect(Bun.spawnSync(["git", "-C", other, "rev-parse", "--verify", "-q", "HEAD"]).exitCode).not.toBe(0)
  })

  test("refuses a run that is not in this project", async () => {
    expect((await refusal(branch("ses_doesnotexist0001"))).code).toBe("run_not_found")
  })

  // Literal refs: a symbolic branch name or pin is refused, and it and its referent are preserved.

  test("refuses a symbolic branch name that points at an existing branch, and keeps both", async () => {
    const { repo, run, snapshot } = await workerRun()
    git(repo, "branch", "keep", snapshot.baseCommit)
    git(repo, "symbolic-ref", "refs/heads/review/alias", "refs/heads/keep")

    const refused = await refusal(branch(run.runId, "review/alias"))

    expect(refused.code).toBe("branch_symbolic")
    expect(git(repo, "symbolic-ref", "refs/heads/review/alias")).toBe("refs/heads/keep")
    expect(git(repo, "rev-parse", "refs/heads/keep")).toBe(snapshot.baseCommit)
    expect(pins(repo, run.runId)).not.toBe("")
  })

  test("refuses a dangling symbolic branch name, keeps it, and does not create its referent", async () => {
    const { repo, run } = await workerRun()
    const name = defaultBranchName(run.runId, run.intent)
    git(repo, "symbolic-ref", `refs/heads/${name}`, "refs/heads/review/missing-target")

    const refused = await refusal(branch(run.runId))

    expect(refused.code).toBe("branch_symbolic")
    expect(git(repo, "symbolic-ref", `refs/heads/${name}`)).toBe("refs/heads/review/missing-target")
    expect(
      Bun.spawnSync(["git", "-C", repo, "show-ref", "--verify", "-q", "refs/heads/review/missing-target"]).exitCode,
    ).not.toBe(0)
    expect(pins(repo, run.runId)).not.toBe("")
  })

  test("refuses a symbolic pin, and keeps it and its referent", async () => {
    const { repo, run, snapshot } = await workerRun()
    git(repo, "branch", "keep", snapshot.baseCommit)
    git(repo, "update-ref", "-d", `refs/dax/runs/${run.runId}/base`)
    git(repo, "symbolic-ref", `refs/dax/runs/${run.runId}/base`, "refs/heads/keep")

    const refused = await refusal(branch(run.runId))

    expect(refused.code).toBe("pin_conflict")
    expect(refused.message).toContain("symbolic ref")
    expect(git(repo, "symbolic-ref", `refs/dax/runs/${run.runId}/base`)).toBe("refs/heads/keep")
    expect(git(repo, "rev-parse", "refs/heads/keep")).toBe(snapshot.baseCommit)
    expect(git(repo, "for-each-ref", "refs/heads/dax/")).toBe("")
  })

  // Hooks: the repository's reference-transaction hook is left in place and runs.

  function installHook(repo: string, body: string) {
    const hook = path.join(repo, ".git", "hooks", "reference-transaction")
    writeFileSync(hook, `#!/bin/sh\n${body}\n`)
    chmodSync(hook, 0o755)
    return hook
  }

  test("a reference-transaction hook that rejects the branch: refused with accurate wording, nothing changed", async () => {
    const { repo, run } = await workerRun()
    const hook = installHook(
      repo,
      '[ "$1" = prepared ] || exit 0\nwhile read old new ref; do case "$ref" in refs/heads/*) echo "policy: no new branches" >&2; exit 1;; esac; done\nexit 0',
    )
    const hookBody = readFileSync(hook, "utf8")
    const before = checkoutState(repo)

    const refused = await refusal(branch(run.runId))

    expect(refused.code).toBe("ref_update_refused")
    expect(refused.message).toContain("reference-transaction hook")
    expect(refused.message).toContain("policy: no new branches")
    expect(readFileSync(hook, "utf8")).toBe(hookBody)
    expect(git(repo, "for-each-ref", "refs/heads/dax/")).toBe("")
    expect(pins(repo, run.runId)).not.toBe("")
    expect(checkoutState(repo)).toEqual(before)
  })

  test("a reference-transaction hook that allows the branch still runs", async () => {
    const { repo, run } = await workerRun()
    const log = path.join(path.dirname(repo), "hook.log")
    installHook(repo, `[ "$1" = committed ] || exit 0\ncat >> "${log}"`)

    const result = await branch(run.runId)

    expect(result.status).toBe("created")
    expect(existsSync(log)).toBeTrue()
    expect(readFileSync(log, "utf8")).toContain(`refs/heads/${result.branch}`)
  })

  // Printed commands are safe to paste.

  test("printed commands use only commit ids, even for a branch name with shell metacharacters", async () => {
    const { repo, run, snapshot } = await workerRun()
    const name =
      process.platform === "win32"
        ? "review/a;b$(id)'q&s`w`!x"
        : "review/a;b$(id)'q\"r&s|t>u<v`w`!x"
    expect(Bun.spawnSync(["git", "check-ref-format", "--branch", name]).exitCode).toBe(0)

    const result = await branch(run.runId, name)
    expect(result.branch).toBe(name)
    expect(git(repo, "rev-parse", `refs/heads/${name}^{tree}`)).toBe(snapshot.tree)

    const lines = branchResultLines(result)
    const commands = lines.filter((line) => line.includes("git "))
    expect(commands).toEqual([
      `Review it with: git diff ${result.baseCommit} ${result.commit}`,
      `Merge it with:  git merge ${result.commit}`,
    ])
    for (const command of commands)
      expect(command.split(": ")[1].trim()).toMatch(/^git (diff|merge)( [0-9a-f]{40,64})+$/)
    // The name still appears, as ordinary text only.
    expect(lines[0]).toContain(name)
    expect(commands.some((command) => command.includes(name))).toBeFalse()
  })
})
