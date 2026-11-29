import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Config } from "@/config/config"
import { MCP } from "@/mcp"
import { Instance } from "@/project/instance"
import * as Secrets from "@/secrets/secrets-loader"
import { SessionStatus } from "@/session/status"
import { setLaunchDirectory } from "../directory-boundary"
import { Server } from "../server"
import { configureTransport } from "../transport-security"

// Web management of project MCP servers, through the real server stack:
// transport checks, basic auth, the server-wide write guard and the routes.

let root = ""
let directory = ""
let previousHome: string | undefined
let secret: ReturnType<typeof spyOn>
let status: ReturnType<typeof spyOn>
let removeAuth: ReturnType<typeof spyOn>
const password = "fixture-password"
const auth = `Basic ${btoa("dax:" + password)}`
const base = "http://localhost:4096/review/extensions"

beforeAll(async () => {
  // Transport settings are process-wide. Simulate another test file leaving a
  // different port configured; each test below sets its own.
  configureTransport({ hostname: "127.0.0.1", ports: [1] })
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dax-web-mcp-")))
  previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = root
  directory = path.join(root, "project")
  await mkdir(directory)
  await mkdir(path.join(root, ".config", "dax"), { recursive: true })
  expect(Bun.spawnSync(["git", "init", "--quiet", directory]).exitCode).toBe(0)
  expect(
    Bun.spawnSync([
      "git",
      "-C",
      directory,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "init",
    ]).exitCode,
  ).toBe(0)
})

afterAll(async () => {
  await setLaunchDirectory(process.cwd())
  await Instance.disposeAll()
  Config.global.reset()
  if (previousHome === undefined) delete process.env.DAX_TEST_HOME
  else process.env.DAX_TEST_HOME = previousHome
  await rm(root, { force: true, recursive: true })
})

beforeEach(async () => {
  configureTransport({ hostname: "127.0.0.1", ports: [4096] })
  await rm(path.join(directory, "dax.json"), { force: true })
  await writeFile(
    path.join(root, ".config", "dax", "dax.json"),
    JSON.stringify({ mcp: { shared: { type: "remote", url: "https://global.example.com/mcp?key=secret" } } }),
  )
  await Instance.disposeAll()
  Config.global.reset()
  await setLaunchDirectory(directory)
  secret = spyOn(Secrets, "getSecrets").mockResolvedValue({ serverPassword: password } as never)
  // No real connections in tests: report every configured server as disabled.
  status = spyOn(MCP, "status").mockImplementation(async () => {
    const config = (await Config.get()).mcp ?? {}
    return Object.fromEntries(Object.keys(config).map((name) => [name, { status: "disabled" as const }]))
  })
  removeAuth = spyOn(MCP, "removeAuth").mockResolvedValue(undefined)
})

afterEach(() => {
  secret.mockRestore()
  status.mockRestore()
  removeAuth.mockRestore()
})

const app = () => Server.App()

function get(route = "", headers: Record<string, string> = { authorization: auth }) {
  return app().request(base + route, { headers })
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return app().request(base + "/definition", {
    method: "POST",
    headers: {
      authorization: auth,
      "content-type": "application/json",
      origin: "http://localhost:4096",
      "sec-fetch-site": "same-origin",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
}

async function inventory() {
  const response = await get()
  expect(response.status).toBe(200)
  return (await response.json()) as {
    manage: { available: boolean; file?: string; version?: string; reason?: string }
    servers: Record<string, unknown>[]
  }
}

async function currentVersion() {
  const { manage } = await inventory()
  return manage.version!
}

const projectFile = () => path.join(directory, "dax.json")
const fileExists = () => Bun.file(projectFile()).exists()
const remote = (url = "https://mcp.example.com/mcp", extra: object = {}) => ({ type: "remote", url, ...extra })

describe("read-only mode", () => {
  test("without DAX_SERVER_PASSWORD the inventory is hidden and every change is refused", async () => {
    secret.mockResolvedValue({ serverPassword: undefined } as never)
    const listing = await get("", {})
    expect(listing.status).toBe(403)
    expect(await listing.json()).toMatchObject({ readOnly: true })
    const add = await post({ action: "add", name: "docs", version: "absent", server: remote() }, { authorization: "" })
    expect(add.status).toBe(403)
    expect(await fileExists()).toBe(false)
  })

  test("the page renders the MCP controls disabled in read-only mode", async () => {
    const client = await (
      await app().request("http://localhost:4096/review/review.js", { headers: { authorization: auth } })
    ).text()
    expect(client).toContain("mcpCard({ readOnly: true })")
    expect(client).toContain("add.disabled = Boolean(data.readOnly) || !mcpManage.available")
  })
})

describe("request origin and authentication", () => {
  const add = () => ({ action: "add", name: "docs", version: "absent", server: remote() })

  test("refuses another origin", async () => {
    expect((await post(add(), { origin: "https://evil.example" })).status).toBe(403)
    expect((await post(add(), { origin: "http://127.0.0.1:4096" })).status).toBe(403)
    expect(await fileExists()).toBe(false)
  })

  test("refuses cross-site and same-site fetches", async () => {
    expect((await post(add(), { "sec-fetch-site": "cross-site" })).status).toBe(403)
    expect((await post(add(), { "sec-fetch-site": "same-site" })).status).toBe(403)
    expect(await fileExists()).toBe(false)
  })

  test("refuses form posts and other non-JSON bodies", async () => {
    expect((await post("name=docs", { "content-type": "application/x-www-form-urlencoded" })).status).toBe(415)
    expect((await post("{}", { "content-type": "text/plain" })).status).toBe(415)
    expect(await fileExists()).toBe(false)
  })

  test("refuses missing or wrong credentials", async () => {
    expect((await post(add(), { authorization: "" })).status).toBe(401)
    expect((await post(add(), { authorization: `Basic ${btoa("dax:wrong")}` })).status).toBe(401)
    expect((await get("", {})).status).toBe(401)
    expect(await fileExists()).toBe(false)
  })
})

describe("add, edit and remove", () => {
  test("adds a remote server to the project file the CLI uses", async () => {
    const response = await post({ action: "add", name: "docs", version: await currentVersion(), server: remote() })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: "saved", file: "dax.json" })
    expect(JSON.parse(await readFile(projectFile(), "utf8")).mcp.docs).toEqual(remote())
    const { servers, manage } = await inventory()
    expect(manage).toMatchObject({ available: true, file: "dax.json" })
    expect(servers).toContainEqual(
      expect.objectContaining({ name: "docs", scope: "project", editable: true, host: "https://mcp.example.com" }),
    )
  })

  test("global servers are inherited and read-only", async () => {
    const { servers } = await inventory()
    expect(servers).toContainEqual({
      name: "shared",
      scope: "inherited",
      editable: false,
      type: "remote",
      host: "https://global.example.com",
      urlPathHidden: true,
      enabled: true,
      status: "disabled",
    })
    const version = await currentVersion()
    expect((await post({ action: "edit", name: "shared", version, server: remote() })).status).toBe(404)
    expect((await post({ action: "remove", name: "shared", version })).status).toBe(404)
    const taken = await post({ action: "add", name: "SHARED", version, server: remote() })
    expect(taken.status).toBe(409)
    expect(await taken.json()).toMatchObject({ code: "name_taken" })
    expect(await fileExists()).toBe(false)
  })

  test("edits a project server and keeps fields the form does not manage", async () => {
    await writeFile(
      projectFile(),
      JSON.stringify({ mcp: { docs: { ...remote(), timeout: 9000, oauth: { clientId: "abc" } } } }),
    )
    const response = await post({
      action: "edit",
      name: "docs",
      version: await currentVersion(),
      server: remote("https://new.example.com/mcp", { enabled: false }),
    })
    expect(response.status).toBe(200)
    expect(JSON.parse(await readFile(projectFile(), "utf8")).mcp.docs).toEqual({
      type: "remote",
      url: "https://new.example.com/mcp",
      timeout: 9000,
      oauth: { clientId: "abc" },
      enabled: false,
    })
  })

  test("removes a project server and clears its stored sign-in", async () => {
    await writeFile(projectFile(), JSON.stringify({ mcp: { docs: remote(), keep: remote() } }))
    const response = await post({ action: "remove", name: "docs", version: await currentVersion() })
    expect(await response.json()).toMatchObject({ status: "removed" })
    expect(Object.keys(JSON.parse(await readFile(projectFile(), "utf8")).mcp)).toEqual(["keep"])
    expect(removeAuth).toHaveBeenCalledWith("docs")
  })

  test("reloads the project so the change is live on the next request", async () => {
    await post({ action: "add", name: "docs", version: await currentVersion(), server: remote() })
    const { servers } = await inventory()
    expect(servers).toContainEqual(expect.objectContaining({ name: "docs", status: "disabled" }))
  })

  test("invalid input gets a clear 400 and writes nothing", async () => {
    const version = await currentVersion()
    const bad = await post({ action: "add", name: "docs", version, server: remote("http://plain.example.com/mcp") })
    expect(bad.status).toBe(400)
    expect((await bad.json()).error).toContain("HTTPS")
    expect((await post({ action: "add", name: "../x", version, server: remote() })).status).toBe(400)
    expect((await post({ action: "add", name: "docs", version, server: remote(), extra: 1 })).status).toBe(400)
    expect((await post("{not json")).status).toBe(400)
    expect(await fileExists()).toBe(false)
  })
})

describe("file changed on disk", () => {
  test("a save based on an old version is refused with a reload hint", async () => {
    const version = await currentVersion()
    await writeFile(projectFile(), JSON.stringify({ theme: "someone-else" }))
    const response = await post({ action: "add", name: "docs", version, server: remote() })
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.code).toBe("stale")
    expect(body.error).toContain("did not overwrite")
    expect(JSON.parse(await readFile(projectFile(), "utf8"))).toEqual({ theme: "someone-else" })
  })
})

describe("running work", () => {
  test("changes wait while DAX is working in the project", async () => {
    const version = await currentVersion()
    await Instance.provide({ directory, fn: () => SessionStatus.set("ses_busy_fixture", { type: "busy" }) })
    try {
      const response = await post({ action: "add", name: "docs", version, server: remote() })
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: "busy" })
      expect(await fileExists()).toBe(false)
    } finally {
      await Instance.provide({ directory, fn: () => SessionStatus.set("ses_busy_fixture", { type: "idle" }) })
    }
  })
})

describe("local servers", () => {
  const local = { type: "local", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."] }

  test("need a confirmation of the exact command before anything is saved", async () => {
    const version = await currentVersion()
    const first = await post({ action: "add", name: "files", version, server: local })
    expect(first.status).toBe(200)
    const prompt = await first.json()
    expect(prompt).toMatchObject({
      status: "confirm",
      command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "."],
    })
    expect(await fileExists()).toBe(false)

    const forged = await post({
      action: "add",
      name: "files",
      version,
      server: { ...local, args: ["-y", "other-package"], confirmation: prompt.confirmation },
    })
    expect((await forged.json()).status).toBe("confirm")
    expect(await fileExists()).toBe(false)

    const saved = await post({
      action: "add",
      name: "files",
      version,
      server: { ...local, confirmation: prompt.confirmation },
    })
    expect(await saved.json()).toMatchObject({ status: "saved" })
    expect(JSON.parse(await readFile(projectFile(), "utf8")).mcp.files.command).toEqual(prompt.command)
  })

  test("a saved local server shows as waiting for project trust", async () => {
    await writeFile(projectFile(), JSON.stringify({ mcp: { files: { type: "local", command: ["echo", "hi"] } } }))
    const { servers } = await inventory()
    expect(servers).toContainEqual(
      expect.objectContaining({
        name: "files",
        status: "needs_trust",
        needsTrust: true,
        program: "echo",
        argumentCount: 1,
      }),
    )
  })
})

describe("secrets", () => {
  test("saved values never reach the browser", async () => {
    await writeFile(
      projectFile(),
      JSON.stringify({
        mcp: {
          docs: { ...remote(), headers: { Authorization: "Bearer live-secret-token", "X-Team": "{env:TEAM}" } },
          files: { type: "local", command: ["echo"], environment: { API_KEY: "another-live-secret" } },
        },
      }),
    )
    const response = await get()
    const text = await response.text()
    expect(text).not.toContain("live-secret")
    expect(text).not.toContain("key=secret")
    const docs = (JSON.parse(text).servers as { name: string; headers?: unknown }[]).find((s) => s.name === "docs")
    expect(docs?.headers).toEqual([
      { name: "Authorization", masked: true },
      { name: "X-Team", value: "{env:TEAM}", masked: false },
    ])
  })

  test("literal secrets are refused for the project file; references and kept values work", async () => {
    await writeFile(
      projectFile(),
      JSON.stringify({ mcp: { docs: { ...remote(), headers: { Authorization: "Bearer live-secret-token" } } } }),
    )
    const refused = await post({
      action: "edit",
      name: "docs",
      version: await currentVersion(),
      server: remote(undefined, { headers: [{ name: "X-Key", value: "plain-text-key" }] }),
    })
    expect(refused.status).toBe(400)
    expect((await refused.json()).error).not.toContain("plain-text-key")
    const saved = await post({
      action: "edit",
      name: "docs",
      version: await currentVersion(),
      server: remote(undefined, {
        headers: [
          { name: "Authorization", keep: true },
          { name: "X-Key", value: "{env:DOCS_KEY}" },
        ],
      }),
    })
    expect(saved.status).toBe(200)
    expect(JSON.parse(await readFile(projectFile(), "utf8")).mcp.docs.headers).toEqual({
      Authorization: "Bearer live-secret-token",
      "X-Key": "{env:DOCS_KEY}",
    })
  })
})

describe("saved URLs and arguments", () => {
  test("never reach the browser, in the listing or the confirmation", async () => {
    await writeFile(
      projectFile(),
      JSON.stringify({
        mcp: {
          docs: { type: "remote", url: "https://mcp.example.com/k3y-in-path/sse" },
          files: { type: "local", command: ["npx", "--token", "tok-in-arg"] },
        },
      }),
    )
    const listing = await (await get()).text()
    expect(listing).not.toContain("k3y-in-path")
    expect(listing).not.toContain("tok-in-arg")
    const prompt = await post({
      action: "edit",
      name: "files",
      version: await currentVersion(),
      server: { type: "local", command: "npx", keepArgs: true },
    })
    const body = await prompt.text()
    expect(JSON.parse(body)).toMatchObject({ status: "confirm", command: ["npx"], keptArguments: 2 })
    expect(body).not.toContain("tok-in-arg")
  })
})
