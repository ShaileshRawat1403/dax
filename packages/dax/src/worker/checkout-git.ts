import path from "node:path"
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"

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
  /** The checkout's `.git` file exactly as git wrote it, before any worker ran. */
  dotGit: string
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

async function runGit(args: string[], cwd: string) {
  const proc = Bun.spawn(["git", ...args], { cwd, env: hostGitEnv(), stdout: "pipe", stderr: "pipe" })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() }
}

async function readGit(args: string[], cwd: string): Promise<string> {
  const result = await runGit(args, cwd)
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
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

  const record = { workTree, gitDir, dotGit: readFileSync(path.join(workTree, ".git"), "utf8") }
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

/** A checkout DAX could not remove. The checkout and its registration are left in place. */
export class CheckoutCleanupError extends Error {
  constructor(
    readonly checkoutPath: string,
    detail: string,
  ) {
    super(`DAX could not remove worker checkout ${checkoutPath}: ${detail}`)
  }
}

/**
 * Why git refused to remove a recorded checkout, when DAX knows the cause:
 * the checkout's `.git` link is no longer what git wrote, while the worktree
 * registration still points at this checkout. Anything else is unknown.
 */
function brokenLink(record: CheckoutGit): string | undefined {
  try {
    const backPointer = readFileSync(path.join(record.gitDir, "gitdir"), "utf8").trim()
    if (canonical(path.dirname(path.resolve(record.gitDir, backPointer))) !== record.workTree) return undefined
  } catch {
    return undefined
  }
  const link = path.join(record.workTree, ".git")
  try {
    const stat = lstatSync(link)
    if (!stat.isFile()) return "the checkout's .git was replaced"
    if (readFileSync(link, "utf8") !== record.dotGit) return "the checkout's .git was rewritten"
    return undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "the checkout's .git was deleted"
    return undefined
  }
}

/**
 * Remove a checkout DAX created, affecting nothing but that checkout and its
 * own worktree registration.
 *
 * git does the removal. When it refuses because the worker broke the
 * checkout's `.git` link (a known cause, checked against the record), DAX puts
 * back the link git originally wrote and asks git again, so git still removes
 * exactly this worktree. DAX never runs `git worktree prune`, which would also
 * drop other worktrees that are only temporarily unavailable. For any other
 * refusal, or a second refusal, git's answer stands: nothing is deleted and
 * the error is thrown for the caller to report.
 */
export async function removeCheckout(input: { repoPath: string; checkoutPath: string }): Promise<void> {
  const remove = () => runGit(["worktree", "remove", "--force", input.checkoutPath], input.repoPath)
  const first = await remove()
  if (first.exitCode === 0) return

  const record = checkoutGit(input.checkoutPath)
  const cause = record ? brokenLink(record) : undefined
  if (!record || !cause) throw new CheckoutCleanupError(input.checkoutPath, first.stderr || "git refused")

  // fs.rm removes a replacement symlink or folder itself, without following it.
  const link = path.join(record.workTree, ".git")
  try {
    await rm(link, { recursive: true, force: true })
    writeFileSync(link, record.dotGit)
  } catch (error) {
    throw new CheckoutCleanupError(
      input.checkoutPath,
      `${cause}, and restoring it failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const second = await remove()
  if (second.exitCode !== 0) {
    throw new CheckoutCleanupError(
      input.checkoutPath,
      `${cause}; after restoring it git still refused: ${second.stderr}`,
    )
  }
}
