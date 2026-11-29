import type { PermissionRequest } from "@dax-ai/sdk/v2"
import { classifyPermissionRisk } from "@/dax/approval/permission-risk"
import { Permission } from "@/governance/next"
import { Instance } from "@/project/instance"
import { Session } from "@/session"
import { MessageV2 } from "@/session/message-v2"
import { RunGateway } from "../run-gateway"
import type { BrowserSafe } from "./browser-safe.review"
import { tuiPolicyProfile } from "./preflight.review"

// Pending runtime tool approvals for the web workspace. Read only: the browser
// shows what is waiting, how risky it is, and where to decide.

const actions: Record<string, string> = {
  bash: "Run a shell command",
  shell: "Run a shell command",
  command_execute: "Run a shell command",
  edit: "Edit a file",
  write: "Write a file",
  file_write: "Write a file",
  patch_apply: "Apply a patch",
  read: "Read a file",
  glob: "Search files by name",
  grep: "Search file contents",
  list: "List a directory",
  webfetch: "Fetch a web page",
  websearch: "Search the web",
  codesearch: "Search code online",
  external_directory: "Open a folder outside the project",
  task: "Start a subagent",
  tool_use: "Use a tool",
  workflow_gate: "Override a runtime policy block",
  policy_violation: "Override a runtime policy block",
  doom_loop: "Continue after repeated failures",
}

// Same rule as the decision brief: IDs that are not plain DAX identifiers are
// refused rather than quoted, so a copied command cannot carry shell syntax.
const safeId = /^[A-Za-z0-9_-]{1,128}$/

function decisionCommandsFor(runId: string, approvalId: string) {
  if (!safeId.test(runId) || !safeId.test(approvalId)) return {}
  const resolve = (decision: string) => `dax approvals resolve ${approvalId} --run ${runId} --decision ${decision}`
  return { approve: resolve("approve"), deny: resolve("deny") }
}

const levels = { normal: "Normal", privacy: "Privacy-sensitive", critical: "Critical" } as const

async function toolInput(request: PermissionRequest): Promise<Record<string, unknown>> {
  if (!request.tool) return {}
  try {
    const parts = await MessageV2.parts(request.tool.messageID as never)
    for (const part of parts) {
      if (part.type === "tool" && part.callID === request.tool.callID && part.state.status !== "pending")
        return (part.state.input ?? {}) as Record<string, unknown>
    }
  } catch {
    // The tool call may already be gone; classify from the request alone.
  }
  return {}
}

function detail(request: PermissionRequest, input: Record<string, unknown>) {
  const value =
    input.command ??
    input.filePath ??
    input.path ??
    input.url ??
    input.pattern ??
    request.metadata?.filepath ??
    request.patterns.join(", ")
  const text = typeof value === "string" ? value : ""
  return text.length > 300 ? `${text.slice(0, 299)}…` : text
}

export async function runtimeApprovals(safe: BrowserSafe) {
  const profile = (await tuiPolicyProfile()) ?? "balanced"
  const pending = (await Permission.list()) as PermissionRequest[]
  const items = []
  for (const request of pending) {
    const session = await Session.get(request.sessionID).catch(() => undefined)
    if (!session || !Instance.containsPath(session.directory)) continue
    const input = await toolInput(request)
    const risk = classifyPermissionRisk(request, input, profile)
    const canonical = await RunGateway.getApprovals(request.sessionID)
      .then((approvals) => approvals.find((approval) => approval.context?.originalPermissionId === request.id))
      .catch(() => undefined)
    const shown = safe.text(detail(request, input))
    const why = safe.text(risk.reason)
    items.push({
      id: request.id,
      runId: request.sessionID,
      title: safe.text(session.title),
      createdAt: request.createdAt,
      action: actions[request.permission] ?? `Use ${request.permission.replaceAll("_", " ")}`,
      // A policy gate's reason is its only pattern; show it once.
      detail: shown === why ? "" : shown,
      risk: {
        level: risk.level,
        label: levels[risk.level],
        reason: why,
        suggestion: risk.suggestion ? safe.text(risk.suggestion) : undefined,
      },
      decide: {
        tui: "Open this session in the DAX TUI and answer in its approvals pane.",
        ...(canonical ? decisionCommandsFor(request.sessionID, canonical.approvalId) : {}),
      },
    })
  }
  return { profile, items: items.sort((a, b) => a.createdAt - b.createdAt) }
}
