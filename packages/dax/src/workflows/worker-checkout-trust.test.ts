// Load the registry first: entering through worker-run alone hits an existing
// circular import (registry -> worker-run) before WorkerRunWorkflow is defined.
import "./registry"
import { describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WorkerRunEffects } from "./worker-run"
import { trustedCheckoutGitDir } from "@/worker/worker-sandbox"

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
