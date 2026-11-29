import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { forgetCheckoutGit, recordCheckoutGit } from "./checkout-git"
import { captureSnapshot, pinSnapshot, releaseSnapshotPins, renderSnapshot, snapshotRefs } from "./approval-snapshot"

const root = mkdtempSync(join(tmpdir(), "dax-approval-snapshot-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args])
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => "resolved",
    (error: unknown) => String(error),
  )
}

async function recordedCheckout(name: string, runId: string) {
  const repo = join(root, name)
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q")
  writeFileSync(join(repo, "a.txt"), "one\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  const baseCommit = git(repo, "rev-parse", "HEAD")
  const checkout = join(repo, ".dax", "worker-checkouts", runId)
  git(repo, "worktree", "add", "-q", "--detach", checkout, baseCommit)
  await recordCheckoutGit({ checkoutPath: checkout, gitCommonDir: join(repo, ".git"), baseCommit, runId })
  return { repo, checkout, baseCommit }
}

describe("approval snapshot", () => {
  test("only run ids that make a single safe ref component are accepted", () => {
    expect(snapshotRefs("ses_abc-123").reviewed).toBe("refs/dax/runs/ses_abc-123/reviewed")
    for (const bad of ["", "a/b", "..", "a.lock", "a b", "a~1", "x:y"]) expect(() => snapshotRefs(bad)).toThrow()
  })

  test("patch text does not depend on the user's diff settings", async () => {
    const { repo, checkout } = await recordedCheckout("config", "run_config")
    try {
      writeFileSync(join(checkout, "a.txt"), "two\n")
      const snapshot = await captureSnapshot(checkout)
      const plain = await renderSnapshot(checkout, snapshot)
      // Settings that change `git diff` output for a person at a terminal.
      git(repo, "config", "diff.noprefix", "true")
      git(repo, "config", "diff.mnemonicPrefix", "true")
      git(repo, "config", "color.ui", "always")
      git(repo, "config", "diff.external", "false")
      git(repo, "config", "diff.txt.textconv", "tr a-z A-Z")
      writeFileSync(join(repo, ".git", "info", "attributes"), "*.txt diff=txt\n")
      const configured = await renderSnapshot(checkout, snapshot)
      expect(configured).toEqual(plain)
      expect(plain.content).toContain("--- a/a.txt\n+++ b/a.txt\n")
      expect(plain.content).toContain("+two\n")
    } finally {
      forgetCheckoutGit(checkout)
    }
  })

  test("pinning is create-only: a retry with the same objects passes, different objects are refused", async () => {
    const { repo, checkout, baseCommit } = await recordedCheckout("pins", "run_pins")
    try {
      writeFileSync(join(checkout, "a.txt"), "two\n")
      const first = await captureSnapshot(checkout)
      await pinSnapshot(checkout, first)
      await pinSnapshot(checkout, first)

      writeFileSync(join(checkout, "a.txt"), "three\n")
      const second = await captureSnapshot(checkout)
      expect(second.tree).not.toBe(first.tree)
      expect(await rejection(pinSnapshot(checkout, second))).not.toBe("resolved")
      expect(git(repo, "rev-parse", "refs/dax/runs/run_pins/reviewed")).toBe(first.tree)
      expect(git(repo, "rev-parse", "refs/dax/runs/run_pins/base")).toBe(baseCommit)

      expect(await rejection(pinSnapshot(checkout, { ...first, baseCommit: first.tree }))).toContain("recorded base")
    } finally {
      forgetCheckoutGit(checkout)
    }
  })

  test("capture and pinning stop before git when the checkout has no record", async () => {
    const { checkout } = await recordedCheckout("unrecorded", "run_unrecorded")
    const snapshot = await captureSnapshot(checkout)
    forgetCheckoutGit(checkout)
    expect(await rejection(captureSnapshot(checkout))).toContain("No trusted git record")
    expect(await rejection(pinSnapshot(checkout, snapshot))).toContain("No trusted git record")
  })

  test("releasing pins is safe to repeat, allows a retry, and never removes pins holding other objects", async () => {
    const { repo, checkout } = await recordedCheckout("release", "run_release")
    try {
      writeFileSync(join(checkout, "a.txt"), "two\n")
      const snapshot = await captureSnapshot(checkout)
      await pinSnapshot(checkout, snapshot)

      await releaseSnapshotPins(repo, "run_release", snapshot)
      await releaseSnapshotPins(repo, "run_release", snapshot)
      expect(git(repo, "for-each-ref", "refs/dax/runs/run_release/")).toBe("")

      // A retry can pin the same snapshot again.
      await pinSnapshot(checkout, snapshot)
      expect(git(repo, "rev-parse", "refs/dax/runs/run_release/reviewed")).toBe(snapshot.tree)

      // A pin that now holds something else is reported and kept.
      git(repo, "update-ref", "refs/dax/runs/run_release/reviewed", snapshot.baseCommit + "^{tree}")
      const moved = git(repo, "rev-parse", "refs/dax/runs/run_release/reviewed")
      expect(await rejection(releaseSnapshotPins(repo, "run_release", snapshot))).toContain("left it in place")
      expect(git(repo, "rev-parse", "refs/dax/runs/run_release/reviewed")).toBe(moved)
      expect(git(repo, "rev-parse", "refs/dax/runs/run_release/base")).toBe(snapshot.baseCommit)
    } finally {
      forgetCheckoutGit(checkout)
    }
  })

  test("a leading U+FEFF in a file name is kept, so it stays distinct from the same name without it", async () => {
    const { checkout } = await recordedCheckout("bom", "run_bom")
    try {
      writeFileSync(join(checkout, "b.txt"), "plain\n")
      writeFileSync(join(checkout, "\uFEFFb.txt"), "with U+FEFF\n")
      const snapshot = await captureSnapshot(checkout)
      const { changedPaths } = await renderSnapshot(checkout, snapshot)
      expect([...changedPaths].sort()).toEqual(["b.txt", "\uFEFFb.txt"].sort())
      expect(changedPaths.find((name) => name.startsWith("\uFEFF"))?.codePointAt(0)).toBe(0xfeff)
    } finally {
      forgetCheckoutGit(checkout)
    }
  })

  test("releasing refuses a symbolic pin and leaves it, its referent and the other pin in place", async () => {
    const { repo, checkout, baseCommit } = await recordedCheckout("symbolic-release", "run_symbolic_release")
    try {
      writeFileSync(join(checkout, "a.txt"), "two\n")
      const snapshot = await captureSnapshot(checkout)
      await pinSnapshot(checkout, snapshot)
      git(repo, "branch", "keep", baseCommit)
      git(repo, "update-ref", "-d", "refs/dax/runs/run_symbolic_release/base")
      git(repo, "symbolic-ref", "refs/dax/runs/run_symbolic_release/base", "refs/heads/keep")

      expect(await rejection(releaseSnapshotPins(repo, "run_symbolic_release", snapshot))).toContain("symbolic ref")
      expect(git(repo, "symbolic-ref", "refs/dax/runs/run_symbolic_release/base")).toBe("refs/heads/keep")
      expect(git(repo, "rev-parse", "refs/heads/keep")).toBe(baseCommit)
      expect(git(repo, "rev-parse", "refs/dax/runs/run_symbolic_release/reviewed")).toBe(snapshot.tree)
    } finally {
      forgetCheckoutGit(checkout)
    }
  })

  test("pinning refuses a dangling symbolic pin name and does not create its referent", async () => {
    const { repo, checkout } = await recordedCheckout("symbolic-pin", "run_symbolic_pin")
    try {
      writeFileSync(join(checkout, "a.txt"), "two\n")
      const snapshot = await captureSnapshot(checkout)
      git(repo, "symbolic-ref", "refs/dax/runs/run_symbolic_pin/reviewed", "refs/heads/never-created")

      expect(await rejection(pinSnapshot(checkout, snapshot))).toContain("symbolic ref")
      expect(git(repo, "symbolic-ref", "refs/dax/runs/run_symbolic_pin/reviewed")).toBe("refs/heads/never-created")
      expect(
        Bun.spawnSync(["git", "-C", repo, "show-ref", "--verify", "-q", "refs/heads/never-created"]).exitCode,
      ).not.toBe(0)
      expect(
        Bun.spawnSync(["git", "-C", repo, "show-ref", "--verify", "-q", "refs/dax/runs/run_symbolic_pin/base"])
          .exitCode,
      ).not.toBe(0)
    } finally {
      forgetCheckoutGit(checkout)
    }
  })
})
