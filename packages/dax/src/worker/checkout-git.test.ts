import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CheckoutCleanupError,
  checkoutGit,
  forgetCheckoutGit,
  hostGitEnv,
  recordCheckoutGit,
  removeCheckout,
  spawnCheckoutGit,
} from "./checkout-git"

const root = mkdtempSync(join(tmpdir(), "dax-checkout-git-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args])
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

function repoWithWorktree(name: string) {
  const repo = join(root, name)
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q")
  writeFileSync(join(repo, "README.md"), "hello\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  const checkout = join(repo, ".dax", "worker-checkouts", "run")
  git(repo, "worktree", "add", "-q", "--detach", checkout, "HEAD")
  return { repo, checkout, common: join(repo, ".git"), baseCommit: git(repo, "rev-parse", "HEAD") }
}

describe("checkout git record", () => {
  test("records the worktree's own git dir, not the common git dir", async () => {
    const { checkout, common, baseCommit } = repoWithWorktree("plain")
    const record = await recordCheckoutGit({ checkoutPath: checkout, gitCommonDir: common, baseCommit, runId: "run" })
    try {
      expect(record.workTree).toBe(realpathSync.native(checkout))
      expect(record.gitDir).toBe(join(realpathSync.native(common), "worktrees", "run"))
      expect(record.gitDir).not.toBe(realpathSync.native(common))
      expect(checkoutGit(checkout)).toEqual(record)
    } finally {
      forgetCheckoutGit(checkout)
    }
    expect(checkoutGit(checkout)).toBeUndefined()
  })

  test("refuses a checkout that is not a linked worktree of the given repository", async () => {
    const { checkout, baseCommit } = repoWithWorktree("mine")
    const other = repoWithWorktree("other")
    let reason: unknown
    await recordCheckoutGit({ checkoutPath: checkout, gitCommonDir: other.common, baseCommit, runId: "run" }).catch(
      (error) => {
        reason = error
      },
    )
    expect(String(reason)).toContain("outside")
    expect(checkoutGit(checkout)).toBeUndefined()
  })

  test("stops before starting git when a checkout has no record", () => {
    const { checkout } = repoWithWorktree("unrecorded")
    const spawn = spyOn(Bun, "spawn")
    try {
      expect(() => spawnCheckoutGit(checkout, ["add", "-A"])).toThrow(/No trusted git record/)
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      spawn.mockRestore()
    }
  })

  test("names the recorded git dir and work tree on every call", async () => {
    const { checkout, common, baseCommit } = repoWithWorktree("explicit")
    const record = await recordCheckoutGit({ checkoutPath: checkout, gitCommonDir: common, baseCommit, runId: "run" })
    const spawn = spyOn(Bun, "spawn")
    try {
      const proc = spawnCheckoutGit(checkout, ["status", "--short"])
      await proc.exited
      const argv = spawn.mock.calls[0]![0] as string[]
      expect(argv.slice(0, 3)).toEqual(["git", `--git-dir=${record.gitDir}`, `--work-tree=${record.workTree}`])
    } finally {
      spawn.mockRestore()
      forgetCheckoutGit(checkout)
    }
  })

  test("drops environment variables that would relocate the repository or index", () => {
    const env = hostGitEnv({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      GIT_DIR: "/elsewhere/.git",
      GIT_WORK_TREE: "/elsewhere",
      GIT_INDEX_FILE: "/elsewhere/index",
      GIT_OBJECT_DIRECTORY: "/elsewhere/objects",
      GIT_COMMON_DIR: "/elsewhere/.git",
    })
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/tester" })
  })

  test("leaves a tampered checkout in place when DAX holds no record for it", async () => {
    const { repo, checkout } = repoWithWorktree("cleanup-unrecorded")
    writeFileSync(join(checkout, ".git"), "gitdir: /nowhere\n")
    let reason: unknown
    await removeCheckout({ repoPath: repo, checkoutPath: checkout }).catch((error) => {
      reason = error
    })
    expect(reason).toBeInstanceOf(CheckoutCleanupError)
    expect(existsSync(join(checkout, "README.md"))).toBeTrue()
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(".dax/worker-checkouts/run")
  })

  test("removes an untouched recorded checkout with git's normal removal", async () => {
    const { repo, checkout, common, baseCommit } = repoWithWorktree("cleanup-normal")
    const record = await recordCheckoutGit({ checkoutPath: checkout, gitCommonDir: common, baseCommit, runId: "run" })
    try {
      await removeCheckout({ repoPath: repo, checkoutPath: checkout })
    } finally {
      forgetCheckoutGit(checkout)
    }
    expect(existsSync(checkout)).toBeFalse()
    expect(existsSync(record.gitDir)).toBeFalse()
    expect(checkoutGit(checkout)).toBeUndefined()
  })

  test("normalizes aliased and Windows 8.3 short paths without weakening worktree ownership", async () => {
    const { repo, checkout, common, baseCommit } = repoWithWorktree("mixed-canonical-paths")
    const other = repoWithWorktree("mixed-canonical-other")
    let aliasedRepo: string
    if (process.platform === "win32") {
      const shortRes = Bun.spawnSync(["cmd", "/c", "for %I in (.) do @echo %~sI"], { cwd: repo })
      const candidate = shortRes.stdout.toString().trim().replace(/^"|"$/g, "")
      if (shortRes.exitCode === 0 && candidate && candidate !== realpathSync.native(repo)) {
        aliasedRepo = candidate
      } else {
        aliasedRepo = repo.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase()).replaceAll("\\", "/")
      }
    } else {
      aliasedRepo = join(root, "mixed-canonical-alias")
      symlinkSync(repo, aliasedRepo)
    }

    const aliasedCheckout = join(aliasedRepo, ".dax", "worker-checkouts", "run")
    const aliasedCommon = join(aliasedRepo, ".git")

    let foreignReason: unknown
    await recordCheckoutGit({
      checkoutPath: aliasedCheckout,
      gitCommonDir: other.common,
      baseCommit,
      runId: "run",
    }).catch((error) => {
      foreignReason = error
    })
    expect(String(foreignReason)).toContain("outside")

    const record = await recordCheckoutGit({
      checkoutPath: aliasedCheckout,
      gitCommonDir: aliasedCommon,
      baseCommit,
      runId: "run",
    })
    try {
      expect(record.workTree).toBe(realpathSync.native(checkout))
      expect(record.gitDir).toBe(join(realpathSync.native(common), "worktrees", "run"))
      expect(checkoutGit(aliasedCheckout)).toEqual(record)
      expect(checkoutGit(checkout)).toEqual(record)
      await removeCheckout({ repoPath: repo, checkoutPath: aliasedCheckout })
    } finally {
      forgetCheckoutGit(aliasedCheckout)
    }
    expect(checkoutGit(aliasedCheckout)).toBeUndefined()
    expect(checkoutGit(checkout)).toBeUndefined()
  })
})
