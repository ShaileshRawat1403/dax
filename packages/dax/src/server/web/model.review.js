// Pure view-model helpers for the DAX workspace. This module has no DOM access
// so the browser client and bun tests share the same logic.

export const statusLabels = {
  waiting_approval: "Needs review",
  pending: "Pending",
  passed: "Passed",
  failed: "Failed",
  rejected: "Denied",
  approved: "Approved",
  completed: "Completed",
  running: "Running",
  queued: "Queued",
  cancelled: "Cancelled",
  created: "Created",
  compiled: "Compiled",
  skipped: "Skipped",
  expired: "Expired",
}

export const activeStatuses = new Set(["created", "compiled", "queued", "running"])

export const eventLabels = {
  contract_compiled: "Task created",
  execution_queued: "Run queued",
  execution_started: "Run started",
  worker_sandbox_recorded: "Worker sandbox recorded",
  mutation_recorded: "File changes recorded",
  verification_recorded: "Verification results recorded",
  draft_created: "Review patch saved",
  approval_requested: "Review requested",
  approval_resolved: "Approval decision recorded",
  workflow_completed: "Run completed",
  run_failed: "Run failed",
  workflow_failed: "Run failed",
}

export function statusLabel(status) {
  if (!status) return ""
  return statusLabels[status] ?? String(status).replaceAll("_", " ")
}

/** Tone groups statuses into the few colors the interface uses. */
export function statusTone(status) {
  if (["waiting_approval", "pending"].includes(status)) return "attention"
  if (["passed", "completed", "approved"].includes(status)) return "good"
  if (["failed", "rejected"].includes(status)) return "bad"
  if (activeStatuses.has(status)) return "active"
  return "neutral"
}

function parse(value) {
  const parsed = typeof value === "number" ? value : Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Compact time for lists: "just now", "12 min ago", a clock time today, or a
 * short date. The full timestamp is returned separately for tooltips.
 * @param {string | number | undefined} value
 * @param {number} [now]
 * @param {string} [locale]
 */
export function formatWhen(value, now = Date.now(), locale = undefined) {
  const at = parse(value)
  if (at === undefined) return { text: "", title: "" }
  const title = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at)
  const elapsed = now - at
  if (elapsed >= 0 && elapsed < 45_000) return { text: "just now", title }
  if (elapsed >= 0 && elapsed < 60 * 60_000)
    return { text: `${Math.max(1, Math.round(elapsed / 60_000))} min ago`, title }
  const day = (time) => new Date(time).toDateString()
  if (day(at) === day(now)) {
    return { text: new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(at), title }
  }
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear()
  const text = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(at)
  return { text, title }
}

/**
 * Clock time with seconds, used inside the expanded event log.
 * @param {string | undefined} value
 * @param {string} [locale]
 */
export function formatClock(value, locale = undefined) {
  const at = parse(value)
  if (at === undefined) return ""
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", second: "2-digit" }).format(at)
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return ""
  if (ms < 1000) return `${Math.round(ms)} ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes} min ${Math.round(seconds % 60)} s`
}

export function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`
}

/** Splits a unified patch into per-file sections with line statistics. */
export function splitPatch(patch, limit = 250_000) {
  if (!patch) return { files: [], truncated: false }
  const preview = patch.slice(0, limit)
  const files = preview.split(/\n(?=diff --git )/).map((section) => {
    const lines = section.split("\n")
    const header = lines[0] ?? ""
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(header)
    let status = "modified"
    let added = 0
    let removed = 0
    let inHunk = false
    const body = []
    let oldLine = 0
    let newLine = 0
    for (const line of match ? lines.slice(1) : lines) {
      if (line.startsWith("@@")) {
        inHunk = true
        const numbers = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
        if (numbers) {
          oldLine = Number(numbers[1])
          newLine = Number(numbers[2])
        }
        body.push({ kind: "hunk", text: line })
        continue
      }
      if (!inHunk) {
        if (line.startsWith("new file mode")) status = "added"
        else if (line.startsWith("deleted file mode")) status = "deleted"
        else if (line.startsWith("rename from")) status = "renamed"
        if (!match) body.push({ kind: "meta", text: line })
        continue
      }
      if (line.startsWith("+")) {
        added++
        body.push({ kind: "add", text: line, new: newLine++ })
      } else if (line.startsWith("-")) {
        removed++
        body.push({ kind: "del", text: line, old: oldLine++ })
      } else if (line.startsWith("\\")) {
        body.push({ kind: "meta", text: line })
      } else if (line !== "" || body.length) {
        body.push({ kind: "", text: line, old: oldLine++, new: newLine++ })
      }
    }
    while (body.length && body.at(-1).kind === "" && body.at(-1).text === "") body.pop()
    const path = match ? (status === "deleted" ? match[1] : match[2]) : "Patch"
    return { path, previousPath: match && match[1] !== match[2] ? match[1] : undefined, status, added, removed, body }
  })
  return { files, truncated: preview.length < patch.length }
}

export function checkSummary(verification) {
  const checks = verification?.checks ?? []
  const omitted = verification?.checksOmittedCount ?? 0
  const passed = checks.filter((check) => check.status === "passed").length
  const failed = checks.filter((check) => check.status === "failed").length
  const total = checks.length + omitted
  let text = "No checks recorded"
  if (total) {
    text = failed
      ? `${failed} of ${total} ${total === 1 ? "check" : "checks"} failed`
      : passed === total
        ? `${total === 1 ? "Check" : `All ${total} checks`} passed`
        : `${passed} of ${total} checks passed`
  }
  return { passed, failed, total, text, tone: failed ? "bad" : total && passed === total ? "good" : "neutral" }
}

function firstEvent(activity, ...types) {
  return activity.find((entry) => types.includes(entry.eventType))
}

/**
 * Condenses the canonical event list into the few milestones a reviewer cares
 * about. Each milestone is done, current, failed, or upcoming. Upcoming steps
 * are dropped once the run has reached a terminal state.
 */
export function milestones(run) {
  const activity = run.activity ?? []
  const status = run.status
  const terminal = ["completed", "failed", "cancelled"].includes(status)
  const failedEvent = firstEvent(activity, "run_failed", "workflow_failed")
  const started = firstEvent(activity, "execution_started")
  const mutation = firstEvent(activity, "mutation_recorded")
  const verification = firstEvent(activity, "verification_recorded")
  const draft = firstEvent(activity, "draft_created")
  const requested = firstEvent(activity, "approval_requested")
  const resolved = firstEvent(activity, "approval_resolved")
  const completed = firstEvent(activity, "workflow_completed")
  const checks = checkSummary(run.verification)
  const approval = run.approvals?.[0]
  const steps = []

  const queued = firstEvent(activity, "execution_queued")
  steps.push({
    key: "created",
    label: "Task created",
    detail: started ? "" : terminal ? "" : queued ? "Waiting for a worker" : "Preparing the run",
    state: started || terminal ? "done" : "current",
    at: firstEvent(activity, "contract_compiled", "execution_queued")?.occurredAt ?? run.createdAt,
  })

  const workerDone = Boolean(mutation || verification || draft || requested || terminal)
  if (started || !terminal) {
    steps.push({
      key: "worker",
      label: started && !workerDone ? "Worker running" : "Worker",
      detail: workerDone
        ? run.changeCount
          ? `Changed ${plural(run.changeCount, "file")}`
          : mutation
            ? "No file changes"
            : ""
        : started
          ? "Working in a disposable checkout"
          : "",
      state: !started
        ? "upcoming"
        : workerDone
          ? failedEvent && !mutation && !verification
            ? "failed"
            : "done"
          : "current",
      at: (mutation ?? started)?.occurredAt,
    })
  }

  if (verification || !terminal) {
    steps.push({
      key: "checks",
      label: "Checks",
      detail: verification ? checks.text : "",
      state: verification ? (checks.failed ? "failed" : "done") : "upcoming",
      at: verification?.occurredAt,
    })
  }

  if (requested || draft || !terminal) {
    let state = "upcoming"
    let detail = ""
    let label = "Review"
    if (requested) {
      const decision = approval?.status
      if (decision === "approved" || (resolved && !decision)) {
        state = "done"
        detail = "Approved"
      } else if (decision === "rejected") {
        state = "failed"
        detail = "Denied"
      } else if (decision === "pending" || status === "waiting_approval") {
        state = "current"
        label = "Waiting for review"
        detail = "Approve or deny in the DAX CLI"
      } else if (decision) {
        state = "done"
        detail = statusLabel(decision)
      }
    } else if (draft) {
      state = "done"
      detail = "Patch saved"
    }
    steps.push({ key: "review", label, detail, state, at: (resolved ?? requested ?? draft)?.occurredAt })
  }

  if (completed) {
    steps.push({ key: "outcome", label: "Completed", detail: "", state: "done", at: completed.occurredAt })
  } else if (failedEvent || status === "failed") {
    steps.push({
      key: "outcome",
      label: "Run failed",
      detail: run.error?.code ? run.error.code.replaceAll("_", " ") : "",
      state: "failed",
      at: failedEvent?.occurredAt,
    })
  } else if (status === "cancelled") {
    steps.push({ key: "outcome", label: "Cancelled", detail: "", state: "failed", at: undefined })
  }
  return steps
}

/** The headline shown at the top of a run: what happened and what to do next. */
export function runSummary(run) {
  const checks = checkSummary(run.verification)
  const approval = run.approvals?.find((item) => item.status === "pending")
  const evidence = [
    run.changeCount ? plural(run.changeCount, "file") + " changed" : "",
    checks.total ? checks.text : "",
  ]
    .filter(Boolean)
    .join(" · ")
  switch (run.status) {
    case "waiting_approval":
      return {
        tone: "attention",
        title: approval ? "Ready for your review" : "Waiting for review",
        detail: evidence || "The worker finished. Review the result before it is accepted.",
        review: true,
        approvalCommand: approval ? `dax approvals --session ${run.runId}` : undefined,
      }
    case "running":
      return { tone: "active", title: "Worker is running", detail: "This page updates automatically.", review: false }
    case "queued":
    case "created":
    case "compiled":
      return { tone: "active", title: "Queued", detail: "Waiting for a worker to start.", review: false }
    case "failed":
      return {
        tone: "bad",
        title: "Run failed",
        detail: run.error?.message || evidence || "DAX stopped this run.",
        code: run.error?.code,
        review: Boolean(checks.total || run.patch),
      }
    case "completed":
      return { tone: "good", title: "Completed", detail: evidence || "The run finished.", review: Boolean(run.patch) }
    case "cancelled":
      return { tone: "neutral", title: "Cancelled", detail: evidence, review: Boolean(run.patch) }
    default:
      return {
        tone: statusTone(run.status),
        title: statusLabel(run.status),
        detail: evidence,
        review: Boolean(run.patch),
      }
  }
}

export function matchesFilter(item, filter) {
  if (!filter) return true
  const haystack = `${item.title ?? ""} ${item.runId} ${statusLabel(item.status)}`.toLowerCase()
  return filter
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word))
}

export function visiblePath(path) {
  return path.replace(/[\p{Cc}\p{Cf}]/gu, (character) => `\\u{${character.codePointAt(0).toString(16).toUpperCase()}}`)
}
