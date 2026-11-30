import { expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Permission } from "@/governance/next"
import { Instance } from "@/project/instance"
import * as Secrets from "@/secrets/secrets-loader"
import { Session } from "@/session"
import { setLaunchDirectory } from "../directory-boundary"
import { configureTransport } from "../transport-security"
import { Server } from "../server"

async function repository(location: string) {
  await mkdir(location)
  expect(Bun.spawnSync(["git", "init", "--quiet", location]).exitCode).toBe(0)
  expect(
    Bun.spawnSync([
      "git",
      "-C",
      location,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "init",
    ]).exitCode,
  ).toBe(0)
}

test("runtime tool approvals are listed read-only with shared risk, redacted, for this project and signed-in operators only", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "dax-web-runtime-")))
  const previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = root
  const directory = path.join(root, "project")
  const other = path.join(root, "other")
  const secret = spyOn(Secrets, "getSecrets").mockResolvedValue({ serverPassword: "fixture-password" } as never)
  const asks: Promise<unknown>[] = []
  try {
    await repository(directory)
    await repository(other)
    const ask = (location: string, permission: string, patterns: string[]) =>
      Instance.provide({
        directory: location,
        async fn() {
          const session = await Session.create({ title: `Fixture ${permission}` })
          // Ask and leave it pending; it settles when replied to below.
          asks.push(
            Permission.ask({
              sessionID: session.id,
              permission,
              patterns,
              metadata: {},
              always: [],
              ruleset: [{ permission: "*", pattern: "*", action: "ask" }],
            }).catch(() => undefined),
          )
          for (
            let attempt = 0;
            attempt < 50 && !(await Permission.list()).some((item) => item.sessionID === session.id);
            attempt++
          )
            await Bun.sleep(10)
          return session.id
        },
      })
    const gate = await ask(directory, "workflow_gate", ["Blocked deploy using token=very-private-token"])
    const outside = await ask(directory, "external_directory", ["/home/someone/.aws/*"])
    const elsewhere = await ask(other, "external_directory", ["/tmp/other/*"])

    await setLaunchDirectory(directory)
    configureTransport({ hostname: "127.0.0.1", ports: [4096] })
    const app = Server.App()
    const request = (signedIn = true) =>
      app.request("http://localhost:4096/review/runtime-approvals", {
        headers: signedIn ? { authorization: `Basic ${btoa("dax:fixture-password")}` } : {},
      })

    const response = await request()
    expect(response.status).toBe(200)
    const data = await response.json()
    expect(data.items.map((item: { runId: string }) => item.runId).sort()).toEqual([gate, outside].sort())
    expect(data.items.map((item: { runId: string }) => item.runId)).not.toContain(elsewhere)
    expect(data.items.find((item: { runId: string }) => item.runId === gate)).toMatchObject({
      action: "Override a runtime policy block",
      risk: { level: "critical", label: "Critical", reason: expect.stringContaining("[REDACTED]") },
      decide: {
        tui: expect.stringContaining("TUI attached to this server"),
        attach: "dax attach http://localhost:4096",
      },
    })
    expect(data.items.find((item: { runId: string }) => item.runId === outside)).toMatchObject({
      action: "Open a folder outside the project",
      risk: { level: "privacy", label: "Privacy-sensitive" },
      // Outside the project and the home folder only the last part is shown.
      detail: "…/.aws/*",
    })
    expect(JSON.stringify(data)).not.toContain("very-private-token")
    // A separate CLI process cannot release a request waiting in this server, so it is not offered.
    expect(JSON.stringify(data)).not.toContain("dax approvals resolve")

    secret.mockResolvedValue({ serverPassword: undefined } as never)
    expect((await request(false)).status).toBe(403)
  } finally {
    secret.mockRestore()
    for (const location of [directory, other])
      await Instance.provide({
        directory: location,
        async fn() {
          for (const pending of await Permission.list())
            await Permission.reply({ requestID: pending.id, reply: "reject" }).catch(() => undefined)
        },
      }).catch(() => undefined)
    await Promise.all(asks)
    await setLaunchDirectory(process.cwd())
    await Instance.disposeAll()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    await rm(root, { force: true, recursive: true })
  }
})
