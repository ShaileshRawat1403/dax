/* global document, location, history */
import {
  activeStatuses,
  checkSummary,
  createLatest,
  eventLabels,
  formatClock,
  formatDuration,
  formatWhen,
  matchesFilter,
  milestones,
  matchSections,
  plural,
  runSummary,
  splitPatch,
  statusLabel,
  statusTone,
  visiblePath,
} from "/review/model.js"

const byId = (id) => document.getElementById(id)
const tabs = [...document.querySelectorAll("[data-view]")]
const workspace = byId("workspace")
const conversation = byId("task-pane")
const requests = createLatest()
const isMac = /Mac|iPhone|iPad/.test(globalThis.navigator.platform || globalThis.navigator.userAgent)

let route = readRoute()
let downloadUrl
let project
let projectLoaded = false
let canStartTask = false
let startingTask = false
let selectedRun
let queueGroups = []
let modelOptions
let chosenView
let lastRunSnapshot
let lastQueueSnapshot
const openChecks = new Map()
let eventLogOpen = false
let openFiles = new Map()
let reviewedRunId

function readRoute() {
  const params = new URLSearchParams(location.search)
  return { run: params.get("run") ?? undefined, fresh: params.has("new") }
}

function node(tag, text, className) {
  const element = document.createElement(tag)
  if (text !== undefined && text !== null) element.textContent = text
  if (className) element.className = className
  return element
}

function icon(name, className = "icon") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  svg.setAttribute("class", className)
  svg.setAttribute("aria-hidden", "true")
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use")
  use.setAttribute("href", `#i-${name}`)
  svg.append(use)
  return svg
}

function when(value) {
  const { text, title } = formatWhen(value)
  const element = node("time", text)
  if (title) element.title = title
  if (value) element.dateTime = value
  return element
}

function badge(status, text = statusLabel(status)) {
  const element = node("span", text, "pill")
  element.dataset.status = status ?? ""
  element.dataset.tone = statusTone(status)
  return element
}

function announce(message) {
  const announcer = byId("announcer")
  announcer.textContent = ""
  globalThis.setTimeout(() => {
    announcer.textContent = message
  }, 30)
}

async function read(path, signal) {
  const response = await fetch(path, { headers: { Accept: "application/json" }, cache: "no-store", signal })
  if (response.status === 404) throw new Error("Run not found in this project.")
  if (!response.ok) throw new Error(`DAX could not load this data (HTTP ${response.status}).`)
  return response.json()
}

async function copyText(text, button, done = "Copied") {
  const label = button.querySelector("span")
  const previous = label?.textContent
  try {
    await globalThis.navigator.clipboard.writeText(text)
    if (label) label.textContent = done
    announce(done)
  } catch {
    // Clipboard access can be refused. Show the value so it can be copied by hand.
    if (label) label.textContent = text
    announce("Copy failed. The text is shown instead.")
    return
  }
  globalThis.setTimeout(() => {
    if (label) label.textContent = previous
  }, 1500)
}

/* ---------- Run history ---------- */

function renderQueue() {
  const nav = byId("run-list")
  const filter = byId("run-filter").value.trim()
  nav.replaceChildren()
  for (const [title, groupItems] of queueGroups) {
    const items = groupItems.filter((item) => matchesFilter(item, filter))
    if (items.length === 0) continue
    const group = node("section", undefined, "run-group")
    const heading = node("h3", title)
    heading.append(node("span", String(items.length), "count"))
    group.append(heading)
    for (const item of items) {
      const link = node("a", undefined, "run-link")
      link.href = "/review?" + new URLSearchParams({ run: item.runId })
      link.dataset.runId = item.runId
      link.dataset.focusKey = `run:${item.runId}`
      link.dataset.tone = statusTone(item.status)
      const name = node("span", item.title || item.runId, "run-name")
      const meta = node("span", undefined, "run-sub")
      const dot = node("span", undefined, "status-dot")
      dot.setAttribute("aria-hidden", "true")
      meta.append(dot, node("span", statusLabel(item.status), "status-label"), when(item.updatedAt))
      link.append(name, meta)
      group.append(link)
    }
    nav.append(group)
  }
  if (filter && nav.childElementCount === 0) nav.append(node("p", "No matching runs.", "queue-empty"))
  markCurrent()
  const pending = queueGroups.find(([title]) => title === "Needs review")?.[1] ?? []
  byId("next-review").hidden = pending.length === 0
  byId("review-count").textContent = pending.length ? String(pending.length) : ""
  renderHome()
}

/** Cards beside the start screen for runs that need attention. */
function renderHome() {
  const cards = byId("home-cards")
  cards.replaceChildren()
  const sections = [
    ["Waiting for review", queueGroups.find(([title]) => title === "Needs review")?.[1] ?? []],
    ["In progress", queueGroups.find(([title]) => title === "In progress")?.[1] ?? []],
  ]
  for (const [title, items] of sections) {
    if (!items.length) continue
    const section = node("section", undefined, "home-section")
    section.append(node("h3", title))
    const grid = node("div", undefined, "home-grid")
    for (const item of items.slice(0, 6)) {
      const card = node("a", undefined, "home-card")
      card.href = "/review?" + new URLSearchParams({ run: item.runId })
      card.dataset.runId = item.runId
      card.dataset.focusKey = `home:${item.runId}`
      card.dataset.tone = statusTone(item.status)
      const dot = node("span", undefined, "status-dot")
      dot.setAttribute("aria-hidden", "true")
      const text = node("span")
      const meta = node("span", undefined, "home-card-meta")
      meta.append(`${statusLabel(item.status)} · `, when(item.updatedAt))
      text.append(node("span", item.title || item.runId, "home-card-title"), meta)
      card.append(dot, text)
      grid.append(card)
    }
    section.append(grid)
    cards.append(section)
  }
  syncHome()
}

function syncHome() {
  const show = conversation.dataset.mode === "new" && byId("home-cards").childElementCount > 0
  byId("home-panel").hidden = !show
  if (show) workspace.dataset.home = "visible"
  else delete workspace.dataset.home
}

/** The highlighted run follows the requested route immediately, before its data arrives. */
function currentRunId() {
  if (route.fresh) return undefined
  return route.run ?? selectedRun?.runId
}

function markCurrent() {
  const current = currentRunId()
  for (const link of byId("run-list").querySelectorAll(".run-link")) {
    if (link.dataset.runId === current) link.setAttribute("aria-current", "page")
    else link.removeAttribute("aria-current")
  }
}

/**
 * Re-renders without losing the reader's place: the focused control (matched
 * by its focus key) and both pane scroll positions survive the update.
 */
function preservingPlace(render) {
  const active = document.activeElement
  const key = active?.closest?.("[data-focus-key]")?.dataset.focusKey
  const scrollers = [...document.querySelectorAll(".conversation-scroll, .review-scroll, #run-list")]
  const positions = scrollers.map((element) => element.scrollTop)
  render()
  scrollers.forEach((element, index) => {
    element.scrollTop = positions[index]
  })
  if (key && !active.isConnected) {
    const match = [...document.querySelectorAll("[data-focus-key]")].find((element) => element.dataset.focusKey === key)
    match?.focus({ preventScroll: true })
  }
}

/* ---------- Review pane ---------- */

function renderPatch(run) {
  const files = byId("file-list")
  const patch = byId("patch")
  const download = byId("patch-download")
  files.replaceChildren()
  patch.replaceChildren()
  if (downloadUrl) URL.revokeObjectURL(downloadUrl)
  downloadUrl = undefined
  download.hidden = true
  download.removeAttribute("href")

  const { files: sections, truncated } = splitPatch(run.patch)
  if (reviewedRunId !== run.runId) openFiles = new Map()
  const matches = matchSections(run.changes, sections)

  if (run.changes.length) {
    const list = node("ul", undefined, "file-list")
    list.setAttribute("aria-label", "Changed files")
    for (const file of run.changes) {
      const item = node("li")
      const path = visiblePath(file)
      const section = matches.get(file)
      const row = node(section ? "button" : "div", undefined, "file-row")
      if (section) {
        row.type = "button"
        row.dataset.focusKey = `file:${file}`
        row.addEventListener("click", () => revealFile(section.path))
      }
      const slash = path.lastIndexOf("/")
      const name = node("span", undefined, "file-path")
      const inner = node("span", undefined, "file-path-inner")
      if (slash > 0) inner.append(node("span", path.slice(0, slash + 1), "file-dir"))
      inner.append(node("span", path.slice(slash + 1), "file-name"))
      name.append(inner)
      row.title = path
      row.append(name)
      if (section) row.append(diffStat(section))
      item.append(row)
      list.append(item)
    }
    const more = run.changeCount - run.changes.length
    if (more > 0) list.append(node("li", `+${more} more in the patch`, "file-more"))
    files.append(list)
  }

  if (!run.patch) {
    patch.append(
      node(
        "p",
        activeStatuses.has(run.status)
          ? "The patch appears here when the worker finishes."
          : "This run has no saved patch.",
        "empty-state",
      ),
    )
    return
  }

  downloadUrl = URL.createObjectURL(new Blob([run.patch], { type: "application/octet-stream" }))
  download.href = downloadUrl
  download.hidden = false

  for (const [index, section] of sections.entries()) {
    const block = node("details", undefined, "patch-file")
    block.dataset.path = section.path
    const summary = node("summary")
    summary.dataset.focusKey = `diff:${section.path}`
    summary.append(icon("chevron", "icon chevron"))
    const title = node("span", visiblePath(section.path), "patch-path")
    title.title = section.previousPath ? `${section.previousPath} → ${section.path}` : section.path
    summary.append(title)
    if (section.status !== "modified") summary.append(node("span", section.status, "file-tag"))
    summary.append(diffStat(section))
    block.append(summary)
    const code = node("pre", undefined, "patch-code")
    code.tabIndex = 0
    code.setAttribute("aria-label", `Diff for ${section.path}`)
    function populate() {
      openFiles.set(section.path, block.open)
      if (!block.open || code.hasChildNodes()) return
      const fragment = document.createDocumentFragment()
      for (const line of section.body) {
        const element = node("span", line.text, `line ${line.kind}`)
        if (line.old !== undefined) element.dataset.old = String(line.old)
        if (line.new !== undefined) element.dataset.new = String(line.new)
        fragment.append(element)
      }
      code.append(fragment)
    }
    block.append(code)
    block.open = openFiles.get(section.path) ?? index === 0
    populate()
    block.addEventListener("toggle", populate)
    patch.append(block)
  }
  if (truncated) {
    patch.append(node("p", "Preview shortened. Download the saved patch to see it in full.", "empty-state"))
  }
}

function diffStat(section) {
  if (section.binary) return node("span", "Binary", "diff-stat binary")
  const stat = node("span", undefined, "diff-stat")
  stat.setAttribute("aria-label", `${section.added} added, ${section.removed} removed`)
  stat.append(node("span", `+${section.added}`, "add"), node("span", `−${section.removed}`, "del"))
  return stat
}

function revealFile(path) {
  const block = [...byId("patch").querySelectorAll(".patch-file")].find((element) => element.dataset.path === path)
  if (!block) return
  block.open = true
  block.scrollIntoView({
    block: "start",
    behavior: globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
  })
  block.querySelector("summary").focus({ preventScroll: true })
}

function renderChecks(verification) {
  const section = byId("checks")
  section.replaceChildren()
  const summary = checkSummary(verification)
  if (verification.checks.length === 0) {
    section.append(node("p", "No check results were recorded for this run.", "empty-state"))
  } else {
    const head = node("p", summary.text, "view-summary")
    head.dataset.tone = summary.tone
    section.append(head)
  }
  for (const check of verification.checks) {
    const item = node("details", undefined, "check")
    item.dataset.tone = statusTone(check.status)
    const checkKey = check.id ?? `${check.label}\u0000${check.command}`
    item.open = openChecks.get(checkKey) ?? check.status === "failed"
    item.addEventListener("toggle", () => openChecks.set(checkKey, item.open))
    const header = node("summary")
    header.dataset.focusKey = `check:${checkKey}`
    const mark = node("span", undefined, "check-mark")
    mark.append(icon(check.status === "passed" ? "check" : check.status === "failed" ? "x" : "chevron"))
    const title = node("span", undefined, "check-title")
    title.append(node("strong", check.label), node("code", check.command))
    const meta = node("span", undefined, "check-meta")
    meta.append(
      node("span", statusLabel(check.status), "visually-hidden"),
      node("span", formatDuration(check.durationMs)),
    )
    header.append(mark, title, meta)
    item.append(header)
    const body = node("div", undefined, "check-body")
    const exitCode = check.exitCode === null || check.exitCode === undefined ? "" : ` · Exit ${check.exitCode}`
    body.append(node("p", `${check.required ? "Required" : "Optional"}${exitCode}`, "hint"))
    let outputs = 0
    for (const [label, output] of [
      ["Output", check.stdoutPreview],
      ["Errors", check.stderrPreview],
    ]) {
      if (!output) continue
      outputs++
      body.append(node("p", label, "output-label"), node("pre", output, "output"))
    }
    if (!outputs) body.append(node("p", "No output was captured.", "hint"))
    item.append(body)
    section.append(item)
  }
  if (verification.checksOmittedCount) {
    section.append(
      node("p", `${verification.checksOmittedCount} additional check results are outside this view.`, "empty-state"),
    )
  }
}

function commandBlock(command) {
  const wrap = node("div", undefined, "command")
  const code = node("code", command)
  const copy = node("button", undefined, "meta-button")
  copy.type = "button"
  copy.setAttribute("aria-label", `Copy command: ${command}`)
  copy.dataset.focusKey = `command:${command}`
  copy.append(icon("copy"), node("span", "Copy"))
  copy.addEventListener("click", () => copyText(command, copy))
  wrap.append(icon("terminal", "icon command-icon"), code, copy)
  return wrap
}

function renderApprovals(run) {
  const section = byId("approval")
  section.replaceChildren()
  if (!run.approvals.length) {
    section.append(
      node(
        "p",
        activeStatuses.has(run.status)
          ? "DAX requests approval after the worker finishes and checks run."
          : "No patch approval was requested.",
        "empty-state",
      ),
    )
  }
  for (const approval of run.approvals) {
    const card = node("div", undefined, "approval-card")
    card.dataset.tone = statusTone(approval.status)
    const head = node("div", undefined, "approval-head")
    head.append(node("h3", approval.title || "Patch approval"), badge(approval.status))
    card.append(head)
    if (approval.reason) card.append(node("p", approval.reason, "hint"))
    if (approval.expectedConsequence) {
      const consequence = node("p", undefined, "consequence")
      consequence.append(node("span", "If approved: ", "consequence-label"), approval.expectedConsequence)
      card.append(consequence)
    }
    if (approval.status === "pending") {
      card.append(
        node(
          "p",
          "Approvals are decided in the DAX CLI. This browser workspace can show the review but cannot approve it.",
          "hint",
        ),
        commandBlock(`dax approvals --session ${run.runId}`),
      )
    }
    section.append(card)
  }
}

function showView(view) {
  for (const tab of tabs) {
    const active = tab.dataset.view === view
    tab.setAttribute("aria-pressed", String(active))
    byId(tab.dataset.view).hidden = !active
  }
}

/* ---------- Task pane ---------- */

function renderRunState(run) {
  const card = byId("run-state")
  const summary = runSummary(run)
  card.replaceChildren()
  card.dataset.tone = summary.tone
  const mark = node("span", undefined, "state-mark")
  mark.setAttribute("aria-hidden", "true")
  const text = node("div", undefined, "state-text")
  text.append(node("h2", summary.title))
  if (summary.detail) text.append(node("p", summary.detail, "state-detail"))
  if (summary.code) text.append(node("p", summary.code, "state-code"))
  card.append(mark, text)
  const actions = node("div", undefined, "state-actions")
  if (summary.review) {
    const open = node("button", undefined, "button" + (summary.tone === "attention" ? " primary" : ""))
    open.type = "button"
    open.dataset.focusKey = "state:open"
    open.append(
      node("span", run.status === "failed" && checkSummary(run.verification).failed ? "View checks" : "Open review"),
    )
    open.addEventListener("click", () => {
      const view = run.status === "failed" && checkSummary(run.verification).failed ? "checks" : "changes"
      chosenView = view
      showView(view)
      if (wideScreen.matches) setReviewPanel({ hidden: false })
      else focusPane("review")
      tabs.find((tab) => tab.dataset.view === view)?.focus()
    })
    actions.append(open)
  }
  if (summary.approvalCommand) {
    const copy = node("button", undefined, "button")
    copy.type = "button"
    copy.dataset.focusKey = "state:copy"
    copy.title = summary.approvalCommand
    copy.append(icon("terminal"), node("span", "Copy CLI approval"))
    copy.addEventListener("click", () => copyText(summary.approvalCommand, copy))
    actions.append(copy)
  }
  if (actions.childElementCount) card.append(actions)
}

function renderActivity(run) {
  const list = byId("milestones")
  list.replaceChildren()
  for (const step of milestones(run)) {
    const item = node("li", undefined, "milestone")
    item.dataset.state = step.state
    const mark = node("span", undefined, "milestone-mark")
    mark.setAttribute("aria-hidden", "true")
    if (step.state === "done") mark.append(icon("check"))
    if (step.state === "failed") mark.append(icon("x"))
    const text = node("span", undefined, "milestone-text")
    text.append(node("span", step.label, "milestone-label"))
    if (step.detail) text.append(node("span", step.detail, "milestone-detail"))
    const state = { done: "done", current: "in progress", failed: "failed", upcoming: "not started" }[step.state]
    text.append(node("span", `, ${state}`, "visually-hidden"))
    item.append(mark, text)
    if (step.at) item.append(when(step.at))
    list.append(item)
  }

  const events = run.activity.filter(({ eventType }) => Object.hasOwn(eventLabels, eventType))
  const log = byId("event-log")
  log.hidden = events.length === 0
  log.open = eventLogOpen
  byId("event-count").textContent = `(${events.length})`
  const timeline = byId("activity-events")
  timeline.replaceChildren()
  for (const { eventType, occurredAt } of events) {
    const entry = node("li")
    const time = node("time", formatClock(occurredAt))
    time.dateTime = occurredAt
    time.title = formatWhen(occurredAt).title
    entry.append(node("span", eventLabels[eventType]), time)
    timeline.append(entry)
  }
}

function syncTitleToggle() {
  const title = byId("task-message")
  const toggle = byId("intent-toggle")
  if (title.dataset.expanded === "true") return
  toggle.hidden = title.scrollHeight <= title.clientHeight + 2
}

function setMode(mode) {
  conversation.dataset.mode = mode
  byId("starter").hidden = mode !== "new"
  byId("review").hidden = mode !== "run"
  byId("notice").hidden = mode !== "notice"
  syncHome()
}

function renderRun(run) {
  const runChanged = selectedRun?.runId !== run.runId
  selectedRun = run
  setMode("run")
  byId("intent").textContent = run.intent || "Worker run"
  const title = byId("task-message")
  title.textContent = run.intent || "Worker run"
  if (runChanged) {
    title.dataset.expanded = "false"
    byId("intent-toggle").textContent = "Show full task"
    byId("intent-toggle").setAttribute("aria-expanded", "false")
    eventLogOpen = false
    openChecks.clear()
  }
  document.title = `${run.intent?.slice(0, 60) || "Worker run"} · DAX`
  const repository = byId("repository")
  repository.title = run.repository || ""
  repository.textContent = run.repository?.split(/[\\/]/).filter(Boolean).at(-1) || "Project"
  byId("status").replaceWith(Object.assign(badge(run.status), { id: "status" }))
  const copyRunId = byId("copy-run-id")
  copyRunId.dataset.runId = run.runId
  copyRunId.title = `Copy run ID (${run.runId})`
  const created = byId("created")
  const createdAt = formatWhen(run.createdAt)
  created.textContent = createdAt.text ? `Started ${createdAt.text}` : ""
  created.title = createdAt.title
  created.dateTime = run.createdAt
  renderRunState(run)
  renderActivity(run)

  const checks = checkSummary(run.verification)
  byId("change-count").textContent = String(run.changeCount)
  const checkCount = byId("check-count")
  checkCount.textContent = checks.total ? (checks.failed ? `${checks.failed} failed` : String(checks.total)) : "0"
  checkCount.dataset.tone = checks.failed ? "bad" : ""
  const pendingApproval = run.approvals.some((approval) => approval.status === "pending")
  byId("approval-dot").hidden = !pendingApproval
  byId("review-pane-dot").hidden = !pendingApproval
  const reviewStatus = run.approvals[0]?.status ?? (run.patch ? undefined : run.status)
  const statusBadge = reviewStatus
    ? badge(reviewStatus, reviewStatus === "pending" ? "Approval pending" : statusLabel(reviewStatus))
    : node("span", "", "pill")
  statusBadge.id = "review-status"
  statusBadge.hidden = !reviewStatus
  byId("review-status").replaceWith(statusBadge)

  renderPatch(run)
  renderChecks(run.verification)
  renderApprovals(run)
  reviewedRunId = run.runId
  if (runChanged && !chosenView) showView(checks.failed && !run.patch ? "checks" : "changes")
  else showView(chosenView ?? "changes")
  setReviewVisible(true)
  globalThis.requestAnimationFrame(syncTitleToggle)
}

function showNotice(message) {
  selectedRun = undefined
  lastRunSnapshot = undefined
  setReviewVisible(false)
  setMode("notice")
  byId("notice").textContent = message
}

function showStarter() {
  selectedRun = undefined
  lastRunSnapshot = undefined
  setReviewVisible(false)
  setMode("new")
  document.title = "New task · DAX"
}

/* ---------- Loading and navigation ---------- */

/**
 * Loads the run history and the routed run. The latest call always wins: a
 * newer navigation aborts the request in flight, and responses that arrive
 * after a newer call started are discarded. A background poll never preempts
 * a request that is already running.
 */
async function load({ background = false } = {}) {
  if (background && requests.busy) return
  const request = requests.start()
  const wanted = route
  const button = byId("refresh")
  const queueStatus = byId("queue-status")
  button.dataset.busy = "true"
  try {
    let selected = wanted.fresh ? undefined : wanted.run
    try {
      const overview = await read("/review/runs", request.signal)
      if (!request.isCurrent()) return
      const pending = overview.activeRuns.filter((run) => run.status === "waiting_approval")
      const active = overview.activeRuns.filter((run) => run.status !== "waiting_approval")
      if (!wanted.fresh) selected ??= pending[0]?.runId ?? active[0]?.runId ?? overview.recentRuns[0]?.runId
      const total = overview.activeRuns.length + overview.recentRuns.length
      queueStatus.textContent = total
        ? pending.length
          ? `${plural(pending.length, "run")} awaiting review`
          : "No runs awaiting review"
        : "No runs yet. Start a task to see it here."
      queueStatus.dataset.quiet = total ? "true" : "false"
      queueGroups = [
        ["Needs review", pending],
        ["In progress", active],
        ["Recent", overview.recentRuns],
      ]
    } catch (error) {
      if (!request.isCurrent() || error?.name === "AbortError") return
      queueStatus.textContent = "Could not load worker runs."
      queueStatus.dataset.quiet = "false"
      queueGroups = []
      if (!selected && !wanted.fresh)
        throw new Error("Could not load the review workspace. Refresh to try again.", { cause: error })
    }
    if (!selected) {
      syncQueue()
      showStarter()
      return
    }
    const run = await read("/review/runs/" + encodeURIComponent(selected), request.signal)
    if (!request.isCurrent()) return
    if (run.kind !== "worker_review") {
      syncQueue()
      showNotice(
        run.kind === "not_worker"
          ? "This run is not a worker run."
          : `DAX could not read a canonical worker review (${run.reason}).`,
      )
      return
    }
    const snapshot = JSON.stringify(run)
    const sameRun = selectedRun?.runId === run.runId && conversation.dataset.mode === "run"
    if (!sameRun) {
      renderRun(run)
      for (const element of document.querySelectorAll(".conversation-scroll, .review-scroll")) element.scrollTop = 0
    } else if (snapshot !== lastRunSnapshot) {
      preservingPlace(() => renderRun(run))
    }
    lastRunSnapshot = snapshot
    syncQueue()
  } catch (error) {
    if (!request.isCurrent() || error?.name === "AbortError") return
    syncQueue()
    if (!background || !selectedRun) showNotice(error.message)
  } finally {
    request.finish()
    if (!requests.busy) delete button.dataset.busy
  }
}

/** Re-renders the history only when its content changed, so focus and scroll stay put. */
function syncQueue() {
  const snapshot = JSON.stringify(queueGroups)
  if (snapshot === lastQueueSnapshot) {
    markCurrent()
    return
  }
  lastQueueSnapshot = snapshot
  preservingPlace(renderQueue)
}

function navigate(search, { focusComposer = false } = {}) {
  const url = "/review" + (search ? "?" + search : "")
  if (location.pathname + location.search !== url) history.pushState(null, "", url)
  route = readRoute()
  markCurrent()
  if (narrowScreen.matches) setRail(false)
  if (route.fresh) {
    showStarter()
    if (focusComposer) quickIntent.focus()
    load()
    return
  }
  focusPane("task")
  load()
}

async function loadProject() {
  try {
    project = await read("/review/project")
  } catch {
    project = undefined
  }
  projectLoaded = true
  syncComposer()
  const name = project?.repository?.split(/[\\/]/).filter(Boolean).at(-1) ?? ""
  const crumb = byId("project-name")
  crumb.textContent = name || "DAX"
  crumb.title = project?.repository ?? ""
  const starterProject = byId("starter-project")
  starterProject.textContent = name || "This project"
  starterProject.parentElement.title = project?.repository ?? "Repository"
}

/* ---------- Composer and task dialog ---------- */

const taskDialog = byId("task-dialog")
const taskWorker = byId("task-worker")
const taskModel = byId("task-model")
const startTask = byId("start-task")
const quickIntent = byId("quick-intent")
const quickWorker = byId("quick-worker")
const quickSubmit = byId("quick-submit")

quickWorker.replaceChildren(
  ...[...taskWorker.options].map((option) => new globalThis.Option(option.textContent, option.value)),
)

function launchBlocker() {
  if (!project) return "DAX could not load this project. Refresh to try again."
  if (!project.git) return "Open dax web from a Git repository to start tasks."
  if (!project.canStartRuns)
    return "Read-only workspace. Start dax web with DAX_SERVER_PASSWORD set to launch tasks here."
  return ""
}

function syncComposer() {
  const blocker = projectLoaded ? launchBlocker() : ""
  const access = byId("composer-access")
  access.textContent = blocker
  access.hidden = !blocker
  quickSubmit.disabled = !projectLoaded || Boolean(blocker) || !quickIntent.value.trim()
  byId("quick-task").dataset.blocked = blocker ? "true" : "false"
}

function growComposer() {
  quickIntent.style.height = "auto"
  quickIntent.style.height = `${Math.min(quickIntent.scrollHeight, Math.round(globalThis.innerHeight * 0.3))}px`
}

function syncTaskAvailability() {
  const modelMissing = taskWorker.value === "antigravity" && !taskModel.value
  startTask.disabled = !canStartTask || startingTask || modelMissing
  byId("cancel-task").disabled = startingTask
}

async function refreshModels() {
  const showModels = taskWorker.value === "antigravity"
  byId("task-model-field").hidden = !showModels
  syncTaskAvailability()
  if (!showModels || modelOptions) return
  const status = byId("model-status")
  status.textContent = "Loading models…"
  try {
    const { models } = await read("/runs/agy/models")
    modelOptions = models
    const first = Object.assign(node("option", "Choose a model"), { value: "", disabled: true, selected: true })
    taskModel.replaceChildren(
      first,
      ...models.map((model) => Object.assign(node("option", model.name), { value: model.id })),
    )
    status.textContent = models.length ? "" : "No authenticated Antigravity models were found."
  } catch {
    status.textContent = "DAX could not load Antigravity models. Check `agy models` in your terminal."
  } finally {
    syncTaskAvailability()
  }
}

async function openTask(prefill) {
  if (taskDialog.open) return
  const access = byId("task-access")
  canStartTask = false
  syncTaskAvailability()
  byId("task-error").hidden = true
  access.hidden = false
  access.textContent = "Loading project…"
  if (typeof prefill === "string") byId("task-intent").value = prefill
  taskWorker.value = quickWorker.value
  if (narrowScreen.matches) setRail(false)
  taskDialog.showModal()
  if (prefill) byId("task-scope").focus()
  refreshModels()
  try {
    project = await read("/review/project")
    byId("task-repository").textContent = project.git ? project.repository : ""
    canStartTask = project.git && project.canStartRuns
    access.hidden = canStartTask
    access.textContent = launchBlocker()
  } catch {
    access.textContent = "DAX could not load the project. Close the form and reopen it to try again."
  } finally {
    syncTaskAvailability()
    syncComposer()
  }
}

function lines(id) {
  return byId(id)
    .value.split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
}

byId("task-form").addEventListener("submit", async (event) => {
  event.preventDefault()
  if (startTask.disabled) return
  const error = byId("task-error")
  error.hidden = true
  startingTask = true
  syncTaskAvailability()
  startTask.textContent = "Starting…"
  const workerId = taskWorker.value
  const model = workerId === "antigravity" ? modelOptions?.find((option) => option.id === taskModel.value) : undefined
  try {
    const response = await fetch("/review/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        task: byId("task-intent").value,
        workerId,
        writeScope: lines("task-scope"),
        verification: lines("task-checks"),
        ...(model ? { modelId: model.id, modelName: model.name } : {}),
      }),
    })
    const result = await response.json().catch(() => null)
    if (!response.ok) throw new Error(result?.error || `DAX could not start the task (HTTP ${response.status}).`)
    location.assign("/review?" + new URLSearchParams({ run: result.runId }))
  } catch (failure) {
    error.textContent = failure.message
    error.hidden = false
    startingTask = false
    startTask.textContent = "Start task"
    syncTaskAvailability()
  }
})

quickIntent.addEventListener("input", () => {
  growComposer()
  syncComposer()
})
quickIntent.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
  event.preventDefault()
  if (!quickSubmit.disabled) byId("quick-task").requestSubmit()
})
byId("quick-task").addEventListener("submit", (event) => {
  event.preventDefault()
  const intent = quickIntent.value.trim()
  if (intent && !quickSubmit.disabled) openTask(intent)
})
quickWorker.addEventListener("change", () => {
  taskWorker.value = quickWorker.value
})
taskWorker.addEventListener("change", () => {
  quickWorker.value = taskWorker.value
  refreshModels()
})
byId("cancel-task").addEventListener("click", () => taskDialog.close())
taskDialog.addEventListener("cancel", (event) => {
  if (startingTask) event.preventDefault()
})
taskDialog.addEventListener("close", () => {
  // Carry edits back so closing the form never loses the description.
  const intent = byId("task-intent").value
  if (intent.trim()) {
    quickIntent.value = intent
    growComposer()
    syncComposer()
  }
  quickIntent.focus()
})
taskModel.addEventListener("change", syncTaskAvailability)

/* ---------- Layout: rail, panes, divider ---------- */

const narrowScreen = globalThis.matchMedia("(max-width: 759px)")
const wideScreen = globalThis.matchMedia("(min-width: 1120px)")
const runToggle = byId("runs-toggle")
const taskPane = byId("task-pane-button")
const reviewPane = byId("review-pane-button")

function setRail(open) {
  const sidebar = byId("run-sidebar")
  const hadFocus = sidebar.contains(document.activeElement)
  workspace.dataset.rail = open ? "open" : "closed"
  runToggle.setAttribute("aria-expanded", String(open))
  runToggle.setAttribute("aria-label", open ? "Hide run history" : "Show run history")
  // A closed rail is not rendered, so focus inside it would fall back to the
  // page body. Hand it to the toggle that reopens the rail.
  if (!open && hadFocus) runToggle.focus({ preventScroll: true })
}

function focusPane(pane) {
  workspace.dataset.focus = pane
  taskPane.setAttribute("aria-pressed", String(pane === "task"))
  reviewPane.setAttribute("aria-pressed", String(pane === "review"))
  if (narrowScreen.matches) setRail(false)
}

function setReviewVisible(visible) {
  workspace.dataset.review = visible ? "visible" : "empty"
  byId("review-panel").hidden = !visible
  byId("review-divider").hidden = !visible
  byId("pane-switch").hidden = !visible
  if (!visible) focusPane("task")
}

function syncRail() {
  setRail(!narrowScreen.matches)
}

runToggle.addEventListener("click", () => {
  const open = workspace.dataset.rail !== "open"
  setRail(open)
  if (open && narrowScreen.matches) byId("new-task").focus()
})

function setSearch(open, { focus = false } = {}) {
  const filter = byId("run-filter")
  if (!open && filter.value) {
    filter.value = ""
    renderQueue()
  }
  byId("search-row").hidden = !open
  byId("search-toggle").setAttribute("aria-expanded", String(open))
  if (open && focus) {
    filter.focus()
    filter.select()
  }
  if (!open && document.activeElement === document.body) byId("search-toggle").focus()
}

function openSearch() {
  setRail(true)
  setSearch(true, { focus: true })
}

byId("search-toggle").addEventListener("click", () => {
  const open = byId("search-row").hidden
  setSearch(open, { focus: open })
  if (!open) byId("search-toggle").focus()
})
byId("rail-search").addEventListener("click", openSearch)
byId("rail-new").addEventListener("click", () => navigate("new", { focusComposer: true }))
byId("next-review").addEventListener("click", () => {
  const next = queueGroups.find(([title]) => title === "Needs review")?.[1]?.[0]
  if (next) navigate(new URLSearchParams({ run: next.runId }).toString())
})
byId("nav-back").addEventListener("click", () => history.back())
byId("nav-forward").addEventListener("click", () => history.forward())
byId("home-cards").addEventListener("click", (event) => {
  const card = event.target.closest("a.home-card")
  if (!card || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  navigate(new URLSearchParams({ run: card.dataset.runId }).toString())
})

/** Desktop review panel: hide it, or widen it over the task pane. */
function setReviewPanel({
  hidden = workspace.dataset.reviewHidden !== undefined,
  wide = workspace.dataset.reviewWide !== undefined,
} = {}) {
  if (hidden) workspace.dataset.reviewHidden = ""
  else delete workspace.dataset.reviewHidden
  if (wide && !hidden) workspace.dataset.reviewWide = ""
  else delete workspace.dataset.reviewWide
  const toggle = byId("review-toggle")
  toggle.setAttribute("aria-expanded", String(!hidden))
  toggle.setAttribute("aria-label", hidden ? "Show review panel" : "Hide review panel")
  toggle.title = toggle.getAttribute("aria-label")
  const widen = byId("review-wide")
  widen.setAttribute("aria-pressed", String(wide && !hidden))
  widen.setAttribute("aria-label", wide && !hidden ? "Restore task pane" : "Widen review panel")
  widen.title = widen.getAttribute("aria-label")
}

byId("review-toggle").addEventListener("click", () => {
  const hide = workspace.dataset.reviewHidden === undefined
  setReviewPanel({ hidden: hide, wide: false })
  if (!hide) tabs.find((tab) => tab.getAttribute("aria-pressed") === "true")?.focus()
})
byId("review-close").addEventListener("click", () => {
  setReviewPanel({ hidden: true, wide: false })
  byId("review-toggle").focus()
})
byId("review-wide").addEventListener("click", () => {
  setReviewPanel({ hidden: false, wide: workspace.dataset.reviewWide === undefined })
})
byId("rail-scrim").addEventListener("click", () => {
  // Pressing the scrim moves focus to the page body before this runs.
  setRail(false)
  runToggle.focus({ preventScroll: true })
})
narrowScreen.addEventListener("change", syncRail)
taskPane.addEventListener("click", () => focusPane("task"))
reviewPane.addEventListener("click", () => focusPane("review"))
byId("copy-run-id").addEventListener("click", (event) => {
  const button = event.currentTarget
  copyText(button.dataset.runId, button, "Copied")
})
byId("intent-toggle").addEventListener("click", () => {
  const title = byId("task-message")
  const expanded = title.dataset.expanded !== "true"
  title.dataset.expanded = String(expanded)
  const toggle = byId("intent-toggle")
  toggle.textContent = expanded ? "Show less" : "Show full task"
  toggle.setAttribute("aria-expanded", String(expanded))
})
byId("event-log").addEventListener("toggle", (event) => {
  eventLogOpen = event.currentTarget.open
})
for (const tab of tabs) {
  tab.addEventListener("click", () => {
    chosenView = tab.dataset.view
    showView(chosenView)
  })
}
byId("run-filter").addEventListener("input", renderQueue)
byId("run-filter").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    const first = byId("run-list").querySelector(".run-link")
    if (first) {
      event.preventDefault()
      first.click()
    }
  }
})
byId("run-list").addEventListener("click", (event) => {
  const link = event.target.closest("a.run-link")
  if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  navigate(new URLSearchParams({ run: link.dataset.runId }).toString())
})
byId("refresh").addEventListener("click", () => {
  loadProject()
  load()
})
byId("new-task").addEventListener("click", () => navigate("new", { focusComposer: true }))
byId("search-key").textContent = isMac ? "⌘K" : "Ctrl K"
globalThis.addEventListener("popstate", () => {
  route = readRoute()
  load()
})
globalThis.addEventListener("resize", () => {
  growComposer()
  syncTitleToggle()
})
syncRail()

const divider = byId("review-divider")
const reviewPanel = byId("review-panel")

function resizeReview(width) {
  const bounds = workspace.getBoundingClientRect()
  const maximum = Math.min(720, Math.floor(bounds.width * 0.48))
  const next = Math.min(maximum, Math.max(330, Math.round(width)))
  workspace.style.setProperty("--review-width", `${next}px`)
}

new globalThis.ResizeObserver(([entry]) => {
  if (entry.contentRect.width < 330) return
  divider.setAttribute("aria-valuemax", String(Math.min(720, Math.floor(workspace.clientWidth * 0.48))))
  divider.setAttribute("aria-valuenow", String(Math.round(entry.contentRect.width)))
}).observe(reviewPanel)

divider.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return
  event.preventDefault()
  divider.setPointerCapture(event.pointerId)
  workspace.dataset.resizing = "true"
})
divider.addEventListener("pointermove", (event) => {
  if (divider.hasPointerCapture(event.pointerId)) {
    resizeReview(workspace.getBoundingClientRect().right - event.clientX)
  }
})
divider.addEventListener("lostpointercapture", () => {
  delete workspace.dataset.resizing
})
divider.addEventListener("keydown", (event) => {
  const delta = { ArrowLeft: 24, ArrowRight: -24 }[event.key]
  if (event.key === "Home") resizeReview(330)
  else if (event.key === "End") resizeReview(720)
  else if (delta) resizeReview(reviewPanel.getBoundingClientRect().width + delta)
  else return
  event.preventDefault()
})

/* ---------- Theme ---------- */

const themeButton = byId("theme")
const themeKey = "dax-workspace-theme"
let theme = null
try {
  theme = globalThis.localStorage.getItem(themeKey)
} catch {
  // The workspace still follows the system appearance without local storage.
}

function renderTheme() {
  // Dark is the default; a stored choice of light is honoured.
  const dark = theme !== "light"
  document.documentElement.dataset.theme = dark ? "dark" : "light"
  const label = dark ? "Switch to light theme" : "Switch to dark theme"
  themeButton.setAttribute("aria-label", label)
  themeButton.title = label
}

themeButton.addEventListener("click", () => {
  theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark"
  renderTheme()
  try {
    globalThis.localStorage.setItem(themeKey, theme)
  } catch {
    // The change still applies for the current page.
  }
})
renderTheme()

/* ---------- Keyboard ---------- */

document.addEventListener("keydown", (event) => {
  if (taskDialog.open) return
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault()
    openSearch()
    return
  }
  if (event.key === "Escape" && document.activeElement === byId("run-filter") && !narrowScreen.matches) {
    event.preventDefault()
    setSearch(false)
    byId("search-toggle").focus()
    return
  }
  if (event.key === "Escape" && narrowScreen.matches && workspace.dataset.rail === "open") {
    event.preventDefault()
    setRail(false)
    runToggle.focus()
  }
})

setInterval(() => {
  if (document.hidden || taskDialog.open) return
  if (activeStatuses.has(selectedRun?.status)) load({ background: true })
}, 5_000)

syncComposer()
growComposer()
loadProject()
load()
