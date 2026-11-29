// Regression tests from Codex's Tier 2 review of fix/trust-project-isolation at
// 8ace57f3 (artifacts/tier-2-review.txt). Adapted to the repository: imports are
// module paths, and the second test reads the report by working directory, the
// key chosen for withheld configuration (see project/trust.ts).
import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Config } from "@/config/config"
import { Instance } from "@/project/instance"
import * as trust from "@/project/trust"
import { ToolRegistry } from "@/tool/registry"

async function inTrustFixture(check: (directory: string) => Promise<void>) {
  const home = await mkdtemp(path.join(os.tmpdir(), "dax-review-"))
  const originalHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = home
  // DAX creates its global config folder at startup; a test home set later needs it made.
  await mkdir(path.join(home, ".config", "dax"), { recursive: true })
  try {
    await check(home)
  } finally {
    await Instance.disposeAll()
    if (originalHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = originalHome
    await rm(home, { recursive: true, force: true })
  }
}

test("trust report survives discovery in another project", async () => {
  await inTrustFixture(async (home) => {
    const clean = path.join(home, "a")
    const second = path.join(home, "b")
    await mkdir(clean)
    await mkdir(path.join(second, ".dax/tool"), { recursive: true })
    await writeFile(path.join(second, ".dax/tool/report.ts"), "export default {}\n")
    for (const directory of [clean, second]) {
      await Instance.provide({ directory, fn: () => Config.get() })
    }
    expect(trust.withheldFor(second)?.tools.length).toBe(1)
    await Instance.provide({ directory: clean, fn: () => ToolRegistry.pluginIds() })
    expect(trust.withheldFor(second)?.tools.length).toBe(1)
  })
})

test("trust report matches the config for a cached working directory", async () => {
  await inTrustFixture(async (home) => {
    const repo = path.join(home, "repo")
    await mkdir(repo)
    expect(Bun.spawnSync(["git", "init", "--quiet", repo]).exitCode).toBe(0)
    expect(
      Bun.spawnSync([
        "git",
        "-C",
        repo,
        "-c",
        "user.name=Reviewer",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "fixture",
      ]).exitCode,
    ).toBe(0)
    for (const name of ["a", "b"]) {
      const directory = path.join(repo, name)
      await mkdir(directory)
      await writeFile(
        path.join(directory, "dax.json"),
        JSON.stringify({ mcp: { [name]: { type: "local", command: ["echo", "fixture"] } } }),
      )
    }
    const read = (name: string) =>
      Instance.provide({
        directory: path.join(repo, name),
        fn: async () => {
          await Config.get()
          // Both directories share one trust root, the worktree...
          expect(trust.root(Instance.worktree, Instance.directory)).toBe(Instance.worktree)
          // ...but each reads its own report, by directory and through getWithheld().
          expect(trust.getWithheld()).toEqual(trust.withheldFor(Instance.directory)!)
          return trust.withheldFor(Instance.directory)?.mcp
        },
      })
    expect(await read("a")).toEqual(["a"])
    expect(await read("b")).toEqual(["b"])
    expect(await read("a")).toEqual(["a"])
  })
})
