import { expect, spyOn, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { compileWithRunId } from "@/execution/compiler"
import { ContractGuardian } from "@/execution/contract-guardian"
import { Instance } from "@/project/instance"
import { Provider } from "@/provider/provider"
import { MCP } from "@/mcp"
import { Plugin } from "@/plugin"
import { Skill } from "@/skill/skill"
import { Session } from "@/session"
import * as Secrets from "@/secrets/secrets-loader"
import { RunGateway } from "../run-gateway"
import {
  addApprovalEvent,
  appendEventOnly,
  createEventAuthorityRun,
  transitionEventAuthority,
} from "@/state/events/event-transitions"
import { Storage } from "@/storage/storage"
import { setLaunchDirectory } from "../directory-boundary"
import { configureTransport } from "../transport-security"
import { Server } from "../server"

const patch = [
  "diff --git a/src/retry.ts b/src/retry.ts",
  "--- a/src/retry.ts",
  "+++ b/src/retry.ts",
  "@@ -1 +1 @@",
  "-export const attempts = 1",
  "+export const attempts = 3",
  "",
].join("\n")

async function seedWorkerRun(directory: string, failure?: { code: string; message: string }) {
  return Instance.provide({
    directory,
    async fn() {
      const run = await Session.create({ title: "Retry transient network failures" })
      const { contract } = compileWithRunId(
        {
          request: {
            intent: { input: "Retry transient network failures", repoPath: directory },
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
      await appendEventOnly(run.id, "mutation_recorded", { receiptIds: [], changedPaths: ["src/retry.ts"] })
      await appendEventOnly(run.id, "verification_recorded", {
        status: "passed",
        receipts: [],
        checks: [
          {
            id: "unit-tests",
            kind: "test",
            label: "Unit tests",
            command: "bun test",
            cwd: directory,
            required: true,
            risk: "low",
            exitCode: 0,
            status: "passed",
            startedAt: "2026-01-01T00:00:00.000Z",
            finishedAt: "2026-01-01T00:00:01.000Z",
            durationMs: 1000,
            stdoutPreview: "12 tests passed",
            stderrPreview: "",
          },
        ],
      })
      if (failure) {
        await transitionEventAuthority(run.id, "failed", "run_failed", { error: { ...failure, retryable: false } })
        return run.id
      }
      await appendEventOnly(run.id, "draft_created", { draftId: "draft_review", type: "patch", content: patch })
      await addApprovalEvent(run.id, "apr_review", {
        approvalType: "patch_apply",
        title: "Approve governed worker changes",
        reason: "The worker produced a patch which requires review.",
        expectedConsequence: "The reviewed patch becomes an approved artifact.",
        source: "workflow",
      })
      return run.id
    },
  })
}

test("web review reads a project's durable worker review and serves the browser assets", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "dax-web-review-")))
  const previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = root
  const directory = path.join(root, "fixture-project")
  const other = path.join(root, "other-project")
  try {
    for (const [location, initialCommit] of [
      [directory, "review"],
      [other, "other"],
    ]) {
      await mkdir(location)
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
          initialCommit,
        ]).exitCode,
      ).toBe(0)
    }
    const runId = await seedWorkerRun(directory)
    const failure = {
      code: "verification_changed_checkout",
      message: "Verification changed a tracked file.",
    }
    const failedRunId = await seedWorkerRun(directory, failure)
    const otherRunId = await seedWorkerRun(other)
    const otherId = await Instance.provide({
      directory: other,
      async fn() {
        const id = Instance.project.id
        await Instance.dispose()
        return id
      },
    })
    await writeFile(path.join(other, ".env"), "DAX_TEST_SWITCH_ENV_PROBE=workspace-only\n")
    let otherChatId: string | undefined
    await setLaunchDirectory(directory)
    // Transport settings are process-wide; do not depend on what an earlier test left.
    configureTransport({ hostname: "127.0.0.1", ports: [4096] })
    const app = Server.App()
    const read = (route: string) => app.request(`http://localhost:4096${route}`)
    const page = await read("/review")
    expect(page.status).toBe(200)
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'")
    const html = await page.text()
    expect(html).toContain("New chat")
    expect(html).toContain("New task")
    for (const id of [
      '<main id="main" class="panes">',
      'id="task-pane"',
      'id="quick-intent"',
      'id="pane-switch"',
      'id="review-divider"',
      'id="milestones"',
      'id="scope-popover"',
      'id="palette"',
      'id="templates"',
      'id="project-page"',
      'popovertarget="workspace-menu"',
      'id="workspace-menu-access"',
      'id="workspace-menu-review-count"',
      'id="visit-briefing"',
      'id="run-safeguards"',
    ])
      expect(html).toContain(id)
    expect((await read("/review/review.js")).headers.get("content-type")).toContain("text/javascript")
    expect((await read("/review/chat.js")).headers.get("content-type")).toContain("text/javascript")
    const model = await read("/review/model.js")
    expect(model.headers.get("content-type")).toContain("text/javascript")
    expect(await model.text()).toContain("export function milestones")
    expect((await read("/review/review.css")).headers.get("content-type")).toContain("text/css")
    const governance = await read("/review/governance.js")
    expect(governance.headers.get("content-type")).toContain("text/javascript")
    expect(governance.headers.get("content-security-policy")).toContain("script-src 'self'")
    expect(await governance.text()).toContain("export function decisionBrief")

    const list = await (await read("/review/runs")).json()
    expect(list.activeRuns).toContainEqual(expect.objectContaining({ runId, status: "waiting_approval" }))
    expect(list.recentRuns).toContainEqual(expect.objectContaining({ runId: failedRunId, status: "failed" }))
    const failed = await read(`/review/runs/${failedRunId}`)
    expect(await failed.json()).toMatchObject({ status: "failed", error: failure, patch: null, approvals: [] })
    const detail = await read(`/review/runs/${runId}`)
    expect(detail.headers.get("cache-control")).toBe("no-store")
    expect(await detail.json()).toMatchObject({
      kind: "worker_review",
      runId,
      status: "waiting_approval",
      changes: ["src/retry.ts"],
      patch,
      activity: expect.arrayContaining([
        expect.objectContaining({ eventType: "verification_recorded" }),
        expect.objectContaining({ eventType: "approval_requested" }),
      ]),
      verification: { checks: [{ status: "passed", command: "bun test" }] },
      safeguards: {
        risk: expect.any(String),
        timeoutMs: expect.any(Number),
        allowedPaths: { values: expect.any(Array) },
        network: null,
        sandbox: null,
      },
      completion: { proof: null, integrityWarning: null },
      approvals: [
        {
          approvalId: "apr_review",
          status: "pending",
          risk: expect.any(String),
          expectedConsequence: "The reviewed patch becomes an approved artifact.",
        },
      ],
    })

    const secret = spyOn(Secrets, "getSecrets").mockResolvedValue({ serverPassword: undefined } as never)
    const create = spyOn(RunGateway, "createRun").mockResolvedValue({
      runId,
      workflowClass: "worker_run",
    } as Awaited<ReturnType<typeof RunGateway.createRun>>)
    let chatId: string | undefined
    try {
      const chatRequest = (route: string, init?: RequestInit, authorized = true) => {
        const headers = new Headers(init?.headers)
        headers.set("host", "localhost:4096")
        if (authorized) headers.set("authorization", `Basic ${btoa("dax:fixture-password")}`)
        return app.request(`http://localhost:4096/review/chats${route}`, { ...init, headers })
      }
      const sendMessage = (id: string, body: object, authorized = true) =>
        chatRequest(
          `/${id}/message`,
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
          authorized,
        )
      expect(await (await chatRequest("")).json()).toEqual([])
      expect((await chatRequest("", { method: "POST" }, false)).status).toBe(403)
      expect(await (await read("/review/project")).json()).toMatchObject({
        canChat: false,
        canStartRuns: false,
        trust: { state: "nothing_to_trust", command: "dax trust" },
      })
      expect(await (await read("/review/account")).json()).toEqual({ access: "read-only", operator: null })
      expect((await read("/review/extensions")).status).toBe(403)
      expect((await read("/review/extensions/skill?name=fixture")).status).toBe(403)
      expect((await (await read("/review/projects")).json()).projects).toHaveLength(1)
      expect((await read(`/review/project?project=${otherId}`)).status).toBe(403)

      const sendTask = (body: object, authorized = false, scope = "") =>
        app.request("http://localhost:4096/review/runs" + scope, {
          method: "POST",
          headers: {
            host: "localhost:4096",
            "content-type": "application/json",
            ...(authorized ? { authorization: `Basic ${btoa("dax:fixture-password")}` } : {}),
          },
          body: JSON.stringify(body),
        })
      const task = {
        workerId: "codex",
        task: "Add a test",
        writeScope: ["src/**"],
        verification: ["bun test"],
      }
      expect((await sendTask(task)).status).toBe(403)
      secret.mockResolvedValue({ serverPassword: "fixture-password" } as never)
      const readOperator = (route: string, method = "GET") =>
        app.request(`http://localhost:4096/review/${route}`, {
          method,
          headers: { authorization: `Basic ${btoa("dax:fixture-password")}` },
        })
      expect((await read("/review/account")).status).toBe(401)
      expect(await (await readOperator("account")).json()).toEqual({ access: "authenticated", operator: "dax" })
      expect((await (await readOperator("projects")).json()).projects).toContainEqual(
        expect.objectContaining({ id: otherId, repository: other, git: true }),
      )
      const selected = `?project=${otherId}`
      expect((await read(`/review/project${selected}`)).status).toBe(401)
      expect((await readOperator("project?project=unknown")).status).toBe(404)
      expect((await readOperator(`project${selected}&directory=${encodeURIComponent(directory)}`)).status).toBe(400)
      expect(await (await readOperator("project" + selected)).json()).toMatchObject({ repository: other })
      expect(process.env.DAX_TEST_SWITCH_ENV_PROBE).toBeUndefined()
      expect(await (await readOperator("project")).json()).toMatchObject({ repository: directory })
      expect((await readOperator(`runs/${runId}${selected}`)).status).toBe(404)
      expect((await readOperator(`runs/${otherRunId}`)).status).toBe(404)
      expect((await readOperator(`runs/${otherRunId}${selected}`)).status).toBe(200)
      const selectedRuns = await (await readOperator("runs" + selected)).json()
      expect(selectedRuns.activeRuns.map(({ runId }: { runId: string }) => runId)).toEqual([otherRunId])
      const plugins = spyOn(Plugin, "toolsFromSources").mockResolvedValue([
        { hooks: {}, origin: ["configured", "file:///private/config/my-plugin.js"] },
      ])
      const mcp = spyOn(MCP, "status").mockResolvedValue({
        fixture: { status: "failed", error: "private connector details" },
      })
      const connect = spyOn(MCP, "connect").mockImplementation(async () => {
        mcp.mockResolvedValue({ fixture: { status: "connected" } })
      })
      const disconnect = spyOn(MCP, "disconnect").mockImplementation(async () => {
        mcp.mockResolvedValue({ fixture: { status: "disabled" } })
      })
      const catalog = spyOn(MCP, "toolCatalog").mockResolvedValue([
        { server: "fixture", name: "read_example", description: "Read an example record" },
      ])
      const skills = spyOn(Skill, "all").mockResolvedValue([
        {
          name: "fixture",
          description: "Review a patch",
          location: "/private/config/SKILL.md",
          content: "Private instructions",
        },
      ])
      try {
        expect(await (await readOperator("extensions")).json()).toEqual({
          plugins: [{ name: "my-plugin.js", kind: "Configured" }],
          manage: { available: true, file: "dax.json", version: "absent" },
          servers: [{ name: "fixture", status: "failed", scope: "inherited", editable: false }],
          skills: [{ name: "fixture", description: "Review a patch" }],
        })
        const changeConnection = (body: object, origin?: string) =>
          app.request("http://localhost:4096/review/extensions/connection" + selected, {
            method: "POST",
            headers: {
              authorization: `Basic ${btoa("dax:fixture-password")}`,
              "content-type": "application/json",
              ...(origin ? { origin } : {}),
            },
            body: JSON.stringify(body),
          })
        expect((await changeConnection({ name: "fixture", action: "connect" }, "http://127.0.0.1:4096")).status).toBe(
          403,
        )
        expect((await changeConnection({ name: "unknown", action: "connect" })).status).toBe(404)
        expect((await changeConnection({ name: "fixture", action: "connect", command: ["ignored"] })).status).toBe(400)
        expect(connect).not.toHaveBeenCalled()
        const started = Promise.withResolvers<void>()
        const finish = Promise.withResolvers<void>()
        connect.mockImplementationOnce(async () => {
          started.resolve()
          await finish.promise
          mcp.mockResolvedValue({ fixture: { status: "connected" } })
        })
        const connecting = changeConnection({ name: "fixture", action: "connect" })
        await Promise.race([started.promise, connecting])
        try {
          expect((await changeConnection({ name: "fixture", action: "disconnect" })).status).toBe(409)
        } finally {
          finish.resolve()
        }
        expect(await (await connecting).json()).toEqual({ status: "connected" })
        expect(connect).toHaveBeenCalledWith("fixture")
        expect(await (await readOperator(`extensions/tools${selected}&name=fixture`)).json()).toEqual({
          status: "connected",
          tools: [{ name: "read_example", description: "Read an example record" }],
        })
        expect(catalog).toHaveBeenCalledWith("fixture")
        expect(await (await readOperator(`extensions/skill${selected}&name=fixture`)).json()).toEqual({
          content: "Private instructions",
        })
        expect(await (await changeConnection({ name: "fixture", action: "disconnect" })).json()).toEqual({
          status: "disabled",
        })
        expect(disconnect).toHaveBeenCalledWith("fixture")
        expect(await (await readOperator(`extensions/tools${selected}&name=fixture`)).json()).toEqual({
          status: "disabled",
          tools: [],
        })
      } finally {
        catalog.mockRestore()
        disconnect.mockRestore()
        connect.mockRestore()
        skills.mockRestore()
        mcp.mockRestore()
        plugins.mockRestore()
      }
      expect((await chatRequest("", { method: "POST" }, false)).status).toBe(401)
      expect((await chatRequest("", { method: "POST", headers: { origin: "http://127.0.0.1:4096" } })).status).toBe(403)
      const created = await chatRequest("", { method: "POST" })
      expect(created.status).toBe(201)
      const chat = await created.json()
      chatId = chat.id
      expect(chat.id).toMatch(/^ses_.+_webchat$/)
      expect(chat.title).toBe("New chat")
      expect(await (await chatRequest("")).json()).toEqual([chat])
      const alternateChat = await readOperator("chats" + selected, "POST")
      expect(alternateChat.status).toBe(201)
      const otherChat = await alternateChat.json()
      otherChatId = otherChat.id
      expect(await (await readOperator("chats" + selected)).json()).toEqual([otherChat])
      expect(await (await chatRequest("")).json()).toEqual([chat])
      expect((await readOperator(`chats/${chat.id}${selected}`)).status).toBe(404)
      expect((await chatRequest(`/${otherChat.id}`)).status).toBe(404)
      expect(await (await chatRequest(`/${chat.id}`)).json()).toMatchObject({ messages: [], progress: "idle" })
      expect((await chatRequest(`/${runId}`)).status).toBe(404)
      expect((await sendMessage(runId, { text: "Do something" })).status).toBe(404)
      expect((await sendMessage(chat.id, { text: "Do something", agent: "plan" })).status).toBe(400)
      expect((await sendMessage(chat.id, { text: "Do something" }, false)).status).toBe(401)

      const defaultModel = spyOn(Provider, "defaultModel").mockRejectedValue(new Error("no providers found"))
      try {
        expect(await (await chatRequest("/model")).json()).toEqual({ model: null })
        expect((await sendMessage(chat.id, { text: "Say hello" })).status).toBe(422)
        expect(await (await chatRequest(`/${chat.id}`)).json()).toMatchObject({ messages: [], progress: "idle" })
      } finally {
        defaultModel.mockRestore()
      }

      expect((await sendTask({ ...task, repoPath: other }, true)).status).toBe(400)
      expect((await sendTask({ ...task, verification: [] }, true)).status).toBe(400)
      expect(create).not.toHaveBeenCalled()
      const started = await sendTask(task, true)
      expect(started.status).toBe(200)
      expect(await started.json()).toEqual({ runId })
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          workflowHint: "worker_run",
          intent: { kind: "workflow_step", input: task.task, repoPath: directory },
          personaPreset: { personaId: "governed-worker", providerHint: "worker:codex" },
          workerConstraints: expect.objectContaining({ writeScope: task.writeScope, verification: task.verification }),
        }),
      )
      expect((await sendTask(task, true, selected)).status).toBe(200)
      expect(create).toHaveBeenLastCalledWith(
        expect.objectContaining({ intent: { kind: "workflow_step", input: task.task, repoPath: other } }),
      )
    } finally {
      create.mockRestore()
      secret.mockRestore()
    }

    expect(chatId).toBeDefined()
    expect((await read(`/review/chats/${chatId}`)).status).toBe(200)
    await setLaunchDirectory(other)
    expect((await read(`/review/chats/${chatId}`)).status).toBe(404)
    expect(await (await read("/review/chats")).json()).toEqual([expect.objectContaining({ id: otherChatId })])
    expect((await read(`/review/runs/${runId}`)).status).toBe(404)
    await setLaunchDirectory(root)
    expect(await (await read("/review/projects")).json()).toMatchObject({
      current: "global",
      projects: [{ repository: root, git: false }],
    })
  } finally {
    await setLaunchDirectory(process.cwd())
    await Instance.disposeAll()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    await rm(root, { force: true, recursive: true })
  }
})
