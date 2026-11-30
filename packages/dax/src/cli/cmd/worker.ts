import type { Argv } from "yargs"
import path from "path"
import { EOL } from "os"
import readline from "readline"
import { cmd } from "./cmd"
import { bootstrap } from "../bootstrap"
import { UI } from "../ui"
import { RunGateway } from "../../server/run-gateway"
import type { RunSnapshot } from "../../server/run-contract"
import { ExternalWorkerId, missingWorkerAuthEnv } from "../../worker/worker-adapter"
import { buildEgressAllowlist } from "../../worker/egress-allowlist"
import { detectChecks } from "../../sdlc/check-catalog"
import type { CheckDefinition } from "../../sdlc/check-types"
import { isWhitelistedVerificationCommand } from "../../tool/shell-whitelist"
import { checkWorkerSandbox } from "../../worker/worker-sandbox"
import { discoverAntigravityModels, requireAntigravityModel } from "../../worker/antigravity-models"
import { allWorkerReadiness, formatWorkerReadiness, workerReadiness } from "../../worker/worker-doctor"
import * as prompts from "@clack/prompts"

export type FieldSource = "operator-authored" | "inferred"

function checkCommand(check: CheckDefinition): string {
  return [check.command, ...check.args].join(" ")
}

/**
 * Resolve verification before the veto card so the operator sees the exact
 * DAX-owned commands that will run. CLI intent wins, then safe intent
 * inference, then repository-native check detection.
 */
export function resolveWorkerVerificationCommands(input: {
  cli: string[]
  inferred: string[]
  detected: CheckDefinition[]
}): string[] {
  if (input.cli.length > 0) return input.cli

  const inferred = input.inferred.filter(isWhitelistedVerificationCommand)
  if (inferred.length > 0) return inferred

  return input.detected.map(checkCommand).filter(isWhitelistedVerificationCommand)
}

/** Determine final provenance after card interaction.
 *  authorship (CLI flag) beats confirmation (card + Enter) beats unreviewed (--yes). */
export function resolveFieldProvenance(
  source: FieldSource,
  cardShown: boolean,
  cardAccepted: boolean,
): "operator-authored" | "operator-confirmed" | "inferred-unreviewed" {
  if (source === "operator-authored") return "operator-authored"
  if (cardShown && cardAccepted) return "operator-confirmed"
  return "inferred-unreviewed"
}

/** Compact pre-run summary shown before creating the governed run. */
export function renderVetoCard(opts: {
  agent: string
  task: string
  riskLevel: string
  writeScope: string[]
  forbiddenPaths: string[]
  verification: string[]
  isolation: string
  model?: { id: string; name: string }
  egress: { mode: "filtered" | "unconfined"; hosts: string[] }
  sources: {
    writeScope: FieldSource
    forbiddenPaths: FieldSource
    verification: FieldSource
  }
}): string {
  const sep = "─".repeat(60)
  const lines: string[] = [
    sep,
    `Agent:        ${opts.agent}`,
    ...(opts.model ? [`AGY model:    ${opts.model.name} (${opts.model.id})`] : []),
    `Task:         ${opts.task.length > 72 ? opts.task.slice(0, 72) + "…" : opts.task}`,
    `Risk:         ${opts.riskLevel}`,
    `Isolation:    ${opts.isolation}`,
    `Egress:       ${
      opts.egress.mode === "filtered"
        ? `${opts.egress.hosts.join(", ")}  [allowlist]`
        : "unconfined  [--no-egress-filter]"
    }`,
  ]
  if (opts.writeScope.length > 0)
    lines.push(`Write scope:  ${opts.writeScope.join(", ")}  [${opts.sources.writeScope}]`)
  if (opts.forbiddenPaths.length > 0)
    lines.push(`Forbidden:    ${opts.forbiddenPaths.join(", ")}  [${opts.sources.forbiddenPaths}]`)
  if (opts.verification.length > 0)
    lines.push(`Verify:       ${opts.verification.join(", ")}  [${opts.sources.verification}]`)
  lines.push(sep, "Press Enter to start the run, Ctrl-C to abort.")
  return lines.join(EOL)
}

/**
 * What `dax worker run` prints when the run ends. The first line keeps the
 * coarse terminalReason as before; a failed run that recorded its own failure
 * adds that code and message. Older runs without one print only the first line.
 */
export function terminalRunLines(snapshot: Pick<RunSnapshot, "status" | "terminalReason" | "failure">): string[] {
  const reason = snapshot.terminalReason ? ` (${snapshot.terminalReason})` : ""
  return [
    `Run ${snapshot.status}${reason}.`,
    ...(snapshot.failure
      ? [
          `Failure code: ${snapshot.failure.code}`,
          ...(snapshot.failure.message ? [`Failure: ${snapshot.failure.message}`] : []),
        ]
      : []),
  ]
}

export function workerRunOutcome(snapshot: Pick<RunSnapshot, "status" | "pendingApprovalCount">) {
  switch (snapshot.status) {
    case "completed":
    case "failed":
    case "cancelled":
      return "terminal"
    case "waiting_approval":
      return "review"
    default:
      return snapshot.pendingApprovalCount > 0 ? "review" : "active"
  }
}

/** Resolves true on Enter/any key, false on Ctrl-C. */
async function waitForConfirmation(): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question("", () => {
      rl.close()
      resolve(true)
    })
    rl.on("SIGINT", () => {
      rl.close()
      resolve(false)
    })
  })
}

/**
 * dax worker run <claude|codex|gemini|antigravity> -- <task>
 *
 * The BYOA entry point (docs/dax/byoa-strategy.md): govern an external
 * coding agent as a capability worker. DAX owns the checkout, the diff,
 * the approval gate, and the evidence; the agent is the engine.
 */
export const WorkerCommand = cmd({
  command: "worker",
  describe: "govern external coding agents as capability workers",
  builder: (yargs: Argv) =>
    yargs
      .command(
        "run <agent> [task..]",
        "run an external agent inside a governed DAX run",
        (y: Argv) =>
          y
            .positional("agent", {
              describe: "external agent to govern",
              choices: ExternalWorkerId.options,
              type: "string",
              demandOption: true,
            })
            .positional("task", {
              describe: "task for the worker (everything after the agent name or --)",
              type: "string",
              array: true,
            })
            .option("repo", {
              describe: "repository path (defaults to current directory)",
              type: "string",
            })
            .option("model", {
              describe: "exact AGY model slug from `agy models` (required for antigravity)",
              type: "string",
            })
            .option("write-scope", {
              describe: "glob patterns the worker may write to (overrides inferred scope)",
              type: "string",
              array: true,
            })
            .option("forbid", {
              describe: "paths or globs the worker must not touch",
              type: "string",
              array: true,
            })
            .option("verify", {
              describe: "validation commands DAX runs to verify the diff",
              type: "string",
              array: true,
            })
            .option("egress-filter", {
              describe:
                "confine worker network egress to the provider host allowlist (use --no-egress-filter to opt out)",
              type: "boolean",
              default: true,
            })
            .option("allow-egress", {
              describe: "additional hosts the worker may reach beyond the provider defaults",
              type: "string",
              array: true,
            })
            .option("yes", {
              alias: "y",
              describe: "skip the pre-run confirmation card (for scripting)",
              type: "boolean",
              default: false,
            }),
        async (args) => {
          await bootstrap(process.cwd(), async () => {
            const agent = ExternalWorkerId.parse(args.agent)
            const taskParts = [...((args.task as string[]) ?? []), ...((args["--"] as string[]) ?? [])]
            const task = taskParts.join(" ").trim()
            if (!task) {
              UI.error('a task is required: dax worker run claude -- "add tests for src/math.ts"')
              process.exitCode = 1
              return
            }
            const requestedModel = (args.model as string | undefined)?.trim()
            let workerModel: { id: string; name: string } | undefined
            if (agent === "antigravity") {
              if (!requestedModel) {
                UI.error(
                  "Antigravity requires --model <slug>. Run `agy models` to list models available to this account.",
                )
                process.exitCode = 1
                return
              }
              try {
                workerModel = requireAntigravityModel(requestedModel, await discoverAntigravityModels())
              } catch (error) {
                UI.error(error instanceof Error ? error.message : String(error))
                process.exitCode = 1
                return
              }
            } else if (requestedModel) {
              UI.error(`--model is currently supported only for the antigravity governed worker, not ${agent}.`)
              process.exitCode = 1
              return
            }
            const repoPath = path.resolve((args.repo as string) ?? process.cwd())
            const sandbox = checkWorkerSandbox()
            if (!sandbox.available) {
              UI.error(sandbox.reason)
              UI.println(sandbox.remedy)
              UI.println("Governed workers fail closed when OS isolation is unavailable.")
              process.exitCode = 1
              return
            }

            // Fail fast before a run is created: an auth lane that is missing a
            // required env var can only fail noisily or fall back to a different
            // lane. Same contract surface as the workflow guard and the future
            // `dax worker doctor`.
            const missingAuthEnv = missingWorkerAuthEnv(agent, process.env)
            if (missingAuthEnv.length > 0) {
              UI.error(`${agent} worker is not ready: missing ${missingAuthEnv.join(", ")}`)
              UI.println(`Set ${missingAuthEnv.join(" and ")} then retry.`)
              process.exitCode = 1
              return
            }

            // Infer scope from the task via refineIntent (LLM-backed, falls back gracefully).
            // CLI flags always win; refineIntent fills the gap when none are provided.
            const cliWriteScope: string[] = (args["write-scope"] as string[] | undefined) ?? []
            const cliForbiddenPaths: string[] = (args.forbid as string[] | undefined) ?? []
            const cliVerification: string[] = (args.verify as string[] | undefined) ?? []

            const unsafeVerification = cliVerification.find((command) => !isWhitelistedVerificationCommand(command))
            if (unsafeVerification) {
              UI.error(`Verification command is not approved by DAX: ${unsafeVerification}`)
              process.exitCode = 1
              return
            }

            let inferredWriteScope: string[] = []
            let inferredForbiddenPaths: string[] = []
            let inferredVerification: string[] = []
            let inferredRiskLevel: string = "medium"

            try {
              const { refineIntent } = await import("../../intent/interpret")
              const refined = await refineIntent(task, { cwd: repoPath })
              inferredWriteScope = refined?.likelyWrites ?? []
              inferredForbiddenPaths = refined?.repoImpact?.avoidAreas ?? []
              inferredVerification = refined?.validationCommands ?? []
              inferredRiskLevel = refined?.riskLevel ?? "medium"
            } catch {
              // Non-fatal — empty scope is safe; kernel diff and approval gate remain the authority.
            }

            const writeScope = cliWriteScope.length > 0 ? cliWriteScope : inferredWriteScope
            const forbiddenPaths = cliForbiddenPaths.length > 0 ? cliForbiddenPaths : inferredForbiddenPaths
            const verification = resolveWorkerVerificationCommands({
              cli: cliVerification,
              inferred: inferredVerification,
              detected: detectChecks(repoPath),
            })

            if (verification.length === 0) {
              UI.error(
                'No safe verification command was supplied or detected. Add --verify, for example: --verify "bun test".',
              )
              process.exitCode = 1
              return
            }

            const sources = {
              writeScope: (cliWriteScope.length > 0 ? "operator-authored" : "inferred") as FieldSource,
              forbiddenPaths: (cliForbiddenPaths.length > 0 ? "operator-authored" : "inferred") as FieldSource,
              verification: (cliVerification.length > 0 ? "operator-authored" : "inferred") as FieldSource,
            }

            // Egress confinement: on by default, narrowed to the provider host
            // allowlist. The operator sees the exact hosts on the card and can
            // widen (--allow-egress) or opt out (--no-egress-filter).
            const egressFilter = (args["egress-filter"] as boolean | undefined) ?? true
            const allowEgress = (args["allow-egress"] as string[] | undefined) ?? []
            const egressForCard = {
              mode: (egressFilter ? "filtered" : "unconfined") as "filtered" | "unconfined",
              hosts: egressFilter
                ? [...buildEgressAllowlist({ workerId: agent, hostEnv: process.env, allowHosts: allowEgress })]
                : [],
            }

            // Veto card: compact pre-run summary. --yes skips for scripting.
            // Pressing Enter upgrades inferred → operator-confirmed in the evidence record.
            // --yes sets inferred → inferred-unreviewed (operator never saw the scope).
            let cardAccepted = false
            if (!args.yes) {
              const card = renderVetoCard({
                agent,
                task,
                riskLevel: inferredRiskLevel,
                writeScope,
                forbiddenPaths,
                verification,
                isolation: sandbox.summary,
                egress: egressForCard,
                sources,
                model: workerModel,
              })
              UI.println(card)
              cardAccepted = await waitForConfirmation()
              if (!cardAccepted) {
                UI.println("Aborted.")
                process.exitCode = 1
                return
              }
            }

            const provenance = {
              writeScope: resolveFieldProvenance(sources.writeScope, !args.yes, cardAccepted),
              forbiddenPaths: resolveFieldProvenance(sources.forbiddenPaths, !args.yes, cardAccepted),
              verification: resolveFieldProvenance(sources.verification, !args.yes, cardAccepted),
            }

            UI.println(`Governed worker run: ${agent}`)
            if (workerModel) UI.println(`AGY model: ${workerModel.name} (${workerModel.id})`)
            UI.println(`Repo: ${repoPath}`)
            UI.println(`Task: ${task}${EOL}`)
            UI.println(`Isolation: ${sandbox.summary}${EOL}`)

            const created = await RunGateway.createRun({
              intent: {
                input: task,
                kind: "workflow_step",
                repoPath,
              },
              workflowHint: "worker_run",
              personaPreset: {
                personaId: "governed-worker",
                providerHint: `worker:${agent}`,
                ...(workerModel ? { modelHint: workerModel.id } : {}),
              },
              // Always send all three arrays so what the operator saw on the card is exactly
              // what binds — explicit [] is authoritative, not a fallback trigger.
              workerConstraints: {
                writeScope,
                forbiddenPaths,
                verification,
                provenance,
                egress: { filter: egressFilter, allowHosts: allowEgress },
              },
              metadata: {
                source: "cli",
                initiatedBy: "dax-worker-run",
                targeting: { mode: "explicit_repo_path", repoPath },
              },
            })

            if (created.workflowClass !== "worker_run") {
              UI.error(
                `run ${created.runId} did not resolve to worker_run (got ${created.workflowClass ?? "unknown"}); ${
                  created.warnings?.join("; ") ?? "no warnings"
                }`,
              )
              process.exitCode = 1
              return
            }

            UI.println(`Run created: ${created.runId} (worker_run)`)
            UI.println("The worker executes in a disposable checkout; DAX computes the diff.")

            // Poll until the run reaches the approval gate or a terminal state.
            const deadline = Date.now() + 20 * 60 * 1000
            const spinner = prompts.spinner()
            let progress = "Starting governed worker..."
            spinner.start(progress)
            for (;;) {
              const snapshot = await RunGateway.getSnapshot(created.runId)
              const outcome = workerRunOutcome(snapshot)
              if (outcome === "terminal") {
                const [headline, ...details] = terminalRunLines(snapshot)
                spinner.stop(headline, snapshot.status === "completed" ? 0 : 1)
                for (const line of details) UI.println(line)
                if (snapshot.status !== "completed") process.exitCode = 1
                return
              }
              if (outcome === "review") {
                const approvals = await RunGateway.getApprovals(created.runId)
                const approval = approvals.find((item) => item.type === "patch_apply" && item.status === "pending")
                spinner.stop()
                if (approval) {
                  UI.println(`${EOL}Saved patch is awaiting review.`)
                  UI.println(`Review the patch and verification evidence: dax session show ${created.runId}`)
                  UI.println(
                    `Approve with: dax approvals resolve ${approval.approvalId} --run ${created.runId} --decision approve`,
                  )
                  UI.println(
                    `Deny with:    dax approvals resolve ${approval.approvalId} --run ${created.runId} --decision deny`,
                  )
                  UI.println(`After approving, create a local branch with: dax worker branch ${created.runId}`)
                } else {
                  UI.println(`${EOL}Run ${created.runId} reached an approval gate.`)
                  UI.println(`Check current approvals: dax approvals --session ${created.runId}`)
                  UI.println(`Inspect the run: dax session show ${created.runId}`)
                }
                return
              }
              const nextProgress = snapshot.currentStep?.title ?? `Run ${snapshot.status.replaceAll("_", " ")}`
              if (nextProgress !== progress) {
                spinner.stop(progress)
                progress = nextProgress
                spinner.start(progress)
              }
              if (Date.now() > deadline) {
                spinner.stop("Run is still active", 1)
                UI.error(`timed out waiting for run ${created.runId}; check dax session show ${created.runId}`)
                process.exitCode = 1
                return
              }
              await Bun.sleep(1000)
            }
          })
        },
      )
      .command(
        "branch <run>",
        "create or list local branches holding an approved worker run's reviewed change",
        (y: Argv) =>
          y
            .positional("run", { describe: "run id of an approved worker run", type: "string", demandOption: true })
            .option("name", { describe: "branch name (default: dax/<short run id>-<task>)", type: "string" })
            .option("list", { describe: "list local branch tips holding the approved change", type: "boolean" })
            .conflicts("list", "name")
            .option("json", { describe: "output machine-readable JSON", type: "boolean", default: false }),
        async (args) => {
          await bootstrap(process.cwd(), async () => {
            const { branchResultLines, createWorkerBranch, listWorkerBranches, WorkerBranchRefusal } = await import(
              "../../worker/worker-branch"
            )
            try {
              if (args.list) {
                const result = await listWorkerBranches(String(args.run))
                if (args.json) {
                  process.stdout.write(JSON.stringify(result, null, 2) + "\n")
                } else if (result.branches.length === 0) {
                  UI.println(`No local branch tip holds the reviewed change for ${result.runId}.`)
                } else {
                  for (const { branch, commit } of result.branches) UI.println(`${branch}\t${commit}`)
                }
                return
              }
              const result = await createWorkerBranch({
                runId: String(args.run),
                name: typeof args.name === "string" ? args.name : undefined,
              })
              if (args.json) {
                process.stdout.write(JSON.stringify(result, null, 2) + "\n")
                return
              }
              for (const line of branchResultLines(result)) UI.println(line)
            } catch (error) {
              if (error instanceof WorkerBranchRefusal) {
                if (args.json) {
                  process.stdout.write(JSON.stringify({ refused: error.code, message: error.message }, null, 2) + "\n")
                } else {
                  UI.error(error.message)
                }
                process.exitCode = 1
                return
              }
              throw error
            }
          })
        },
      )
      .command(
        "doctor [agent]",
        "report readiness for a governed worker (or all workers)",
        (y: Argv) =>
          y
            .positional("agent", {
              describe: "worker to inspect (defaults to all workers)",
              choices: ExternalWorkerId.options,
              type: "string",
            })
            .option("json", {
              describe: "output machine-readable JSON",
              type: "boolean",
              default: false,
            }),
        async (args) => {
          await bootstrap(process.cwd(), async () => {
            const agent = args.agent as ExternalWorkerId | undefined
            const reports = agent ? [await workerReadiness({ workerId: agent })] : await allWorkerReadiness()

            if (args.json) {
              process.stdout.write(
                JSON.stringify(
                  reports.map((report) => ({
                    workerId: report.workerId,
                    label: report.label,
                    binary: report.binary,
                    authLane: report.authLane,
                    items: report.items,
                    ready: report.ready,
                    next: report.next,
                  })),
                  null,
                  2,
                ) + "\n",
              )
            } else {
              UI.empty()
              prompts.intro("DAX worker doctor")
              for (const report of reports) {
                UI.println(`${report.label} (${report.workerId})`)
                UI.println(formatWorkerReadiness(report))
                if (!report.ready) {
                  for (const step of report.next) UI.println(`  next: ${step}`)
                }
                UI.println("")
              }
              prompts.outro(
                reports.every((report) => report.ready)
                  ? "Worker prerequisites present; authentication not verified"
                  : "Workers need attention",
              )
            }

            process.exitCode = reports.every((report) => report.ready) ? 0 : 1
          })
        },
      )
      .demandCommand(1),
  handler: async () => {},
})
