import { RunFactory } from "@/execution/run-factory"
import { readRunEvents } from "@/state/events/run-event-store"
import {
  ApprovalSnapshotSchema,
  releaseSnapshotPins,
  repoRunner,
  snapshotRefs,
  type ApprovalSnapshot,
} from "./approval-snapshot"
import { hostGitEnv } from "./checkout-git"
import { readRefLiterally, type RefState } from "./literal-ref"

/**
 * `dax worker branch`: turn an approved worker run into a local branch.
 *
 * The branch holds exactly one new commit whose tree is the reviewed tree and
 * whose only parent is the run's pinned base, so `git diff <base> <branch>` is
 * the reviewed change and nothing else. Only object and ref commands run:
 * commit-tree and a create-only, no-deref update of refs/heads/<name>. HEAD,
 * the index and the working tree of every checkout are never touched.
 * commit-tree runs no hooks; the ref update can run the repository's
 * reference-transaction hook, which DAX leaves in place and reports if it
 * rejects the update. Refs are read and written by their exact name (see
 * literal-ref.ts): a symbolic branch name or pin is refused, and it and its
 * referent are left as they were. Repeating the command is safe: a branch that
 * already holds this exact change is reported, not recreated. Anything else in
 * the way is refused.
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
  | "branch_symbolic"
  | "ref_update_refused"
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

type GitOptions = { env?: Record<string, string>; strictUtf8?: boolean }

async function git(repoPath: string, args: string[], stdin?: string, options?: GitOptions) {
  const proc = Bun.spawn(["git", "-C", repoPath, ...args], {
    env: options?.env ?? hostGitEnv(),
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
  ])
  try {
    const decoded = new TextDecoder("utf-8", { fatal: exitCode === 0 && options?.strictUtf8 }).decode(stdout)
    return { exitCode, stdout: decoded.trim(), stderr: stderr.trim() }
  } catch {
    throw new WorkerBranchRefusal("git_failed", `git ${args[0]} returned a ref name that is not valid UTF-8.`)
  }
}

async function gitOrRefuse(repoPath: string, args: string[], stdin?: string, options?: GitOptions) {
  const result = await git(repoPath, args, stdin, options)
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

/** refs/heads/<branch> read by exact name; a symbolic ref is refused before anything else happens. */
async function branchState(repoPath: string, branch: string): Promise<RefState> {
  const state = await readRefLiterally(repoRunner(repoPath), `refs/heads/${branch}`)
  if (state.kind === "symbolic") {
    throw new WorkerBranchRefusal(
      "branch_symbolic",
      `Branch name ${branch} is a symbolic ref to ${state.target}. DAX will not create or move a branch through it; both were left as they are.`,
    )
  }
  return state
}

async function releasePins(repoPath: string, runId: string, snapshot: ApprovalSnapshot) {
  try {
    await releaseSnapshotPins(repoPath, runId, snapshot)
    return undefined
  } catch (error) {
    return `The branch is in place, but the run's pins could not be released: ${error instanceof Error ? error.message : String(error)}`
  }
}

async function approvedWorkerChange(runId: string) {
  const contract = await RunFactory.getContract(runId)
  if (!contract) throw new WorkerBranchRefusal("run_not_found", `No run ${runId} in this project.`)
  if (contract.workflowClass !== "worker_run" || !contract.repoPath) {
    throw new WorkerBranchRefusal("not_worker_run", `Run ${runId} is not a governed worker run.`)
  }
  const repoPath = contract.repoPath
  const events = await readRunEvents(runId)
  if (events.length === 0)
    throw new WorkerBranchRefusal("run_not_found", `Run ${runId} has no event log in this project.`)
  return { repoPath, contract, ...reviewRecord(runId, events) }
}

/** Find local branch tips with the exact reviewed commit shape and both DAX trailers. */
export async function listWorkerBranches(runId: string) {
  const { repoPath, snapshot, approvalId } = await approvedWorkerChange(runId)
  const env = {
    ...hostGitEnv(),
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  }
  const refs = await gitOrRefuse(
    repoPath,
    [
      "for-each-ref",
      "--sort=refname",
      "--format=%(refname)%00%(symref)%00%(objectname)%00%(objecttype)%00%(tree)",
      "refs/heads/",
    ],
    undefined,
    { env, strictUtf8: true },
  )
  const branches: { branch: string; commit: string }[] = []
  const checked = new Map<string, boolean>()
  for (const ref of refs.split("\n")) {
    const [name, symbolicTarget, commit, objectType, tree] = ref.split("\0")
    if (!name.startsWith("refs/heads/") || symbolicTarget || objectType !== "commit" || tree !== snapshot.tree) continue

    let matches = checked.get(commit)
    if (matches === undefined) {
      // Read the original object. Revision walks can be altered by shallow boundaries or grafts.
      const raw = await gitOrRefuse(repoPath, ["cat-file", "commit", commit], undefined, { env })
      const messageStart = raw.indexOf("\n\n")
      const headers = raw.slice(0, messageStart).split("\n")
      const parents = headers.filter((line) => line.startsWith("parent "))
      const trailers = raw.slice(raw.lastIndexOf("\n\n") + 2).split("\n")
      const runTrailers = trailers.filter((line) => line.startsWith("DAX-Run:"))
      const approvalTrailers = trailers.filter((line) => line.startsWith("DAX-Approval:"))
      matches =
        messageStart >= 0 &&
        headers[0] === `tree ${snapshot.tree}` &&
        parents.length === 1 &&
        parents[0] === `parent ${snapshot.baseCommit}` &&
        runTrailers.length === 1 &&
        runTrailers[0] === `DAX-Run: ${runId}` &&
        approvalTrailers.length === 1 &&
        approvalTrailers[0] === `DAX-Approval: ${approvalId}`
      checked.set(commit, matches)
    }
    if (matches) branches.push({ branch: name.slice("refs/heads/".length), commit })
  }
  return { runId, repoPath, ...snapshot, branches }
}

export async function createWorkerBranch(input: { runId: string; name?: string }): Promise<WorkerBranchResult> {
  const { runId } = input
  const { repoPath, contract, snapshot, approvalId } = await approvedWorkerChange(runId)

  const branch = input.name ?? defaultBranchName(runId, contract.intent)
  const valid = await git(repoPath, ["check-ref-format", "--branch", branch])
  if (branch.startsWith("-") || valid.exitCode !== 0 || valid.stdout !== branch) {
    throw new WorkerBranchRefusal("invalid_branch_name", `"${branch}" is not a valid branch name.`)
  }

  // Retry: a branch that already holds exactly this change is the result.
  const existing = await branchState(repoPath, branch)
  if (existing.kind === "direct") {
    if (await holdsChange(repoPath, existing.oid, snapshot)) {
      return {
        status: "already_created",
        branch,
        commit: existing.oid,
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
    const pinned = await readRefLiterally(repoRunner(repoPath), ref)
    if (pinned.kind === "symbolic") {
      throw new WorkerBranchRefusal(
        "pin_conflict",
        `${ref} is a symbolic ref to ${pinned.target}, not the run's ${expected}; DAX left it and its referent in place.`,
      )
    }
    if (pinned.kind === "direct" && pinned.oid !== expected) {
      throw new WorkerBranchRefusal(
        "pin_conflict",
        `${ref} holds ${pinned.oid}, not ${expected}; DAX will not guess which is right.`,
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

  // Create-only (empty old value) and no-deref: only the exact name checked above.
  const create = await git(repoPath, [
    "update-ref",
    "--no-deref",
    "-m",
    `dax worker branch ${runId}`,
    `refs/heads/${branch}`,
    commit,
    "",
  ])
  if (create.exitCode !== 0) {
    const now = await branchState(repoPath, branch)
    // Someone created the branch meanwhile: same rules as a retry.
    if (now.kind === "direct" && (await holdsChange(repoPath, now.oid, snapshot))) {
      return {
        status: "already_created",
        branch,
        commit: now.oid,
        ...snapshot,
        repoPath,
        pinWarning: await releasePins(repoPath, runId, snapshot),
      }
    }
    if (now.kind === "direct") {
      throw new WorkerBranchRefusal(
        "branch_conflict",
        `Branch ${branch} appeared with other content while DAX was creating it.`,
      )
    }
    throw new WorkerBranchRefusal(
      "ref_update_refused",
      `git did not create branch ${branch}: ${create.stderr || "no output"}. If the repository has a reference-transaction hook, it may have rejected the update; DAX leaves hooks in place.`,
    )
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

/**
 * What the CLI prints after a branch is created or found. Copyable commands use
 * only commit object ids, which are hexadecimal, so they paste safely into any
 * shell; the branch name, which git allows to contain shell metacharacters, is
 * shown only as ordinary text.
 */
export function branchResultLines(result: WorkerBranchResult): string[] {
  return [
    result.status === "created"
      ? `Created branch ${result.branch} at commit ${result.commit} from base ${result.baseCommit}.`
      : `Branch ${result.branch} already holds this run's reviewed change (commit ${result.commit}). Nothing changed.`,
    "Your checked-out branch, staging area and files were not changed.",
    `Review it with: git diff ${result.baseCommit} ${result.commit}`,
    `Merge it with:  git merge ${result.commit}`,
    ...(result.pinWarning ? [result.pinWarning] : []),
  ]
}
