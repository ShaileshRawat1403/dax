import os from "node:os"
import { basename, dirname, join, posix } from "node:path"
import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs"
import type { CheckDefinition, CheckResult } from "@/sdlc/check-types"
import { Shell } from "@/shell/shell"
import {
  bindVerificationCommand,
  registerVerificationRunner,
  requireVerificationCommandCapability,
} from "@/sdlc/verification-identity"

export type WorkerSandboxProvider = "seatbelt" | "bwrap"
export type WorkerSandboxNetwork = "full" | "none"

export type WorkerSandboxPlan = {
  provider: WorkerSandboxProvider
  command: string[]
  network: WorkerSandboxNetwork
  summary: string
}

/**
 * Why worker isolation is unavailable. Each cause has its own next step: a
 * missing tool needs installing, but an installed tool that fails its probe
 * needs the host fixed, and telling that user to install it again is wrong.
 */
export type WorkerSandboxUnavailableCause =
  | "unsupported_platform"
  | "provider_missing"
  | "probe_failed"
  | "inspection_failed"

export type WorkerSandboxCheck =
  | { available: true; provider: WorkerSandboxProvider; summary: string }
  | { available: false; cause: WorkerSandboxUnavailableCause; reason: string; remedy: string }

class WorkerSandboxUnavailableError extends Error {
  constructor(
    readonly unavailableCause: Exclude<WorkerSandboxUnavailableCause, "probe_failed">,
    message: string,
  ) {
    super(message)
  }
}

/** A path that does not exist, or whose parent is not a folder, so it cannot exist. */
function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === "ENOENT" || code === "ENOTDIR"
}

/**
 * Any other error while checking a path DAX must hide (permission denied, a
 * symlink loop, an I/O error) means DAX cannot tell whether a secret is there.
 * Treating that as "missing" would quietly drop the mask, so the sandbox
 * refuses to start instead.
 */
function inspectionFailure(path: string, error: unknown): WorkerSandboxUnavailableError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error"
  const detail = error instanceof Error ? error.message : String(error)
  return new WorkerSandboxUnavailableError(
    "inspection_failed",
    `DAX could not check ${path} (${code}) while deciding what to hide from the worker: ${detail}`,
  )
}

type Platform = "darwin" | "linux" | "win32" | string
type Which = (binary: string) => string | null
type Probe = (plan: WorkerSandboxPlan) => { exitCode: number; stderr?: string }

function escapeSeatbelt(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
}

/**
 * Resolve a writable path to the form Seatbelt actually matches against.
 *
 * Seatbelt subpath matching is symlink-resolved, not lexical: macOS exposes
 * /var -> /private/var and /tmp -> /private/tmp, so an allow written with the
 * raw symlinked root never matches the path the kernel checks and the worker
 * gets EPERM creating its own state. Resolve the nearest existing ancestor
 * (state dirs may not exist yet — the worker is what creates them) and
 * re-append the unresolved tail. Verified live: allowing the raw
 * `/var/folders/.../T` form failed mkdir under it with EPERM while allowing
 * the resolved `/private/var/folders/.../T` form succeeded.
 */
function resolvedSubpath(value: string, options: { strict?: boolean } = {}): string {
  // A simulated macOS plan on Windows must keep POSIX paths verbatim.
  if (process.platform === "win32") return value
  let current = value
  const tail: string[] = []
  for (;;) {
    try {
      return join(realpathSync(current), ...tail)
    } catch (error) {
      // Strict mode is for credential denies: only a missing path may fall
      // back to an ancestor; anything else must not weaken the deny.
      if (options.strict && !isMissingPathError(error)) throw inspectionFailure(current, error)
      const parent = dirname(current)
      if (parent === current) return value
      tail.unshift(basename(current))
      current = parent
    }
  }
}

/** Human summary of the writable surface; accurate whether or not the worker
 *  needs its own state dir writable. */
function writeSummary(statePaths: string[]): string {
  return statePaths.length > 0 ? "checkout + worker-state writes" : "checkout-only writes"
}

/**
 * Credential and secret stores a governed worker never needs to read. Reads are
 * otherwise allowed (a coding agent must see the toolchain and its own config),
 * so this is a deny-list of the well-known exfiltration targets layered on top
 * of the global read allow. Provider auth still works: the external workers
 * read their own home config (~/.codex, ~/.claude, ~/.gemini and
 * ~/.gemini/antigravity-cli — not listed here) or credentials passed as
 * allowlisted env vars.
 *
 * This is the pragmatic floor: it removes the obvious secret targets with no
 * breakage. A future `--strict-reads` mode will invert this to deny-by-default
 * (allow only the toolchain and the checkout) for high-sensitivity runs.
 *
 * Note: masking ~/.config/gcloud blocks Gemini's application-default-credentials
 * path. Key-based auth (GEMINI_API_KEY / GOOGLE_API_KEY, both env-allowlisted)
 * is unaffected; ADC-based runs should switch to a key.
 */
export type SensitiveReadPath = { path: string; kind: "dir" | "file" }

export function sensitiveReadPaths(home: string = os.homedir()): SensitiveReadPath[] {
  const dirs = [
    ".ssh",
    ".aws",
    ".gnupg",
    ".docker",
    ".kube",
    ".config/gh",
    ".config/gcloud",
    ".config/google-chrome",
    ".mozilla",
    "Library/Keychains",
    "Library/Application Support/Google/Chrome",
    "Library/Application Support/Firefox",
  ]
  const files = [".netrc", ".git-credentials", ".npmrc", ".pypirc", ".cargo/credentials", ".cargo/credentials.toml"]
  return [
    ...dirs.map((p): SensitiveReadPath => ({ path: posix.join(home, p), kind: "dir" })),
    ...files.map((p): SensitiveReadPath => ({ path: posix.join(home, p), kind: "file" })),
  ]
}

/** What a host path is right now, following symlinks; null when it does not exist. */
export type HostPathInfo = { kind: "dir" | "file"; realPath: string }
export type InspectHostPath = (path: string) => HostPathInfo | null

/** Null only when the path does not exist; any other error stops the sandbox. */
export function inspectHostPath(path: string): HostPathInfo | null {
  try {
    const stat = statSync(path)
    return { kind: stat.isDirectory() ? "dir" : "file", realPath: realpathSync(path) }
  } catch (error) {
    if (isMissingPathError(error)) return null
    throw inspectionFailure(path, error)
  }
}

/** One entry of a host directory, as the Linux home rebuild needs to see it. */
export type HostDirEntry = { name: string; kind: "dir" | "symlink" | "other"; target?: string }
export type ListHostDir = (dir: string) => HostDirEntry[] | null

/**
 * Null when the folder does not exist or is not a folder. Any other error
 * stops the sandbox: a folder DAX cannot list cannot be rebuilt, and falling
 * back to the plain root bind would quietly expose stores created mid-run.
 */
export function listHostDir(dir: string): HostDirEntry[] | null {
  try {
    if (!lstatSync(dir).isDirectory()) return null
  } catch (error) {
    if (isMissingPathError(error)) return null
    throw inspectionFailure(dir, error)
  }
  try {
    return readdirSync(dir, { withFileTypes: true }).map((entry) => {
      if (entry.isSymbolicLink())
        return { name: entry.name, kind: "symlink", target: readlinkSync(join(dir, entry.name)) }
      return { name: entry.name, kind: entry.isDirectory() ? "dir" : "other" }
    })
  } catch (error) {
    throw inspectionFailure(dir, error)
  }
}

/** The real path, or the path itself when it does not exist yet. */
function realOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch (error) {
    if (isMissingPathError(error)) return path
    throw inspectionFailure(path, error)
  }
}

function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`)
}

/**
 * Rebuild the folders that hold credential stores (the home folder, ~/.config,
 * ~/.cargo, and so on) from what they contained when the run started.
 *
 * Masks alone only hide stores that exist at plan time: through the read-only
 * root bind, a ~/.aws the host creates mid-run would be readable. Here each of
 * those folders becomes an empty tmpfs, and its children at plan time are put
 * back read-only, except the credential stores themselves. Anything the host
 * adds to these folders during the run, a new credential store included, never
 * appears inside the sandbox. A child that is a symlink is recreated as the
 * same symlink. `-try` binds tolerate a child deleted before bwrap starts.
 *
 * Paths are worked out from the home folder's real location, because bwrap
 * does not follow symlinks in mount destinations.
 *
 * Remaining limit: a credential store under a symlinked folder that points
 * outside these folders (say ~/.config -> /dotfiles/config) is masked only if
 * it exists at plan time, through linuxSecretMasks.
 */
export function linuxGuardedHome(
  sensitive: SensitiveReadPath[],
  home: string,
  listDir: ListHostDir = listHostDir,
): { args: string[]; guarded: Set<string>; hidden: Set<string> } {
  const realHome = realOrSelf(home)
  const toReal = (path: string) => (isWithin(path, home) ? realHome + path.slice(home.length) : path)
  const hidden = new Set(sensitive.map((entry) => toReal(entry.path)).filter((path) => isWithin(path, realHome)))

  // Every folder between the home folder and a credential store, home included.
  const candidates = new Set<string>()
  for (const path of hidden) {
    for (let dir = posix.dirname(path); isWithin(dir, realHome); dir = posix.dirname(dir)) {
      candidates.add(dir)
      if (dir === realHome) break
    }
  }

  // Parents first, so each folder's tmpfs exists before its children go back in.
  // A folder is rebuilt only if it is a real directory under a rebuilt parent;
  // a symlinked folder stays a symlink and its target is left to the masks.
  const listings = new Map<string, HostDirEntry[]>()
  for (const dir of [...candidates].sort((a, b) => a.split("/").length - b.split("/").length)) {
    if (dir !== realHome && !listings.has(posix.dirname(dir))) continue
    if (dir !== realHome && listings.get(posix.dirname(dir))!.find((e) => e.name === posix.basename(dir))?.kind !== "dir")
      continue
    const entries = listDir(dir)
    if (entries) listings.set(dir, entries)
  }

  const args: string[] = []
  for (const [dir, entries] of listings) {
    args.push("--tmpfs", dir)
    for (const entry of entries) {
      const child = posix.join(dir, entry.name)
      if (hidden.has(child) || listings.has(child)) continue
      if (entry.kind === "symlink" && entry.target !== undefined) args.push("--symlink", entry.target, child)
      else args.push("--ro-bind-try", child, child)
    }
  }
  return { args, guarded: new Set(listings.keys()), hidden }
}

/**
 * bubblewrap masks for the credential stores that exist on this host.
 *
 * bwrap must create a mount point for every mask, and it cannot create one
 * inside the read-only host bind, so masking a path that does not exist fails
 * the whole sandbox. A missing store has nothing to read, and the worker cannot
 * create it because the host root is read-only inside the sandbox, so skipping
 * it costs no isolation.
 *
 * Masks target the resolved path and use the type found on disk rather than the
 * deny-list's expected type: a symlinked store (a dotfiles-managed ~/.aws, say)
 * is hidden at its real location, which also hides it through the symlink, and
 * a store that is a file where a dir was expected still gets masked.
 *
 * Masks are fixed when the plan is built. Stores inside the home folder are
 * also covered for the rest of the run by linuxGuardedHome, which keeps
 * anything created mid-run out of the sandbox.
 */
export function linuxSecretMasks(
  sensitive: SensitiveReadPath[],
  inspect: InspectHostPath = inspectHostPath,
  /** Real paths already absent from the sandbox (left out of a rebuilt folder). */
  alreadyAbsent: (realPath: string) => boolean = () => false,
): string[] {
  const masked = new Set<string>()
  const args: string[] = []
  for (const entry of sensitive) {
    const found = inspect(entry.path)
    if (!found || masked.has(found.realPath) || alreadyAbsent(found.realPath)) continue
    masked.add(found.realPath)
    args.push(...(found.kind === "dir" ? ["--tmpfs", found.realPath] : ["--ro-bind", "/dev/null", found.realPath]))
  }
  return args
}

/**
 * The shared git dir of each checkout DAX created, as DAX resolved it from the
 * user's repository before any worker ran.
 *
 * A linked worktree's `.git` file points at that dir. The file sits inside the
 * checkout, so the worker can rewrite it, and a plan that read it would mount
 * whatever the worker named, in the worker stage or in the verification stage
 * that runs after it. Mounts come only from this registry instead, keyed by the
 * checkout's real path and filled by the code that creates checkouts.
 *
 * The dir is bound read-only in every stage. Under the private /tmp it would
 * otherwise be hidden and git would not work inside the checkout; elsewhere the
 * bind is redundant but keeps one rule for every location.
 */
const trustedCheckoutGitDirs = new Map<string, string>()

export function registerTrustedCheckout(checkoutPath: string, gitCommonDir: string): void {
  trustedCheckoutGitDirs.set(realOrSelf(checkoutPath), realOrSelf(gitCommonDir))
}

export function unregisterTrustedCheckout(checkoutPath: string): void {
  trustedCheckoutGitDirs.delete(realOrSelf(checkoutPath))
}

export function trustedCheckoutGitDir(checkoutPath: string): string | undefined {
  return trustedCheckoutGitDirs.get(realOrSelf(checkoutPath))
}

function macProfile(
  cwd: string,
  network: WorkerSandboxNetwork,
  sensitive: SensitiveReadPath[],
  statePaths: string[],
): string {
  // Writable surface: the checkout (the worker's actual work), temp dirs, and
  // the worker's own provider-state dirs (e.g. ~/.codex). The state dirs are
  // required — the external CLIs write runtime state (session, app-server
  // socket) there at init and fail closed without it. This does not widen the
  // repo guarantee: the kernel diff is still computed only from the checkout.
  const writable = [cwd, process.env.TMPDIR, "/tmp", "/private/tmp", ...statePaths]
    .filter((value): value is string => Boolean(value))
    .map((value) => `(allow file-write* (subpath "${escapeSeatbelt(resolvedSubpath(value))}"))`)
    .join("\n")

  // Layered after the global read allow: last matching rule wins in SBPL, so
  // these denies override the allow for the credential stores only. Seatbelt
  // matches the symlink-resolved path (see resolvedSubpath), so a store that
  // is a symlink, or sits under one, is denied at its resolved location too.
  // The lexical rule stays: it also covers a store created after the run starts.
  const secretDenies = [
    ...new Set(sensitive.flatMap((entry) => [entry.path, resolvedSubpath(entry.path, { strict: true })])),
  ]
    .map((path) => `(deny file-read* (subpath "${escapeSeatbelt(path)}"))`)
    .join("\n")

  return [
    "(version 1)",
    "(deny default)",
    "(allow process*)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow file-read*)",
    secretDenies,
    writable,
    network === "full" ? "(allow network*)" : "(deny network*)",
  ].join("\n")
}

export function buildWorkerSandboxPlan(input: {
  command: string[]
  cwd: string
  network: WorkerSandboxNetwork
  platform?: Platform
  which?: Which
  home?: string
  sensitive?: SensitiveReadPath[]
  /** Worker-owned state dirs (e.g. ~/.codex) that must be writable at init. */
  writableStatePaths?: string[]
  /** Host path inspection for the Linux credential masks; injectable for tests. */
  inspectPath?: InspectHostPath
  /** Host directory listing for the Linux home rebuild; injectable for tests. */
  listDir?: ListHostDir
}): WorkerSandboxPlan {
  const platform = input.platform ?? process.platform
  const which = input.which ?? Bun.which
  const sensitive = input.sensitive ?? sensitiveReadPaths(input.home)
  const statePaths = input.writableStatePaths ?? []

  if (platform === "darwin") {
    const binary = which("sandbox-exec")
    if (!binary) {
      throw new WorkerSandboxUnavailableError(
        "provider_missing",
        "DAX governed workers require macOS sandbox-exec, but it is unavailable.",
      )
    }
    return {
      provider: "seatbelt",
      command: [binary, "-p", macProfile(input.cwd, input.network, sensitive, statePaths), ...input.command],
      network: input.network,
      summary: `seatbelt; ${writeSummary(statePaths)}; secrets masked; ${input.network === "full" ? "provider network" : "network denied"}`,
    }
  }

  if (platform === "linux") {
    const binary = which("bwrap")
    if (!binary) {
      throw new WorkerSandboxUnavailableError(
        "provider_missing",
        "DAX governed workers require bubblewrap (`bwrap`) on Linux, but it is not installed.",
      )
    }
    const networkArgs = input.network === "full" ? ["--share-net"] : []
    // bwrap does not follow symlinks in mount destinations, so mount at real paths.
    const cwd = realOrSelf(input.cwd)
    const home = input.home ?? os.homedir()
    const guardedHome = linuxGuardedHome(sensitive, home, input.listDir)
    // Mask the credential stores that exist and are not already left out of a
    // rebuilt folder: symlinked stores, and any outside the home folder.
    const secretMasks = linuxSecretMasks(
      sensitive,
      input.inspectPath,
      (realPath) => guardedHome.hidden.has(realPath) && guardedHome.guarded.has(posix.dirname(realPath)),
    )
    // Re-bind the worker's own state dirs read-write over the read-only root so
    // the CLI can persist its runtime state. `-try` tolerates a dir that does
    // not exist yet on this host. Placed after the secret masks so a state path
    // is never left masked (they do not overlap the credential stores).
    const stateBinds = statePaths.flatMap((path) => {
      const real = realOrSelf(path)
      return ["--bind-try", real, real]
    })
    const gitCommonDir = trustedCheckoutGitDir(cwd)
    return {
      provider: "bwrap",
      command: [
        binary,
        "--unshare-all",
        ...networkArgs,
        "--new-session",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        // bwrap mounts binds nodev, so the host /dev seen through the root bind
        // cannot even open /dev/null (git, shells and child-process stdio all
        // need it). `--dev` gives a minimal private /dev instead.
        "--dev",
        "/dev",
        // A procfs for the worker's own PID namespace. Through the root bind,
        // the host /proc lists every host process and its command line.
        "--proc",
        "/proc",
        // The private /tmp goes on before the checkout bind. Mounted after it,
        // the empty tmpfs would cover a checkout that lives under /tmp.
        "--tmpfs",
        "/tmp",
        ...guardedHome.args,
        ...(gitCommonDir ? ["--ro-bind", gitCommonDir, gitCommonDir] : []),
        "--bind",
        cwd,
        cwd,
        ...secretMasks,
        ...stateBinds,
        "--chdir",
        cwd,
        "--",
        ...input.command,
      ],
      network: input.network,
      summary: `bubblewrap; ${writeSummary(statePaths)}; secrets masked; ${input.network === "full" ? "provider network" : "network denied"}`,
    }
  }

  throw new WorkerSandboxUnavailableError(
    "unsupported_platform",
    `DAX governed worker isolation is not available on ${platform}.`,
  )
}

function probeSandbox(plan: WorkerSandboxPlan): { exitCode: number; stderr?: string } {
  const result = Bun.spawnSync(plan.command, { stdout: "ignore", stderr: "pipe" })
  return { exitCode: result.exitCode, stderr: result.stderr.toString() }
}

/**
 * The actionable next step when governed-worker isolation is unavailable. Kept
 * with the isolation authority (not in the doctor or the CLI) so every surface
 * gives the same guidance.
 *
 * On Windows the honest answer is WSL2: inside a WSL2 distro `process.platform`
 * is "linux", so DAX governs workers via bubblewrap there automatically. Native
 * Windows isolation (an AppContainer/WSL dispatch provider) is a future addition
 * behind this same capability contract.
 */
export function isolationRemedy(platform: Platform, cause: WorkerSandboxUnavailableCause = "provider_missing"): string {
  if (cause === "inspection_failed") {
    return "DAX could not check a credential path (named above), so it will not start a worker it cannot fully isolate. Fix that path's permissions or remove it, then rerun `dax doctor`."
  }
  if (platform === "win32") {
    return "Run DAX inside WSL2 (`wsl --install`), where governed workers are isolated with bubblewrap automatically. Native Windows isolation is not yet supported."
  }
  if (platform === "linux") {
    if (cause === "probe_failed") {
      return "bubblewrap is installed but could not start a sandbox, so reinstalling it will not help. This usually means unprivileged user namespaces are blocked on this host: check `sysctl kernel.unprivileged_userns_clone` and, on Ubuntu 23.10 or later, `sysctl kernel.apparmor_restrict_unprivileged_userns`. Inside a container, the container must allow namespaces. Rerun `dax doctor` after the change."
    }
    return "Install bubblewrap (`bwrap`), for example `sudo apt install bubblewrap`, and rerun `dax doctor`."
  }
  if (platform === "darwin") {
    if (cause === "probe_failed") {
      return "sandbox-exec is present but refused the DAX sandbox profile. Check that DAX is not itself running inside another sandbox, then rerun `dax doctor`."
    }
    return "Ensure `sandbox-exec` is available (it ships with macOS) and rerun `dax doctor`."
  }
  return "Use a macOS or Linux host, or run inside WSL2 on Windows."
}

export function checkWorkerSandbox(
  input: {
    platform?: Platform
    which?: Which
    probe?: Probe
    /** Host inspection seams, so tests never read the machine's real home. */
    home?: string
    inspectPath?: InspectHostPath
    listDir?: ListHostDir
  } = {},
): WorkerSandboxCheck {
  const platform = input.platform ?? process.platform
  let plan: WorkerSandboxPlan
  try {
    plan = buildWorkerSandboxPlan({
      command: process.platform === "win32" ? ["cmd", "/c", "exit", "0"] : ["/usr/bin/true"],
      cwd: process.cwd(),
      network: "none",
      platform: input.platform,
      which: input.which,
      home: input.home,
      inspectPath: input.inspectPath,
      listDir: input.listDir,
    })
  } catch (error) {
    // Planning fails for a known cause, or else while reading the host (an
    // injected or unexpected inspection error); never report the latter as an
    // unsupported platform.
    const cause = error instanceof WorkerSandboxUnavailableError ? error.unavailableCause : "inspection_failed"
    return {
      available: false,
      cause,
      reason: error instanceof Error ? error.message : String(error),
      remedy: isolationRemedy(platform, cause),
    }
  }
  let result: { exitCode: number; stderr?: string }
  try {
    result = (input.probe ?? probeSandbox)(plan)
  } catch (error) {
    result = { exitCode: -1, stderr: error instanceof Error ? error.message : String(error) }
  }
  if (result.exitCode !== 0) {
    const diagnostic = result.stderr?.trim()
    return {
      available: false,
      cause: "probe_failed",
      reason: `DAX found ${plan.provider}, but its isolation probe failed${diagnostic ? `: ${diagnostic}` : "."}`,
      remedy: isolationRemedy(platform, "probe_failed"),
    }
  }
  return { available: true, provider: plan.provider, summary: plan.summary }
}

/**
 * True while any process in the group still exists. `kill(-pgid, 0)` delivers
 * no signal; it only asks the kernel whether the group is still addressable.
 */
export function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Terminate anything still alive in a worker's process group.
 *
 * Workers spawn descendants DAX never handles directly: an agent's own
 * runtime, a language kernel, a retry loop mid-flight. Signalling the direct
 * child leaves those running. On darwin this is the entire containment story,
 * since `sandbox-exec` has no equivalent of bubblewrap's `--die-with-parent`;
 * on linux it backs up the PID namespace rather than replacing it.
 *
 * Delegates to `Shell.killTree` so DAX keeps exactly one process-tree kill
 * path, including its Windows `taskkill /t` branch and its direct-child
 * fallback for when the group signal is refused.
 *
 * Returns whether anything actually needed reaping.
 */
async function reapWorkerGroup(proc: Bun.Subprocess): Promise<boolean> {
  const pgid = proc.pid
  if (!processGroupAlive(pgid)) return false
  await Shell.killTree(proc, { exited: () => !processGroupAlive(pgid) })
  return true
}

/**
 * Spawn a command as its own process-group leader and supervise it to a
 * terminal state, guaranteeing the group is empty before returning.
 *
 * This is where P0.0 gate 5 is asserted: no worker descendant may survive the
 * call, on clean exit, on timeout, or on a throw. It is kept separate from
 * sandbox planning so that guarantee stays testable on a host with no
 * platform sandbox installed.
 */
export async function runSupervisedProcess(input: {
  command: string[]
  cwd: string
  env: Record<string, string | undefined>
  timeoutMs: number
}): Promise<{
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
  reapedDescendants: boolean
}> {
  const proc = Bun.spawn(input.command, {
    cwd: input.cwd,
    env: input.env,
    stdout: "pipe",
    stderr: "pipe",
    // setsid(): the worker leads its own process group and session, so DAX can
    // signal the whole tree rather than only the wrapper it spawned directly.
    detached: true,
  })
  const stdout = readBoundedOutput(proc.stdout, 20_000)
  const stderr = readBoundedOutput(proc.stderr, 20_000)
  let timedOut = false
  // Escalation runs on its own timer and is deliberately not gated on
  // `proc.exited`: a child that ignores SIGTERM is precisely the case where
  // that promise never settles, so a timeout that waits on it hangs forever.
  const timeout = setTimeout(() => {
    timedOut = true
    void reapWorkerGroup(proc)
  }, input.timeoutMs)

  try {
    const exitCode = await proc.exited
    // Runs after clean completion too: a worker can exit zero and still leave
    // behind a kernel it started.
    //
    // Order matters. This must stay before the stdout/stderr awaits: an
    // orphaned descendant inherits the pipes, so those streams do not close
    // while it lives and awaiting them first would block until the timeout.
    const reapedDescendants = await reapWorkerGroup(proc)
    return {
      exitCode,
      stdout: await stdout,
      stderr: await stderr,
      timedOut,
      reapedDescendants,
    }
  } finally {
    clearTimeout(timeout)
    // Nothing may outlive this call, including when the awaits above throw.
    await reapWorkerGroup(proc)
  }
}

export async function runSandboxedCommand(input: {
  command: string[]
  cwd: string
  env: Record<string, string | undefined>
  timeoutMs: number
  network: WorkerSandboxNetwork
  /** Worker-owned state dirs (e.g. ~/.codex) that must be writable at init. */
  writableStatePaths?: string[]
}): Promise<{
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
  reapedDescendants: boolean
  sandboxProvider: WorkerSandboxProvider
}> {
  const plan = buildWorkerSandboxPlan(input)
  const result = await runSupervisedProcess({
    command: plan.command,
    cwd: input.cwd,
    env: input.env,
    timeoutMs: input.timeoutMs,
  })
  return { ...result, sandboxProvider: plan.provider }
}

export async function readBoundedOutput(stream: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let output = ""
  let truncated = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = decoder.decode(value, { stream: true })
    const remaining = max - output.length
    if (remaining > 0) output += chunk.slice(0, remaining)
    if (chunk.length > remaining) truncated = true
  }
  const tail = decoder.decode()
  const remaining = max - output.length
  if (remaining > 0) output += tail.slice(0, remaining)
  if (tail.length > remaining) truncated = true
  return truncated ? `${output}\n...[truncated]` : output
}

function verificationEnv(): Record<string, string | undefined> {
  const allowed = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TERM", "NO_COLOR"]
  return Object.fromEntries(allowed.map((name) => [name, process.env[name]]).filter(([, value]) => Boolean(value)))
}

export function sandboxedCheckStatus(result: { exitCode: number; timedOut: boolean }): CheckResult["status"] {
  if (result.timedOut) return "timed_out"
  return result.exitCode === 0 ? "passed" : "failed"
}

export async function runSandboxedWorkerCheck(check: CheckDefinition): Promise<CheckResult> {
  const binding = bindVerificationCommand({ runner: "sandboxed", check, executor: runSandboxedWorkerCheck })
  const started = Date.now()
  const startedAt = new Date(started).toISOString()
  // Outside the try: an identity rejection is not a check result.
  requireVerificationCommandCapability({ binding, runner: "sandboxed", check, executor: runSandboxedWorkerCheck })
  try {
    const result = await runSandboxedCommand({
      command: [check.command, ...check.args],
      cwd: check.cwd,
      env: { ...verificationEnv(), CI: "1" },
      timeoutMs: check.timeoutMs,
      network: "none",
    })
    return {
      id: check.id,
      kind: check.kind,
      label: `${check.label} (${result.sandboxProvider})`,
      command: [check.command, ...check.args].join(" "),
      cwd: check.cwd,
      required: check.required,
      risk: check.risk,
      exitCode: result.exitCode,
      status: sandboxedCheckStatus(result),
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      stdoutPreview: result.stdout,
      stderrPreview: result.stderr,
    }
  } catch (error) {
    return {
      id: check.id,
      kind: check.kind,
      label: check.label,
      command: [check.command, ...check.args].join(" "),
      cwd: check.cwd,
      required: check.required,
      risk: check.risk,
      exitCode: null,
      status: "error",
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      stdoutPreview: "",
      stderrPreview: error instanceof Error ? error.message : String(error),
    }
  }
}

registerVerificationRunner("sandboxed", runSandboxedWorkerCheck)
