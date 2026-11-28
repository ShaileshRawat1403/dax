import { z } from "zod"
import { checkoutGit, spawnCheckoutGit } from "./checkout-git"

/**
 * The exact change a worker run presents for approval, as git objects.
 *
 * `baseCommit` is the commit DAX created the checkout from, resolved before the
 * worktree existed. `tree` is the checkout's full content after the worker,
 * written into the repository's object store with `git write-tree`. Binary
 * files, symlinks and file modes are part of the tree, so the pair reproduces
 * the reviewed result exactly; the patch text shown for review is rendered
 * from these two objects, never from the worker's own account.
 */
export const ApprovalSnapshotSchema = z
  .object({
    baseCommit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
    tree: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
  })
  .strict()
export type ApprovalSnapshot = z.infer<typeof ApprovalSnapshotSchema>

/** Refs that keep a run's base and reviewed tree alive after its checkout is removed. */
export function snapshotRefs(runId: string) {
  // One path component, nothing git's ref rules reject.
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error(`run id ${JSON.stringify(runId)} cannot name a git ref`)
  return { base: `refs/dax/runs/${runId}/base`, reviewed: `refs/dax/runs/${runId}/reviewed` }
}

async function git(checkoutPath: string, args: string[], stdin?: string) {
  const proc = spawnCheckoutGit(checkoutPath, args, stdin)
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`)
  return stdout
}

/** Options that make patch text depend only on the two objects, not on user diff settings. */
const PATCH_ARGS = [
  "-c",
  "core.quotePath=true",
  "diff-tree",
  "-r",
  "--no-renames",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--full-index",
  "--src-prefix=a/",
  "--dst-prefix=b/",
]

/**
 * Stage everything in the checkout and write it as a tree. Runs through the
 * checkout's recorded git dir and work tree only.
 */
export async function captureSnapshot(checkoutPath: string): Promise<ApprovalSnapshot> {
  const record = checkoutGit(checkoutPath)
  if (!record) {
    throw new Error(`No trusted git record for checkout ${checkoutPath}; DAX will not capture it.`)
  }
  await git(checkoutPath, ["add", "-A"])
  const tree = (await git(checkoutPath, ["write-tree"])).trim()
  return ApprovalSnapshotSchema.parse({ baseCommit: record.baseCommit, tree })
}

/** The patch and changed paths from base to tree, binary content included. */
export async function renderSnapshot(
  checkoutPath: string,
  snapshot: ApprovalSnapshot,
): Promise<{ content: string; changedPaths: string[] }> {
  const [content, names] = await Promise.all([
    git(checkoutPath, [...PATCH_ARGS, "-p", "--binary", snapshot.baseCommit, snapshot.tree]),
    git(checkoutPath, [
      ...PATCH_ARGS.slice(0, 3),
      "-r",
      "--no-renames",
      "--name-only",
      "-z",
      snapshot.baseCommit,
      snapshot.tree,
    ]),
  ])
  return { content, changedPaths: names.split("\0").filter(Boolean) }
}

/** Paths whose content differs between two trees. */
export async function pathsChangedBetween(checkoutPath: string, from: string, to: string): Promise<string[]> {
  const names = await git(checkoutPath, [
    ...PATCH_ARGS.slice(0, 3),
    "-r",
    "--no-renames",
    "--name-only",
    "-z",
    from,
    to,
  ])
  return names.split("\0").filter(Boolean)
}

/**
 * Pin the base and the reviewed tree under refs/dax/runs/<runId>/ in one
 * transaction, so garbage collection keeps both after the checkout is gone.
 * Create-only: an existing pin with the same values is accepted (a retry),
 * one with different values is an error and is left untouched.
 */
export async function pinSnapshot(checkoutPath: string, snapshot: ApprovalSnapshot): Promise<void> {
  const record = checkoutGit(checkoutPath)
  if (!record) throw new Error(`No trusted git record for checkout ${checkoutPath}; DAX will not pin it.`)
  if (snapshot.baseCommit !== record.baseCommit) {
    throw new Error(`snapshot base ${snapshot.baseCommit} is not the checkout's recorded base ${record.baseCommit}`)
  }
  const refs = snapshotRefs(record.runId)
  try {
    await git(
      checkoutPath,
      ["update-ref", "--stdin"],
      `start\ncreate ${refs.base} ${snapshot.baseCommit}\ncreate ${refs.reviewed} ${snapshot.tree}\nprepare\ncommit\n`,
    )
  } catch (error) {
    const current = await readPins(checkoutPath, record.runId)
    if (current.base === snapshot.baseCommit && current.reviewed === snapshot.tree) return
    throw error
  }
}

async function readPins(checkoutPath: string, runId: string) {
  const refs = snapshotRefs(runId)
  const out = await git(checkoutPath, ["for-each-ref", "--format=%(refname) %(objectname)", `refs/dax/runs/${runId}/`])
  const values = new Map(
    out
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ") as [string, string]),
  )
  return { base: values.get(refs.base), reviewed: values.get(refs.reviewed) }
}
