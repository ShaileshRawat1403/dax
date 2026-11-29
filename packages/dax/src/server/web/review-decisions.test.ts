import { expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { compileWithRunId } from "@/execution/compiler"
import { ContractGuardian } from "@/execution/contract-guardian"
import { Instance } from "@/project/instance"
import { Session } from "@/session"
import { Storage } from "@/storage/storage"
import {
  addApprovalEvent,
  appendEventOnly,
  createEventAuthorityRun,
  transitionEventAuthority,
} from "@/state/events/event-transitions"
import { RunGateway } from "../run-gateway"
import { setLaunchDirectory } from "../directory-boundary"
import { configureTransport } from "../transport-security"
import { Server } from "../server"

async function seedPendingRun(directory: string, approvalId: string) {
  return Instance.provide({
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
      await appendEventOnly(run.id, "draft_created", { draftId: `draft_${approvalId}`, type: "patch", content: "" })
      await addApprovalEvent(run.id, approvalId, {
        approvalType: "patch_apply",
        title: "Approve governed worker changes",
        source: "workflow",
      })
      return run.id
    },
  })
}

/** Collects every event the review stream sends until it is cancelled. */
async function openReviewStream(app: ReturnType<typeof Server.App>) {
  const response = await app.request("http://localhost:4096/review/events")
  expect(response.headers.get("content-type")).toContain("text/event-stream")
  const reader = response.body!.getReader()
  const events: Array<{ type: string; properties?: Record<string, unknown> }> = []
  const decoder = new TextDecoder()
  let buffer = ""
  const done = (async () => {
    while (true) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }))
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      for (let index = buffer.indexOf("\n\n"); index >= 0; index = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const data = block
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("")
        if (data) events.push(JSON.parse(data))
      }
    }
  })()
  const resolvedFor = (runId: string) =>
    events.some((event) => event.type === "approval.resolved" && event.properties?.runId === runId)
  return {
    events,
    resolvedFor,
    async waitFor(runId: string, ms: number) {
      const end = Date.now() + ms
      while (Date.now() < end && !resolvedFor(runId)) await Bun.sleep(25)
      return resolvedFor(runId)
    },
    async close() {
      await reader.cancel().catch(() => undefined)
      await done
    },
  }
}

test("decisions from another process reach the browser through the run read-out, not the event stream", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "dax-web-decisions-")))
  const previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = root
  const directory = path.join(root, "project")
  try {
    await mkdir(directory)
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
    const outside = await seedPendingRun(directory, "apr_outside")
    const inside = await seedPendingRun(directory, "apr_inside")
    await setLaunchDirectory(directory)
    configureTransport({ hostname: "127.0.0.1", ports: [4096] })
    const app = Server.App()
    const readRun = async (runId: string) => (await app.request(`http://localhost:4096/review/runs/${runId}`)).json()
    expect((await readRun(outside)).approvals).toMatchObject([{ approvalId: "apr_outside", status: "pending" }])

    const stream = await openReviewStream(app)
    try {
      // A TUI running its own DAX server, or `dax approvals resolve`, decides in
      // a separate process with its own event bus.
      const child = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "review-decision.fixture.ts"),
          directory,
          outside,
          "apr_outside",
          "tui-operator",
          "deny",
        ],
        {
          cwd: path.join(import.meta.dir, "../../.."),
          env: { ...process.env, DAX_TEST_HOME: root, DAX_DISABLE_RUN_NOTICE: "1" },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const exitCode = await child.exited
      if (exitCode !== 0) console.error(await new Response(child.stderr).text())
      expect(exitCode).toBe(0)

      // The decision is durable, so the next read (the page's backed-off check) shows it.
      expect((await readRun(outside)).approvals).toMatchObject([
        { approvalId: "apr_outside", status: "rejected", decidedBy: "tui-operator" },
      ])
      // The browser's stream never hears about it.
      expect(await stream.waitFor(outside, 750)).toBe(false)

      // A decision made through this server (an attached TUI) does arrive on the stream.
      await Instance.provide({
        directory,
        fn: () =>
          RunGateway.resolveApproval(inside, "apr_inside", {
            decision: "deny",
            actorId: "tui-operator",
            source: "dax",
          }),
      })
      expect(await stream.waitFor(inside, 2_000)).toBe(true)
      expect((await readRun(inside)).approvals).toMatchObject([{ status: "rejected", decidedBy: "tui-operator" }])
    } finally {
      await stream.close()
    }
  } finally {
    await setLaunchDirectory(process.cwd())
    await Instance.disposeAll()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    await rm(root, { force: true, recursive: true })
  }
}, 30_000)
