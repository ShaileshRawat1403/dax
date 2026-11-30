// Load the registry first: entering through worker-run alone hits an existing
// circular import (registry -> worker-run) before WorkerRunWorkflow is defined.
import "./registry"
import { afterAll, describe, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WorkerRunEffects } from "./worker-run"
import { trustedCheckoutGitDir } from "@/worker/worker-sandbox"
import { CheckoutCleanupError, checkoutGit } from "@/worker/checkout-git"

describe("worker checkout git-dir trust", () => {
  test("records the repository's git dir before the worker runs and forgets it on cleanup", async () => {
    const repo = mkdtempSync(join(tmpdir(), "dax-checkout-trust-"))
    try {
      const git = (...args: string[]) =>
        Bun.spawnSync(["git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...args])
      git("init", "-q")
      writeFileSync(join(repo, "README.md"), "hello\n")
      git("add", "-A")
      git("commit", "-q", "-m", "init")

      const checkout = await WorkerRunEffects.current.createCheckout(repo, "run-trust")
      // The trusted dir comes from the repository, not from the checkout's
      // worker-writable `.git` file, so rewriting that file changes nothing.
      writeFileSync(join(checkout.path, ".git"), `gitdir: ${join(repo, "elsewhere")}\n`)
      expect(trustedCheckoutGitDir(checkout.path)).toBe(realpathSync(join(repo, ".git")))
      await checkout.cleanup()
      expect(trustedCheckoutGitDir(checkout.path)).toBeUndefined()
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe("worker checkout cleanup", () => {
  const roots: string[] = []
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  function git(cwd: string, ...args: string[]) {
    const result = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args])
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
    return result.stdout.toString()
  }

  /**
   * A repository with a second, user-owned worktree whose folder is temporarily
   * unavailable (as on an unmounted drive), so git considers it prunable.
   */
  function repoWithUnavailableWorktree() {
    const root = mkdtempSync(join(tmpdir(), "dax-cleanup-"))
    roots.push(root)
    const repo = join(root, "repo")
    mkdirSync(repo)
    git(repo, "init", "-q")
    writeFileSync(join(repo, "README.md"), "hello\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "init")
    const other = join(root, "other-worktree")
    git(repo, "worktree", "add", "-q", "--detach", other, "HEAD")
    const offline = join(root, "other-worktree.offline")
    renameSync(other, offline)
    return {
      repo,
      other,
      registered: () =>
        git(repo, "worktree", "list", "--porcelain").includes(
          `worktree ${realpathSync.native(root).replaceAll("\\", "/")}/other-worktree`,
        ),
      bringBack: () => renameSync(offline, other),
    }
  }

  const tamperings: Record<string, (checkout: string, repo: string) => void> = {
    "rewritten to another repository": (checkout, repo) =>
      writeFileSync(join(checkout, ".git"), `gitdir: ${join(repo, "..", "elsewhere", ".git")}\n`),
    deleted: (checkout) => rmSync(join(checkout, ".git")),
    "replaced by a symlink": (checkout, repo) => {
      rmSync(join(checkout, ".git"))
      symlinkSync(join(repo, ".git"), join(checkout, ".git"))
    },
  }

  for (const [name, tamper] of Object.entries(tamperings)) {
    test(`removes a DAX checkout whose .git was ${name}, and keeps an unavailable worktree registered`, async () => {
      const { repo, other, registered, bringBack } = repoWithUnavailableWorktree()
      expect(registered()).toBeTrue()
      const checkout = await WorkerRunEffects.current.createCheckout(repo, "run-cleanup")
      const gitDir = checkoutGit(checkout.path)!.gitDir
      tamper(checkout.path, repo)

      await checkout.cleanup()

      expect(existsSync(checkout.path)).toBeFalse()
      expect(existsSync(gitDir)).toBeFalse()
      expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("run-cleanup")
      // The user's other worktree keeps its registration and works once it is back.
      expect(registered()).toBeTrue()
      bringBack()
      expect(git(other, "status", "--short")).toBe("")
    })
  }

  test("keeps git's refusal when the cause is unknown, and reports it", async () => {
    const { repo, registered } = repoWithUnavailableWorktree()
    const checkout = await WorkerRunEffects.current.createCheckout(repo, "run-locked")
    // .git is untouched; git refuses for a reason DAX did not cause (a lock).
    git(repo, "worktree", "lock", checkout.path)

    let reason: unknown
    await checkout.cleanup().catch((error) => {
      reason = error
    })

    expect(reason).toBeInstanceOf(CheckoutCleanupError)
    expect(String(reason)).toContain("locked")
    expect(existsSync(join(checkout.path, "README.md"))).toBeTrue()
    expect(git(repo, "worktree", "list", "--porcelain")).toContain("run-locked")
    expect(registered()).toBeTrue()
    git(repo, "worktree", "unlock", checkout.path)
  })

  test("reports a second refusal after restoring the link instead of deleting anything", async () => {
    const { repo, registered } = repoWithUnavailableWorktree()
    const checkout = await WorkerRunEffects.current.createCheckout(repo, "run-locked-tampered")
    git(repo, "worktree", "lock", checkout.path)
    writeFileSync(join(checkout.path, ".git"), "gitdir: /nowhere\n")

    let reason: unknown
    await checkout.cleanup().catch((error) => {
      reason = error
    })

    expect(String(reason)).toContain("still refused")
    expect(existsSync(join(checkout.path, "README.md"))).toBeTrue()
    expect(git(repo, "worktree", "list", "--porcelain")).toContain("run-locked-tampered")
    expect(registered()).toBeTrue()
    git(repo, "worktree", "unlock", checkout.path)
  })

  for (const locked of [true, false]) {
    test(`keeps a .git directory and its contents when cleanup is refused${locked ? " (locked checkout)" : ""}`, async () => {
      const { repo, registered } = repoWithUnavailableWorktree()
      const runId = locked ? "run-dotgit-dir-locked" : "run-dotgit-dir"
      const checkout = await WorkerRunEffects.current.createCheckout(repo, runId)
      const gitDir = checkoutGit(checkout.path)!.gitDir
      if (locked) git(repo, "worktree", "lock", checkout.path)
      // The worker turns .git into a directory holding something of its own.
      rmSync(join(checkout.path, ".git"))
      mkdirSync(join(checkout.path, ".git"))
      writeFileSync(join(checkout.path, ".git", "sentinel"), "SENTINEL-CONTENTS\n")

      let reason: unknown
      await checkout.cleanup().catch((error) => {
        reason = error
      })

      expect(reason).toBeInstanceOf(CheckoutCleanupError)
      expect(String(reason)).toContain("directory")
      expect(readFileSync(join(checkout.path, ".git", "sentinel"), "utf8")).toBe("SENTINEL-CONTENTS\n")
      expect(existsSync(gitDir)).toBeTrue()
      expect(git(repo, "worktree", "list", "--porcelain")).toContain(runId)
      expect(registered()).toBeTrue()
      if (locked) git(repo, "worktree", "unlock", checkout.path)
    })
  }
})
