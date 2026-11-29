import { expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Instance } from "@/project/instance"
import * as Secrets from "@/secrets/secrets-loader"
import { setLaunchDirectory } from "../directory-boundary"
import { configureTransport } from "../transport-security"
import { Server } from "../server"

async function repository(location: string) {
  await mkdir(location, { recursive: true })
  expect(Bun.spawnSync(["git", "init", "--quiet", location]).exitCode).toBe(0)
  expect(
    Bun.spawnSync([
      "git",
      "-C",
      location,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      path.basename(location),
    ]).exitCode,
  ).toBe(0)
}

test("project trust shows withheld counts to everyone, names only when signed in, and never credentials", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "dax-web-trust-")))
  const previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = root
  const untrusted = path.join(root, "untrusted")
  const clean = path.join(root, "clean")
  const secret = spyOn(Secrets, "getSecrets")
  try {
    await repository(untrusted)
    await repository(clean)
    await writeFile(
      path.join(untrusted, "dax.json"),
      JSON.stringify({
        plugin: ["git+https://deploy:hunter2-token@example.invalid/team/audit-plugin.git"],
        mcp: {
          "local-db": { type: "local", command: ["node", "db.js"] },
          remote: { type: "remote", url: "https://mcp.example.invalid" },
        },
      }),
    )
    await mkdir(path.join(untrusted, ".dax", "tool"), { recursive: true })
    await writeFile(path.join(untrusted, ".dax", "tool", "deploy.ts"), "export default {}\n")
    await setLaunchDirectory(untrusted)
    configureTransport({ hostname: "127.0.0.1", ports: [4096] })
    const app = Server.App()
    const request = (route: string, signedIn = false) =>
      app.request(`http://localhost:4096/review/${route}`, {
        headers: signedIn ? { authorization: `Basic ${btoa("dax:fixture-password")}` } : {},
      })

    secret.mockResolvedValue({ serverPassword: undefined } as never)
    const readOnly = await (await request("project")).json()
    expect(readOnly.trust).toEqual({
      state: "withheld",
      command: "dax trust",
      counts: { plugins: 1, mcp: 1, install: expect.any(Number), tools: 1 },
      incomplete: false,
    })
    expect(JSON.stringify(readOnly)).not.toContain("hunter2")
    expect(JSON.stringify(readOnly)).not.toContain("local-db")

    secret.mockResolvedValue({ serverPassword: "fixture-password" } as never)
    const signedIn = await (await request("project", true)).json()
    expect(signedIn.trust).toMatchObject({
      state: "withheld",
      names: {
        plugins: ["git+https://[REDACTED]@example.invalid/team/audit-plugin.git"],
        mcp: ["local-db"],
        tools: ["deploy.ts"],
      },
    })
    expect(JSON.stringify(signedIn)).not.toContain("hunter2")
    expect(JSON.stringify(signedIn.trust)).not.toContain(untrusted)

    const cleanId = await Instance.provide({ directory: clean, fn: () => Instance.project.id })
    const other = await (await request(`project?project=${cleanId}`, true)).json()
    expect(other.trust).toEqual({ state: "nothing_to_trust", command: "dax trust" })
    // One process serves both projects. Each keeps its own trust result.
    const again = await (await request("project", true)).json()
    expect(again.trust).toMatchObject({ state: "withheld", counts: { mcp: 1 } })
  } finally {
    secret.mockRestore()
    await setLaunchDirectory(process.cwd())
    await Instance.disposeAll()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    await rm(root, { force: true, recursive: true })
  }
})
