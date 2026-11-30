import "@/workflows/registry"
import { expect, test } from "bun:test"
import { mkdirSync, rmSync } from "node:fs"
import path from "node:path"
import { WorkerRunEffects } from "@/workflows/worker-run"
import { fixtureHome, git, sessionWorkerRun } from "@/workflows/worker-run.test-fixtures"

test("a fresh approvals CLI discovers only the current project's pending worker patch approvals", async () => {
  const { home, workspace } = fixtureHome("dax-approval-discovery-")
  const previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = home
  const elsewhere = path.join(home, "other-project")
  const entry = path.resolve(import.meta.dir, "../../index.ts")

  function list(cwd: string, ...args: string[]) {
    const result = Bun.spawnSync(["bun", "run", entry, "approvals", "--format", "json", ...args], {
      cwd,
      env: { ...process.env, DAX_DISABLE_RUN_NOTICE: "1" },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return JSON.parse(result.stdout.toString())
  }

  try {
    mkdirSync(elsewhere)
    git(workspace, "init", "-q", "-b", "main")
    git(workspace, "commit", "--allow-empty", "-qm", "first project")
    git(elsewhere, "init", "-q", "-b", "main")
    git(elsewhere, "commit", "--allow-empty", "-qm", "second project")
    const first = await sessionWorkerRun(workspace, home, "pending")
    const second = await sessionWorkerRun(workspace, home, "pending")
    const approved = await sessionWorkerRun(workspace, home, "approved")
    const denied = await sessionWorkerRun(workspace, home, "denied")
    const foreign = await sessionWorkerRun(elsewhere, home, "pending")

    const rows = list(workspace)
    expect(rows).toEqual([
      expect.objectContaining({ session_id: first.runId, requested_action: "patch apply" }),
      expect.objectContaining({ session_id: second.runId, requested_action: "patch apply" }),
    ])
    expect(list(workspace, "--session", first.runId)).toEqual([rows[0]])
    expect(list(workspace, "--session", approved.runId)).toEqual([])
    expect(list(workspace, "--session", denied.runId)).toEqual([])
    expect(list(elsewhere)).toEqual([expect.objectContaining({ session_id: foreign.runId })])
  } finally {
    WorkerRunEffects.reset()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
}, 30_000)
