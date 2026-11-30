import { expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Global } from "@/global"
import { Instance } from "@/project/instance"
import * as Secrets from "@/secrets/secrets-loader"
import { RunGateway } from "../run-gateway"
import { setLaunchDirectory } from "../directory-boundary"
import { configureTransport } from "../transport-security"
import { Server } from "../server"

/** Every file under a directory with its size and modification time, logs excluded. */
async function snapshot(root: string) {
  const files: string[] = []
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === "log" || entry.name === ".git") continue
        await walk(full)
      } else {
        const info = await stat(full)
        files.push(`${path.relative(root, full)} ${info.size} ${info.mtimeMs}`)
      }
    }
  }
  await walk(root)
  return files.sort()
}

function git(directory: string, ...args: string[]) {
  return Bun.spawnSync(["git", "-C", directory, ...args]).stdout.toString()
}

test("preflight compiles the launch contract and creates no sessions, records, events or git changes", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "dax-web-preflight-")))
  const previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = root
  const directory = path.join(root, "project")
  const secret = spyOn(Secrets, "getSecrets").mockResolvedValue({ serverPassword: "fixture-password" } as never)
  const create = spyOn(RunGateway, "createRun")
  try {
    await mkdir(directory)
    expect(Bun.spawnSync(["git", "init", "--quiet", directory]).exitCode).toBe(0)
    await writeFile(path.join(directory, "README.md"), "fixture\n")
    git(directory, "add", ".")
    git(directory, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "init")
    await mkdir(Global.Path.state, { recursive: true })
    await writeFile(path.join(Global.Path.state, "kv.json"), JSON.stringify({ policy_profile: "strict" }))
    await setLaunchDirectory(directory)
    configureTransport({ hostname: "127.0.0.1", ports: [4096] })
    const app = Server.App()
    const auth = { authorization: `Basic ${btoa("dax:fixture-password")}` }
    const preflight = (body: unknown, headers: Record<string, string> = {}) =>
      app.request("http://localhost:4096/review/runs/preflight", {
        method: "POST",
        headers: { host: "localhost:4096", "content-type": "application/json", ...auth, ...headers },
        body: JSON.stringify(body),
      })
    const task = {
      workerId: "codex",
      task: "Change retry attempts to 3",
      writeScope: ["src/**"],
      verification: ["bun test"],
    }

    // Let the instance finish its first-request setup before taking the baseline.
    expect((await app.request("http://localhost:4096/review/project", { headers: auth })).status).toBe(200)
    const files = await snapshot(root)
    // The baseline must include DAX storage, or the comparison below proves nothing.
    expect(files.some((file) => file.startsWith(path.join(".local", "share", "dax")))).toBe(true)
    const repository = [
      git(directory, "status", "--porcelain", "--ignored"),
      git(directory, "rev-parse", "HEAD"),
      git(directory, "for-each-ref"),
    ]
    const runs = await (await app.request("http://localhost:4096/review/runs", { headers: auth })).json()

    const response = await preflight(task)
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result).toMatchObject({
      kind: "preflight",
      plan: [
        { title: "Run governed worker", description: expect.any(String) },
        { title: "Verify worker patch", description: expect.any(String) },
        { title: "Request approval", description: expect.any(String) },
        { title: "Finalize outcome", description: expect.any(String) },
      ],
      likelyWrites: ["src/**"],
      validation: ["bun test"],
      approvalForecast: expect.arrayContaining([expect.stringContaining("approval of the patch")]),
      successCriteria: expect.arrayContaining([
        "Every check passes: bun test",
        "Changes stay inside: src/**",
        "You approve the patch",
      ]),
      policy: {
        risk: "medium",
        effective: "Approval gated",
        tuiDefault: "Strict",
        network: "Filtered, no hosts allowed",
      },
    })

    const critical = await (await preflight({ ...task, task: "Drop the legacy cache table" })).json()
    expect(critical.policy.risk).toBe("critical")
    expect(critical.approvalForecast.join(" ")).toContain("Decide in the CLI or TUI")

    const unsafe = await preflight({ ...task, verification: ["rm -rf ."] })
    expect(unsafe.status).toBe(400)
    expect((await unsafe.json()).error).toContain("not approved by DAX")
    expect((await preflight({ ...task, writeScope: [] })).status).toBe(400)
    expect((await preflight(task, { origin: "http://127.0.0.1:4096" })).status).toBe(403)
    expect((await preflight(task, { "content-type": "text/plain" })).status).toBe(415)

    expect(create).not.toHaveBeenCalled()
    expect(await snapshot(root)).toEqual(files)
    expect([
      git(directory, "status", "--porcelain", "--ignored"),
      git(directory, "rev-parse", "HEAD"),
      git(directory, "for-each-ref"),
    ]).toEqual(repository)
    expect(await (await app.request("http://localhost:4096/review/runs", { headers: auth })).json()).toEqual(runs)

    await writeFile(path.join(Global.Path.state, "kv.json"), JSON.stringify({ policy_profile: "balanced" }))
    expect((await (await preflight(task)).json()).policy.tuiDefault).toBeUndefined()

    secret.mockResolvedValue({ serverPassword: undefined } as never)
    expect((await preflight(task, { authorization: "" })).status).toBe(403)
  } finally {
    create.mockRestore()
    secret.mockRestore()
    await setLaunchDirectory(process.cwd())
    await Instance.disposeAll()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    await rm(root, { force: true, recursive: true })
  }
})
