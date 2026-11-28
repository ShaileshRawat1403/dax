import type { CreateRunRequest, CreateRunResponse } from "@/server/run-contract"
import { buildEgressAllowlist } from "@/worker/egress-allowlist"
import { ExternalWorkerId, workerBinary, type ExternalWorkerId as WorkerId } from "@/worker/worker-adapter"
import { AntigravityModel } from "@/worker/antigravity-models"
import { buildGovernedWorkerRunRequest, type GovernedWorkerLaunchInput } from "@/server/worker-launch-request"

export { buildGovernedWorkerRunRequest, type GovernedWorkerLaunchInput }

export type GovernedWorkerOption = {
  id: WorkerId
  title: string
  description: string
  recommended: boolean
  binary: string
}

const WORKER_COPY: Record<WorkerId, Omit<GovernedWorkerOption, "id" | "binary">> = {
  antigravity: {
    title: "Antigravity CLI",
    description: "Google AI subscription worker via local agy; DAX governs execution",
    recommended: true,
  },
  claude: {
    title: "Claude Code",
    description: "Anthropic coding worker via local claude CLI",
    recommended: false,
  },
  codex: {
    title: "Codex CLI",
    description: "OpenAI coding worker via local codex CLI",
    recommended: false,
  },
  gemini: {
    title: "Gemini CLI (enterprise legacy)",
    description: "Supported enterprise/API-key deployments only; individual accounts use Antigravity",
    recommended: false,
  },
}

export function governedWorkerOptions(): GovernedWorkerOption[] {
  return ["antigravity", "claude", "codex", "gemini"].map((value) => {
    const id = ExternalWorkerId.parse(value)
    return { id, binary: workerBinary(id), ...WORKER_COPY[id] }
  })
}

export function parseWorkerScope(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[\n,]/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ]
}

export function renderGovernedWorkerPreview(input: GovernedWorkerLaunchInput): string {
  const option = governedWorkerOptions().find((candidate) => candidate.id === input.workerId)!
  if (input.workerId === "antigravity" && !input.modelId) {
    throw new Error("Antigravity requires an explicit model selected from `agy models`.")
  }
  const model =
    input.workerId === "antigravity"
      ? AntigravityModel.parse({ id: input.modelId, name: input.modelName ?? input.modelId })
      : undefined
  const hosts = [...buildEgressAllowlist({ workerId: input.workerId })]
  return [
    `Worker: ${option.title}`,
    ...(input.conversation
      ? [
          "Session: AGY governed agent · conversational",
          "Follow-up messages stay inside this contract. Finish and review stops AGY before DAX verification.",
        ]
      : []),
    ...(model ? [`AGY model: ${model.name} (${model.id})`] : []),
    `Repository: ${input.repoPath}`,
    `Task: ${input.task.trim()}`,
    `Write scope: ${input.writeScope.join(", ")}`,
    "Forbidden paths: none explicitly added; write scope remains the outer boundary",
    `Verification: ${input.verification.join(", ")}`,
    `Egress: ${hosts.join(", ")} (exact-host proxy)`,
    `Host requirement: ${option.binary} plus DAX-supported OS isolation; checked when execution starts`,
    "Execution: disposable checkout; DAX observes the diff and requires canonical approval",
  ].join("\n")
}

export async function createGovernedWorkerRun(
  input: GovernedWorkerLaunchInput,
  create: (request: CreateRunRequest) => Promise<CreateRunResponse>,
): Promise<CreateRunResponse> {
  const result = await create(buildGovernedWorkerRunRequest(input))
  if (result.workflowClass !== "worker_run") {
    throw new Error(
      `Run ${result.runId} did not resolve to worker_run (${result.workflowClass ?? "unknown"}). ${result.warnings?.join("; ") ?? ""}`.trim(),
    )
  }
  return result
}
