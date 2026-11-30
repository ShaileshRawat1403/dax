import path from "node:path"
import type { CompileResult } from "@/execution/compiler"
import type { CreateRunRequest } from "@/server/run-contract"
import { getStepsForWorkflow } from "@/workflows/types"
import { parsePolicyProfile } from "@/dax/approval"
import { DAX_SETTING } from "@/dax/settings"
import { Global } from "@/global"

// What a governed task will do, worked out before it starts. The preflight
// compiles the same contract a launch would, but creates nothing: no session,
// no stored record, no event and no git change.

const words = (value: string) => value.replaceAll("_", " ")
const sentence = (value: string) => (value ? value[0].toUpperCase() + value.slice(1) : value)

// The approval mode each TUI policy profile selects (see the compiler's persona map).
const modeForProfile = { strict: "manual", balanced: "approval_gated" } as const

/** The TUI's default policy profile for this operator, if it was ever set. */
export async function tuiPolicyProfile(): Promise<"strict" | "balanced" | undefined> {
  try {
    const kv = await Bun.file(path.join(Global.Path.state, "kv.json")).json()
    const value = kv?.[DAX_SETTING.policy_profile]
    return typeof value === "string" ? parsePolicyProfile(value) : undefined
  } catch {
    return undefined
  }
}

export function presentPreflight(
  request: CreateRunRequest,
  { contract, warnings }: CompileResult,
  tuiProfile?: "strict" | "balanced",
) {
  const constraints = request.workerConstraints
  const writeScope = constraints?.writeScope ?? []
  const verification = constraints?.verification ?? []
  const egress = constraints?.egress
  const hosts = egress?.allowHosts ?? []
  const risk = contract.riskLevel
  const mode = contract.approvalPolicy.mode

  const approvalForecast = ["DAX pauses for your approval of the patch before anything is applied."]
  if (risk === "critical")
    approvalForecast.push("Critical risk: the browser will not offer the approve command. Decide in the CLI or TUI.")
  else if (risk === "high") approvalForecast.push("High risk: the review asks you to open the changes before deciding.")
  if (contract.approvalPolicy.requireForRiskAbove)
    approvalForecast.push(`Tool actions above ${contract.approvalPolicy.requireForRiskAbove} risk also need approval.`)
  if (mode === "manual") approvalForecast.push("Manual mode: every step waits for an operator.")

  const tuiDefault = tuiProfile && modeForProfile[tuiProfile] !== mode ? sentence(tuiProfile) : undefined

  return {
    kind: "preflight" as const,
    plan: getStepsForWorkflow("worker_run").map((step) => ({
      title: sentence(step.title.toLowerCase()),
      description: step.description,
    })),
    likelyWrites: writeScope,
    approvalForecast,
    validation: verification,
    successCriteria: [
      `Every check passes: ${verification.join(", ")}`,
      `Changes stay inside: ${writeScope.join(", ")}`,
      ...contract.expectedOutputs.map((output) => sentence(output.description || output.type)),
      "You approve the patch",
    ],
    policy: {
      effective: sentence(words(mode)),
      risk,
      executionMode: sentence(words(contract.executionMode)),
      timeoutMs: contract.timeoutMs,
      network: egress?.filter
        ? hosts.length
          ? `Filtered, ${hosts.length} allowed host${hosts.length === 1 ? "" : "s"}`
          : "Filtered, no hosts allowed"
        : "Not filtered",
      ...(tuiDefault ? { tuiDefault } : {}),
    },
    warnings,
  }
}
