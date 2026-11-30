import { z } from "zod"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { checkoutGit, hostGitEnv, spawnCheckoutGit } from "./checkout-git"
import {
  createOnlyTransaction,
  deleteIfTransaction,
  readRefLiterally,
  type GitRunner,
  type RefState,
} from "./literal-ref"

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

/**
 * Why DAX refuses to present a captured change, before any approval exists.
 * The run fails with this code and nothing is pinned.
 */
export class SnapshotRefusal extends Error {
  constructor(
    readonly code: "unsupported_encoding" | "review_patch_mismatch",
    message: string,
  ) {
    super(message)
  }
}

// ignoreBOM keeps a leading U+FEFF: by default TextDecoder drops it, which would
// make "\uFEFFa.txt" and "a.txt" decode to the same path.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** Text from git bytes, or null when the bytes are not valid UTF-8. Never substitutes characters. */
function utf8OrNull(bytes: Uint8Array): string | null {
  try {
    return strictUtf8.decode(bytes)
  } catch {
    return null
  }
}

/** A readable, lossless rendering of bytes that are not UTF-8: ASCII kept, other bytes as \xNN. */
function escapeBytes(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) =>
    byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, "0")}`,
  ).join("")
}

/** Run git on a recorded checkout and keep stdout as bytes. */
async function gitBytes(
  checkoutPath: string,
  args: string[],
  stdin?: string | Uint8Array,
  env?: Record<string, string>,
): Promise<Uint8Array> {
  const proc = spawnCheckoutGit(checkoutPath, args, stdin, env)
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
  ])
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`)
  return new Uint8Array(stdout)
}

/** For git output that is ASCII by construction (object ids, ref names). */
async function gitAscii(checkoutPath: string, args: string[], stdin?: string, env?: Record<string, string>) {
  const bytes = await gitBytes(checkoutPath, args, stdin, env)
  const text = utf8OrNull(bytes)
  if (text === null) throw new Error(`git ${args.join(" ")} returned bytes that are not text`)
  return text
}

/** NUL-separated paths from `-z` output, refused rather than guessed when one is not UTF-8. */
function decodePaths(bytes: Uint8Array): string[] {
  const paths: string[] = []
  const unsupported: string[] = []
  let start = 0
  for (let i = 0; i <= bytes.length; i++) {
    if (i < bytes.length && bytes[i] !== 0) continue
    if (i > start) {
      const raw = bytes.subarray(start, i)
      const text = utf8OrNull(raw)
      if (text === null) unsupported.push(escapeBytes(raw))
      else paths.push(text)
    }
    start = i + 1
  }
  if (unsupported.length > 0) {
    throw new SnapshotRefusal(
      "unsupported_encoding",
      `The change includes file names that are not valid UTF-8 (${unsupported.join(", ")}). DAX cannot show them faithfully for review yet, so it will not ask for approval.`,
    )
  }
  return paths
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
  await gitBytes(checkoutPath, ["add", "-A"])
  const tree = (await gitAscii(checkoutPath, ["write-tree"])).trim()
  return ApprovalSnapshotSchema.parse({ baseCommit: record.baseCommit, tree })
}

/**
 * The patch and changed paths from base to tree, binary content included.
 *
 * Git output stays bytes until it is known to be representable: the patch
 * must be valid UTF-8 (a Latin-1 text file, for example, is not), and so must
 * every path. Otherwise the run is refused before approval rather than shown
 * with substituted characters. An accepted patch is then applied to the base
 * in a scratch index and must rebuild exactly the captured tree.
 */
export async function renderSnapshot(
  checkoutPath: string,
  snapshot: ApprovalSnapshot,
): Promise<{ content: string; changedPaths: string[] }> {
  const [patch, names] = await Promise.all([
    gitBytes(checkoutPath, [...PATCH_ARGS, "-p", "--binary", snapshot.baseCommit, snapshot.tree]),
    gitBytes(checkoutPath, [
      ...PATCH_ARGS.slice(0, 3),
      "-r",
      "--no-renames",
      "--name-only",
      "-z",
      snapshot.baseCommit,
      snapshot.tree,
    ]),
  ])
  const changedPaths = decodePaths(names)
  const content = utf8OrNull(patch)
  if (content === null) {
    const offenders = await pathsWithNonUtf8Content(checkoutPath, snapshot, changedPaths)
    throw new SnapshotRefusal(
      "unsupported_encoding",
      `The change includes text that is not valid UTF-8 (${offenders.join(", ") || "patch text"}). DAX cannot show it faithfully for review yet, so it will not ask for approval.`,
    )
  }
  await requirePatchRebuildsTree(checkoutPath, snapshot, patch)
  return { content, changedPaths }
}

async function pathsWithNonUtf8Content(checkoutPath: string, snapshot: ApprovalSnapshot, paths: string[]) {
  const offenders: string[] = []
  for (const file of paths) {
    for (const rev of [snapshot.baseCommit, snapshot.tree]) {
      const bytes = await gitBytes(checkoutPath, ["cat-file", "blob", `${rev}:${file}`]).catch(() => null)
      if (bytes && utf8OrNull(bytes) === null) {
        offenders.push(file)
        break
      }
    }
  }
  return offenders
}

/** Apply the exact patch bytes to the base in a scratch index; the result must be the captured tree. */
async function requirePatchRebuildsTree(checkoutPath: string, snapshot: ApprovalSnapshot, patch: Uint8Array) {
  const scratch = mkdtempSync(path.join(tmpdir(), "dax-review-check-"))
  try {
    const env = { GIT_INDEX_FILE: path.join(scratch, "index") }
    await gitBytes(checkoutPath, ["read-tree", snapshot.baseCommit], undefined, env)
    if (patch.length > 0) {
      await gitBytes(checkoutPath, ["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], patch, env)
    }
    const rebuilt = (await gitAscii(checkoutPath, ["write-tree"], undefined, env)).trim()
    if (rebuilt !== snapshot.tree) {
      throw new SnapshotRefusal(
        "review_patch_mismatch",
        `The review patch rebuilds tree ${rebuilt}, not the captured tree ${snapshot.tree}, so DAX will not ask for approval.`,
      )
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Paths whose content differs between two trees. */
export async function pathsChangedBetween(checkoutPath: string, from: string, to: string): Promise<string[]> {
  const names = await gitBytes(checkoutPath, [
    ...PATCH_ARGS.slice(0, 3),
    "-r",
    "--no-renames",
    "--name-only",
    "-z",
    from,
    to,
  ])
  // These names only describe a refusal, so keep every path, escaping any that are not UTF-8.
  const out: string[] = []
  let start = 0
  for (let i = 0; i <= names.length; i++) {
    if (i < names.length && names[i] !== 0) continue
    if (i > start) {
      const raw = names.subarray(start, i)
      out.push(utf8OrNull(raw) ?? escapeBytes(raw))
    }
    start = i + 1
  }
  return out
}

/** Run git on a recorded checkout without throwing, for the literal ref helpers. */
function checkoutRunner(checkoutPath: string): GitRunner {
  return async (args, stdin) => {
    const proc = spawnCheckoutGit(checkoutPath, args, stdin)
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { exitCode, stdout, stderr }
  }
}

/** Run git in the user's repository without throwing. */
export function repoRunner(repoPath: string): GitRunner {
  return async (args, stdin) => {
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
    return { exitCode, stdout, stderr }
  }
}

/** Both pins, read by exact name. A symbolic pin is never treated as holding a value. */
export async function readPinsLiterally(git: GitRunner, runId: string) {
  const refs = snapshotRefs(runId)
  return {
    base: await readRefLiterally(git, refs.base),
    reviewed: await readRefLiterally(git, refs.reviewed),
  }
}

export function describeRef(ref: string, state: RefState) {
  return state.kind === "symbolic"
    ? `${ref} is a symbolic ref to ${state.target}`
    : `${ref} holds ${state.kind === "direct" ? state.oid : "nothing"}`
}

/**
 * Pin the base and the reviewed tree under refs/dax/runs/<runId>/ in one
 * transaction, so garbage collection keeps both after the checkout is gone.
 * Create-only and by exact name: a symbolic ref at either name is refused and
 * left as it is, with its referent. An existing pin with the same values is
 * accepted (a retry); one with different values is an error and is left
 * untouched. The update can run the repository's reference-transaction hook;
 * if the hook rejects it, the error says so.
 */
export async function pinSnapshot(checkoutPath: string, snapshot: ApprovalSnapshot): Promise<void> {
  const record = checkoutGit(checkoutPath)
  if (!record) throw new Error(`No trusted git record for checkout ${checkoutPath}; DAX will not pin it.`)
  if (snapshot.baseCommit !== record.baseCommit) {
    throw new Error(`snapshot base ${snapshot.baseCommit} is not the checkout's recorded base ${record.baseCommit}`)
  }
  const refs = snapshotRefs(record.runId)
  const git = checkoutRunner(checkoutPath)
  const current = await readPinsLiterally(git, record.runId)
  const expected = { base: snapshot.baseCommit, reviewed: snapshot.tree }
  for (const key of ["base", "reviewed"] as const) {
    const state = current[key]
    if (state.kind === "symbolic") throw new Error(`${describeRef(refs[key], state)}; DAX left both in place`)
  }
  if (current.base.kind === "direct" || current.reviewed.kind === "direct") {
    const same = (["base", "reviewed"] as const).every((key) => {
      const state = current[key]
      return state.kind === "direct" && state.oid === expected[key]
    })
    if (same) return
    throw new Error(
      `pins for run ${record.runId} already exist with other values (${describeRef(refs.base, current.base)}; ${describeRef(refs.reviewed, current.reviewed)}); DAX left them in place`,
    )
  }
  const result = await git(
    ["update-ref", "--stdin"],
    createOnlyTransaction([
      { ref: refs.base, oid: snapshot.baseCommit },
      { ref: refs.reviewed, oid: snapshot.tree },
    ]),
  )
  if (result.exitCode !== 0) {
    throw new Error(
      `git did not create the pins for run ${record.runId}: ${result.stderr.trim()} (a reference-transaction hook in the repository may have rejected the update; DAX leaves hooks in place)`,
    )
  }
}

/**
 * Remove a run's pins, only if they still hold exactly the given snapshot.
 *
 * For a run that pinned its snapshot but then failed before presenting it,
 * and after `dax worker branch` has created the branch. Works from the user's
 * repository, so it also applies after the checkout is gone. Safe to repeat:
 * pins already removed are fine. A pin that is a symbolic ref, or holds
 * anything else, is reported and left in place together with any referent;
 * deletes are by exact name. The update can run the repository's
 * reference-transaction hook; if the hook rejects it, the pins stay.
 */
export async function releaseSnapshotPins(repoPath: string, runId: string, snapshot: ApprovalSnapshot): Promise<void> {
  const refs = snapshotRefs(runId)
  const git = repoRunner(repoPath)
  const current = await readPinsLiterally(git, runId)
  const expected = { base: snapshot.baseCommit, reviewed: snapshot.tree }
  const deletes: { ref: string; oid: string }[] = []
  for (const key of ["base", "reviewed"] as const) {
    const state = current[key]
    if (state.kind === "absent") continue
    if (state.kind === "symbolic" || state.oid !== expected[key]) {
      throw new Error(`${describeRef(refs[key], state)}, not ${expected[key]}; DAX left it in place`)
    }
    deletes.push({ ref: refs[key], oid: state.oid })
  }
  if (deletes.length === 0) return
  const result = await git(["update-ref", "--stdin"], deleteIfTransaction(deletes))
  if (result.exitCode !== 0) {
    throw new Error(
      `git did not delete the pins for run ${runId}: ${result.stderr.trim()} (a reference-transaction hook in the repository may have rejected the update; DAX leaves hooks in place)`,
    )
  }
}
