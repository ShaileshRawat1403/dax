// Load the registry first: entering through worker-run alone hits an existing
// circular import (registry -> worker-run).
import "./registry"
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { rmSync } from "fs"
import { WorkerRunEffects } from "./worker-run"
import { cleanupHarnessRuns } from "./workflow-event-harness"
import { fixtureHome, sessionWorkerRun } from "./worker-run.test-fixtures"
import { Instance } from "@/project/instance"
import { RunGateway, failureFromRunState } from "@/server/run-gateway"
import { RunSnapshot } from "@/server/run-contract"
import { collectSessionShowSummary, formatSessionShowSummary } from "@/cli/cmd/session"
import { terminalRunLines } from "@/cli/cmd/worker"

/**
 * A failed worker run's own failure code and message reach the run snapshot,
 * `dax worker run` and `session show`, while terminalReason keeps its value.
 */

const { home, workspace } = fixtureHome("dax-failure-projection-")
const previousHome = process.env.DAX_TEST_HOME
beforeAll(() => {
  process.env.DAX_TEST_HOME = home
})
afterEach(() => WorkerRunEffects.reset())
afterAll(async () => {
  await cleanupHarnessRuns()
  if (previousHome === undefined) delete process.env.DAX_TEST_HOME
  else process.env.DAX_TEST_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

const inProject = <T>(fn: () => Promise<T>) => Instance.provide({ directory: workspace, fn })

describe("worker run failure in the run projection", () => {
  for (const [outcome, code, detail] of [
    ["verification_changes_file", "verification_changed_checkout", "src/generated.txt"],
    ["latin1", "unsupported_encoding", "src/legacy.txt"],
  ] as const) {
    test(`a ${code} failure keeps terminalReason and adds the recorded code and message`, async () => {
      const { runId } = await sessionWorkerRun(workspace, home, outcome)

      const snapshot = await inProject(() => RunGateway.getSnapshot(runId))
      expect(snapshot.status).toBe("failed")
      expect(snapshot.terminalReason).toBe("execution_error")
      expect(snapshot.failure?.code).toBe(code)
      expect(snapshot.failure?.message).toContain(detail)
      // The public schema accepts and keeps the field.
      expect(RunSnapshot.parse(snapshot).failure).toEqual(snapshot.failure)

      const lines = terminalRunLines(snapshot)
      expect(lines[0]).toBe("Run failed (execution_error).")
      expect(lines[1]).toBe(`Failure code: ${code}`)
      expect(lines[2]).toContain(detail)

      const show = await inProject(() => collectSessionShowSummary(runId))
      expect(show.governed_run?.failure).toEqual(snapshot.failure)
      const rendered = formatSessionShowSummary(show)
      expect(rendered).toContain(code)
      expect(rendered).toContain(detail)
    })
  }

  test("a denied run keeps terminalReason workflow_rejected and shows its recorded approval_rejected failure", async () => {
    const { runId } = await sessionWorkerRun(workspace, home, "denied")

    const snapshot = await inProject(() => RunGateway.getSnapshot(runId))
    expect(snapshot.status).toBe("failed")
    expect(snapshot.terminalReason).toBe("workflow_rejected")
    expect(snapshot.failure).toEqual({ code: "approval_rejected", message: "Approval was denied" })
    expect(terminalRunLines(snapshot)).toEqual([
      "Run failed (workflow_rejected).",
      "Failure code: approval_rejected",
      "Failure: Approval was denied",
    ])
    const show = await inProject(() => collectSessionShowSummary(runId))
    expect(show.governed_run?.failure).toEqual(snapshot.failure)
  })

  test("pending and completed runs carry no failure", async () => {
    for (const outcome of ["pending", "approved"] as const) {
      const { runId } = await sessionWorkerRun(workspace, home, outcome)
      const snapshot = await inProject(() => RunGateway.getSnapshot(runId))
      expect(snapshot.status).toBe(outcome === "pending" ? "waiting_approval" : "completed")
      expect(snapshot.failure).toBeUndefined()
    }
  })

  test("only worker runs carry a failure: other recorded workflow classes and runs without meta do not", async () => {
    for (const metaClass of ["repo_analyze", null] as const) {
      const { runId } = await sessionWorkerRun(workspace, home, "verification_changes_file", metaClass)
      const snapshot = await inProject(() => RunGateway.getSnapshot(runId))
      expect(snapshot.status).toBe("failed")
      expect(snapshot.terminalReason).toBe("execution_error")
      expect(snapshot.failure).toBeUndefined()
      const show = await inProject(() => collectSessionShowSummary(runId))
      expect(show.governed_run?.failure).toBeUndefined()
    }
  })

  test("the message is redacted and bounded like the run inspector's operator-facing text", async () => {
    const { runId } = await sessionWorkerRun(workspace, home, "worker_exits_with_secret_in_stderr")

    const snapshot = await inProject(() => RunGateway.getSnapshot(runId))
    expect(snapshot.failure?.code).toBe("execution_error")
    const message = snapshot.failure!.message!
    expect(message).toContain("worker codex exited 3")
    expect(message).toContain("api_key=[REDACTED]")
    expect(message).not.toContain("sk-ant-")
    expect(message.length).toBe(512)
    expect(message.endsWith("…")).toBeTrue()
    // The run's own record is unchanged: only the public projection is bounded.
    const show = await inProject(() => collectSessionShowSummary(runId))
    expect(show.governed_run?.failure).toEqual(snapshot.failure)
  })

  test("older and legacy run states: only a recorded failure code is shown, never an invented one", () => {
    expect(failureFromRunState(null, "worker_run")).toBeUndefined()
    expect(failureFromRunState({ status: "failed", error: null }, "worker_run")).toBeUndefined()
    expect(failureFromRunState({ status: "failed" }, "worker_run")).toBeUndefined()
    expect(
      failureFromRunState({ status: "completed", error: { code: "x", message: "y" } }, "worker_run"),
    ).toBeUndefined()
    // Legacy run-state store shape: code and message.
    expect(
      failureFromRunState({ status: "failed", error: { code: "worker_failed", message: "exited 7" } }, "worker_run"),
    ).toEqual({
      code: "worker_failed",
      message: "exited 7",
    })
    expect(
      failureFromRunState({ status: "failed", error: { code: "worker_failed", message: "" } }, "worker_run"),
    ).toEqual({
      code: "worker_failed",
    })
    // Not a worker run: nothing, even with a recorded error.
    expect(
      failureFromRunState({ status: "failed", error: { code: "x", message: "y" } }, "draft_and_approve"),
    ).toBeUndefined()
    expect(failureFromRunState({ status: "failed", error: { code: "x", message: "y" } }, undefined)).toBeUndefined()
    // An older snapshot without the field still parses.
    const older = RunSnapshot.parse({
      schemaVersion: "v1",
      authority: "dax",
      runId: "ses_old",
      status: "failed",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      pendingApprovalCount: 0,
      terminalReason: "execution_error",
    })
    expect(older.failure).toBeUndefined()
    expect(terminalRunLines(older)).toEqual(["Run failed (execution_error)."])
  })
})
