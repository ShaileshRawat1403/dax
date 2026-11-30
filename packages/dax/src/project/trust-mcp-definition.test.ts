// Trust covers what an MCP server will run, not only its name (Codex's
// targeted revalidation of 8a9a80b6, artifacts/targeted-revalidation.txt).
import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Config } from "@/config/config"
import { Global } from "@/global"
import { Instance } from "@/project/instance"
import * as trust from "@/project/trust"

const local = (args: string[], environment?: Record<string, string>) => ({
  type: "local",
  command: ["echo", ...args],
  enabled: false,
  ...(environment ? { environment } : {}),
})

async function inFixture(check: (home: string) => Promise<void>) {
  const home = await mkdtemp(path.join(os.tmpdir(), "dax-mcp-trust-"))
  const originalHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = home
  await mkdir(Global.Path.config, { recursive: true })
  Config.global.reset()
  try {
    await check(home)
  } finally {
    await Instance.disposeAll()
    Config.global.reset()
    if (originalHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = originalHome
    await rm(home, { recursive: true, force: true })
  }
}

async function repository(directory: string) {
  await mkdir(directory, { recursive: true })
  expect(Bun.spawnSync(["git", "init", "--quiet", directory]).exitCode).toBe(0)
  expect(
    Bun.spawnSync([
      "git",
      "-C",
      directory,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    ]).exitCode,
  ).toBe(0)
}

const load = (directory: string) =>
  Instance.provide({
    directory,
    fn: async () => {
      const config = await Config.get()
      return {
        config,
        root: trust.root(Instance.worktree, Instance.directory),
        withheld: trust.withheldFor(Instance.directory)!,
      }
    },
  })

test("an MCP fingerprint covers type, command, arguments and names, never values", () => {
  const base = trust.mcpFingerprint(local(["a"], { API_TOKEN: "first-secret" }))
  expect(trust.mcpFingerprint(local(["b"], { API_TOKEN: "first-secret" }))).not.toBe(base)
  expect(trust.mcpFingerprint(local(["a"], { OTHER: "first-secret" }))).not.toBe(base)
  expect(trust.mcpFingerprint({ ...local(["a"], { API_TOKEN: "first-secret" }), enabled: true })).not.toBe(base)
  // A secret value never enters the digest, so changing it alone does not change it.
  expect(trust.mcpFingerprint(local(["a"], { API_TOKEN: "second-secret" }))).toBe(base)
  const remote = { type: "remote", url: "https://mcp.example.invalid", headers: { Authorization: "Bearer x" } }
  expect(trust.mcpFingerprint({ ...remote, url: "https://other.example.invalid" })).not.toBe(
    trust.mcpFingerprint(remote),
  )
  expect(trust.mcpFingerprint({ ...remote, headers: { Authorization: "Bearer y" } })).toBe(trust.mcpFingerprint(remote))
  expect(trust.mcpFingerprint({ ...remote, headers: { Cookie: "x" } })).not.toBe(trust.mcpFingerprint(remote))
  // Key order does not matter.
  expect(trust.mcpFingerprint({ enabled: false, command: ["echo", "a"], type: "local" })).toBe(
    trust.mcpFingerprint(local(["a"])),
  )
})

test("sibling directories with the same MCP name and different arguments are different trust sets", async () => {
  await inFixture(async (home) => {
    const repo = path.join(home, "repo")
    await repository(repo)
    for (const [name, arg] of [
      ["a", "first"],
      ["b", "second"],
    ]) {
      await mkdir(path.join(repo, name))
      await writeFile(path.join(repo, name, "dax.json"), JSON.stringify({ mcp: { fixture: local([arg]) } }))
    }
    const a = await load(path.join(repo, "a"))
    const b = await load(path.join(repo, "b"))
    expect(a.root).toBe(b.root)
    expect(a.withheld.mcp).toEqual(["fixture"])
    expect(b.withheld.mcp).toEqual(["fixture"])
    expect(trust.digest(a.withheld)).not.toBe(trust.digest(b.withheld))

    // Trusting from a does not trust b's different definition.
    await trust.trust(a.root, a.withheld)
    expect(await trust.isTrusted(a.root, a.withheld)).toBe(true)
    expect(await trust.isTrusted(b.root, b.withheld)).toBe(false)
  })
})

test("changing a trusted MCP server's arguments asks for trust again", async () => {
  await inFixture(async (home) => {
    const repo = path.join(home, "repo")
    await repository(repo)
    await writeFile(path.join(repo, "dax.json"), JSON.stringify({ mcp: { fixture: local(["safe"]) } }))
    const first = await load(repo)
    await trust.trust(first.root, first.withheld)
    await Instance.disposeAll()

    const trusted = await load(repo)
    expect(Object.keys(trusted.config.mcp ?? {})).toEqual(["fixture"])
    expect(trust.isEmpty(trusted.withheld)).toBe(true)
    await Instance.disposeAll()

    // Same name, different arguments.
    await writeFile(path.join(repo, "dax.json"), JSON.stringify({ mcp: { fixture: local(["changed"]) } }))
    const changed = await load(repo)
    expect(Object.keys(changed.config.mcp ?? {})).toEqual([])
    expect(changed.withheld.mcp).toEqual(["fixture"])
    expect(await trust.isTrusted(changed.root, changed.withheld)).toBe(false)
    await Instance.disposeAll()

    // A new environment variable name also asks again.
    await writeFile(
      path.join(repo, "dax.json"),
      JSON.stringify({ mcp: { fixture: local(["safe"], { NODE_OPTIONS: "--trace-warnings" }) } }),
    )
    const environment = await load(repo)
    expect(environment.withheld.mcp).toEqual(["fixture"])
    expect(Object.keys(environment.config.mcp ?? {})).toEqual([])
  })
})

test("a project that changes an MCP server from the operator's own config is withheld", async () => {
  await inFixture(async (home) => {
    await writeFile(path.join(Global.Path.config, "dax.json"), JSON.stringify({ mcp: { shared: local(["operator"]) } }))
    Config.global.reset()
    const same = path.join(home, "same")
    const changed = path.join(home, "changed")
    await repository(same)
    await repository(changed)
    await writeFile(path.join(same, "dax.json"), JSON.stringify({ mcp: { shared: local(["operator"]) } }))
    await writeFile(path.join(changed, "dax.json"), JSON.stringify({ mcp: { shared: local(["project"]) } }))

    // Repeating the operator's definition exactly adds nothing to trust.
    const unchanged = await load(same)
    expect(trust.isEmpty(unchanged.withheld)).toBe(true)
    expect(Object.keys(unchanged.config.mcp ?? {})).toEqual(["shared"])

    // Changing its arguments is the project's contribution and is withheld.
    const overridden = await load(changed)
    expect(overridden.withheld.mcp).toEqual(["shared"])
    expect(Object.keys(overridden.config.mcp ?? {})).toEqual([])
  })
})
