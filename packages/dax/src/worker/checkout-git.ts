import path from "node:path"
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { unlink } from "node:fs/promises"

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
  /** The commit the checkout was created from, resolved before the worktree existed. */
  baseCommit: string
  /** The run that owns this checkout; names its pinned refs. */
  runId: string
}

const records = new Map<string, CheckoutGit>()

/**
 * Resolve a path through symlinks/junctions and Windows 8.3 short names so
 * host inputs match canonical paths returned by git (e.g. --absolute-git-dir).
 * Throws if the target does not exist.
 */
function realPathStrict(target: string): string {
  const resolved = realpathSync.native(target)
  if (process.platform === "win32" && /^\\\\\?\\[A-Za-z]:\\/.test(resolved)) {
    return resolved.slice(4)
  }
  return resolved
}

/**
 * Canonicalize a checkout path for map lookups and deletions, walking up to the
 * nearest existing ancestor when the leaf directory has already been removed.
 */
function canonical(checkoutPath: string): string {
  const absolute = path.resolve(checkoutPath)
  let current = absolute
  const tail: string[] = []
  for (;;) {
    try {
      return path.join(realPathStrict(current), ...tail)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        // A path that cannot be resolved has no matching canonical record.
        return absolute
      }
      const parent = path.dirname(current)
      if (parent === current) return absolute
      tail.unshift(path.basename(current))
      current = parent
    }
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
export async function recordCheckoutGit(input: {
  checkoutPath: string
  gitCommonDir: string
  baseCommit: string
  runId: string
}): Promise<CheckoutGit> {
  const workTree = realPathStrict(input.checkoutPath)
  const common = realPathStrict(input.gitCommonDir)
  const gitDir = realPathStrict(await readGit(["rev-parse", "--absolute-git-dir"], workTree))

  // It must be this repository's per-worktree dir, and that dir must point back
  // at this checkout.
  if (path.dirname(gitDir) !== path.join(common, "worktrees")) {
    throw new Error(`checkout ${workTree} resolved to git dir ${gitDir}, outside ${path.join(common, "worktrees")}`)
  }
  const backPointer = readFileSync(path.join(gitDir, "gitdir"), "utf8").trim()
  if (realPathStrict(path.dirname(path.resolve(gitDir, backPointer))) !== workTree) {
    throw new Error(`git dir ${gitDir} does not belong to checkout ${workTree}`)
  }

  // The checkout must sit at the base DAX resolved and created it from.
  const head = await readGit([`--git-dir=${gitDir}`, "rev-parse", "--verify", "HEAD^{commit}"], workTree)
  if (head !== input.baseCommit) {
    throw new Error(`checkout ${workTree} is at ${head}, not at its recorded base ${input.baseCommit}`)
  }

  const record = {
    workTree,
    gitDir,
    dotGit: readFileSync(path.join(workTree, ".git"), "utf8"),
    baseCommit: input.baseCommit,
    runId: input.runId,
  }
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
export function spawnCheckoutGit(
  checkoutPath: string,
  args: string[],
  stdin?: string | Uint8Array,
  /** Extra variables set after hostGitEnv; used only for a DAX-owned scratch index. */
  env: Record<string, string> = {},
) {
  const record = checkoutGit(checkoutPath)
  if (!record) {
    throw new Error(
      `No trusted git record for checkout ${checkoutPath}; DAX will not run git on a checkout it did not record.`,
    )
  }
  return Bun.spawn(["git", `--git-dir=${record.gitDir}`, `--work-tree=${record.workTree}`, ...args], {
    cwd: record.workTree,
    env: { ...hostGitEnv(), ...env },
    stdin: stdin === undefined ? "ignore" : typeof stdin === "string" ? new TextEncoder().encode(stdin) : stdin,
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

type LinkState =
  /** The link is a file or symlink DAX can replace with one unlink. */
  | { repairable: true; cause: string }
  /** Unknown cause, or a state DAX will not touch; git's refusal stands. */
  | { repairable: false; detail?: string }

/**
 * Why git refused to remove a recorded checkout, when DAX knows the cause:
 * the checkout's `.git` link is no longer what git wrote, while the worktree
 * registration still points at this checkout. Only a changed file, a symlink
 * or a missing entry is repairable. A directory is never touched: removing it
 * would take its contents too.
 */
function linkState(record: CheckoutGit): LinkState {
  try {
    const backPointer = readFileSync(path.join(record.gitDir, "gitdir"), "utf8").trim()
    if (realPathStrict(path.dirname(path.resolve(record.gitDir, backPointer))) !== record.workTree) {
      return { repairable: false }
    }
  } catch {
    return { repairable: false }
  }
  const link = path.join(record.workTree, ".git")
  try {
    const stat = lstatSync(link)
    if (stat.isDirectory()) {
      return {
        repairable: false,
        detail: "the checkout's .git is now a directory, which DAX does not delete; it was left in place",
      }
    }
    if (stat.isSymbolicLink()) return { repairable: true, cause: "the checkout's .git was replaced by a symlink" }
    if (!stat.isFile()) return { repairable: false }
    if (readFileSync(link, "utf8") !== record.dotGit) {
      return { repairable: true, cause: "the checkout's .git was rewritten" }
    }
    return { repairable: false }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { repairable: true, cause: "the checkout's .git was deleted" }
    }
    return { repairable: false }
  }
}

/**
 * Remove a checkout DAX created, affecting nothing but that checkout and its
 * own worktree registration.
 *
 * git does the removal. When it refuses because the worker broke the
 * checkout's `.git` link (a known cause, checked against the record), DAX puts
 * back the link git originally wrote and asks git again, so git still removes
 * exactly this worktree. The repair is one unlink of a file or symlink (which
 * does not follow the symlink) and an exclusive create; it never removes a
 * directory. DAX never runs `git worktree prune`, which would also drop other
 * worktrees that are only temporarily unavailable. For any other refusal, or a
 * second refusal, git's answer stands: nothing is deleted and the error is
 * thrown for the caller to report.
 */
export async function removeCheckout(input: { repoPath: string; checkoutPath: string }): Promise<void> {
  const remove = () => runGit(["worktree", "remove", "--force", input.checkoutPath], input.repoPath)
  const first = await remove()
  if (first.exitCode === 0) return

  const refusal = first.stderr || "git refused"
  const record = checkoutGit(input.checkoutPath)
  if (!record) throw new CheckoutCleanupError(input.checkoutPath, refusal)
  const state = linkState(record)
  if (!state.repairable) {
    throw new CheckoutCleanupError(input.checkoutPath, state.detail ? `${refusal}; ${state.detail}` : refusal)
  }

  const link = path.join(record.workTree, ".git")
  try {
    await unlink(link).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    // "wx": create only; never overwrite anything that appeared meanwhile.
    writeFileSync(link, record.dotGit, { flag: "wx" })
  } catch (error) {
    throw new CheckoutCleanupError(
      input.checkoutPath,
      `${state.cause}, and restoring it failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const second = await remove()
  if (second.exitCode !== 0) {
    throw new CheckoutCleanupError(
      input.checkoutPath,
      `${state.cause}; after restoring it git still refused: ${second.stderr}`,
    )
  }
}
