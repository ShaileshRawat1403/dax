import { RunFactory } from "@/execution/run-factory"
import { readRunEvents } from "@/state/events/run-event-store"
import { ApprovalSnapshotSchema, releaseSnapshotPins, snapshotRefs, type ApprovalSnapshot } from "./approval-snapshot"
import { hostGitEnv } from "./checkout-git"

/**
 * `dax worker branch`: turn an approved worker run into a local branch.
 *
 * The branch holds exactly one new commit whose tree is the reviewed tree and
 * whose only parent is the run's pinned base, so `git diff <base> <branch>` is
 * the reviewed change and nothing else. Only object and ref commands run:
 * commit-tree and a create-only update-ref of refs/heads/<name>. HEAD, the
 * index and the working tree of every checkout are never touched, and no hooks
 * run. Repeating the command is safe: a branch that already holds this exact
 * change is reported, not recreated. Anything else in the way is refused.
 */

export type WorkerBranchRefusalCode =
  | "run_not_found"
  | "not_worker_run"
  | "not_approved"
  | "no_snapshot"
  | "snapshot_unavailable"
  | "pin_conflict"
  | "invalid_branch_name"
  | "branch_conflict"
  | "branch_checked_out"
  | "git_failed"

export class WorkerBranchRefusal extends Error {
  constructor(
    readonly code: WorkerBranchRefusalCode,
    message: string,
  ) {
    super(message)
  }
}

export type WorkerBranchResult = {
  status: "created" | "already_created"
  branch: string
  commit: string
  baseCommit: string
  tree: string
  repoPath: string
  /** Set when the run's pins could not be released; the branch itself is fine. */
  pinWarning?: string
}

async function git(repoPath: string, args: string[], stdin?: string) {
  const proc = Bun.spawn(["git", "-C", repoPath, ...args], {
    env: hostGitEnv(),
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() }
}

async function gitOrRefuse(repoPath: string, args: string[], stdin?: string) {
  const result = await git(repoPath, args, stdin)
  if (result.exitCode !== 0) {
    throw new WorkerBranchRefusal("git_failed", `git ${args[0]} failed: ${result.stderr || "no output"}`)
  }
  return result.stdout
}

/** Lowercase ASCII words from the task, joined by hyphens; at most 40 characters. */
export function taskSlug(task: string): string {
  const slug = task
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "")
  return slug || "change"
}

/** `dax/<short run id>-<task slug>`; the short id is the run id's last 8 characters. */
export function defaultBranchName(runId: string, task: string): string {
  const short = runId
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(-8)
    .toLowerCase()
  return `dax/${short}-${taskSlug(task)}`
}

type RunEvent = Awaited<ReturnType<typeof readRunEvents>>[number]

/** The run's one pinned capture and its approval decision, from the run's own log. */
function reviewRecord(runId: string, events: RunEvent[]) {
  const snapshots = events
    .filter((event) => event.type === "mutation_recorded")
    .map((event) => ({ seq: event.seq, snapshot: (event.payload as { snapshot?: unknown }).snapshot }))
  if (snapshots.length === 0 || snapshots.every((entry) => entry.snapshot === undefined)) {
    throw new WorkerBranchRefusal(
      "no_snapshot",
      `Run ${runId} has no pinned base and tree (it was recorded before DAX pinned reviewed changes, or it never captured one). DAX cannot prove a branch would match what was reviewed. Its saved patch is in \`dax session show ${runId}\`.`,
    )
  }
  if (snapshots.length !== 1) {
    throw new WorkerBranchRefusal(
      "no_snapshot",
      `Run ${runId} recorded more than one capture; DAX will not choose between them.`,
    )
  }
  const parsed = ApprovalSnapshotSchema.safeParse(snapshots[0].snapshot)
  if (!parsed.success) {
    throw new WorkerBranchRefusal("no_snapshot", `Run ${runId} recorded a capture DAX cannot read.`)
  }

  const requested = events.filter(
    (event) =>
      event.type === "approval_requested" &&
      (event.payload as { approvalType?: string }).approvalType === "patch_apply" &&
      event.seq > snapshots[0].seq,
  )
  if (requested.length === 0) {
    throw new WorkerBranchRefusal("not_approved", `Run ${runId} never asked for approval of its change.`)
  }
  const approvalIds = new Set(requested.map((event) => (event.payload as { approvalId: string }).approvalId))
  const resolutions = events.filter(
    (event) =>
      event.type === "approval_resolved" && approvalIds.has((event.payload as { approvalId: string }).approvalId),
  )
  const approved = resolutions.find((event) => (event.payload as { decision: string }).decision === "approved")
  if (!approved) {
    const decision = (resolutions.at(-1)?.payload as { decision?: string } | undefined)?.decision
    throw new WorkerBranchRefusal(
      "not_approved",
      decision
        ? `Run ${runId}'s change was not approved (${decision}).`
        : `Run ${runId}'s change is still waiting for approval. Approve it first.`,
    )
  }
  return { snapshot: parsed.data, approvalId: (approved.payload as { approvalId: string }).approvalId }
}

/** The branch at `ref` holds this change exactly: its tree is the reviewed tree and its only parent the base. */
async function holdsChange(repoPath: string, commit: string, snapshot: ApprovalSnapshot): Promise<boolean> {
  const tree = await git(repoPath, ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`])
  const parents = await git(repoPath, ["rev-list", "--parents", "-n", "1", commit])
  if (tree.exitCode !== 0 || parents.exitCode !== 0) return false
  const [, ...parentIds] = parents.stdout.split(" ")
  return tree.stdout === snapshot.tree && parentIds.length === 1 && parentIds[0] === snapshot.baseCommit
}

async function branchTip(repoPath: string, branch: string): Promise<string | undefined> {
  const result = await git(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`])
  if (result.exitCode === 0) return result.stdout
  // A ref that exists but does not resolve to a commit is still in the way.
  const raw = await git(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
  if (raw.exitCode === 0) return "not-a-commit"
  return undefined
}

async function releasePins(repoPath: string, runId: string, snapshot: ApprovalSnapshot) {
  try {
    await releaseSnapshotPins(repoPath, runId, snapshot)
    return undefined
  } catch (error) {
    return `The branch is in place, but the run's pins could not be released: ${error instanceof Error ? error.message : String(error)}`
  }
}

export async function createWorkerBranch(input: { runId: string; name?: string }): Promise<WorkerBranchResult> {
  const { runId } = input
  const contract = await RunFactory.getContract(runId)
  if (!contract) throw new WorkerBranchRefusal("run_not_found", `No run ${runId} in this project.`)
  if (contract.workflowClass !== "worker_run" || !contract.repoPath) {
    throw new WorkerBranchRefusal("not_worker_run", `Run ${runId} is not a governed worker run.`)
  }
  const repoPath = contract.repoPath
  const events = await readRunEvents(runId)
  if (events.length === 0)
    throw new WorkerBranchRefusal("run_not_found", `Run ${runId} has no event log in this project.`)
  const { snapshot, approvalId } = reviewRecord(runId, events)

  const branch = input.name ?? defaultBranchName(runId, contract.intent)
  const valid = await git(repoPath, ["check-ref-format", "--branch", branch])
  if (branch.startsWith("-") || valid.exitCode !== 0 || valid.stdout !== branch) {
    throw new WorkerBranchRefusal("invalid_branch_name", `"${branch}" is not a valid branch name.`)
  }

  // Retry: a branch that already holds exactly this change is the result.
  const existing = await branchTip(repoPath, branch)
  if (existing !== undefined) {
    if (existing !== "not-a-commit" && (await holdsChange(repoPath, existing, snapshot))) {
      return {
        status: "already_created",
        branch,
        commit: existing,
        ...snapshot,
        repoPath,
        pinWarning: await releasePins(repoPath, runId, snapshot),
      }
    }
    throw new WorkerBranchRefusal(
      "branch_conflict",
      `Branch ${branch} already exists and does not hold this run's reviewed change. Choose another name with --name.`,
    )
  }

  // A branch that is checked out (even unborn) in any worktree would move that checkout's HEAD.
  const worktrees = await gitOrRefuse(repoPath, ["worktree", "list", "--porcelain"])
  if (worktrees.split("\n").includes(`branch refs/heads/${branch}`)) {
    throw new WorkerBranchRefusal(
      "branch_checked_out",
      `Branch ${branch} is checked out in a worktree; DAX will not move it.`,
    )
  }

  // The pins must not disagree with the run's record. Missing pins are acceptable
  // only while both objects are still present: object ids are content hashes.
  const refs = snapshotRefs(runId)
  for (const [ref, expected] of [
    [refs.base, snapshot.baseCommit],
    [refs.reviewed, snapshot.tree],
  ] as const) {
    const pinned = await git(repoPath, ["rev-parse", "--verify", "--quiet", ref])
    if (pinned.exitCode === 0 && pinned.stdout !== expected) {
      throw new WorkerBranchRefusal(
        "pin_conflict",
        `${ref} holds ${pinned.stdout}, not ${expected}; DAX will not guess which is right.`,
      )
    }
  }
  const baseType = await git(repoPath, ["cat-file", "-t", snapshot.baseCommit])
  const treeType = await git(repoPath, ["cat-file", "-t", snapshot.tree])
  if (baseType.stdout !== "commit" || treeType.stdout !== "tree") {
    throw new WorkerBranchRefusal(
      "snapshot_unavailable",
      `Run ${runId}'s base commit or reviewed tree is no longer in ${repoPath}. DAX cannot rebuild the reviewed change.`,
    )
  }

  const message = [
    `dax: ${contract.intent.split("\n")[0].trim() || "worker change"}`,
    "",
    `DAX-Run: ${runId}`,
    `DAX-Approval: ${approvalId}`,
    ...(contract.providerHint ? [`DAX-Worker: ${contract.providerHint.replace(/^worker:/, "")}`] : []),
    "",
  ].join("\n")
  const commit = await gitOrRefuse(
    repoPath,
    ["commit-tree", snapshot.tree, "-p", snapshot.baseCommit, "-F", "-"],
    message,
  )

  const create = await git(repoPath, [
    "update-ref",
    "-m",
    `dax worker branch ${runId}`,
    `refs/heads/${branch}`,
    commit,
    "",
  ])
  if (create.exitCode !== 0) {
    // Someone created the branch meanwhile: same rules as a retry.
    const now = await branchTip(repoPath, branch)
    if (now && now !== "not-a-commit" && (await holdsChange(repoPath, now, snapshot))) {
      return {
        status: "already_created",
        branch,
        commit: now,
        ...snapshot,
        repoPath,
        pinWarning: await releasePins(repoPath, runId, snapshot),
      }
    }
    throw new WorkerBranchRefusal("branch_conflict", `Could not create ${branch}: ${create.stderr}`)
  }

  return {
    status: "created",
    branch,
    commit,
    ...snapshot,
    repoPath,
    pinWarning: await releasePins(repoPath, runId, snapshot),
  }
}
