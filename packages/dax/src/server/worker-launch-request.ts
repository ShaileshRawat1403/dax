import { isAbsolute } from "node:path"
import type { CreateRunRequest } from "@/server/run-contract"
import { isWhitelistedVerificationCommand } from "@/tool/shell-whitelist"
import { AntigravityModel } from "@/worker/antigravity-models"
import { ExternalWorkerId, type ExternalWorkerId as WorkerId } from "@/worker/worker-adapter"

export type GovernedWorkerLaunchInput = {
  workerId: WorkerId
  task: string
  repoPath: string
  writeScope: string[]
  verification: string[]
  sessionId?: string
  modelId?: string
  modelName?: string
  conversation?: { effort?: "low" | "medium" | "high" }
}

export function buildGovernedWorkerRunRequest(input: GovernedWorkerLaunchInput): CreateRunRequest {
  const workerId = ExternalWorkerId.parse(input.workerId)
  const task = input.task.trim()
  const repoPath = input.repoPath.trim()
  const writeScope = [...new Set(input.writeScope.map((item) => item.trim()).filter(Boolean))]
  const verification = [...new Set(input.verification.map((item) => item.trim()).filter(Boolean))]

  if (input.workerId === "antigravity" && !input.modelId) {
    throw new Error("Antigravity requires an explicit model selected from `agy models`.")
  }
  const model =
    input.workerId === "antigravity"
      ? AntigravityModel.parse({ id: input.modelId, name: input.modelName ?? input.modelId })
      : undefined
  if (input.workerId !== "antigravity" && input.modelId) {
    throw new Error(`Worker ${input.workerId} does not support an explicit model selection.`)
  }

  if (!task) throw new Error("A worker task is required.")
  if (!isAbsolute(repoPath)) throw new Error("The governed repository path must be absolute.")
  if (writeScope.length === 0) throw new Error("At least one explicit write scope is required.")
  if (verification.length === 0) throw new Error("At least one DAX-approved verification command is required.")
  const unsafe = verification.find((command) => !isWhitelistedVerificationCommand(command))
  if (unsafe) throw new Error(`Verification command is not approved by DAX: ${unsafe}`)

  return {
    intent: { input: task, kind: "workflow_step", repoPath },
    workflowHint: "worker_run",
    personaPreset: {
      personaId: "governed-worker",
      providerHint: `worker:${workerId}`,
      ...(model ? { modelHint: model.id } : {}),
    },
    workerConstraints: {
      ...(input.conversation ? { conversation: input.conversation } : {}),
      writeScope,
      forbiddenPaths: [],
      verification,
      provenance: {
        writeScope: "operator-authored",
        forbiddenPaths: "operator-confirmed",
        verification: "operator-authored",
      },
      egress: { filter: true, allowHosts: [] },
    },
    metadata: {
      source: "dax",
      initiatedBy: "tui-worker-launcher",
      sessionId: input.sessionId,
      targeting: { mode: "explicit_repo_path", repoPath },
    },
  }
}
