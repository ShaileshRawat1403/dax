import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  buildWorkerSandboxPlan,
  checkWorkerSandbox,
  isolationRemedy,
  linuxGuardedHome,
  linuxSecretMasks,
  readBoundedOutput,
  runSupervisedProcess,
  sandboxedCheckStatus,
  sensitiveReadPaths,
  tmpGitCommonDir,
  type HostDirEntry,
} from "./worker-sandbox"

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const supervise = (script: string, timeoutMs = 5_000) =>
  runSupervisedProcess({
    command: ["sh", "-c", script],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH },
    timeoutMs,
  })

// Governed workers fail closed on native Windows; these exercise the POSIX
// process-group supervisor used by the supported macOS and Linux providers.
const posixProcessGroupTest = test.skipIf(process.platform === "win32")

const found = (binary: string) => `/usr/bin/${binary}`

describe("worker sandbox", () => {
  test("confines macOS writes while preserving provider network", () => {
    const plan = buildWorkerSandboxPlan({
      command: ["claude", "-p", "task"],
      cwd: "/repo/checkout",
      network: "full",
      platform: "darwin",
      which: found,
    })

    expect(plan.provider).toBe("seatbelt")
    expect(plan.command.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"])
    expect(plan.command[2]).toContain('(allow file-write* (subpath "/repo/checkout"))')
    if (process.env.TMPDIR) {
      // Seatbelt subpath matching is symlink-resolved: the raw /var/folders
      // form never matches the kernel path (/private/var/folders), so the
      // profile must carry the resolved form for tmp writes to work.
      expect(plan.command[2]).toContain(`(subpath "${realpathSync(process.env.TMPDIR)}")`)
    }
    expect(plan.command[2]).toContain("(allow network*)")
    expect(plan.command.slice(-3)).toEqual(["claude", "-p", "task"])
  })

  test.skipIf(process.platform === "win32")("macOS profile carries symlink-resolved subpaths for not-yet-existing state dirs", () => {
    const plan = buildWorkerSandboxPlan({
      command: ["gemini", "--skip-trust", "-p", "task"],
      cwd: "/repo/checkout",
      network: "full",
      platform: "darwin",
      which: found,
      // Simulates the gemini isolated home: under a symlinked root (/tmp),
      // deeper than anything that exists yet.
      writableStatePaths: ["/tmp/dax-test/state"],
    })
    const profile = plan.command[2]
    // /tmp -> /private/tmp: the resolved form is what Seatbelt matches.
    expect(profile).toContain(`(subpath "${realpathSync("/tmp")}/dax-test/state")`)
    expect(profile).toContain('(subpath "/repo/checkout")')
  })

  test("denies verification network on macOS", () => {
    const plan = buildWorkerSandboxPlan({
      command: ["bun", "test"],
      cwd: "/repo/checkout",
      network: "none",
      platform: "darwin",
      which: found,
    })
    expect(plan.command[2]).toContain("(deny network*)")
  })

  test("uses a read-only host with a writable checkout on Linux", () => {
    const plan = buildWorkerSandboxPlan({
      command: ["codex", "exec", "task"],
      cwd: "/repo/checkout",
      network: "full",
      platform: "linux",
      which: found,
    })
    expect(plan.command).toContain("--ro-bind")
    expect(plan.command).toContain("--bind")
    expect(plan.command).toContain("--share-net")
    expect(plan.command.slice(-3)).toEqual(["codex", "exec", "task"])
  })

  test("fails closed on Windows and points to WSL2", () => {
    const result = checkWorkerSandbox({ platform: "win32", which: found, probe: () => ({ exitCode: 0 }) })
    expect(result.available).toBeFalse()
    if (!result.available) {
      expect(result.cause).toBe("unsupported_platform")
      expect(result.reason).toContain("not available")
      expect(result.remedy).toContain("WSL2")
    }
  })

  test("fails closed when the required provider is missing, with an install remedy", () => {
    const result = checkWorkerSandbox({ platform: "linux", which: () => null, probe: () => ({ exitCode: 0 }) })
    expect(result.available).toBeFalse()
    if (!result.available) {
      expect(result.cause).toBe("provider_missing")
      expect(result.reason).toContain("bubblewrap")
      expect(result.remedy).toContain("Install bubblewrap")
    }
  })

  test("fails closed when an installed provider cannot apply isolation", () => {
    const result = checkWorkerSandbox({
      platform: "darwin",
      which: found,
      probe: () => ({ exitCode: 71, stderr: "sandbox_apply: Operation not permitted" }),
    })
    expect(result.available).toBeFalse()
    if (!result.available) {
      expect(result.cause).toBe("probe_failed")
      expect(result.reason).toContain("isolation probe failed")
      expect(result.remedy).not.toContain("Ensure `sandbox-exec` is available")
    }
  })

  test("does not tell a Linux host with bwrap installed to install it again", () => {
    const missing = checkWorkerSandbox({ platform: "linux", which: () => null })
    const failing = checkWorkerSandbox({
      platform: "linux",
      which: found,
      probe: () => ({ exitCode: 1, stderr: "bwrap: setting up uid map: Permission denied" }),
    })
    expect(missing.available || failing.available).toBeFalse()
    if (!missing.available && !failing.available) {
      expect(failing.cause).toBe("probe_failed")
      expect(failing.reason).toContain("setting up uid map")
      expect(failing.remedy).not.toContain("Install bubblewrap")
      expect(failing.remedy).toContain("user namespaces")
      expect(failing.remedy).not.toBe(missing.remedy)
    }
  })

  test("treats a probe that cannot be spawned as a failed probe", () => {
    const result = checkWorkerSandbox({
      platform: "linux",
      which: found,
      probe: () => {
        throw new Error("EACCES")
      },
    })
    expect(result.available).toBeFalse()
    if (!result.available) expect(result.cause).toBe("probe_failed")
  })

  test("isolationRemedy gives a platform-specific, actionable next step", () => {
    expect(isolationRemedy("win32")).toContain("WSL2")
    expect(isolationRemedy("linux")).toContain("bwrap")
    expect(isolationRemedy("darwin")).toContain("sandbox-exec")
  })

  test("reports a provider only after its isolation probe succeeds", () => {
    const result = checkWorkerSandbox({
      platform: "linux",
      which: found,
      probe: () => ({ exitCode: 0 }),
    })
    expect(result).toEqual({
      available: true,
      provider: "bwrap",
      summary: "bubblewrap; checkout-only writes; secrets masked; network denied",
    })
  })

  // C1: a governed worker can read the whole disk except known credential
  // stores. These pin the deny-list so the confidentiality boundary cannot
  // silently regress back to a fully readable home directory.

  test("masks credential stores from macOS reads while leaving the checkout readable", () => {
    const plan = buildWorkerSandboxPlan({
      command: ["claude", "-p", "task"],
      cwd: "/repo/checkout",
      network: "full",
      platform: "darwin",
      which: found,
      home: "/home/tester",
    })
    const profile = plan.command[2]
    expect(profile).toContain('(deny file-read* (subpath "/home/tester/.ssh"))')
    expect(profile).toContain('(deny file-read* (subpath "/home/tester/.aws"))')
    expect(profile).toContain('(deny file-read* (subpath "/home/tester/.git-credentials"))')
    // The worker's own config dirs stay readable, or provider auth breaks.
    expect(profile).not.toContain("/home/tester/.codex")
    expect(profile).not.toContain("/home/tester/.claude")
    expect(profile).not.toContain("/home/tester/.gemini")
    // The checkout is still readable and writable.
    expect(profile).toContain('(allow file-write* (subpath "/repo/checkout"))')
    expect(plan.summary).toContain("secrets masked")
  })

  test("masks credential stores from Linux reads with tmpfs and /dev/null binds", () => {
    const present = new Set(["/home/tester/.ssh", "/home/tester/.git-credentials"])
    const plan = buildWorkerSandboxPlan({
      command: ["codex", "exec", "task"],
      cwd: "/repo/checkout",
      network: "full",
      platform: "linux",
      which: found,
      home: "/home/tester",
      inspectPath: (path) =>
        present.has(path) ? { kind: path.endsWith(".ssh") ? "dir" : "file", realPath: path } : null,
    })
    // Directory secret: shadowed by an empty tmpfs.
    const sshIndex = plan.command.indexOf("/home/tester/.ssh")
    expect(sshIndex).toBeGreaterThan(-1)
    expect(plan.command[sshIndex - 1]).toBe("--tmpfs")
    // File secret: shadowed by /dev/null.
    const credIndex = plan.command.indexOf("/home/tester/.git-credentials")
    expect(plan.command.slice(credIndex - 2, credIndex)).toEqual(["--ro-bind", "/dev/null"])
    // Worker config dirs remain readable through the host bind.
    expect(plan.command).not.toContain("/home/tester/.codex")
    // The checkout bind survives ahead of the chdir.
    expect(plan.command).toContain("--bind")
    expect(plan.command).toContain("/repo/checkout")
  })

  // Linux startup on a clean home: bwrap must create a mount point for every
  // mask and cannot do so inside the read-only root, so a mask for a path that
  // does not exist fails the whole sandbox. Real-bwrap coverage lives in
  // worker-sandbox.linux.test.ts.

  test("skips Linux masks for credential stores that do not exist", () => {
    const plan = buildWorkerSandboxPlan({
      command: ["true"],
      cwd: "/repo/checkout",
      network: "none",
      platform: "linux",
      which: found,
      home: "/home/tester",
      inspectPath: () => null,
    })
    expect(plan.command.some((arg) => arg.startsWith("/home/tester"))).toBeFalse()
  })

  test("masks a symlinked credential store at its real location, using the type found on disk", () => {
    const masks = linuxSecretMasks(
      [
        { path: "/home/tester/.aws", kind: "dir" },
        { path: "/home/tester/.cargo/credentials", kind: "file" },
        { path: "/home/tester/.config/gcloud", kind: "dir" },
      ],
      (path) => {
        if (path === "/home/tester/.aws") return { kind: "dir", realPath: "/data/dotfiles/aws" }
        // The deny-list expects a file, but the host has a directory here.
        if (path === "/home/tester/.cargo/credentials") return { kind: "dir", realPath: path }
        // A second symlink to an already-masked location is not masked twice.
        if (path === "/home/tester/.config/gcloud") return { kind: "dir", realPath: "/data/dotfiles/aws" }
        return null
      },
    )
    expect(masks).toEqual(["--tmpfs", "/data/dotfiles/aws", "--tmpfs", "/home/tester/.cargo/credentials"])
  })

  test("gives Linux workers a private /dev and mounts the private /tmp before the checkout", () => {
    const plan = buildWorkerSandboxPlan({
      command: ["true"],
      cwd: "/tmp/repo/.dax/worker-checkouts/run",
      network: "none",
      platform: "linux",
      which: found,
      inspectPath: () => null,
    })
    const devIndex = plan.command.indexOf("--dev")
    expect(plan.command[devIndex + 1]).toBe("/dev")
    const tmpIndex = plan.command.indexOf("/tmp")
    const bindIndex = plan.command.indexOf("--bind")
    expect(plan.command[tmpIndex - 1]).toBe("--tmpfs")
    // Mounted after the checkout, the empty tmpfs would cover a checkout under /tmp.
    expect(tmpIndex).toBeLessThan(bindIndex)
  })

  test("binds a worktree's shared git dir read-only when it lives under /tmp", () => {
    const repo = mkdtempSync(join("/tmp", "dax-gitdir-"))
    try {
      const gitDir = join(repo, ".git")
      const checkout = join(repo, ".dax", "worker-checkouts", "run")
      mkdirSync(join(gitDir, "worktrees", "run"), { recursive: true })
      mkdirSync(checkout, { recursive: true })
      writeFileSync(join(gitDir, "worktrees", "run", "commondir"), "../..\n")
      writeFileSync(join(checkout, ".git"), `gitdir: ${join(gitDir, "worktrees", "run")}\n`)
      const realGitDir = realpathSync(gitDir)
      expect(tmpGitCommonDir(checkout)).toBe(realGitDir)

      const plan = buildWorkerSandboxPlan({
        command: ["true"],
        cwd: checkout,
        network: "none",
        platform: "linux",
        which: found,
        inspectPath: () => null,
      })
      const idx = plan.command.indexOf(realGitDir)
      expect(plan.command.slice(idx - 1, idx + 2)).toEqual(["--ro-bind", realGitDir, realGitDir])
      expect(idx).toBeGreaterThan(plan.command.indexOf("/tmp"))
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  test("gives Linux workers their own /proc so host processes stay out of view", () => {
    const plan = buildWorkerSandboxPlan({
      command: ["true"],
      cwd: "/repo/checkout",
      network: "none",
      platform: "linux",
      which: found,
      inspectPath: () => null,
    })
    const idx = plan.command.indexOf("--proc")
    expect(plan.command[idx + 1]).toBe("/proc")
  })

  test("rebuilds the folders that hold credential stores from their contents at start", () => {
    const listing: Record<string, HostDirEntry[]> = {
      "/h": [
        { name: ".ssh", kind: "dir" },
        { name: ".netrc", kind: "other" },
        { name: ".config", kind: "dir" },
        { name: "code", kind: "dir" },
        { name: ".zshrc", kind: "symlink", target: "dotfiles/zshrc" },
      ],
      "/h/.config": [
        { name: "gh", kind: "dir" },
        { name: "git", kind: "dir" },
      ],
    }
    const result = linuxGuardedHome(sensitiveReadPaths("/h"), "/h", (dir) => listing[dir] ?? null)
    expect(result.args).toEqual([
      "--tmpfs",
      "/h",
      "--ro-bind-try",
      "/h/code",
      "/h/code",
      "--symlink",
      "dotfiles/zshrc",
      "/h/.zshrc",
      "--tmpfs",
      "/h/.config",
      "--ro-bind-try",
      "/h/.config/git",
      "/h/.config/git",
    ])
    expect([...result.guarded]).toEqual(["/h", "/h/.config"])
  })

  test("leaves a symlinked folder as a symlink instead of rebuilding it", () => {
    const listing: Record<string, HostDirEntry[]> = {
      "/h": [{ name: ".config", kind: "symlink", target: "/dotfiles/config" }],
      "/dotfiles/config": [{ name: "gh", kind: "dir" }],
    }
    const result = linuxGuardedHome(sensitiveReadPaths("/h"), "/h", (dir) => listing[dir] ?? null)
    expect(result.args).toEqual(["--tmpfs", "/h", "--symlink", "/dotfiles/config", "/h/.config"])
    expect(result.guarded.has("/h/.config")).toBeFalse()
  })

  test.skipIf(process.platform === "win32")("denies a symlinked credential store on macOS at its resolved location too", () => {
    const root = mkdtempSync(join("/var/tmp", "dax-mac-deny-"))
    try {
      const home = join(root, "home")
      const real = join(root, "dotfiles", "aws")
      mkdirSync(home, { recursive: true })
      mkdirSync(real, { recursive: true })
      symlinkSync(real, join(home, ".aws"))
      const plan = buildWorkerSandboxPlan({
        command: ["claude"],
        cwd: "/repo/checkout",
        network: "full",
        platform: "darwin",
        which: found,
        home,
      })
      const profile = plan.command[2]
      expect(profile).toContain(`(deny file-read* (subpath "${join(home, ".aws")}"))`)
      expect(profile).toContain(`(deny file-read* (subpath "${realpathSync(real)}"))`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("adds no git dir bind for checkouts outside /tmp", () => {
    expect(tmpGitCommonDir("/repo/checkout")).toBeNull()
  })

  // C1 sequel: the worker's own state dir (e.g. ~/.codex) must be writable at
  // init or the CLI fails closed. These pin that the allowance reaches the
  // profile without re-opening the repo guarantee.

  test("makes the worker state dir writable on macOS without widening the summary claim", () => {
    const plan = buildWorkerSandboxPlan({
      command: ["codex", "exec", "task"],
      cwd: "/repo/checkout",
      network: "full",
      platform: "darwin",
      which: found,
      home: "/home/tester",
      writableStatePaths: ["/home/tester/.codex"],
    })
    const profile = plan.command[2]
    // The state dir appears as a writable subpath. Its exact prefix is the
    // kernel-resolved realpath (symlinks AND firmlinks: /home lives on the APFS
    // data volume here), so match on the tail, not a literal path.
    expect(profile).toMatch(/\(allow file-write\* \(subpath "[^"]*\.codex"\)\)/)
    expect(profile).toContain('(allow file-write* (subpath "/repo/checkout"))')
    expect(plan.summary).toContain("worker-state writes")
  })

  test("binds the worker state dir read-write on Linux with a tolerant bind", () => {
    const plan = buildWorkerSandboxPlan({
      command: ["codex", "exec", "task"],
      cwd: "/repo/checkout",
      network: "full",
      platform: "linux",
      which: found,
      home: "/home/tester",
      writableStatePaths: ["/home/tester/.codex"],
    })
    const idx = plan.command.indexOf("/home/tester/.codex")
    expect(idx).toBeGreaterThan(-1)
    expect(plan.command[idx - 1]).toBe("--bind-try")
  })

  test("keeps the checkout-only summary when the worker needs no state dir", () => {
    const plan = buildWorkerSandboxPlan({
      command: ["claude", "-p", "task"],
      cwd: "/repo/checkout",
      network: "full",
      platform: "darwin",
      which: found,
    })
    expect(plan.summary).toContain("checkout-only writes")
  })

  test("exposes the deny-list as a pure, injectable function", () => {
    const paths = sensitiveReadPaths("/home/tester")
    expect(paths).toContainEqual({ path: "/home/tester/.ssh", kind: "dir" })
    expect(paths).toContainEqual({ path: "/home/tester/.git-credentials", kind: "file" })
    expect(paths.every((p) => p.path.startsWith("/home/tester/"))).toBeTrue()
  })

  test("records timeouts distinctly from ordinary command failures", () => {
    expect(sandboxedCheckStatus({ exitCode: 0, timedOut: true })).toBe("timed_out")
    expect(sandboxedCheckStatus({ exitCode: 1, timedOut: false })).toBe("failed")
    expect(sandboxedCheckStatus({ exitCode: 0, timedOut: false })).toBe("passed")
  })

  test("drains command output while retaining a bounded preview", async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("abc"))
        controller.enqueue(encoder.encode("def"))
        controller.close()
      },
    })
    expect(await readBoundedOutput(stream, 5)).toBe("abcde\n...[truncated]")
  })

  test("does not label exact-boundary output as truncated", async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("abc"))
        controller.enqueue(encoder.encode("de"))
        controller.close()
      },
    })
    expect(await readBoundedOutput(stream, 5)).toBe("abcde")
  })

  // P0.0 gate 5: no worker descendant may survive the call, on any exit path.

  posixProcessGroupTest("kills a descendant the worker leaves behind after exiting cleanly", async () => {
    // P0.0 T5. The worker exits zero while a kernel it started keeps running.
    // Signalling only the direct child misses it.
    const result = await supervise("sleep 60 >/dev/null 2>&1 & echo $!; exit 0")
    const descendant = Number(result.stdout.trim())

    expect(result.exitCode).toBe(0)
    expect(result.reapedDescendants).toBe(true)
    expect(alive(descendant)).toBe(false)
  })

  posixProcessGroupTest("does not hang when a timed-out worker ignores SIGTERM", async () => {
    // P0.0 T4, the case that stayed open: SIGTERM alone left descendants alive
    // for minutes. Escalation cannot wait on the process, because the process
    // is what is refusing to exit. Returning at all is the assertion.
    const started = Date.now()
    const result = await supervise("trap '' TERM; sleep 60", 300)

    expect(result.timedOut).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  posixProcessGroupTest("returns captured output even when a descendant holds the pipes open", async () => {
    // An orphan inherits stdout, so the stream stays open while it lives.
    // Reaping has to happen before the output is awaited or this blocks until
    // the timeout.
    const started = Date.now()
    const result = await supervise("sleep 60 & echo parent-done; exit 0", 30_000)

    expect(result.stdout).toContain("parent-done")
    expect(result.timedOut).toBe(false)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  test("reports no reaping when the worker leaves nothing behind", async () => {
    // Guards the evidence signal against false positives: a clean run must not
    // claim descendants were killed.
    const result = await supervise("echo clean; exit 0")

    expect(result.stdout).toContain("clean")
    expect(result.exitCode).toBe(0)
    expect(result.timedOut).toBe(false)
    expect(result.reapedDescendants).toBe(false)
  })
})
