import { expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { compileWithRunId } from "@/execution/compiler"
import { ContractGuardian } from "@/execution/contract-guardian"
import { Permission } from "@/governance/next"
import { Instance } from "@/project/instance"
import * as Secrets from "@/secrets/secrets-loader"
import { Session } from "@/session"
import { Storage } from "@/storage/storage"
import {
  addApprovalEvent,
  appendEventOnly,
  createEventAuthorityRun,
  transitionEventAuthority,
} from "@/state/events/event-transitions"
import { setLaunchDirectory } from "../directory-boundary"
import { configureTransport } from "../transport-security"
import { Server } from "../server"

// Every governance route added on this branch, swept for credentials and
// absolute paths in both audiences. The patch and the repository location of
// GET /review/runs/:id predate the branch and are the documented exceptions.

const canaries = [
  "PLUGIN_USER_CANARY",
  "PLUGIN_QUERY_CANARY",
  "SECOND_CANARY",
  "QUERY_CANARY",
  "BEARER_CANARY_VALUE",
  "SERVICE_CANARY",
  "COMMENT_CANARY",
  "TITLE_CANARY",
  "PREFLIGHT_CANARY",
  "MIIEowIBAAKCAQEAcanary",
  "ghp_canaryCANARYcanaryCANARY1234",
  "fileserver",
  "finance",
]
// An absolute path not already shown as "~/…" or "…/name": POSIX, Windows
// drive paths in either slash style, and UNC shares in either slash style.
const ABSOLUTE = [
  /(?<![\w.:/~…])\/(?:[^\s/"'<>]+\/)+[^\s/"'<>]*/,
  /(?<![\w])[A-Za-z]:[\\/][^\s"'<>]+/,
  /(?<![\w:])(?:\\\\|\/\/)[^\s\\/"'<>]+[\\/]/,
]

/** Every string leaf of a response with its field path, so a leak names its field. */
function fields(value: unknown, skip: string[] = [], at = "", out: Array<[string, string]> = []) {
  if (typeof value === "string") out.push([at, value])
  else if (Array.isArray(value)) value.forEach((item, index) => fields(item, [], `${at}.${index}`, out))
  else if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value)) if (!skip.includes(key)) fields(item, [], `${at}.${key}`, out)
  return out
}

test("every new governance route sends no credentials and no absolute paths, in both audiences", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "dax-web-disclosure-")))
  const previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = root
  const directory = path.join(root, "project")
  const homePath = path.join(os.homedir(), "private-notes", "plan.md")
  const outside = "/fixture/absolute/notes.txt"
  const secret = spyOn(Secrets, "getSecrets").mockResolvedValue({ serverPassword: undefined } as never)
  const asks: Promise<unknown>[] = []
  try {
    await mkdir(path.join(directory, ".dax", "tool"), { recursive: true })
    expect(Bun.spawnSync(["git", "init", "--quiet", directory]).exitCode).toBe(0)
    await writeFile(
      path.join(directory, "dax.json"),
      JSON.stringify({
        plugin: ["git+https://deploy:PLUGIN_USER_CANARY@example.invalid/team/audit.git?token=PLUGIN_QUERY_CANARY"],
        mcp: { "local-db": { type: "local", command: ["node", "db.js"] } },
      }),
    )
    await writeFile(path.join(directory, ".dax", "tool", "deploy.ts"), "export default {}\n")
    Bun.spawnSync(["git", "-C", directory, "add", "."])
    Bun.spawnSync([
      "git",
      "-C",
      directory,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-qm",
      "init",
    ])

    const runId = await Instance.provide({
      directory,
      async fn() {
        const intent = `Update ${path.join(directory, "notes", "plan.md")} from ${homePath} and ${outside}`
        const run = await Session.create({ title: intent })
        const { contract } = compileWithRunId(
          {
            request: {
              intent: { input: intent, repoPath: directory },
              workflowHint: "worker_run",
              personaPreset: { personaId: "worker", providerHint: "worker:codex" },
            },
          },
          run.id,
        )
        await ContractGuardian.create(run.id, contract)
        await Storage.write(["run_meta", Instance.project.id, run.id], {
          sourceSystem: "cli",
          workflowClass: "worker_run",
        })
        await createEventAuthorityRun(run.id, contract.contractId)
        await transitionEventAuthority(run.id, "queued", "execution_queued", {})
        await transitionEventAuthority(run.id, "running", "execution_started", {})
        await appendEventOnly(run.id, "mutation_recorded", { receiptIds: [], changedPaths: ["notes/plan.md"] })
        await appendEventOnly(run.id, "verification_recorded", {
          status: "failed",
          receipts: [],
          checks: [
            {
              id: "unit",
              kind: "test",
              label: `Unit tests in ${directory}`,
              command: 'test password="fixture first SECOND_CANARY" ghp_canaryCANARYcanaryCANARY1234',
              cwd: directory,
              required: true,
              risk: "low",
              exitCode: null,
              status: "timed_out",
              startedAt: "2026-11-29T10:00:00.000Z",
              finishedAt: "2026-11-29T10:00:01.000Z",
              durationMs: 1000,
              stdoutPreview: `fetch https://api.example.invalid/v1?id=7&token=QUERY_CANARY from ${homePath}`,
              stderrPreview:
                "Authorization: Bearer BEARER_CANARY_VALUE\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAcanary",
            },
          ],
        })
        await appendEventOnly(run.id, "draft_created", { draftId: "draft_x", type: "patch", content: "" })
        await addApprovalEvent(run.id, "apr_disclose", {
          approvalType: "patch_apply",
          // Repeats QUERY_CANARY, named in the check output, bare: a secret named
          // in one field of a response must leave every field of that response.
          title: `Approve changes to ${outside} after QUERY_CANARY`,
          source: "workflow",
          context: {
            command: `MY_SERVICE_KEY='SERVICE_CANARY' deploy ${outside} \\\\fileserver\\finance\\q4\\report.xlsx //fileserver/finance/q4/report.xlsx`,
          },
        })
        await appendEventOnly(run.id, "approval_resolved", {
          approvalId: "apr_disclose",
          decision: "rejected",
          actor: "cli-operator",
          comment: "token=COMMENT_CANARY, then retry",
        })
        await addApprovalEvent(run.id, "apr_disclose_two", { approvalType: "patch_apply", source: "workflow" })
        const chat = await Session.create({ title: "Review fixture token=TITLE_CANARY" })
        // The first pattern repeats the title's secret bare, as in Codex's revalidation fixture.
        for (const pattern of [`${outside}/TITLE_CANARY/*`, `${path.dirname(homePath)}/*`])
          asks.push(
            Permission.ask({
              sessionID: chat.id,
              permission: "external_directory",
              patterns: [pattern],
              metadata: {},
              always: [],
              ruleset: [{ permission: "*", pattern: "*", action: "ask" }],
            }).catch(() => undefined),
          )
        for (let attempt = 0; attempt < 50 && (await Permission.list()).length < 2; attempt++) await Bun.sleep(10)
        return run.id
      },
    })

    await setLaunchDirectory(directory)
    configureTransport({ hostname: "127.0.0.1", ports: [4096] })
    const app = Server.App()
    const auth = { authorization: `Basic ${btoa("dax:fixture-password")}` }
    const call = (route: string, signedIn: boolean, body?: unknown) =>
      app.request(`http://localhost:4096/review${route}`, {
        method: body ? "POST" : "GET",
        headers: {
          host: "localhost:4096",
          ...(signedIn ? auth : {}),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      })
    const task = {
      workerId: "codex",
      task: `Edit ${path.join(directory, "src", "a.ts")} using API_TOKEN=PREFLIGHT_CANARY`,
      writeScope: ["src/**"],
      verification: ["bun test"],
    }

    const swept: Array<[string, Array<[string, string]>]> = []
    for (const signedIn of [false, true]) {
      secret.mockResolvedValue({ serverPassword: signedIn ? "fixture-password" : undefined } as never)
      const audience = signedIn ? "operator" : "public"
      const read = async (route: string, body?: unknown, skip: string[] = []) => {
        const response = await call(route, signedIn, body)
        const data = await response.json()
        swept.push([`${audience} ${body ? "POST" : "GET"} ${route} ${response.status}`, fields(data, skip)])
        return { status: response.status, data }
      }
      const project = await read("/project", undefined, ["repository"])
      expect(project.data.trust.state).toBe("withheld")
      const detail = await read(`/runs/${runId}`, undefined, ["patch", "repository"])
      expect(detail.status).toBe(200)
      const inspector = await read(`/runs/${runId}/inspector`)
      expect(inspector.data.kind).toBe("inspector")
      const runtime = await read("/runtime-approvals")
      expect(runtime.status).toBe(signedIn ? 200 : 403)
      if (signedIn) {
        expect(project.data.trust.names.mcp).toEqual(["local-db"])
        expect(runtime.data.items.length).toBe(2)
        expect((await read("/runs/preflight", task)).status).toBe(200)
        const rejected = await read("/runs/preflight", {
          ...task,
          verification: [`curl ${outside}?token=PREFLIGHT_CANARY`],
        })
        expect(rejected.status).toBe(400)
      }
    }

    const prefixes = [root, os.homedir(), "/fixture/"].flatMap((prefix) => [prefix, prefix.replace(/\\/g, "/")])
    const leaks = swept.flatMap(([route, values]) =>
      values.flatMap(([field, value]) => [
        ...canaries
          .filter((canary) => value.includes(canary))
          .map((canary) => `${route} ${field}: ${canary} in ${value}`),
        ...prefixes
          .filter((prefix) => value.includes(prefix))
          .map((prefix) => `${route} ${field}: path ${prefix} in ${value}`),
        ...(ABSOLUTE.some((pattern) => pattern.test(value)) ? [`${route} ${field}: absolute path in ${value}`] : []),
      ]),
    )
    expect(leaks).toEqual([])
    // Every string field was swept, not only titles: the runtime approval fields are all present.
    const runtimeFields = swept
      .filter(([route]) => route === "operator GET /runtime-approvals 200")
      .flatMap(([, values]) => values.map(([field]) => field.replace(/\.\d+\./g, ".*.")))
    for (const field of [
      ".profile",
      ".items.*.id",
      ".items.*.runId",
      ".items.*.title",
      ".items.*.action",
      ".items.*.detail",
      ".items.*.risk.level",
      ".items.*.risk.label",
      ".items.*.risk.reason",
      ".items.*.decide.tui",
    ])
      expect(runtimeFields).toContain(field)
    // The sweep covered every new route, including both preflight outcomes.
    expect(swept.map(([route]) => route.replace(runId, ":id"))).toEqual([
      "public GET /project 200",
      "public GET /runs/:id 200",
      "public GET /runs/:id/inspector 200",
      "public GET /runtime-approvals 403",
      "operator GET /project 200",
      "operator GET /runs/:id 200",
      "operator GET /runs/:id/inspector 200",
      "operator GET /runtime-approvals 200",
      "operator POST /runs/preflight 200",
      "operator POST /runs/preflight 400",
    ])
    // Paths stay useful: project-relative inside, home-relative for the operator, last part only otherwise.
    const all = swept.flatMap(([, values]) => values.map(([, value]) => value)).join("\n")
    // Mapped from the absolute path in the intent, not taken from the relative change list.
    expect(all).toContain("Update notes/plan.md from")
    expect(all).toContain("~/private-notes/plan.md")
    expect(all).toContain("~/…/plan.md")
    expect(all).toContain("…/notes.txt")
  } finally {
    secret.mockRestore()
    await Instance.provide({
      directory,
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
}, 30_000)
