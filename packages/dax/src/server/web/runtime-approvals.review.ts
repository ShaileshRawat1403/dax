import type { PermissionRequest } from "@dax-ai/sdk/v2"
import { classifyPermissionRisk } from "@/dax/approval/permission-risk"
import { Permission } from "@/governance/next"
import { Instance } from "@/project/instance"
import { Session } from "@/session"
import { MessageV2 } from "@/session/message-v2"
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

/**
 * A pending tool call waits in memory in the DAX server process that asked for
 * it. Only a client of that same process can release it: a TUI attached to this
 * server. A `dax approvals resolve` run in a terminal is a separate process; it
 * records the canonical decision but does not release the waiting call (see the
 * revalidation handoff), so the browser does not offer that command here.
 */
export async function runtimeApprovals(safe: BrowserSafe, serverOrigin: string) {
  const attach = /^https?:\/\/[A-Za-z0-9.:[\]-]+$/.test(serverOrigin) ? `dax attach ${serverOrigin}` : undefined
  const profile = (await tuiPolicyProfile()) ?? "balanced"
  const pending = (await Permission.list()) as PermissionRequest[]
  const items = []
  for (const request of pending) {
    const session = await Session.get(request.sessionID).catch(() => undefined)
    if (!session || !Instance.containsPath(session.directory)) continue
    const input = await toolInput(request)
    const risk = classifyPermissionRisk(request, input, profile)
    const shown = detail(request, input)
    const why = risk.reason
    items.push({
      id: request.id,
      runId: request.sessionID,
      title: session.title,
      createdAt: request.createdAt,
      action: actions[request.permission] ?? `Use ${request.permission.replaceAll("_", " ")}`,
      // A policy gate's reason is its only pattern; show it once.
      detail: shown === why ? "" : shown,
      risk: {
        level: risk.level,
        label: levels[risk.level],
        reason: why,
        suggestion: risk.suggestion,
      },
      decide: {
        // Only an authenticated operator sees this list, so the attach needs the password too.
        tui: "Answer it in a DAX TUI attached to this server, with DAX_SERVER_PASSWORD set to this server's password. A TUI or CLI started on its own cannot release this request.",
        ...(attach ? { attach } : {}),
      },
    })
  }
  // One pass over the whole response: a secret named in any field (a session
  // title, say) is removed from every other field too.
  return safe.deep({ profile, items: items.sort((a, b) => a.createdAt - b.createdAt) })
}
