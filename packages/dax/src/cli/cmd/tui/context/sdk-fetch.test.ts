import { expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { compileWithRunId } from "@/execution/compiler"
import { ContractGuardian } from "@/execution/contract-guardian"
import { Permission } from "@/governance/next"
import { Instance } from "@/project/instance"
import * as Secrets from "@/secrets/secrets-loader"
import { setLaunchDirectory } from "@/server/directory-boundary"
import { Server } from "@/server/server"
import { configureTransport } from "@/server/transport-security"
import { Session } from "@/session"
import {
  addApprovalEvent,
  appendEventOnly,
  createEventAuthorityRun,
  transitionEventAuthority,
} from "@/state/events/event-transitions"
import { Storage } from "@/storage/storage"
import { canonicalApprovalResolutionRequest } from "../routes/session/canonical-approval-card"
import { withDefaultHeaders } from "./sdk-fetch"

test("the raw fetch adds the client's headers without overriding a caller's", async () => {
  const seen: Headers[] = []
  const base = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Headers(init?.headers))
    return new Response("ok")
  }) as typeof fetch
  expect(withDefaultHeaders(base, undefined)).toBe(base)
  expect(withDefaultHeaders(base, {})).toBe(base)
  const raw = withDefaultHeaders(base, { Authorization: "Basic default" })
  await raw("http://localhost/runs/x/inspector")
  await raw(new Request("http://localhost/runs", { headers: { "x-from-request": "1" } }))
  await raw("http://localhost/runs", { headers: { Authorization: "Basic caller", "content-type": "application/json" } })
  expect(seen[0].get("authorization")).toBe("Basic default")
  expect(seen[1].get("authorization")).toBe("Basic default")
  expect(seen[1].get("x-from-request")).toBe("1")
  expect(seen[2].get("authorization")).toBe("Basic caller")
  expect(seen[2].get("content-type")).toBe("application/json")
})

test("an attached TUI with a server password can read the Inspector, decide a canonical approval and answer a runtime request", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "dax-tui-attach-")))
  const previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = root
  const directory = path.join(root, "project")
  const secret = spyOn(Secrets, "getSecrets").mockResolvedValue({ serverPassword: "fixture-password" } as never)
  try {
    await mkdir(directory)
    expect(Bun.spawnSync(["git", "init", "--quiet", directory]).exitCode).toBe(0)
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
      "init",
    ])
    const runId = await Instance.provide({
      directory,
      async fn() {
        const run = await Session.create({ title: "Change retry attempts" })
        const { contract } = compileWithRunId(
          {
            request: {
              intent: { input: "Change retry attempts", repoPath: directory },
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
        await appendEventOnly(run.id, "draft_created", { draftId: "draft_attach", type: "patch", content: "" })
        await addApprovalEvent(run.id, "apr_attach", { approvalType: "patch_apply", source: "workflow" })
        return run.id
      },
    })
    await setLaunchDirectory(directory)
    configureTransport({ hostname: "127.0.0.1", ports: [4096] })
    const app = Server.App()
    // The transport an attached TUI uses: plain HTTP to the server, here in-process.
    const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      request.headers.set("host", "localhost:4096")
      return app.fetch(request)
    }) as typeof fetch
    const url = "http://localhost:4096"
    const unauthenticated = withDefaultHeaders(transport, undefined)
    const attached = withDefaultHeaders(transport, { Authorization: `Basic ${btoa("dax:fixture-password")}` })

    // Before: the raw fetch carried no credentials.
    expect((await unauthenticated(new URL(`/runs/${runId}/inspector`, url))).status).toBe(401)

    const inspector = await attached(new URL(`/runs/${runId}/inspector`, url))
    expect(inspector.status).toBe(200)
    expect(await inspector.json()).toMatchObject({ kind: "canonical", runId })

    // The approval pane's decision request goes through the same raw fetch.
    const decision = canonicalApprovalResolutionRequest(runId, "apr_attach", "deny")
    expect((await unauthenticated(new URL(decision.path, url), decision.init)).status).toBe(401)
    const decided = await attached(new URL(decision.path, url), decision.init)
    expect(decided.status).toBe(200)
    const after = await (await attached(new URL(`/runs/${runId}/inspector`, url))).json()
    expect(after.approvals).toContainEqual(
      expect.objectContaining({ approvalId: "apr_attach", status: "rejected", decidedBy: "tui-operator" }),
    )

    // A runtime tool request waiting in this server is answered from the attached TUI
    // through the same server (the SDK client's permission.reply route), and released.
    let settled: string | undefined
    const pending = await Instance.provide({
      directory,
      async fn() {
        const chat = await Session.create({ title: "Fixture chat" })
        void Permission.ask({
          sessionID: chat.id,
          permission: "external_directory",
          patterns: ["/fixture/outside/*"],
          metadata: {},
          always: [],
          ruleset: [{ permission: "*", pattern: "*", action: "ask" }],
        }).then(
          () => (settled = "allowed"),
          () => (settled = "rejected"),
        )
        for (let attempt = 0; attempt < 50 && !(await Permission.list()).length; attempt++) await Bun.sleep(10)
        return (await Permission.list())[0]!
      },
    })
    const reply = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reply: "reject" }),
    }
    expect((await unauthenticated(new URL(`/permission/${pending.id}/reply`, url), reply)).status).toBe(401)
    expect((await attached(new URL(`/permission/${pending.id}/reply`, url), reply)).status).toBe(200)
    for (let attempt = 0; attempt < 50 && !settled; attempt++) await Bun.sleep(10)
    expect(settled).toBe("rejected")
    expect(await Instance.provide({ directory, fn: () => Permission.list() })).toEqual([])
  } finally {
    secret.mockRestore()
    await setLaunchDirectory(process.cwd())
    await Instance.disposeAll()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    await rm(root, { force: true, recursive: true })
  }
}, 30_000)
