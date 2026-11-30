// Load the registry first: entering through worker-run alone hits an existing
// circular import (registry -> worker-run).
import "./registry"
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { rmSync } from "fs"
import { WorkerRunEffects } from "./worker-run"
import { cleanupHarnessRuns } from "./workflow-event-harness"
import { fixtureHome, sessionWorkerRun, type WorkerRunOutcome } from "./worker-run.test-fixtures"
import { Instance } from "@/project/instance"
import { Session } from "@/session"
import * as RunEventStore from "@/state/events/run-event-store"
import {
  SESSION_LIST_CONCURRENCY,
  collectSessionHistoryRows,
  collectSessionShowSummary,
  formatSessionShowSummary,
  formatSessionTable,
  type SessionHistoryOutcome,
} from "@/cli/cmd/session"

/**
 * `session list` and `session show` agree for worker-run sessions because both
 * read the run's event-log projection, and sessions without a run journal keep
 * their legacy behavior.
 */

const { home, workspace } = fixtureHome("dax-session-agreement-")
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

async function listAndShow(sessionID: string) {
  return inProject(async () => {
    const session = await Session.get(sessionID)
    const [row] = await collectSessionHistoryRows([session])
    const show = await collectSessionShowSummary(sessionID)
    return { row, show, table: formatSessionTable([row]), rendered: formatSessionShowSummary(show) }
  })
}

const cases: [WorkerRunOutcome, "waiting_approval" | "completed" | "failed", SessionHistoryOutcome, string][] = [
  ["pending", "waiting_approval", "blocked", "Blocked"],
  ["approved", "completed", "completed", "Completed"],
  ["verification_changes_file", "failed", "failed", "Failed"],
  ["denied", "failed", "failed", "Failed"],
]

describe("session list and session show agree for worker runs", () => {
  for (const [outcome, runStatus, sessionOutcome, label] of cases) {
    test(`${outcome}: same machine status, outcome and verification in list and show`, async () => {
      const { runId } = await sessionWorkerRun(workspace, home, outcome)
      const { row, show, table, rendered } = await listAndShow(runId)

      expect(row.run_status).toBe(runStatus)
      expect(show.run_status).toBe(runStatus)
      expect(show.governed_run?.status).toBe(runStatus)
      expect(row.outcome).toBe(sessionOutcome)
      expect(show.outcome).toBe(sessionOutcome)
      expect(row.verification_result).toBe(show.verification_result)
      expect(show.verification_result).toBe(`verification_${show.governed_run!.verification}`)
      // The words each surface prints come from the same machine outcome.
      expect(table).toContain(label)
      expect(rendered).toMatch(new RegExp(`Outcome\\s*│\\s*${label}`))
    })
  }

  test("a session without a run journal keeps its legacy list and show behavior", async () => {
    const session = await inProject(() => Session.create({ title: "plain chat session" }))
    const { row, show } = await listAndShow(session.id)

    expect(row.run_status).toBeUndefined()
    expect(show.run_status).toBeUndefined()
    expect(show.governed_run).toBeUndefined()
    // Legacy derivation from the session timeline and chat verification.
    expect(row.outcome).toBe("active")
    expect(show.outcome).toBe(row.outcome)
    expect(row.verification_result).toBe(show.verification_result)
  })

  test("the list reads run journals only for sessions that have one, a bounded number of sessions at a time", async () => {
    const legacy = await inProject(() => Session.create({ title: "plain chat session" }))
    // More journaled sessions than the concurrency limit.
    const runs = []
    for (let index = 0; index < SESSION_LIST_CONCURRENCY + 2; index++) {
      runs.push(await sessionWorkerRun(workspace, home, index % 2 ? "approved" : "pending"))
    }
    const runIds = new Set(runs.map((run) => run.runId))
    const projected: string[] = []
    const active = new Map<string, number>()
    let peakSessions = 0
    const project = RunEventStore.projectRunStateFromEvents
    const spy = spyOn(RunEventStore, "projectRunStateFromEvents").mockImplementation(async (runId: string) => {
      projected.push(runId)
      active.set(runId, (active.get(runId) ?? 0) + 1)
      peakSessions = Math.max(peakSessions, active.size)
      try {
        await Bun.sleep(10)
        return await project(runId)
      } finally {
        const left = active.get(runId)! - 1
        if (left === 0) active.delete(runId)
        else active.set(runId, left)
      }
    })
    try {
      const sessions = await inProject(() => Promise.all([legacy.id, ...runIds].map((id) => Session.get(id))))
      const rows = await inProject(() => collectSessionHistoryRows(sessions))
      expect(rows).toHaveLength(runIds.size + 1)
      // No journal is read for the session that has none, by the list or anything it calls.
      expect(projected).not.toContain(legacy.id)
      expect(new Set(projected)).toEqual(runIds)
      // Sessions are summarized concurrently, but never more than the limit at once.
      expect(peakSessions).toBeGreaterThan(1)
      expect(peakSessions).toBeLessThanOrEqual(SESSION_LIST_CONCURRENCY)
    } finally {
      spy.mockRestore()
    }
  }, 30_000)
})
