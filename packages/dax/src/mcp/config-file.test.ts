import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Config } from "@/config/config"
import { Instance } from "@/project/instance"
import * as ProjectTrust from "@/project/trust"
import {
  applyChange,
  checkConfirmation,
  isReferenceValue,
  issueConfirmation,
  listServers,
  managementTarget,
  McpChange,
  McpConfigError,
  resolveConfigPath,
  writeMcpEntry,
} from "./config-file"

let home = ""
let directory = ""
let previousHome: string | undefined

beforeEach(async () => {
  previousHome = process.env.DAX_TEST_HOME
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dax-mcp-config-")))
  process.env.DAX_TEST_HOME = home
  directory = path.join(home, "project")
  await fs.mkdir(directory, { recursive: true })
  await fs.mkdir(path.join(home, ".config", "dax"), { recursive: true })
  const result = Bun.spawnSync(["git", "init", "--quiet"], { cwd: directory })
  if (result.exitCode) throw new Error(result.stderr.toString())
  await Instance.disposeAll()
  Config.global.reset()
})

afterEach(async () => {
  await Instance.disposeAll()
  Config.global.reset()
  ProjectTrust.setWithheld(ProjectTrust.empty)
  if (previousHome === undefined) delete process.env.DAX_TEST_HOME
  else process.env.DAX_TEST_HOME = previousHome
  await fs.rm(home, { recursive: true, force: true })
})

/** A fresh project load, as the web route gets after it reloads the instance. */
async function project<T>(fn: () => Promise<T>, at = directory): Promise<T> {
  await Instance.disposeAll()
  Config.global.reset()
  return Instance.provide({ directory: at, fn })
}

const projectFile = () => path.join(directory, "dax.json")
const read = (file = projectFile()) => fs.readFile(file, "utf8")

async function version() {
  const target = await project(() => managementTarget())
  if (!target.available) throw new Error(target.reason)
  return target.version
}

async function change(input: unknown) {
  return project(() => applyChange(McpChange.parse(input)))
}

async function expectError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(McpConfigError)
  expect((error as McpConfigError).code).toBe(code as McpConfigError["code"])
  return error as McpConfigError
}

const remote = (url = "https://mcp.example.com/mcp", extra: object = {}) => ({ type: "remote", url, ...extra })

describe("same config file as the CLI", () => {
  test("picks the first existing project file in CLI order and defaults to dax.json", async () => {
    expect(await resolveConfigPath(directory)).toBe(path.join(directory, "dax.json"))
    await fs.mkdir(path.join(directory, ".dax"))
    await fs.writeFile(path.join(directory, ".dax", "dax.jsonc"), "{}")
    expect(await resolveConfigPath(directory)).toBe(path.join(directory, ".dax", "dax.jsonc"))
    await fs.writeFile(path.join(directory, "dax.jsonc"), "{}")
    expect(await resolveConfigPath(directory)).toBe(path.join(directory, "dax.jsonc"))
    expect(await resolveConfigPath(directory, true)).toBe(path.join(directory, "dax.jsonc"))
  })

  test("a web add lands in the file Config loads, with comments and other keys kept", async () => {
    const file = path.join(directory, "dax.jsonc")
    await fs.writeFile(file, '{\n  // team settings\n  "theme": "dax",\n}\n')
    const result = await change({ action: "add", name: "docs", version: await version(), server: remote() })
    expect(result).toMatchObject({ status: "saved", file: "dax.jsonc" })
    const text = await read(file)
    expect(text).toContain("// team settings")
    expect(text).toContain('"theme": "dax"')
    expect(await project(async () => (await Config.get()).mcp?.docs)).toEqual({
      type: "remote",
      url: "https://mcp.example.com/mcp",
    })
  })

  test("the CLI writer and the web writer produce the same entry", async () => {
    await project(() =>
      writeMcpEntry(path.join(directory, "dax.json"), "cli", { type: "remote", url: "https://cli.example.com/mcp" }),
    )
    await change({
      action: "add",
      name: "web",
      version: await version(),
      server: remote("https://web.example.com/mcp"),
    })
    const parsed = JSON.parse(await read())
    expect(parsed.mcp).toEqual({
      cli: { type: "remote", url: "https://cli.example.com/mcp" },
      web: { type: "remote", url: "https://web.example.com/mcp" },
    })
    expect(parsed.$schema).toBe("https://dax.ai/config.json")
  })

  test("is unavailable outside a Git repository", async () => {
    const loose = path.join(home, "loose")
    await fs.mkdir(loose)
    const target = await project(() => managementTarget(), loose)
    expect(target).toEqual({ available: false, reason: expect.stringContaining("Git repository") })
    await expectError(
      project(
        () => applyChange(McpChange.parse({ action: "add", name: "x", version: "absent", server: remote() })),
        loose,
      ),
      "unavailable",
    )
  })
})

describe("project servers are editable, inherited servers are read-only", () => {
  beforeEach(async () => {
    await fs.writeFile(
      path.join(home, ".config", "dax", "dax.json"),
      JSON.stringify({ mcp: { shared: { type: "remote", url: "https://global.example.com/mcp?key=secret" } } }),
    )
  })

  test("lists global servers as inherited without their query string", async () => {
    await change({ action: "add", name: "docs", version: await version(), server: remote() })
    const { servers } = await project(() => listServers())
    expect(servers).toEqual([
      expect.objectContaining({
        name: "docs",
        scope: "project",
        editable: true,
        host: "https://mcp.example.com",
        urlPathHidden: true,
      }),
      {
        name: "shared",
        scope: "inherited",
        editable: false,
        type: "remote",
        host: "https://global.example.com",
        urlPathHidden: true,
        enabled: true,
      },
    ])
    expect(JSON.stringify(servers)).not.toContain("secret")
  })

  test("edit and remove refuse inherited servers and leave the global file alone", async () => {
    const seen = await version()
    const before = await read(path.join(home, ".config", "dax", "dax.json"))
    await expectError(change({ action: "edit", name: "shared", version: seen, server: remote() }), "not_found")
    await expectError(change({ action: "remove", name: "shared", version: await version() }), "not_found")
    expect(await read(path.join(home, ".config", "dax", "dax.json"))).toBe(before)
    expect(await Bun.file(projectFile()).exists()).toBe(false)
  })

  test("add refuses a name an inherited server already uses, in any letter case", async () => {
    const error = await expectError(
      change({ action: "add", name: "Shared", version: await version(), server: remote() }),
      "name_taken",
    )
    expect(error.message).toContain("inherited")
  })

  test("an entry defined in two project files is shown read-only", async () => {
    await fs.writeFile(projectFile(), JSON.stringify({ mcp: { twice: remote() } }))
    await fs.mkdir(path.join(directory, ".dax"))
    await fs.writeFile(path.join(directory, ".dax", "dax.json"), JSON.stringify({ mcp: { twice: remote() } }))
    const { servers } = await project(() => listServers())
    expect(servers.find((server) => server.name === "twice")).toMatchObject({ scope: "project", editable: false })
    await expectError(change({ action: "remove", name: "twice", version: await version() }), "not_found")
  })
})

describe("edit and remove", () => {
  test("edit keeps comments and settings the form does not manage", async () => {
    await fs.writeFile(
      projectFile(),
      [
        "{",
        "  // keep me",
        '  "mcp": {',
        '    "docs": { "type": "remote", "url": "https://old.example.com/mcp", "timeout": 9000,',
        '      "oauth": { "clientId": "abc" } }',
        "  }",
        "}",
      ].join("\n"),
    )
    await change({
      action: "edit",
      name: "docs",
      version: await version(),
      server: remote("https://new.example.com/mcp", { enabled: false }),
    })
    const text = await read()
    expect(text).toContain("// keep me")
    expect(JSON.parse(text.replace("// keep me", "")).mcp.docs).toEqual({
      type: "remote",
      url: "https://new.example.com/mcp",
      timeout: 9000,
      oauth: { clientId: "abc" },
      enabled: false,
    })
  })

  test("edit cannot change the server type", async () => {
    await fs.writeFile(projectFile(), JSON.stringify({ mcp: { docs: remote() } }))
    await expectError(
      change({
        action: "edit",
        name: "docs",
        version: await version(),
        server: { type: "local", command: "echo" },
      }),
      "invalid",
    )
  })

  test("remove deletes only that entry", async () => {
    await fs.writeFile(projectFile(), JSON.stringify({ theme: "dax", mcp: { docs: remote(), keep: remote() } }))
    expect(await change({ action: "remove", name: "docs", version: await version() })).toMatchObject({
      status: "removed",
    })
    const { $schema: _schema, ...rest } = JSON.parse(await read())
    expect(rest).toEqual({ theme: "dax", mcp: { keep: remote() } })
  })

  test("remove of an unknown server is refused", async () => {
    await expectError(change({ action: "remove", name: "ghost", version: await version() }), "not_found")
  })
})

describe("file changed on disk", () => {
  test("a save with an old version is refused and the newer file is kept", async () => {
    await fs.writeFile(projectFile(), JSON.stringify({ mcp: { docs: remote() } }))
    const seen = await version()
    await fs.writeFile(projectFile(), JSON.stringify({ mcp: { docs: remote("https://someone-else.example.com/mcp") } }))
    const error = await expectError(
      change({ action: "edit", name: "docs", version: seen, server: remote("https://mine.example.com/mcp") }),
      "stale",
    )
    expect(error.message).toContain("did not overwrite")
    expect(await read()).toContain("someone-else")
  })

  test("a file created after the page loaded counts as a change", async () => {
    const seen = await version()
    expect(seen).toBe("absent")
    await fs.writeFile(projectFile(), "{}")
    await expectError(change({ action: "add", name: "docs", version: seen, server: remote() }), "stale")
    expect(await read()).not.toContain("docs")
  })

  test("a broken file is reported, not overwritten", async () => {
    await fs.writeFile(projectFile(), '{ "mcp": ')
    expect((await expectError(version(), "file_error")).message).toContain("dax.json")
    expect(
      (
        await expectError(
          project(() => listServers()),
          "file_error",
        )
      ).message,
    ).toContain("dax.json")
    await expectError(change({ action: "add", name: "docs", version: "absent", server: remote() }), "file_error")
    expect(await read()).toBe('{ "mcp": ')
  })
})

describe("local servers need a confirmation of the exact command", () => {
  const local = {
    type: "local",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "./docs"],
    environment: [{ name: "LOG_LEVEL", value: "{env:LOG_LEVEL}" }],
  }

  test("the first save only returns the command to confirm and writes nothing", async () => {
    const result = await change({ action: "add", name: "files", version: await version(), server: local })
    expect(result).toEqual({
      status: "confirm",
      confirmation: expect.any(String),
      command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "./docs"],
      keptArguments: 0,
      environment: ["LOG_LEVEL"],
    })
    expect(await Bun.file(projectFile()).exists()).toBe(false)
  })

  test("the confirmation saves exactly the command that was shown", async () => {
    const seen = await version()
    const first = await change({ action: "add", name: "files", version: seen, server: local })
    if (first.status !== "confirm") throw new Error("expected a confirmation")
    const saved = await change({
      action: "add",
      name: "files",
      version: seen,
      server: { ...local, confirmation: first.confirmation },
    })
    expect(saved.status).toBe("saved")
    expect(JSON.parse(await read()).mcp.files).toEqual({
      type: "local",
      command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "./docs"],
      environment: { LOG_LEVEL: "{env:LOG_LEVEL}" },
    })
  })

  test("a confirmation for one command does not approve another", async () => {
    const seen = await version()
    const first = await change({ action: "add", name: "files", version: seen, server: local })
    if (first.status !== "confirm") throw new Error("expected a confirmation")
    for (const swapped of [
      { ...local, args: ["-y", "evil-package"] },
      { ...local, command: "bash" },
      { ...local, environment: [{ name: "NODE_OPTIONS", value: "{env:LOG_LEVEL}" }] },
    ]) {
      const result = await change({
        action: "add",
        name: "files",
        version: seen,
        server: { ...swapped, confirmation: first.confirmation },
      })
      expect(result.status).toBe("confirm")
    }
    const otherName = await change({
      action: "add",
      name: "other",
      version: seen,
      server: { ...local, confirmation: first.confirmation },
    })
    expect(otherName.status).toBe("confirm")
    expect(await Bun.file(projectFile()).exists()).toBe(false)
  })

  test("edits of a local server ask again", async () => {
    await fs.writeFile(projectFile(), JSON.stringify({ mcp: { files: { type: "local", command: ["echo", "hi"] } } }))
    const result = await change({
      action: "edit",
      name: "files",
      version: await version(),
      server: { type: "local", command: "echo", args: ["bye"] },
    })
    expect(result).toMatchObject({ status: "confirm", command: ["echo", "bye"] })
    expect(await read()).toContain('"hi"')
  })

  test("tokens expire and reject tampering", () => {
    const now = Date.now()
    const token = issueConfirmation("payload", now)
    expect(checkConfirmation(token, "payload", now)).toBe(true)
    expect(checkConfirmation(token, "payload", now + 5 * 60 * 1000 + 1)).toBe(false)
    expect(checkConfirmation(token, "other", now)).toBe(false)
    expect(checkConfirmation(token.slice(0, -2) + "xx", "payload", now)).toBe(false)
    const [, digest] = token.split(".")
    expect(checkConfirmation(`${now + 60 * 60 * 1000}.${digest}`, "payload", now)).toBe(false)
    expect(checkConfirmation(undefined, "payload", now)).toBe(false)
  })

  test("a local project server waits for project trust after it is saved", async () => {
    await fs.writeFile(projectFile(), JSON.stringify({ mcp: { files: { type: "local", command: ["echo"] } } }))
    const { servers } = await project(() => listServers())
    expect(servers).toEqual([
      expect.objectContaining({ name: "files", type: "local", needsTrust: true, program: "echo", argumentCount: 0 }),
    ])
    expect(await project(async () => (await Config.get()).mcp?.files)).toBeUndefined()
  })
})

describe("secrets", () => {
  test("project config refuses literal secrets and accepts environment references", async () => {
    const error = await expectError(
      change({
        action: "add",
        name: "docs",
        version: await version(),
        server: remote(undefined, { headers: [{ name: "Authorization", value: "Bearer sk-live-123456" }] }),
      }),
      "invalid",
    )
    expect(error.message).toContain("{env:")
    expect(error.message).not.toContain("sk-live")
    expect(await Bun.file(projectFile()).exists()).toBe(false)
    await change({
      action: "add",
      name: "docs",
      version: await version(),
      server: remote(undefined, { headers: [{ name: "Authorization", value: "Bearer {env:DOCS_TOKEN}" }] }),
    })
    expect(JSON.parse(await read()).mcp.docs.headers).toEqual({ Authorization: "Bearer {env:DOCS_TOKEN}" })
  })

  test("literal values already in the file are masked and never listed", async () => {
    await fs.writeFile(
      projectFile(),
      JSON.stringify({
        mcp: {
          docs: { type: "remote", url: "https://mcp.example.com/mcp", headers: { "X-Key": "plain-secret-value" } },
          files: { type: "local", command: ["echo"], environment: { TOKEN: "another-secret", MODE: "{env:MODE}" } },
        },
      }),
    )
    const { servers } = await project(() => listServers())
    expect(JSON.stringify(servers)).not.toContain("secret-value")
    expect(JSON.stringify(servers)).not.toContain("another-secret")
    expect(servers.find((server) => server.name === "docs")?.headers).toEqual([{ name: "X-Key", masked: true }])
    expect(servers.find((server) => server.name === "files")?.environment).toEqual([
      { name: "TOKEN", masked: true },
      { name: "MODE", value: "{env:MODE}", masked: false },
    ])
  })

  test("keeping a saved value preserves it without the browser ever sending it", async () => {
    await fs.writeFile(
      projectFile(),
      JSON.stringify({
        mcp: { docs: { type: "remote", url: "https://a.example.com/mcp", headers: { "X-Key": "kept" } } },
      }),
    )
    await change({
      action: "edit",
      name: "docs",
      version: await version(),
      server: remote("https://b.example.com/mcp", { headers: [{ name: "X-Key", keep: true }] }),
    })
    expect(JSON.parse(await read()).mcp.docs).toEqual({
      type: "remote",
      url: "https://b.example.com/mcp",
      headers: { "X-Key": "kept" },
    })
  })

  test("keeping a value that was never saved is refused", async () => {
    await fs.writeFile(projectFile(), JSON.stringify({ mcp: { docs: remote() } }))
    await expectError(
      change({
        action: "edit",
        name: "docs",
        version: await version(),
        server: remote(undefined, { headers: [{ name: "X-Key", keep: true }] }),
      }),
      "invalid",
    )
  })

  test("a header listed twice in any letter case is refused", async () => {
    await expectError(
      change({
        action: "add",
        name: "docs",
        version: await version(),
        server: remote(undefined, {
          headers: [
            { name: "X-Key", value: "{env:A}" },
            { name: "x-key", value: "{env:B}" },
          ],
        }),
      }),
      "invalid",
    )
  })

  test("reference values allow only a short static prefix", () => {
    expect(isReferenceValue("{env:TOKEN}")).toBe(true)
    expect(isReferenceValue("Bearer {env:TOKEN}")).toBe(true)
    expect(isReferenceValue("token")).toBe(false)
    expect(isReferenceValue("{file:~/.ssh/id_rsa}")).toBe(false)
    expect(isReferenceValue("sk-1234567890 {env:TOKEN}")).toBe(false)
    expect(isReferenceValue("{env:TOKEN}{file:/etc/passwd}")).toBe(false)
  })
})

describe("input validation", () => {
  const parse = (input: unknown) => McpChange.safeParse(input).success
  const base = { action: "add", name: "docs", version: "absent" }

  test("server names", () => {
    expect(parse({ ...base, server: remote() })).toBe(true)
    for (const name of ["", "-x", "has space", "a/b", "constructor", "__proto__", "x".repeat(65), "{env:A}"])
      expect(parse({ ...base, name, server: remote() })).toBe(false)
  })

  test("remote URLs", () => {
    for (const url of ["https://a.example.com/mcp", "http://localhost:8080/mcp", "http://127.0.0.1/mcp"])
      expect(parse({ ...base, server: remote(url) })).toBe(true)
    for (const url of [
      "http://a.example.com/mcp",
      "https://user:pass@a.example.com/mcp",
      "https://a.example.com/mcp?key=1",
      "https://a.example.com/mcp#x",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://a.example.com/{env:PATH}",
      "not a url",
    ])
      expect(parse({ ...base, server: remote(url) })).toBe(false)
  })

  test("local commands", () => {
    const local = (command: string, args: string[] = []) => ({ ...base, server: { type: "local", command, args } })
    expect(parse(local("npx", ["-y", "pkg"]))).toBe(true)
    expect(parse(local(""))).toBe(false)
    expect(parse(local("   "))).toBe(false)
    expect(parse(local("echo\nrm -rf /"))).toBe(false)
    expect(parse(local("cat", ["{file:~/.ssh/id_rsa}"]))).toBe(false)
    expect(parse(local("echo", ["{env:HOME}"]))).toBe(false)
    expect(
      parse(
        local(
          "echo",
          Array.from({ length: 65 }, () => "a"),
        ),
      ),
    ).toBe(false)
  })

  test("unknown fields are rejected", () => {
    expect(parse({ ...base, server: { ...remote(), oauth: { clientSecret: "x" } } })).toBe(false)
    expect(parse({ ...base, extra: true, server: remote() })).toBe(false)
    expect(parse({ ...base, server: remote(undefined, { headers: [{ name: "A", value: "x", keep: true }] }) })).toBe(
      false,
    )
  })
})

describe("saved URLs and arguments stay on the server", () => {
  const keyedUrl = "https://mcp.example.com/k3y-in-path/sse"
  beforeEach(async () => {
    await fs.writeFile(
      projectFile(),
      JSON.stringify({
        mcp: {
          docs: { type: "remote", url: keyedUrl },
          files: { type: "local", command: ["npx", "--token", "tok-in-arg", "./docs"] },
        },
      }),
    )
  })

  test("the listing shows only the host and the program", async () => {
    const { servers } = await project(() => listServers())
    const text = JSON.stringify(servers)
    expect(text).not.toContain("k3y-in-path")
    expect(text).not.toContain("tok-in-arg")
    expect(servers.find((server) => server.name === "docs")).toMatchObject({
      host: "https://mcp.example.com",
      urlPathHidden: true,
    })
    expect(servers.find((server) => server.name === "files")).toMatchObject({ program: "npx", argumentCount: 3 })
  })

  test("an edit can keep the saved URL without sending it", async () => {
    await change({
      action: "edit",
      name: "docs",
      version: await version(),
      server: { type: "remote", keepUrl: true, enabled: false },
    })
    expect(JSON.parse(await read()).mcp.docs).toEqual({ type: "remote", url: keyedUrl, enabled: false })
  })

  test("the URL must be either new or kept, and add has nothing to keep", async () => {
    const seen = await version()
    await expectError(change({ action: "edit", name: "docs", version: seen, server: { type: "remote" } }), "invalid")
    await expectError(
      change({
        action: "edit",
        name: "docs",
        version: seen,
        server: { type: "remote", url: "https://a.example.com/mcp", keepUrl: true },
      }),
      "invalid",
    )
    await expectError(
      change({ action: "add", name: "fresh", version: seen, server: { type: "remote", keepUrl: true } }),
      "invalid",
    )
  })

  test("kept arguments are confirmed by count and never echoed back", async () => {
    const seen = await version()
    const edit = {
      type: "local",
      command: "npx",
      keepArgs: true,
      environment: [{ name: "MODE", value: "{env:MODE}" }],
    }
    const first = await change({ action: "edit", name: "files", version: seen, server: edit })
    expect(first).toMatchObject({ status: "confirm", command: ["npx"], keptArguments: 3, environment: ["MODE"] })
    expect(JSON.stringify(first)).not.toContain("tok-in-arg")
    if (first.status !== "confirm") throw new Error("expected a confirmation")
    await change({
      action: "edit",
      name: "files",
      version: seen,
      server: { ...edit, confirmation: first.confirmation },
    })
    expect(JSON.parse(await read()).mcp.files).toEqual({
      type: "local",
      command: ["npx", "--token", "tok-in-arg", "./docs"],
      environment: { MODE: "{env:MODE}" },
    })
  })

  test("new arguments replace the saved ones, and an empty list removes them", async () => {
    const seen = await version()
    const replace = { type: "local", command: "npx", args: ["./other"] }
    const first = await change({ action: "edit", name: "files", version: seen, server: replace })
    if (first.status !== "confirm") throw new Error("expected a confirmation")
    expect(first).toMatchObject({ command: ["npx", "./other"], keptArguments: 0 })
    await change({
      action: "edit",
      name: "files",
      version: seen,
      server: { ...replace, confirmation: first.confirmation },
    })
    expect(JSON.parse(await read()).mcp.files.command).toEqual(["npx", "./other"])

    const next = await version()
    const none = { type: "local", command: "npx", args: [] }
    const prompt = await change({ action: "edit", name: "files", version: next, server: none })
    if (prompt.status !== "confirm") throw new Error("expected a confirmation")
    await change({
      action: "edit",
      name: "files",
      version: next,
      server: { ...none, confirmation: prompt.confirmation },
    })
    expect(JSON.parse(await read()).mcp.files.command).toEqual(["npx"])
  })

  test("keeping and replacing arguments at once is refused, and add has nothing to keep", async () => {
    const seen = await version()
    await expectError(
      change({
        action: "edit",
        name: "files",
        version: seen,
        server: { type: "local", command: "npx", args: ["x"], keepArgs: true },
      }),
      "invalid",
    )
    await expectError(
      change({
        action: "add",
        name: "fresh",
        version: seen,
        server: { type: "local", command: "npx", keepArgs: true },
      }),
      "invalid",
    )
  })
})
