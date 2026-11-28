import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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
})
