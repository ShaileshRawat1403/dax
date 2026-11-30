import "@/workflows/registry"
import { expect, test } from "bun:test"
import { mkdirSync, realpathSync, rmSync } from "node:fs"
import path from "node:path"
import { Instance } from "@/project/instance"
import { Session } from "@/session"
import { RunGateway } from "@/server/run-gateway"
import { Server } from "@/server/server"
import { setLaunchDirectory } from "@/server/directory-boundary"
import { configureTransport } from "@/server/transport-security"
import * as Secrets from "@/secrets/secrets-loader"
import { WorkerRunEffects } from "@/workflows/worker-run"
import { fixtureHome, git, sessionWorkerRun } from "@/workflows/worker-run.test-fixtures"

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("Expected promise to reject")
}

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
    await Instance.disposeAll()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
}, 30_000)

test("G08: sibling worktrees sharing a project ID are isolated across discovery, direct lookup, and resolution", async () => {
  const { home, workspace } = fixtureHome("dax-approval-g08-worktree-")
  const previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = home
  const siblingWorktree = path.join(home, "sibling-worktree")
  const entry = path.resolve(import.meta.dir, "../../index.ts")

  function runCli(cwd: string, ...args: string[]) {
    return Bun.spawnSync(["bun", "run", entry, ...args], {
      cwd,
      env: { ...process.env, DAX_DISABLE_RUN_NOTICE: "1" },
    })
  }

  try {
    git(workspace, "init", "-q", "-b", "main")
    git(workspace, "commit", "--allow-empty", "-qm", "root commit")
    git(workspace, "worktree", "add", "-q", "-b", "wt-sibling", siblingWorktree)

    const primaryDir = realpathSync(workspace)
    const siblingDir = realpathSync(siblingWorktree)

    const runPrimary = await sessionWorkerRun(primaryDir, home, "pending")
    const runSibling = await sessionWorkerRun(siblingDir, home, "pending")

    // Confirm both worktrees share the exact same project ID.
    const primaryProjectId = await Instance.provide({ directory: primaryDir, fn: () => Instance.project.id })
    const siblingProjectId = await Instance.provide({ directory: siblingDir, fn: () => Instance.project.id })
    expect(primaryProjectId).toBe(siblingProjectId)

    // 1. Discovery boundary (CLI & RunGateway)
    const primaryList = runCli(primaryDir, "approvals", "--format", "json")
    expect(primaryList.exitCode, primaryList.stderr.toString()).toBe(0)
    const primaryRows = JSON.parse(primaryList.stdout.toString()) as Array<{ id: string; session_id: string }>
    expect(primaryRows.map((row) => row.session_id)).toEqual([runPrimary.runId])

    const siblingList = runCli(siblingDir, "approvals", "--format", "json")
    expect(siblingList.exitCode, siblingList.stderr.toString()).toBe(0)
    const siblingRows = JSON.parse(siblingList.stdout.toString()) as Array<{ id: string; session_id: string }>
    expect(siblingRows.map((row) => row.session_id)).toEqual([runSibling.runId])

    const gatewayPrimary = await Instance.provide({
      directory: primaryDir,
      fn: () => RunGateway.listPendingWorkerApprovals(),
    })
    expect(gatewayPrimary.map((item) => item.runId)).toEqual([runPrimary.runId])

    // 2. Direct lookup boundary (CLI, RunGateway, HTTP route)
    const crossSessionCli = runCli(primaryDir, "approvals", "--session", runSibling.runId, "--format", "json")
    expect(crossSessionCli.exitCode).not.toBe(0)

    expect(
      await rejection(Instance.provide({ directory: primaryDir, fn: () => RunGateway.getApprovals(runSibling.runId) })),
    ).toBeInstanceOf(Session.IdentityMismatchError)

    // 3. Approval resolution boundary (CLI, RunGateway, HTTP route)
    const siblingApprovalId = siblingRows[0]!.id
    const crossResolveCli = runCli(
      primaryDir,
      "approvals",
      "resolve",
      siblingApprovalId,
      "--run",
      runSibling.runId,
      "--decision",
      "approve",
    )
    expect(crossResolveCli.exitCode).not.toBe(0)

    expect(
      await rejection(
        Instance.provide({
          directory: primaryDir,
          fn: () =>
            RunGateway.resolveApproval(runSibling.runId, siblingApprovalId, {
              decision: "approve",
              actorId: "cross-worktree-operator",
              source: "dax",
            }),
        }),
      ),
    ).toBeInstanceOf(Session.IdentityMismatchError)

    // Verify HTTP /runs/:runID/approvals boundaries fail closed (404) for sibling run.
    await setLaunchDirectory(primaryDir)
    configureTransport({ hostname: "127.0.0.1", ports: [4096] })
    const app = Server.App()
    const getCross = await app.request(`http://localhost:4096/runs/${runSibling.runId}/approvals`)
    expect(getCross.status).toBe(404)

    // Confirm sibling approval is still pending and can be resolved cleanly from its owning worktree.
    const stillPending = await Instance.provide({
      directory: siblingDir,
      fn: () => RunGateway.getApprovals(runSibling.runId),
    })
    expect(stillPending).toHaveLength(1)
    expect(stillPending[0]!.approvalId).toBe(siblingApprovalId)

    const resolvedInSibling = runCli(
      siblingDir,
      "approvals",
      "resolve",
      siblingApprovalId,
      "--run",
      runSibling.runId,
      "--decision",
      "approve",
    )
    expect(resolvedInSibling.exitCode, resolvedInSibling.stderr.toString()).toBe(0)
  } finally {
    await setLaunchDirectory(process.cwd())
    WorkerRunEffects.reset()
    await Instance.disposeAll()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
}, 40_000)

test("G08: sibling non-git directories sharing global project ID are isolated across approval boundaries", async () => {
  const { home } = fixtureHome("dax-approval-g08-global-")
  const previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = home
  const dirA = path.join(home, "dir-a")
  const dirB = path.join(home, "dir-b")
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })

  try {
    const realA = realpathSync(dirA)
    const realB = realpathSync(dirB)

    const runA = await sessionWorkerRun(realA, home, "pending")
    const runB = await sessionWorkerRun(realB, home, "pending")

    const listA = await Instance.provide({ directory: realA, fn: () => RunGateway.listPendingWorkerApprovals() })
    expect(listA.map((item) => item.runId)).toEqual([runA.runId])

    const listB = await Instance.provide({ directory: realB, fn: () => RunGateway.listPendingWorkerApprovals() })
    expect(listB.map((item) => item.runId)).toEqual([runB.runId])

    expect(
      await rejection(Instance.provide({ directory: realA, fn: () => RunGateway.getApprovals(runB.runId) })),
    ).toBeInstanceOf(Session.IdentityMismatchError)

    const bApprovalId = listB[0]!.approvalId
    expect(
      await rejection(
        Instance.provide({
          directory: realA,
          fn: () =>
            RunGateway.resolveApproval(runB.runId, bApprovalId, {
              decision: "deny",
              actorId: "operator",
              source: "dax",
            }),
        }),
      ),
    ).toBeInstanceOf(Session.IdentityMismatchError)

    // HTTP POST /runs/:runID/approvals/:approvalID with serverPassword set also returns 404 on sibling run.
    const { spyOn } = await import("bun:test")
    const secretSpy = spyOn(Secrets, "getSecrets").mockResolvedValue({ serverPassword: "pw" } as never)
    try {
      await setLaunchDirectory(realA)
      configureTransport({ hostname: "127.0.0.1", ports: [4096] })
      const app = Server.App()
      const postCross = await app.request(`http://localhost:4096/runs/${runB.runId}/approvals/${bApprovalId}`, {
        method: "POST",
        headers: {
          host: "localhost:4096",
          authorization: `Basic ${btoa("dax:pw")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ decision: "deny", actorId: "operator", source: "dax" }),
      })
      expect(postCross.status).toBe(404)
    } finally {
      secretSpy.mockRestore()
    }
  } finally {
    await setLaunchDirectory(process.cwd())
    WorkerRunEffects.reset()
    await Instance.disposeAll()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
}, 40_000)

test("G08: distinct projects cannot access or resolve each other's approvals by run ID", async () => {
  const { home, workspace } = fixtureHome("dax-approval-g08-cross-project-")
  const previousHome = process.env.DAX_TEST_HOME
  process.env.DAX_TEST_HOME = home
  const otherRepo = path.join(home, "other-repo")
  mkdirSync(otherRepo, { recursive: true })

  try {
    git(workspace, "init", "-q", "-b", "main")
    git(workspace, "commit", "--allow-empty", "-qm", "project a")
    git(otherRepo, "init", "-q", "-b", "main")
    git(otherRepo, "commit", "--allow-empty", "-qm", "project b")
    const realA = realpathSync(workspace)
    const realB = realpathSync(otherRepo)

    const runA = await sessionWorkerRun(realA, home, "pending")
    const runB = await sessionWorkerRun(realB, home, "pending")

    const listA = await Instance.provide({ directory: realA, fn: () => RunGateway.listPendingWorkerApprovals() })
    expect(listA.map((item) => item.runId)).toEqual([runA.runId])

    const listB = await Instance.provide({ directory: realB, fn: () => RunGateway.listPendingWorkerApprovals() })
    expect(listB.map((item) => item.runId)).toEqual([runB.runId])
    const bApprovalId = listB[0]!.approvalId

    expect(
      await rejection(Instance.provide({ directory: realA, fn: () => RunGateway.getApprovals(runB.runId) })),
    ).toBeInstanceOf(Session.IdentityMismatchError)

    expect(
      await rejection(
        Instance.provide({
          directory: realA,
          fn: () =>
            RunGateway.resolveApproval(runB.runId, bApprovalId, {
              decision: "deny",
              actorId: "operator",
              source: "dax",
            }),
        }),
      ),
    ).toBeInstanceOf(Session.IdentityMismatchError)

    await setLaunchDirectory(realA)
    configureTransport({ hostname: "127.0.0.1", ports: [4096] })
    const app = Server.App()
    const getCross = await app.request(`http://localhost:4096/runs/${runB.runId}/approvals`, {
      headers: { host: "localhost:4096" },
    })
    expect(getCross.status).toBe(404)
  } finally {
    await setLaunchDirectory(process.cwd())
    WorkerRunEffects.reset()
    await Instance.disposeAll()
    if (previousHome === undefined) delete process.env.DAX_TEST_HOME
    else process.env.DAX_TEST_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
}, 40_000)
