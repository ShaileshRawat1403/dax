// Pure view-model helpers for the DAX workspace. This module has no DOM access
// so the browser client and bun tests share the same logic.

export function reviewProjectUrl(path, project = new URLSearchParams(globalThis.location?.search).get("project")) {
  const [pathname, search] = path.split("?", 2)
  const params = new URLSearchParams(search)
  if (project) params.set("project", project)
  const query = params.toString()
  return pathname + (query ? "?" + query : "")
}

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
  timed_out: "Timed out",
  error: "Error",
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

const cEscapes = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 }

/**
 * Reads one Git path token from the start of `text`. Git C-quotes names that
 * contain control characters, quotes, backslashes, or (by default) non-ASCII
 * bytes, writing those bytes as octal escapes. Returns the decoded name and
 * the unread remainder, or undefined when `text` does not start with a token.
 * @param {string} text
 * @returns {{ name: string, rest: string } | undefined}
 */
export function readGitPath(text) {
  if (!text.startsWith('"')) return undefined
  const bytes = []
  const encoder = new TextEncoder()
  let index = 1
  while (index < text.length) {
    const character = text[index]
    if (character === '"') {
      return { name: new TextDecoder().decode(new Uint8Array(bytes)), rest: text.slice(index + 1) }
    }
    if (character === "\\") {
      const next = text[index + 1]
      const octal = /^[0-7]{1,3}/.exec(text.slice(index + 1))
      if (octal) {
        bytes.push(parseInt(octal[0], 8) & 0xff)
        index += 1 + octal[0].length
        continue
      }
      if (next !== undefined && Object.hasOwn(cEscapes, next)) {
        bytes.push(cEscapes[next])
        index += 2
        continue
      }
      index += 1
      continue
    }
    const codePoint = text.codePointAt(index) ?? 0
    const literal = String.fromCodePoint(codePoint)
    bytes.push(...encoder.encode(literal))
    index += literal.length
  }
  return undefined
}

/**
 * Parses the path from a `---`, `+++`, `rename`, or `copy` line value.
 * @param {string} value
 * @param {string} prefix
 */
function patchPath(value, prefix) {
  const quoted = readGitPath(value)
  // Git appends a tab after unquoted names that contain spaces.
  const raw = quoted ? quoted.name : value.replace(/\t.*$/, "")
  if (raw === "/dev/null") return null
  return prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw
}

/**
 * Parses both names from a `diff --git` header. Unquoted names may contain
 * spaces, so the split is taken where both sides name the same file when
 * possible, which is the case for every change except renames and copies.
 * @param {string} header
 */
function headerPaths(header) {
  const rest = header.slice("diff --git ".length)
  const first = readGitPath(rest)
  if (first) {
    const tail = first.rest.replace(/^ /, "")
    const second = readGitPath(tail)
    return { old: strip(first.name, "a/"), new: strip(second ? second.name : tail, "b/") }
  }
  if (!rest.startsWith("a/")) return undefined
  const quotedSecond = rest.indexOf(' "b/')
  if (quotedSecond > 0) {
    const second = readGitPath(rest.slice(quotedSecond + 1))
    if (second) return { old: rest.slice(2, quotedSecond), new: strip(second.name, "b/") }
  }
  const splits = []
  for (let index = rest.indexOf(" b/"); index > 0; index = rest.indexOf(" b/", index + 1)) splits.push(index)
  const same = splits.find((index) => rest.slice(2, index) === rest.slice(index + 3))
  const index = same ?? splits.at(-1)
  if (index === undefined) return undefined
  return { old: rest.slice(2, index), new: rest.slice(index + 3) }
}

function strip(name, prefix) {
  return name.startsWith(prefix) ? name.slice(prefix.length) : name
}

/**
 * Pairs each recorded changed path with its patch section. Paths are matched
 * exactly: composed and decomposed names are different files on Linux. When a
 * path has no exact section, an NFC-equal section is used only if exactly one
 * unmatched path and exactly one unclaimed section share that form, which
 * covers a change list and a patch recorded on file systems that normalize
 * names differently.
 * @param {string[]} changes
 * @param {{ path: string }[]} sections
 */
export function matchSections(changes, sections) {
  const exact = new Map(sections.map((section) => [section.path, section]))
  const matches = new Map()
  const claimed = new Set()
  for (const change of changes) {
    const section = exact.get(change)
    if (!section) continue
    matches.set(change, section)
    claimed.add(section)
  }
  const pending = new Map()
  for (const change of changes) {
    if (matches.has(change)) continue
    const key = change.normalize("NFC")
    pending.set(key, [...(pending.get(key) ?? []), change])
  }
  for (const [key, waiting] of pending) {
    const candidates = sections.filter((section) => !claimed.has(section) && section.path.normalize("NFC") === key)
    if (waiting.length !== 1 || candidates.length !== 1) continue
    matches.set(waiting[0], candidates[0])
    claimed.add(candidates[0])
  }
  return matches
}

/** Splits a unified patch into per-file sections with line statistics. */
export function splitPatch(patch, limit = 250_000) {
  if (!patch) return { files: [], truncated: false }
  const preview = patch.slice(0, limit)
  const files = preview.split(/\n(?=diff --git )/).map((section) => {
    const lines = section.split("\n")
    const header = lines[0] ?? ""
    const isGit = header.startsWith("diff --git ")
    const fromHeader = isGit ? headerPaths(header) : undefined
    let oldPath = fromHeader?.old
    let newPath = fromHeader?.new
    let status = "modified"
    let binary
    let oldMode
    let newMode
    let added = 0
    let removed = 0
    let inHunk = false
    const body = []
    let oldLine = 0
    let newLine = 0
    for (const line of isGit ? lines.slice(1) : lines) {
      // A Git binary patch is base85 data to the end of the section.
      if (binary === "data") break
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
        else if (line.startsWith("old mode ")) oldMode = line.slice(9).trim()
        else if (line.startsWith("new mode ")) newMode = line.slice(9).trim()
        else if (isGit && line === "GIT binary patch") binary = "data"
        else if (isGit && /^Binary files .* differ$/.test(line)) binary = "summary"
        else if (line.startsWith("rename from ")) {
          status = "renamed"
          oldPath = patchPath(line.slice(12), "") ?? oldPath
        } else if (line.startsWith("rename to ")) newPath = patchPath(line.slice(10), "") ?? newPath
        else if (line.startsWith("copy from ")) {
          status = "copied"
          oldPath = patchPath(line.slice(10), "") ?? oldPath
        } else if (line.startsWith("copy to ")) newPath = patchPath(line.slice(8), "") ?? newPath
        else if (line.startsWith("--- ")) {
          const path = patchPath(line.slice(4), "a/")
          if (path !== null) oldPath = path
        } else if (line.startsWith("+++ ")) {
          const path = patchPath(line.slice(4), "b/")
          if (path !== null) newPath = path
        }
        if (!isGit) body.push({ kind: "meta", text: line })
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
    const path = (status === "deleted" ? oldPath : newPath) ?? oldPath ?? newPath ?? "Patch"
    const previousPath = oldPath && newPath && oldPath !== newPath ? oldPath : undefined
    // Binary changes, renames, copies, and mode changes may carry no hunks;
    // state what changed rather than showing an empty diff.
    const notes = []
    if (binary) {
      const change = { added: "Binary file added", deleted: "Binary file deleted" }[status] ?? "Binary content changed"
      const data =
        binary === "data"
          ? "The saved patch includes the binary data."
          : "The saved patch records the change without the binary data."
      notes.push(`${change}. ${data}`)
    }
    if (previousPath && body.length === 0)
      notes.push(`${status === "copied" ? "Copied" : "Renamed"} from ${previousPath}`)
    if (oldMode && newMode) notes.push(`Mode changed from ${oldMode} to ${newMode}`)
    if (notes.length === 0 && body.length === 0 && isGit) notes.push("No content changes.")
    body.unshift(...notes.map((text) => ({ kind: "meta", text })))
    return { path, previousPath, status, binary: Boolean(binary), added, removed, body }
  })
  return { files, truncated: preview.length < patch.length }
}

/**
 * Lets only the most recent request render. Starting a request aborts the one
 * before it; `isCurrent` stays true only until another request starts.
 */
export function createLatest() {
  let generation = 0
  let controller
  return {
    get busy() {
      return controller !== undefined
    },
    start() {
      controller?.abort()
      const mine = new AbortController()
      controller = mine
      const id = ++generation
      return {
        signal: mine.signal,
        isCurrent: () => id === generation,
        finish() {
          if (id === generation) controller = undefined
        },
      }
    },
  }
}

export function checkSummary(verification) {
  const checks = verification?.checks ?? []
  const omitted = verification?.checksOmittedCount ?? 0
  const passed = checks.filter((check) => check.status === "passed").length
  const failed = checks.filter((check) => check.status === "failed").length
  const total = checks.length + omitted
  const durationMs = checks.reduce((sum, check) => sum + (Number.isFinite(check.durationMs) ? check.durationMs : 0), 0)
  let text = "No checks recorded"
  if (total) {
    text = failed
      ? `${failed} of ${total} ${total === 1 ? "check" : "checks"} failed`
      : passed === total
        ? `${total === 1 ? "Check" : `All ${total} checks`} passed`
        : `${passed} of ${total} ${total === 1 ? "check" : "checks"} passed`
  }
  return {
    passed,
    failed,
    total,
    durationMs,
    text,
    tone: failed ? "bad" : total && passed === total ? "good" : "neutral",
  }
}

function firstEvent(activity, ...types) {
  return activity.find((entry) => types.includes(entry.eventType))
}

export const reviewViews = ["changes", "checks", "approval", "inspector"]

/**
 * Resolves the active review panel tab. Explicit choices always win; only an
 * unvisited run with no explicit choice selects a default based on pending
 * approvals first, then failed verification checks, then changes.
 * @param {{ explicitView?: string, pendingApproval?: boolean, checksFailed?: boolean }} [options]
 */
export function defaultReviewView({ explicitView, pendingApproval, checksFailed } = {}) {
  if (reviewViews.includes(explicitView)) return explicitView
  if (pendingApproval) return "approval"
  if (checksFailed) return "checks"
  return "changes"
}

/**
 * Resolves the tab to display when rendering or background-polling a run.
 * Preserves explicit route/session/in-flight selections and never overrides the
 * current visible tab during background refreshes of the same run.
 * @param {{
 *   runChanged?: boolean,
 *   routeView?: string,
 *   savedView?: string,
 *   chosenView?: string,
 *   currentView?: string,
 *   pendingApproval?: boolean,
 *   checksFailed?: boolean,
 * }} [options]
 */
export function resolveRunReviewView({
  runChanged = false,
  routeView,
  savedView,
  chosenView,
  currentView,
  pendingApproval = false,
  checksFailed = false,
} = {}) {
  const explicitView = routeView ?? savedView ?? (!runChanged ? chosenView : undefined)
  if (!runChanged) {
    return explicitView ?? currentView ?? defaultReviewView({ pendingApproval, checksFailed })
  }
  return defaultReviewView({ explicitView, pendingApproval, checksFailed })
}

/** Browser-safe repository basename without leaking parent filesystem paths. */
export function projectDisplayName(repository, fallback = "") {
  if (!repository || typeof repository !== "string") return fallback
  const parts = repository.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) || fallback
}

function normalizeApprovalStatus(status) {
  const value = typeof status === "string" ? status.trim().toLowerCase() : ""
  if (value === "pending") return "pending"
  if (value === "approved") return "approved"
  if (value === "rejected" || value === "denied") return "rejected"
  return "unknown"
}

export function summarizeRunApprovals(approvals) {
  const list = Array.isArray(approvals) ? approvals : []
  const total = list.length
  let pendingCount = 0
  let approvedCount = 0
  let rejectedCount = 0
  let unknownCount = 0
  for (const item of list) {
    const itemStatus = normalizeApprovalStatus(item?.status)
    if (itemStatus === "pending") pendingCount += 1
    else if (itemStatus === "approved") approvedCount += 1
    else if (itemStatus === "rejected") rejectedCount += 1
    else unknownCount += 1
  }
  const status = !total
    ? undefined
    : pendingCount > 0
      ? "pending"
      : rejectedCount > 0
        ? "rejected"
        : approvedCount === total && unknownCount === 0
          ? "approved"
          : "unknown"
  const label =
    status === "pending"
      ? pendingCount > 1
        ? `${pendingCount} approvals pending`
        : approvedCount || rejectedCount || unknownCount
          ? `Approval pending (${pendingCount} of ${total})`
          : "Approval pending"
      : status === "rejected"
        ? rejectedCount > 1
          ? `${rejectedCount} approvals denied`
          : "Denied"
        : status === "approved"
          ? total > 1
            ? `All ${total} approvals approved`
            : "Approved"
          : status === "unknown"
            ? "Approval status unknown"
            : undefined
  return { total, pendingCount, approvedCount, rejectedCount, unknownCount, status, label }
}

/**
 * Condenses the canonical event list into the few milestones a reviewer cares
 * about. Each milestone is done, current, failed, or upcoming. Upcoming steps
 * are dropped once the run has reached a terminal state.
 */
export function milestones(run, now = Date.now(), approvalSummary) {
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
  const approvals = approvalSummary ?? summarizeRunApprovals(run.approvals)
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
      // How long the worker ran: until its first evidence, or until now while it runs.
      duration: started
        ? elapsed(
            started.occurredAt,
            (mutation ?? verification ?? draft ?? failedEvent)?.occurredAt ?? (workerDone ? undefined : now),
          )
        : undefined,
    })
  }

  if (verification || !terminal) {
    steps.push({
      key: "checks",
      label: "Checks",
      detail: verification ? checks.text : "",
      state: verification ? (checks.failed ? "failed" : "done") : "upcoming",
      at: verification?.occurredAt,
      duration: verification ? checks.durationMs || undefined : undefined,
    })
  }

  if (requested || draft || !terminal) {
    let state = "upcoming"
    let detail = ""
    let label = "Review"
    if (requested || approvals.total > 0 || status === "waiting_approval") {
      if (approvals.pendingCount > 0) {
        state = "current"
        label = "Waiting for review"
        detail =
          approvals.pendingCount > 1
            ? `${approvals.pendingCount} approvals waiting in the DAX CLI`
            : "Approve or deny in the DAX CLI"
      } else if (approvals.rejectedCount > 0) {
        state = "failed"
        detail = approvals.rejectedCount > 1 ? `${approvals.rejectedCount} denied` : "Denied"
      } else if (approvals.unknownCount > 0) {
        state = terminal ? "failed" : "current"
        label = "Review status unknown"
        detail = "Confirm approval outcome in the DAX CLI"
      } else if (status === "waiting_approval") {
        state = "current"
        label = "Waiting for review"
        detail = "Approve or deny in the DAX CLI"
      } else if (approvals.total > 0 && approvals.approvedCount === approvals.total) {
        state = "done"
        detail = approvals.total > 1 ? `All ${approvals.total} approved` : "Approved"
      } else if (resolved) {
        state = "done"
        detail = "Decision recorded"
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
export function runSummary(run, approvalSummary) {
  const checks = checkSummary(run.verification)
  const approvals = approvalSummary ?? summarizeRunApprovals(run.approvals)
  const pendingApproval = approvals.pendingCount > 0
  const evidence = [
    run.changeCount ? plural(run.changeCount, "file") + " changed" : "",
    checks.total ? checks.text : "",
  ]
    .filter(Boolean)
    .join(" · ")
  switch (run.status) {
    case "waiting_approval":
      return {
        tone: approvals.rejectedCount > 0 ? "bad" : "attention",
        title: pendingApproval
          ? "Ready for your review"
          : approvals.rejectedCount > 0
            ? "Review denied"
            : approvals.unknownCount > 0
              ? "Review status unknown"
              : "Waiting for review",
        detail: evidence || "The worker finished. Review the result before it is accepted.",
        review: true,
        approvalCommand: pendingApproval ? `dax approvals --session ${run.runId}` : undefined,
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

/** Counts the latest visible state of each run updated since the previous visit. */
export function visitBriefing(runs, previousVisit) {
  const counts = { waiting_approval: 0, failed: 0, completed: 0 }
  if (!Number.isFinite(previousVisit)) return []
  const seen = new Set()
  for (const run of runs) {
    if (seen.has(run.runId) || !Object.hasOwn(counts, run.status)) continue
    const updatedAt = typeof run.updatedAt === "number" ? run.updatedAt : Date.parse(run.updatedAt)
    if (!(updatedAt > previousVisit)) continue
    seen.add(run.runId)
    counts[run.status]++
  }
  return [
    counts.waiting_approval ? `${counts.waiting_approval} ready for review` : "",
    counts.failed ? `${counts.failed} failed` : "",
    counts.completed ? `${counts.completed} finished` : "",
  ].filter(Boolean)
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

function elapsed(from, to) {
  const start = parse(from)
  const end = parse(to)
  if (start === undefined || end === undefined || end < start) return undefined
  return end - start
}

/** Line counts across a split patch, for the thread's change summary. */
export function diffTotals(files) {
  return files.reduce(
    (totals, file) => ({
      files: totals.files + 1,
      added: totals.added + file.added,
      removed: totals.removed + file.removed,
      binary: totals.binary + (file.binary ? 1 : 0),
    }),
    { files: 0, added: 0, removed: 0, binary: 0 },
  )
}

/**
 * Starter tasks for the start screen. Each fills the composer; nothing runs
 * until the person sends it. Every check here is a command DAX accepts.
 */
export const taskTemplates = [
  {
    id: "fix-test",
    title: "Fix a failing test",
    detail: "Find the cause and fix the code, keeping the test's intent.",
    task: "Fix the failing test in ",
    paths: ["src/**", "test/**"],
    checks: ["bun test"],
  },
  {
    id: "add-tests",
    title: "Add tests",
    detail: "Cover a function or edge case that has no test yet.",
    task: "Add tests that cover ",
    paths: ["test/**"],
    checks: ["bun test"],
  },
  {
    id: "update-docs",
    title: "Update docs",
    detail: "Bring a README or guide in line with the code.",
    task: "Update the documentation for ",
    paths: ["docs/**", "README.md"],
    checks: ["bun run lint"],
  },
  {
    id: "refactor",
    title: "Small refactor",
    detail: "Tidy one module and keep its behaviour the same.",
    task: "Refactor ",
    paths: ["src/**"],
    checks: ["bun run typecheck", "bun test"],
  },
]

/** Splits a multi-line field into trimmed, unique, non-empty lines. */
export function lines(text) {
  return [
    ...new Set(
      String(text ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ]
}

/**
 * Adds a launched scope to the front of a recent list, dropping duplicates and
 * keeping at most `max` entries.
 */
export function addRecentScope(list, scope, max = 6) {
  const key = (item) => JSON.stringify([item.paths, item.checks])
  const next = { paths: [...scope.paths], checks: [...scope.checks] }
  return [next, ...(Array.isArray(list) ? list : []).filter((item) => key(item) !== key(next))].slice(0, max)
}

/**
 * Ranks palette commands for a query: label prefix first, then a word that
 * starts with the query, then any match in the label or keywords.
 */
export function rankCommands(query, commands) {
  const q = String(query ?? "")
    .trim()
    .toLowerCase()
  if (!q) return commands
  const scored = []
  for (const [index, command] of commands.entries()) {
    const label = command.label.toLowerCase()
    const haystack = `${label} ${(command.keywords ?? "").toLowerCase()}`
    const words = q.split(/\s+/)
    if (!words.every((word) => haystack.includes(word))) continue
    const score = label.startsWith(q) ? 0 : label.split(/[^a-z0-9]+/).some((word) => word.startsWith(q)) ? 1 : 2
    scored.push({ command, score, index })
  }
  return scored.sort((a, b) => a.score - b.score || a.index - b.index).map(({ command }) => command)
}

/* ---------- Pane sizing ---------- */

/**
 * Resizable panes. Widths are CSS pixels. `step` is one arrow-key press;
 * Shift multiplies it. The main column always keeps `mainMinimum`.
 */
export const paneSizes = {
  sidebar: { min: 220, max: 420, initial: 272, step: 16 },
  review: { min: 330, max: 720, initial: 420, step: 24 },
}
export const mainMinimum = 420
export const paneStorageKey = "dax-workspace-panes"

/** @typedef {"sidebar" | "review"} Pane */
/** @typedef {Pick<Storage, "getItem" | "setItem" | "removeItem">} PaneStore */

/**
 * A pane's width before anyone resizes it. The review panel scales with the
 * window, as it did before panes were resizable.
 */
/**
 * @param {Pane} pane
 * @param {number} [viewport]
 */
export function paneDefault(pane, viewport) {
  if (pane === "review" && Number.isFinite(viewport)) return Math.min(640, Math.max(380, Math.round(viewport * 0.36)))
  return paneSizes[pane].initial
}

/**
 * The widest a pane may be when it shares `room` pixels with the main column.
 * @param {Pane} pane
 * @param {number} [room]
 */
export function paneMaximum(pane, room) {
  const { min, max } = paneSizes[pane]
  if (!Number.isFinite(room)) return max
  return Math.max(min, Math.min(max, Math.floor(room - mainMinimum)))
}

/**
 * A width held between the pane's minimum and the room left beside the main column.
 * @param {Pane} pane
 * @param {number | undefined} width
 * @param {number} [room]
 */
export function clampPane(pane, width, room) {
  const { min, initial } = paneSizes[pane]
  const value = Number.isFinite(width) ? Math.round(width) : initial
  return Math.min(paneMaximum(pane, room), Math.max(min, value))
}

/**
 * The width after a key press on a pane's separator, or undefined when the key
 * does not resize. The sidebar grows to the right and the review panel to the
 * left, so each arrow moves the separator the way it points.
 * @param {Pane} pane
 * @param {number} width
 * @param {string} key
 * @param {{ shift?: boolean, room?: number }} [options]
 * @returns {number | undefined}
 */
export function paneKeyWidth(pane, width, key, { shift = false, room } = {}) {
  const { min, step } = paneSizes[pane]
  const amount = step * (shift ? 4 : 1)
  const grow = pane === "sidebar" ? "ArrowRight" : "ArrowLeft"
  const shrink = pane === "sidebar" ? "ArrowLeft" : "ArrowRight"
  if (key === "Home") return min
  if (key === "End") return paneMaximum(pane, room)
  if (key === grow) return clampPane(pane, width + amount, room)
  if (key === shrink) return clampPane(pane, width - amount, room)
  return undefined
}

/**
 * Local storage when the browser allows it; undefined when reading it throws.
 * @param {{ localStorage?: PaneStore }} [scope]
 * @returns {PaneStore | undefined}
 */
export function paneStorage(scope = globalThis) {
  try {
    return scope.localStorage ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Saved pane widths. Anything unreadable or out of range is ignored.
 * @param {PaneStore | undefined} storage
 * @returns {Partial<Record<Pane, number>>}
 */
export function readPaneWidths(storage) {
  try {
    const parsed = JSON.parse(storage?.getItem(paneStorageKey) ?? "{}")
    const widths = {}
    for (const [pane, { min, max }] of Object.entries(paneSizes)) {
      const value = parsed?.[pane]
      if (typeof value === "number" && Number.isFinite(value)) widths[pane] = Math.min(max, Math.max(min, Math.round(value)))
    }
    return widths
  } catch {
    return {}
  }
}

/**
 * Saves one pane's width, or forgets it when `width` is undefined. Returns
 * false when storage is missing or refuses the write; the width still applies
 * to the open page.
 * @param {PaneStore | undefined} storage
 * @param {Pane} pane
 * @param {number | undefined} width
 */
export function writePaneWidth(storage, pane, width) {
  if (!storage || !(pane in paneSizes)) return false
  try {
    const widths = readPaneWidths(storage)
    if (width === undefined) delete widths[pane]
    else widths[pane] = clampPane(pane, width)
    if (Object.keys(widths).length) storage.setItem(paneStorageKey, JSON.stringify(widths))
    else storage.removeItem(paneStorageKey)
    return true
  } catch {
    return false
  }
}

/**
 * Capability-grounded Home starting suggestions. Every prompt prefill requires
 * `canChat`, every governed-task template route requires `canStartRuns`, and
 * read-only workspaces receive only inspectable routes.
 * @param {{
 *   projectName?: string,
 *   canChat?: boolean,
 *   canStartRuns?: boolean,
 *   pendingCount?: number,
 *   latestRun?: { runId?: string, title?: string, status?: string } | undefined,
 * }} options
 * @returns {Array<{
 *   id: string,
 *   label: string,
 *   kind: "prompt" | "route",
 *   text?: string,
 *   route?: string,
 *   openTemplates?: boolean,
 * }>}
 */
export function homeSuggestions({ projectName, canChat = false, canStartRuns = false, pendingCount = 0, latestRun } = {}) {
  const name = typeof projectName === "string" && projectName.trim() ? projectName.trim() : "this repository"
  const rawTitle = typeof latestRun?.title === "string" ? latestRun.title.trim() : ""
  const shortTitle = rawTitle.length > 42 ? `${rawTitle.slice(0, 41).trimEnd()}…` : rawTitle

  if (!canChat) {
    /** @type {Array<{ id: string, label: string, kind: "route", route: string, openTemplates?: boolean }>} */
    const readonlyItems = []
    if (pendingCount > 0 && latestRun?.runId) {
      readonlyItems.push({
        id: "inspect-pending",
        label: "Inspect pending run review",
        kind: "route",
        route: new URLSearchParams({ run: latestRun.runId }).toString(),
      })
    } else if (latestRun?.runId) {
      readonlyItems.push({
        id: "inspect-latest",
        label: shortTitle ? `Inspect "${shortTitle}"` : "Inspect recent run",
        kind: "route",
        route: new URLSearchParams({ run: latestRun.runId }).toString(),
      })
    }
    readonlyItems.push({
      id: "browse-plugins",
      label: "Browse plugins & skills",
      kind: "route",
      route: "section=plugins",
    })
    readonlyItems.push({
      id: "open-projects",
      label: "Open project workspaces",
      kind: "route",
      route: "section=project",
    })
    return readonlyItems.slice(0, 3)
  }

  /** @type {Array<{ id: string, label: string, kind: "prompt" | "route", text?: string, route?: string, openTemplates?: boolean }>} */
  const items = [
    {
      id: "map-repo",
      label: `Explain ${name} structure`,
      kind: "prompt",
      text: `Summarize the repository layout, key modules, and test setup in ${name} before making changes.`,
    },
  ]

  if (latestRun?.runId && shortTitle && ["failed", "waiting_approval", "running"].includes(latestRun.status ?? "")) {
    items.push({
      id: "follow-up-run",
      label: `Plan next steps for "${shortTitle}"`,
      kind: "prompt",
      text: `Outline safe next steps for run "${rawTitle}" (currently ${String(latestRun.status).replaceAll("_", " ")}), including files to inspect and checks to verify.`,
    })
  } else {
    items.push({
      id: "plan-change",
      label: "Plan a change step-by-step",
      kind: "prompt",
      text: `Help me scope a focused change in ${name}: identify target files, potential edge cases, and verification commands.`,
    })
  }

  if (canStartRuns) {
    items.push({
      id: "task-templates",
      label: "Open governed task templates",
      kind: "route",
      route: "new",
      openTemplates: true,
    })
  } else {
    items.push({
      id: "browse-plugins",
      label: "Browse plugins & skills",
      kind: "route",
      route: "section=plugins",
    })
  }

  return items
}

/**
 * Splits a single line of plain text into inline runs for plain text, inline
 * code, and strong spans without interpreting HTML.
 * @param {string} line
 * @returns {Array<{ type: "text" | "code" | "strong", text: string }>}
 */
function parseInlineRuns(line) {
  /** @type {Array<{ type: "text" | "code" | "strong", text: string }>} */
  const runs = []
  let index = 0
  let buffer = ""

  const flush = () => {
    if (buffer) {
      runs.push({ type: "text", text: buffer })
      buffer = ""
    }
  }

  while (index < line.length) {
    if (line[index] === "`") {
      const end = line.indexOf("`", index + 1)
      if (end > index + 1) {
        flush()
        runs.push({ type: "code", text: line.slice(index + 1, end) })
        index = end + 1
        continue
      }
    }
    if (line.startsWith("**", index)) {
      const end = line.indexOf("**", index + 2)
      if (end > index + 2) {
        flush()
        runs.push({ type: "strong", text: line.slice(index + 2, end) })
        index = end + 2
        continue
      }
    }
    buffer += line[index]
    index += 1
  }
  flush()
  return runs.length ? runs : [{ type: "text", text: line }]
}

/**
 * Parses assistant chat text into a safe block AST (headings, paragraphs,
 * unordered/ordered lists, and fenced code blocks) with inline code and bold
 * segments. Callers render text nodes via `.textContent` rather than HTML.
 * @param {string} text
 * @returns {Array<
 *   | { type: "code", lang: string, content: string }
 *   | { type: "heading", level: 1 | 2 | 3, runs: Array<{ type: "text" | "code" | "strong", text: string }> }
 *   | { type: "list", ordered: boolean, items: Array<Array<{ type: "text" | "code" | "strong", text: string }>> }
 *   | { type: "paragraph", lines: Array<Array<{ type: "text" | "code" | "strong", text: string }>> }
 * >}
 */
export function parseAssistantBlocks(text) {
  if (typeof text !== "string" || !text.trim()) return []
  const sourceLines = text.replace(/\r\n?/g, "\n").split("\n")
  /** @type {ReturnType<typeof parseAssistantBlocks>} */
  const blocks = []
  let index = 0

  while (index < sourceLines.length) {
    const raw = sourceLines[index]
    const fence = raw.match(/^\s*```([A-Za-z0-9_+-]*)\s*$/)
    if (fence) {
      const lang = fence[1] ?? ""
      index += 1
      const codeLines = []
      while (index < sourceLines.length && !/^\s*```\s*$/.test(sourceLines[index])) {
        codeLines.push(sourceLines[index])
        index += 1
      }
      if (index < sourceLines.length && /^\s*```\s*$/.test(sourceLines[index])) index += 1
      blocks.push({ type: "code", lang, content: codeLines.join("\n") })
      continue
    }

    if (!raw.trim()) {
      index += 1
      continue
    }

    const heading = raw.match(/^(#{1,3})\s+(.+)$/)
    if (heading) {
      const level = /** @type {1 | 2 | 3} */ (heading[1].length)
      blocks.push({ type: "heading", level, runs: parseInlineRuns(heading[2].trim()) })
      index += 1
      continue
    }

    const unordered = raw.match(/^\s*[-*]\s+(.+)$/)
    const ordered = raw.match(/^\s*\d+[.)]\s+(.+)$/)
    if (unordered || ordered) {
      const isOrdered = Boolean(ordered)
      const pattern = isOrdered ? /^\s*\d+[.)]\s+(.+)$/ : /^\s*[-*]\s+(.+)$/
      const items = []
      while (index < sourceLines.length) {
        const match = sourceLines[index].match(pattern)
        if (!match) break
        items.push(parseInlineRuns(match[1].trim()))
        index += 1
      }
      blocks.push({ type: "list", ordered: isOrdered, items })
      continue
    }

    const paragraphLines = []
    while (index < sourceLines.length) {
      const candidate = sourceLines[index]
      if (!candidate.trim()) break
      if (/^\s*```/.test(candidate)) break
      if (/^(#{1,3})\s+/.test(candidate)) break
      if (/^\s*(?:[-*]|\d+[.)])\s+/.test(candidate)) break
      paragraphLines.push(parseInlineRuns(candidate))
      index += 1
    }
    if (paragraphLines.length) blocks.push({ type: "paragraph", lines: paragraphLines })
  }

  return blocks
}
