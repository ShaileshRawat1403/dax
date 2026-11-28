import path from "node:path"
import { readFileSync, realpathSync } from "node:fs"

/**
 * The git identity of each checkout DAX created, for git commands DAX runs on
 * the host (outside any sandbox) against that checkout.
 *
 * A linked worktree's `.git` file sits inside the checkout, where the worker
 * can rewrite it. A plain `git -C <checkout>` follows that file, so after a
 * worker had pointed it at another repository, DAX's own `git add -A` would
 * stage into that repository's index. Host-side git therefore never discovers
 * its repository: every call names the worktree's own git dir and work tree
 * explicitly, both recorded here when DAX creates the checkout and before any
 * worker is launched.
 *
 * This is the worktree-specific git dir (`<common>/worktrees/<id>`), which
 * holds the checkout's own index and HEAD. The common git dir the sandbox
 * mounts (see registerTrustedCheckout) is a different thing: staging through
 * it would use the main checkout's index.
 */
export type CheckoutGit = {
  /** Canonical (symlink-resolved) checkout path; the work tree. */
  workTree: string
  /** The worktree-specific git dir, canonical. */
  gitDir: string
}

const records = new Map<string, CheckoutGit>()

function canonical(checkoutPath: string): string {
  try {
    return realpathSync(checkoutPath)
  } catch {
    // A checkout that no longer exists has no record either; the lookup misses.
    return path.resolve(checkoutPath)
  }
}

/**
 * Environment for host-side git. Variables that relocate the repository,
 * index or object store would override the explicit pair, so they are removed.
 */
export function hostGitEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const relocating = new Set([
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_CEILING_DIRECTORIES",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  ])
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !relocating.has(entry[0]),
    ),
  )
}

async function readGit(args: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, env: hostGitEnv(), stdout: "pipe", stderr: "pipe" })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`)
  return stdout.trim()
}

/**
 * Record a checkout DAX has just created with `git worktree add`, before any
 * worker runs. Reading the checkout's `.git` here is safe only because nothing
 * but git has written it yet; the answer is then checked against the common
 * git dir DAX resolved from the user's repository.
 */
export async function recordCheckoutGit(input: { checkoutPath: string; gitCommonDir: string }): Promise<CheckoutGit> {
  const workTree = realpathSync(input.checkoutPath)
  const common = realpathSync(input.gitCommonDir)
  const gitDir = realpathSync(await readGit(["rev-parse", "--absolute-git-dir"], workTree))

  // It must be this repository's per-worktree dir, and that dir must point back
  // at this checkout.
  if (path.dirname(gitDir) !== path.join(common, "worktrees")) {
    throw new Error(`checkout ${workTree} resolved to git dir ${gitDir}, outside ${path.join(common, "worktrees")}`)
  }
  const backPointer = readFileSync(path.join(gitDir, "gitdir"), "utf8").trim()
  if (canonical(path.dirname(path.resolve(gitDir, backPointer))) !== workTree) {
    throw new Error(`git dir ${gitDir} does not belong to checkout ${workTree}`)
  }

  const record = { workTree, gitDir }
  records.set(workTree, record)
  return record
}

export function forgetCheckoutGit(checkoutPath: string): void {
  records.delete(canonical(checkoutPath))
}

export function checkoutGit(checkoutPath: string): CheckoutGit | undefined {
  return records.get(canonical(checkoutPath))
}

/**
 * Run git on the host against a recorded checkout, with its git dir and work
 * tree named explicitly. Without a record this throws before git is started.
 */
export function spawnCheckoutGit(checkoutPath: string, args: string[]) {
  const record = checkoutGit(checkoutPath)
  if (!record) {
    throw new Error(
      `No trusted git record for checkout ${checkoutPath}; DAX will not run git on a checkout it did not record.`,
    )
  }
  return Bun.spawn(["git", `--git-dir=${record.gitDir}`, `--work-tree=${record.workTree}`, ...args], {
    cwd: record.workTree,
    env: hostGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  })
}
