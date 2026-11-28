import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { join } from "node:path"
import { buildWorkerSandboxPlan } from "./worker-sandbox"

/**
 * Real-bubblewrap coverage for Linux worker startup.
 *
 * The unit tests in worker-sandbox.test.ts stub the probe, which is how a
 * sandbox that could not start on any clean Linux home shipped unnoticed.
 * These run the actual bwrap binary against disposable homes and repos.
 *
 * They run on Linux whenever bwrap is on PATH. A host whose kernel blocks
 * unprivileged user namespaces cannot run bwrap at all; there they skip with a
 * logged reason, unless DAX_REQUIRE_REAL_SANDBOX=1 (set in CI), which turns the
 * skip into a failure so the coverage can never silently disappear.
 */

const bwrap = process.platform === "linux" ? Bun.which("bwrap") : null
const required = process.env.DAX_REQUIRE_REAL_SANDBOX === "1"

function hostCanRunBwrap(): { ok: boolean; detail: string } {
  if (!bwrap) return { ok: false, detail: "bwrap is not on PATH" }
  const result = Bun.spawnSync([bwrap, "--ro-bind", "/", "/", "--unshare-all", "/usr/bin/true"], {
    stdout: "ignore",
    stderr: "pipe",
  })
  return { ok: result.exitCode === 0, detail: result.stderr.toString().trim() }
}

const host = process.platform === "linux" ? hostCanRunBwrap() : { ok: false, detail: "not Linux" }
if (required && !host.ok) {
  test("real bubblewrap is available", () => {
    throw new Error(`DAX_REQUIRE_REAL_SANDBOX=1 but bwrap cannot run here: ${host.detail}`)
  })
}
if (!host.ok && process.platform === "linux") {
  console.warn(`skipping real-bwrap worker sandbox tests: ${host.detail}`)
}

const realBwrap = describe.skipIf(!host.ok)

// Scratch roots: one outside /tmp (where most real repos and homes live) and
// one under /tmp (the private-/tmp case). /var/tmp is a standard temp location
// that the sandbox does not replace.
// Created on first use so the file is inert on macOS and Windows.
const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function scratch(underTmp: boolean, prefix: string) {
  const dir = mkdtempSync(join(underTmp ? "/tmp" : "/var/tmp", prefix))
  roots.push(dir)
  return dir
}

function git(repo: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
}

/** A repo with one commit and a DAX-style linked worktree checkout. */
function repoWithCheckout(underTmp: boolean) {
  const repo = scratch(underTmp, "dax-repo-")
  git(repo, "init", "-q")
  writeFileSync(join(repo, "README.md"), "hello\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  const checkout = join(repo, ".dax", "worker-checkouts", "run")
  mkdirSync(join(repo, ".dax", "worker-checkouts"), { recursive: true })
  git(repo, "worktree", "add", "-q", "--detach", checkout, "HEAD")
  return checkout
}

/** A repo with a checkout inside the given folder (for repos under the home folder). */
function repoWithCheckoutIn(parent: string) {
  const repo = join(parent, "code", "repo")
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q")
  writeFileSync(join(repo, "README.md"), "hello\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  const checkout = join(repo, ".dax", "worker-checkouts", "run")
  mkdirSync(dirname(checkout), { recursive: true })
  git(repo, "worktree", "add", "-q", "--detach", checkout, "HEAD")
  return checkout
}

function runInSandbox(cwd: string, home: string, script: string) {
  const plan = buildWorkerSandboxPlan({ command: ["sh", "-c", script], cwd, network: "none", home })
  const result = Bun.spawnSync(plan.command, {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH, HOME: home },
  })
  return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString() }
}

realBwrap("worker sandbox on real bubblewrap", () => {
  test("starts on a clean home that has none of the credential stores", () => {
    const home = scratch(false, "dax-home-")
    const checkout = repoWithCheckout(false)
    // A fresh process, so os.homedir() is the disposable home exactly as it
    // would be for a new user running `dax doctor`.
    const script = `import { checkWorkerSandbox } from ${JSON.stringify(join(import.meta.dir, "worker-sandbox.ts"))}
console.log(JSON.stringify(checkWorkerSandbox()))`
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: checkout,
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH, HOME: home },
    })
    const check = JSON.parse(result.stdout.toString().trim() || "{}")
    expect(check).toMatchObject({ available: true, provider: "bwrap" })
  })

  test("keeps credential stores that do exist unreadable, including through a symlink", () => {
    const home = scratch(false, "dax-home-")
    mkdirSync(join(home, ".ssh"))
    writeFileSync(join(home, ".ssh", "id_ed25519"), "SECRET-SSH\n")
    writeFileSync(join(home, ".netrc"), "SECRET-NETRC\n")
    const awsReal = scratch(false, "aws-real-")
    writeFileSync(join(awsReal, "credentials"), "SECRET-AWS\n")
    symlinkSync(awsReal, join(home, ".aws"))
    const checkout = repoWithCheckout(false)

    const result = runInSandbox(
      checkout,
      home,
      `cat ${home}/.ssh/id_ed25519 ${home}/.netrc ${home}/.aws/credentials ${awsReal}/credentials 2>&1; echo DONE`,
    )
    expect(result.output).toContain("DONE")
    expect(result.output).not.toContain("SECRET-")
  })

  test("lets the worker write its checkout and use git and /dev/null", () => {
    const home = scratch(false, "dax-home-")
    const checkout = repoWithCheckout(false)
    const result = runInSandbox(checkout, home, "echo x > /dev/null && echo change > out.txt && git status --short")
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain("out.txt")
  })

  test("works for a checkout under /tmp while keeping the host /tmp private", () => {
    const home = scratch(false, "dax-home-")
    const marker = scratch(true, "dax-host-")
    writeFileSync(join(marker, "private.txt"), "HOST-TMP-PRIVATE\n")
    const checkout = repoWithCheckout(true)
    const result = runInSandbox(
      checkout,
      home,
      `echo change > out.txt && git status --short && cat ${marker}/private.txt 2>&1; true`,
    )
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain("out.txt")
    expect(result.output).not.toContain("HOST-TMP-PRIVATE")
  })

  test("hides host processes and their command lines", () => {
    const home = scratch(false, "dax-home-")
    const checkout = repoWithCheckout(false)
    const host = Bun.spawn(["sh", "-c", "sleep 30; : HOST-ARGV-SECRET"], { stdout: "ignore", stderr: "ignore" })
    try {
      // The marker really is visible on the host, so its absence below means something.
      expect(Bun.spawnSync(["cat", `/proc/${host.pid}/cmdline`]).stdout.toString()).toContain("HOST-ARGV-SECRET")
      const result = runInSandbox(
        checkout,
        home,
        `cat /proc/${host.pid}/cmdline 2>&1; cat /proc/*/cmdline 2>/dev/null | tr '\\0' ' '; echo DONE`,
      )
      expect(result.output).toContain("DONE")
      expect(result.output).not.toContain("HOST-ARGV-SECRET")
    } finally {
      host.kill()
    }
  })

  test("keeps credential stores created during the run out of the sandbox", async () => {
    const home = scratch(false, "dax-home-")
    mkdirSync(join(home, ".config"))
    const checkout = repoWithCheckoutIn(home)
    const plan = buildWorkerSandboxPlan({
      command: [
        "sh",
        "-c",
        `sleep 1; cat ${home}/.aws/credentials ${home}/.config/gh/hosts.yml ${home}/.netrc 2>&1; ls ${home}; echo DONE`,
      ],
      cwd: checkout,
      network: "none",
      home,
    })
    const proc = Bun.spawn(plan.command, {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH, HOME: home },
    })
    await Bun.sleep(300)
    // The host creates three credential stores while the worker is running.
    mkdirSync(join(home, ".aws"))
    writeFileSync(join(home, ".aws", "credentials"), "SECRET-AWS-LATE\n")
    mkdirSync(join(home, ".config", "gh"))
    writeFileSync(join(home, ".config", "gh", "hosts.yml"), "SECRET-GH-LATE\n")
    writeFileSync(join(home, ".netrc"), "SECRET-NETRC-LATE\n")
    const output = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
    expect(await proc.exited).toBe(0)
    expect(output).toContain("DONE")
    expect(output).not.toContain("SECRET-")
  })

  test("keeps the rest of the home folder readable and a repo under it writable", () => {
    const home = scratch(false, "dax-home-")
    mkdirSync(join(home, ".local", "bin"), { recursive: true })
    writeFileSync(join(home, ".local", "bin", "tool"), "TOOLCHAIN-VISIBLE\n")
    mkdirSync(join(home, ".cargo", "bin"), { recursive: true })
    writeFileSync(join(home, ".cargo", "bin", "cargo-tool"), "CARGO-BIN-VISIBLE\n")
    writeFileSync(join(home, ".cargo", "credentials.toml"), "SECRET-CARGO\n")
    symlinkSync(join(home, ".local"), join(home, "local-link"))
    const checkout = repoWithCheckoutIn(home)
    const result = runInSandbox(
      checkout,
      home,
      `cat ${home}/.local/bin/tool ${home}/.cargo/bin/cargo-tool ${home}/local-link/bin/tool ${home}/.cargo/credentials.toml 2>&1; echo change > out.txt && git status --short`,
    )
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain("TOOLCHAIN-VISIBLE")
    expect(result.output).toContain("CARGO-BIN-VISIBLE")
    expect(result.output.match(/TOOLCHAIN-VISIBLE/g)?.length).toBe(2)
    expect(result.output).toContain("out.txt")
    expect(result.output).not.toContain("SECRET-")
  })

  test("works when the home folder is reached through a symlink", () => {
    const realHome = scratch(false, "dax-realhome-")
    const links = scratch(false, "dax-links-")
    const home = join(links, "home")
    symlinkSync(realHome, home)
    mkdirSync(join(realHome, ".ssh"))
    writeFileSync(join(realHome, ".ssh", "id_ed25519"), "SECRET-SSH\n")
    const checkout = repoWithCheckoutIn(home)
    const result = runInSandbox(
      checkout,
      home,
      `cat ${home}/.ssh/id_ed25519 ${realHome}/.ssh/id_ed25519 2>&1; echo change > out.txt && git status --short`,
    )
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain("out.txt")
    expect(result.output).not.toContain("SECRET-")
  })
})
