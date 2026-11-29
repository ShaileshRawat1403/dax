/**
 * Shared fixtures for worker_run tests that need a real session, a real
 * repository and the real workflow (capture, pinning, approval, resume), with
 * only the worker process and the verification command scripted.
 * Importers must load "./registry" first (existing circular import).
 */
import os from "os"
import path from "path"
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, writeSync } from "fs"
import { WorkerRunEffects, type WorkerRunWorkflow, type WorkerRunEffectsShape } from "./worker-run"
import { pinSnapshot } from "@/worker/approval-snapshot"
import { createWorkflow } from "./registry"
import { firstEventByType, runWorkflowAndCaptureEvents } from "./workflow-event-harness"
import { ExecutionContract, type RuntimePolicy } from "@/execution/execution-contract"
import type { CheckDefinition, CheckResult } from "@/sdlc/check-types"
import { Instance } from "@/project/instance"
import { Session } from "@/session"
import { ApprovalTransitions } from "@/approval/approval-transitions"
import { writeContractIfNotStarted } from "@/execution/contract-guardian"
import { writeRunMeta } from "@/execution/run-factory"

export function fixtureHome(prefix: string) {
  const home = mkdtempSync(path.join(os.tmpdir(), prefix))
  const workspace = path.join(home, "workspace")
  mkdirSync(workspace, { recursive: true })
  return { home, workspace }
}

export function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args])
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

export function newRepo(home: string): string {
  const repo = path.join(mkdtempSync(path.join(home, "repo-")), "repo")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  writeFileSync(path.join(repo, "src", "math.ts"), "export const add = (a: number, b: number) => a + b\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  return repo
}

export function passed(check: CheckDefinition): CheckResult {
  const now = new Date().toISOString()
  return {
    id: check.id,
    kind: check.kind,
    label: check.label,
    command: [check.command, ...check.args].join(" "),
    cwd: check.cwd,
    required: check.required,
    risk: check.risk,
    exitCode: 0,
    status: "passed",
    startedAt: now,
    finishedAt: now,
    durationMs: 1,
    stdoutPreview: "",
    stderrPreview: "",
  }
}

function policy(): RuntimePolicy {
  return {
    scope: { targetFiles: ["src/**"], targetSubsystems: [], avoidAreas: [] },
    budgets: { maxFilesTouched: 8, maxMutatingCommands: 6, maxApprovalRequests: 4, maxRepeatedFailures: 3 },
    postconditions: { verificationRequired: true, validationPlan: [], validationCommands: ["bun test"] },
    sensitivity: { sensitivePatterns: [], forbiddenPatterns: [] },
    provenance: {
      writeScope: "operator-confirmed",
      forbiddenPaths: "operator-authored",
      verification: "operator-authored",
    },
  }
}

export const workerResult = {
  exitCode: 0,
  stdout: "ok",
  stderr: "",
  sandboxProvider: "bwrap" as const,
  reapedDescendants: false,
}

export type WorkerRunOutcome =
  | "pending"
  | "approved"
  | "denied"
  | "verification_changes_file"
  | "latin1"
  | "worker_exits_with_secret_in_stderr"
  /** Pin the snapshot, report it on stdout, then SIGKILL the process before the draft or approval request. */
  | "crash_after_pin"
  /** Pin the snapshot, report it on stdout, then wait for DAX_FIXTURE_RESUME_FILE before carrying on. */
  | "pause_after_pin"

/** Marks the stdout line holding { runId, repo, snapshot } once the pins exist. */
export const PINNED_MARK = "DAX_FIXTURE_PINNED "

/** pinSnapshot for the crash-window outcomes: the real pin, then the interruption. */
function stopAfterPin(outcome: "crash_after_pin" | "pause_after_pin", runId: string, repo: string) {
  const pin: WorkerRunEffectsShape["pinSnapshot"] = async (checkoutPath, snapshot) => {
    await pinSnapshot(checkoutPath, snapshot)
    writeSync(1, `${PINNED_MARK}${JSON.stringify({ runId, repo, snapshot })}\n`)
    if (outcome === "crash_after_pin") process.kill(process.pid, "SIGKILL")
    const resume = process.env.DAX_FIXTURE_RESUME_FILE
    if (!resume) throw new Error("pause_after_pin needs DAX_FIXTURE_RESUME_FILE")
    while (!existsSync(resume)) await Bun.sleep(25)
  }
  return pin
}

/** A worker stderr that holds a secret and is longer than the operator-facing bound. */
export const NOISY_STDERR = `config api_key=sk-ant-${"a".repeat(24)} failed\n${"x".repeat(1500)}`

/**
 * Create a real session, then run a real worker_run whose run id is that
 * session's id, so RunGateway snapshots and `session list`/`show` see it.
 */
export async function sessionWorkerRun(
  workspace: string,
  home: string,
  outcome: WorkerRunOutcome,
  /** The workflow class recorded in run meta, as RunFactory writes it; null writes no meta. */
  metaWorkflowClass: string | null = "worker_run",
) {
  const repo = newRepo(home)
  const session = await Instance.provide({ directory: workspace, fn: () => Session.create({ title: "worker run" }) })
  const runId = session.id
  const contract = ExecutionContract.parse({
    schemaVersion: "v1",
    contractId: `ctr_${runId}`,
    runId,
    workflowClass: "worker_run",
    intent: "Add a sub helper",
    executionMode: "approval_gated",
    riskLevel: "medium",
    toolAllowlist: [],
    toolBlocklist: [],
    approvalPolicy: { mode: "approval_gated", toolCategories: ["edit"] },
    expectedOutputs: [{ type: "patch", description: "a kernel-computed patch" }],
    timeoutMs: 60_000,
    providerHint: "worker:codex",
    repoPath: repo,
    createdAt: new Date().toISOString(),
    runtimePolicy: policy(),
  })
  await Instance.provide({
    directory: workspace,
    fn: async () => {
      await writeContractIfNotStarted(runId, contract)
      if (metaWorkflowClass !== null) {
        await writeRunMeta(runId, {
          sourceSystem: "cli",
          contractId: contract.contractId,
          workflowClass: metaWorkflowClass,
        })
      }
    },
  })
  WorkerRunEffects.set({
    ...(outcome === "crash_after_pin" || outcome === "pause_after_pin"
      ? { pinSnapshot: stopAfterPin(outcome, runId, repo) }
      : {}),
    async runWorker(_invocation, cwd) {
      if (outcome === "worker_exits_with_secret_in_stderr")
        return { ...workerResult, exitCode: 3, stderr: NOISY_STDERR }
      if (outcome === "latin1") writeFileSync(path.join(cwd, "src", "legacy.txt"), Buffer.from("caf\xe9\n", "latin1"))
      else writeFileSync(path.join(cwd, "src", "sub.ts"), "export const sub = (a: number, b: number) => a - b\n")
      return workerResult
    },
    async runVerification(check) {
      if (outcome === "verification_changes_file") writeFileSync(path.join(check.cwd, "src", "generated.txt"), "x\n")
      return passed(check)
    },
  })
  const result = await runWorkflowAndCaptureEvents({ workflowClass: "worker_run", contract, directory: workspace })
  if (outcome === "approved" || outcome === "denied") {
    const approvalId = (firstEventByType(result.events, "approval_requested")!.payload as { approvalId: string })
      .approvalId
    await Instance.provide({
      directory: workspace,
      fn: async () => {
        if (outcome === "approved") await ApprovalTransitions.approve(runId, approvalId, "tester")
        else await ApprovalTransitions.deny(runId, approvalId, "tester")
        const workflow = createWorkflow("worker_run", { runId, contract }) as WorkerRunWorkflow
        await workflow.resumeAfterApproval(approvalId, outcome === "approved" ? "approved" : "denied")
      },
    })
  }
  WorkerRunEffects.reset()
  return { repo, runId, session }
}
