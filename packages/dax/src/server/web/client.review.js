/* global document, location, history */
import {
  activeStatuses,
  addRecentScope,
  checkSummary,
  clampPane,
  createLatest,
  diffTotals,
  eventLabels,
  formatClock,
  formatDuration,
  formatWhen,
  homeSuggestions,
  lines,
  matchesFilter,
  milestones,
  matchSections,
  paneDefault,
  paneKeyWidth,
  paneMaximum,
  paneSizes,
  paneStorage,
  plural,
  projectDisplayName,
  readPaneWidths,
  rankCommands,
  resolveRunReviewView,
  reviewProjectUrl,
  reviewViews,
  runSummary,
  splitPatch,
  statusLabel,
  statusTone,
  taskTemplates,
  visitBriefing,
  visiblePath,
  writePaneWidth,
} from "/review/model.js"

import { createChat } from "/review/chat.js"
import {
  decisionBrief,
  decisionNotice,
  draftProjectKey,
  evaluateTaskDraft,
  explicitRisk,
  isReviewEvent,
  pendingApprovals,
  prioritizedSafeguardItems,
  runPhases,
  summarizeApprovals,
  taskDraftKey,
  waitingRefreshDelay,
} from "/review/governance.js"

const byId = (id) => document.getElementById(id)
const themeKey = "dax-workspace-theme"
let theme = null
try {
  theme = globalThis.localStorage.getItem(themeKey)
} catch {
  // The workspace stays dark by default without local storage.
}
const themeButton = byId("theme")

function renderTheme() {
  // Dark is the default; a stored choice of light is honoured.
  const dark = theme !== "light"
  document.documentElement.dataset.theme = dark ? "dark" : "light"
  const label = dark ? "Switch to light theme" : "Switch to dark theme"
  themeButton?.setAttribute("aria-label", label)
  const menuTheme = byId("workspace-menu-theme")
  if (menuTheme) menuTheme.textContent = label
}

renderTheme()

const mainRegion = byId("main")
if (mainRegion) mainRegion.tabIndex = -1
const tabs = [...document.querySelectorAll("[data-view]")]
addInspectorTab()

/** The Inspector tab sits beside Changes, Checks and Approval. Built here, not in the page. */
function addInspectorTab() {
  const group = document.querySelector(".review-bar .tabs")
  const scroll = document.querySelector(".review-scroll")
  if (!group || !scroll || document.getElementById("inspector")) return
  const button = document.createElement("button")
  button.id = "tab-inspector"
  button.type = "button"
  button.setAttribute("role", "tab")
  button.dataset.view = "inspector"
  button.setAttribute("aria-selected", "false")
  button.tabIndex = -1
  button.setAttribute("aria-controls", "inspector")
  const key = document.createElement("kbd")
  key.className = "tab-key"
  key.setAttribute("aria-hidden", "true")
  key.textContent = "⌥4"
  button.append("Inspector ", key)
  group.append(button)
  tabs.push(button)
  // Four tabs can overflow a phone's row; keep the focused one in view.
  group.addEventListener("focusin", (event) => event.target.scrollIntoView?.({ block: "nearest", inline: "nearest" }))
  const section = document.createElement("section")
  section.id = "inspector"
  section.className = "view gov-inspector"
  section.setAttribute("role", "tabpanel")
  section.setAttribute("aria-labelledby", "tab-inspector")
  section.setAttribute("aria-label", "Inspector")
  section.hidden = true
  scroll.append(section)
}
const workspace = byId("workspace")
const conversation = byId("task-pane")
const requests = createLatest()
const isMac = /Mac|iPhone|iPad/.test(globalThis.navigator.platform || globalThis.navigator.userAgent)

let downloadUrl
let project
let projectLoaded = false
let visitRepository
let previousVisit
let runFilter = "all"
let titleBase = "Workspace · DAX"
let pendingCount = 0
let toastTimer
let startingTask = false
let selectedRun
let queueGroups = []
let modelOptions
let chosenView
let currentView
const selectedViews = new Map()
let pendingRouteFocus = false
let lastRunSnapshot
let lastQueueSnapshot
const openChecks = new Map()
const openCliDetails = new Map()
let eventLogOpen = false
let openFiles = new Map()
let reviewedRunId
/** Decisions seen arriving from the CLI or TUI, by run, so the notice stays put. */
const decisionNotices = new Map()
const chat = createChat({ navigate, setTitle })
const sections = {
  project: { title: "Projects", summary: "Repositories opened with DAX.", endpoint: "projects", icon: "folder" },
  plugins: {
    title: "Plugins & skills",
    summary: "Loaded extensions, MCP connections, and available skills.",
    endpoint: "extensions",
    icon: "command",
  },
  governance: {
    title: "Governance",
    summary: "Review work, inspect safeguards, and recover interrupted runs.",
    icon: "shield",
  },
  account: {
    title: "Account",
    summary: "Local access, chat model, and appearance.",
    endpoint: "account",
    icon: "info",
  },
}
let route = readRoute()
let loadedProjectId = route.project

function readRoute() {
  const params = new URLSearchParams(location.search)
  const run = params.get("run") || undefined
  const fresh = params.has("new")
  const requestedSection = params.get("section")
  const section = Object.hasOwn(sections, requestedSection) ? requestedSection : undefined
  const chatId = params.get("chat") || undefined
  const requestedView = params.get("view")
  const view = reviewViews.includes(requestedView) ? requestedView : undefined
  const project = params.get("project") || undefined
  return {
    run,
    fresh,
    section,
    chatId,
    view,
    project,
    skills: section === "plugins" && params.has("skills"),
    chatScreen: !run && !fresh && !section && !params.has("runs"),
  }
}

function setTitle(base) {
  titleBase = base
  document.title = `${pendingCount ? `(${pendingCount}) ` : ""}${base}`
  const heading = byId("page-title")
  if (heading) {
    const clean = String(base || "DAX workspace").replace(/\s*·\s*DAX$/, "").trim()
    heading.textContent = clean || "DAX workspace"
  }
}

function syncProjectContext(run) {
  const repo = run?.repository || project?.repository || ""
  const name = projectDisplayName(repo)
  const repository = byId("repository")
  if (repository) {
    repository.textContent = name
    repository.title = name ? `Repository: ${name}` : ""
    repository.hidden = !name
  }
  const fallbackName = projectDisplayName(project?.repository || "")
  for (const id of ["chat-project", "section-project"]) {
    const badgeElement = byId(id)
    if (!badgeElement) continue
    badgeElement.textContent = fallbackName
    badgeElement.title = fallbackName ? `Repository: ${fallbackName}` : ""
    badgeElement.hidden = !fallbackName
  }
}

function syncProjectNavigationUrls() {
  for (const link of document.querySelectorAll("[data-composer-route], [data-workspace-section]")) {
    const rawHref = link.getAttribute("href")
    if (!rawHref) continue
    const cleanPath = rawHref.replace(/([?&])project=[^&]*&?/g, "$1").replace(/[?&]$/, "")
    link.href = reviewProjectUrl(cleanPath, route.project)
  }
  const launch = byId("launch-workspace-link")
  if (launch) launch.href = reviewProjectUrl("/review", route.project)
}

function focusRouteTarget(target) {
  if (!pendingRouteFocus || !target) return
  pendingRouteFocus = false
  target.focus({ preventScroll: true })
}

function toast(message) {
  const element = byId("toast")
  element.textContent = message
  element.hidden = false
  element.dataset.show = "true"
  globalThis.clearTimeout(toastTimer)
  toastTimer = globalThis.setTimeout(() => {
    element.dataset.show = "false"
    toastTimer = globalThis.setTimeout(() => {
      element.hidden = true
    }, 200)
  }, 2200)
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

/**
 * A shimmering placeholder shaped like what is loading. With a label it is a
 * status message for screen readers; without one it is hidden from them.
 */
function skeleton(label, rows = 3, shape = "list") {
  const wrap = node("div", undefined, `skeleton-${shape}`)
  if (label) {
    wrap.setAttribute("role", "status")
    wrap.append(node("span", label, "visually-hidden"))
  } else wrap.setAttribute("aria-hidden", "true")
  for (let index = 0; index < rows; index += 1) {
    const bar = node("span", undefined, "skeleton-bar")
    bar.setAttribute("aria-hidden", "true")
    wrap.append(bar)
  }
  return wrap
}

function announce(message) {
  const announcer = byId("announcer")
  announcer.textContent = ""
  globalThis.setTimeout(() => {
    announcer.textContent = message
  }, 30)
}

async function read(path, signal, body) {
  const url = path.startsWith("/review/") ? reviewProjectUrl(path) : path
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    signal,
  })
  if (!response.ok) {
    const detail = await response.json().catch(() => undefined)
    const error = new Error(detail?.error || `DAX could not load this data (HTTP ${response.status}).`)
    error.status = response.status
    error.code = detail?.code
    throw error
  }
  return response.json()
}

async function copyText(text, button, done = "Copied") {
  const label = button.querySelector("span")
  const previous = label?.textContent
  try {
    await globalThis.navigator.clipboard.writeText(text)
    if (label && label.closest(".meta-button, .button")) label.textContent = done
    announce(done)
    toast(done)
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
    const items = groupItems.filter((item) => matchesFilter(item, filter) && matchesStatusFilter(item))
    if (items.length === 0) continue
    const group = node("section", undefined, "run-group")
    const heading = node("h3", title)
    heading.append(node("span", String(items.length), "count"))
    group.append(heading)
    for (const item of items) {
      const link = node("a", undefined, "run-link")
      link.href = reviewProjectUrl("/review?" + new URLSearchParams({ run: item.runId }))
      link.dataset.runId = item.runId
      link.dataset.focusKey = `run:${item.runId}`
      link.dataset.tone = statusTone(item.status)
      const name = node("span", item.title || item.runId, "run-name")
      const meta = node("span", undefined, "run-sub")
      const dot = node("span", undefined, "status-dot")
      dot.setAttribute("aria-hidden", "true")
      const label =
        item.status === "running" ? item.currentStep?.title || statusLabel(item.status) : statusLabel(item.status)
      meta.append(dot, node("span", label, "status-label"), when(item.updatedAt))
      link.append(name, meta)
      group.append(link)
    }
    nav.append(group)
  }
  if ((filter || runFilter !== "all") && nav.childElementCount === 0) {
    const label = {
      attention: "No runs are waiting for review.",
      active: "Nothing is running.",
      bad: "No failed runs.",
      good: "No finished runs yet.",
    }[runFilter]
    nav.append(node("p", filter ? "No matching runs." : (label ?? "No matching runs."), "queue-empty"))
  }
  markCurrent()
  const pending = queueGroups.find(([title]) => title === "Needs review")?.[1] ?? []
  byId("next-review").hidden = pending.length === 0
  byId("review-count").textContent = pending.length ? String(pending.length) : ""
  pendingCount = pending.length
  const menuCount = byId("workspace-menu-review-count")
  menuCount.hidden = pendingCount === 0
  menuCount.textContent = String(pendingCount)
  const railBadge = byId("rail-queue-badge")
  railBadge.textContent = pending.length ? String(pending.length) : ""
  railBadge.hidden = !pending.length
  byId("rail-queue").setAttribute(
    "aria-label",
    pending.length ? `Review queue, ${plural(pending.length, "run")} waiting` : "Review queue",
  )
  setTitle(titleBase)
  renderHome()
}

function matchesStatusFilter(item) {
  if (runFilter === "all") return true
  const tone = statusTone(item.status)
  if (runFilter === "good") return tone === "good" || tone === "neutral"
  return tone === runFilter
}

function setRunFilter(filter) {
  runFilter = filter
  if (filter !== "all") {
    byId("run-filters").hidden = false
    byId("filter-toggle").setAttribute("aria-expanded", "true")
  }
  for (const button of document.querySelectorAll("[data-filter]")) {
    button.setAttribute("aria-pressed", String(button.dataset.filter === filter))
  }
  renderQueue()
  syncRailCurrent()
}

function syncRailCurrent() {
  const current =
    route.chatScreen || route.fresh
      ? "rail-new"
      : route.section
        ? route.section === "project"
          ? "rail-project"
          : route.section === "governance"
            ? "rail-governance"
            : undefined
        : runFilter === "attention"
          ? "rail-queue"
          : "rail-runs"
  for (const id of ["rail-new", "rail-runs", "rail-queue", "rail-project", "rail-governance"]) {
    if (id === current) byId(id).setAttribute("aria-current", "page")
    else byId(id).removeAttribute("aria-current")
  }
  for (const link of document.querySelectorAll("[data-workspace-section]")) {
    if ((link.dataset.section ?? link.dataset.workspaceSection) === route.section)
      link.setAttribute("aria-current", "page")
    else link.removeAttribute("aria-current")
  }
}

/** Home greeting cue and capability-grounded starting points; #starter retains pending run shortcuts. */
function renderHome() {
  const allRuns = queueGroups.flatMap(([, runs]) => runs)
  const waiting = queueGroups.find(([title]) => title === "Needs review")?.[1] ?? []
  const active = queueGroups.find(([title]) => title === "In progress")?.[1] ?? []
  const projectName = projectDisplayName(project?.repository)

  const chatSubtitle = byId("chat-empty-subtitle")
  if (chatSubtitle) {
    chatSubtitle.textContent = projectName
      ? `Ask a question or plan work in ${projectName}. Chats stay text-only until you start a governed task.`
      : "Ask a question or plan work in a text-only conversation."
  }

  const cue = byId("home-queue-cue")
  if (cue) {
    cue.replaceChildren()
    cue.hidden = !waiting.length
    if (waiting.length) {
      const dot = node("span", undefined, "status-dot")
      dot.setAttribute("aria-hidden", "true")
      const label = node("span", `${plural(waiting.length, "run")} awaiting review`)
      const openBtn = node("button", "Open next review →", "text-button home-queue-link")
      openBtn.type = "button"
      openBtn.addEventListener("click", openQueue)
      cue.append(dot, label, openBtn)
    }
  }

  const suggestBox = byId("home-suggestions")
  if (suggestBox) {
    suggestBox.replaceChildren()
    const suggestions = projectLoaded
      ? homeSuggestions({
          projectName,
          canChat: Boolean(project?.canChat),
          canStartRuns: Boolean(project?.canStartRuns),
          pendingCount: waiting.length,
          latestRun: waiting[0] ?? active[0] ?? allRuns[0],
        })
      : []
    suggestBox.hidden = !suggestions.length
    for (const item of suggestions) {
      const btn = node("button", item.label, "home-suggest-chip")
      btn.type = "button"
      btn.dataset.suggestion = item.id
      btn.addEventListener("click", () => {
        if (item.kind === "prompt" && item.text) {
          chat.prefill(item.text)
        } else if (item.kind === "route" && item.route !== undefined) {
          navigate(item.route, { focusComposer: item.route === "new" && !item.openTemplates })
          if (item.openTemplates) setTemplateMenu(true)
        }
      })
      suggestBox.append(btn)
    }
  }

  const briefing = byId("visit-briefing")
  const counts = visitBriefing(allRuns, previousVisit)
  briefing.hidden = !counts.length
  briefing.textContent = counts.length ? `Since your last visit · ${counts.join(" · ")}` : ""
  const cards = byId("home-cards")
  cards.replaceChildren()
  const items = [...waiting, ...active].slice(0, 3)
  if (!items.length) return
  cards.append(node("h3", "Pick up where you left off", "home-label"))
  const grid = node("div", undefined, "home-grid")
  for (const item of items) {
    const card = node("a", undefined, "home-card")
    card.href = reviewProjectUrl("/review?" + new URLSearchParams({ run: item.runId }))
    card.dataset.runId = item.runId
    card.dataset.focusKey = `home:${item.runId}`
    card.dataset.tone = statusTone(item.status)
    const meta = node("span", undefined, "home-card-meta")
    const dot = node("span", undefined, "status-dot")
    dot.setAttribute("aria-hidden", "true")
    const label = node("span")
    label.append(`${statusLabel(item.status)} · `, when(item.updatedAt))
    meta.append(dot, label)
    card.append(node("span", item.title || item.runId, "home-card-title"), meta)
    grid.append(card)
  }
  cards.append(grid)
}

/** The highlighted run follows the requested route immediately, before its data arrives. */
function currentRunId() {
  if (route.fresh || route.chatScreen || route.section) return undefined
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

  byId("diff-tools").hidden = !run.patch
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
    // A check that neither passed nor failed (timed out, errored, skipped) is
    // shown as a warning, never as passed.
    const tone = statusTone(check.status)
    item.dataset.tone = tone === "neutral" ? "warn" : tone
    const checkKey = check.id ?? `${check.label}\u0000${check.command}`
    item.open = openChecks.get(checkKey) ?? check.status === "failed"
    item.addEventListener("toggle", () => openChecks.set(checkKey, item.open))
    const header = node("summary")
    header.dataset.focusKey = `check:${checkKey}`
    const mark = node("span", undefined, "check-mark")
    mark.append(icon(check.status === "passed" ? "check" : check.status === "failed" ? "x" : "info"))
    const title = node("span", undefined, "check-title")
    title.append(node("strong", check.label), node("code", check.command))
    const meta = node("span", undefined, "check-meta")
    const outcome = badge(check.status)
    if (item.dataset.tone === "warn") outcome.dataset.tone = "warn"
    meta.append(outcome, node("span", formatDuration(check.durationMs), "check-duration"))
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

function commandBlock(command, key = "command") {
  const wrap = node("div", undefined, "command")
  const code = node("code", command)
  const copy = node("button", undefined, "meta-button")
  copy.type = "button"
  copy.setAttribute("aria-label", `Copy command: ${command}`)
  copy.dataset.focusKey = `${key}:${command}`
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
  const safeguardRisk = explicitRisk(run.safeguards?.risk)
  for (const approval of run.approvals) {
    const card = node("div", undefined, "approval-card")
    card.dataset.tone = statusTone(approval.status)
    const head = node("div", undefined, "approval-head")
    head.append(node("h3", approval.title || "Patch approval"), badge(approval.status))
    card.append(head)
    if (approval.reason) card.append(node("p", approval.reason, "hint"))
    const individualRisk = explicitRisk(approval.risk)
    const risk = node("p", undefined, "approval-risk gov-risk-group")
    risk.append(riskPill(individualRisk, "Approval risk"))
    if (safeguardRisk !== "unknown" && safeguardRisk !== individualRisk) {
      risk.append(riskPill(safeguardRisk, "Run safeguard risk"))
    }
    card.append(risk)
    if (approval.status === "pending" && individualRisk !== "unknown") card.dataset.risk = individualRisk
    if (approval.decidedAt || approval.decidedBy) {
      const decision = node("p", "Decided", "hint")
      if (approval.decidedBy) decision.append(` by ${approval.decidedBy}`)
      if (approval.decidedAt) decision.append(" · ", when(approval.decidedAt))
      card.append(decision)
    }
    if (approval.expectedConsequence) {
      const consequence = node("p", undefined, "consequence")
      consequence.append(node("span", "If approved: ", "consequence-label"), approval.expectedConsequence)
      card.append(consequence)
    }
    if (approval.status === "pending") {
      card.append(
        node(
          "p",
          "Approvals are decided in the DAX CLI or TUI. This browser workspace can show the review but cannot approve it.",
          "hint",
        ),
      )
      // This card's commands name this card's approval, never another pending one.
      const brief = decisionBrief(run, approval)
      if (brief) card.append(...briefCommands(brief, `approval:${brief.approvalId}`))
    }
    section.append(card)
  }
}

function showView(view) {
  currentView = view
  for (const tab of tabs) {
    const active = tab.dataset.view === view
    tab.setAttribute("aria-selected", String(active))
    tab.tabIndex = active ? 0 : -1
    byId(tab.dataset.view).hidden = !active
  }
  if (view === "inspector" && selectedRun) loadInspector(selectedRun)
}

function selectReviewView(view) {
  if (!reviewViews.includes(view)) return
  chosenView = view
  if (selectedRun?.runId) selectedViews.set(selectedRun.runId, view)
  route.view = view
  showView(view)
  const url = new URL(location.href)
  if (url.searchParams.get("view") !== view) {
    url.searchParams.set("view", view)
    history.replaceState(null, "", url.pathname + url.search)
  }
}

/* ---------- Inspector ---------- */

let inspectorKey
let inspectorRequest

/** Loads the canonical inspector read-out when its tab is open; reloads only when the run moved on. */
async function loadInspector(run) {
  const key = `${run.runId}:${run.status}:${run.activity?.length ?? 0}:${run.approvals?.map((a) => a.status).join()}`
  if (key === inspectorKey) return
  inspectorKey = key
  inspectorRequest?.abort()
  const request = new AbortController()
  inspectorRequest = request
  const section = byId("inspector")
  if (!section.childElementCount) section.append(skeleton("Loading the inspector…", 4, "cards"))
  try {
    const data = await read(`/review/runs/${encodeURIComponent(run.runId)}/inspector`, request.signal)
    if (request.signal.aborted || selectedRun?.runId !== run.runId) return
    preservingPlace(() => renderInspector(data))
  } catch (error) {
    if (error?.name === "AbortError") return
    inspectorKey = undefined
    section.replaceChildren(node("p", error.message, "empty-state"))
  }
}

function inspectorGroup(title) {
  const group = node("section", undefined, "gov-inspector-group")
  const heading = node("h3", title)
  heading.id = `inspector-${title.toLowerCase().replaceAll(" ", "-")}`
  group.setAttribute("aria-labelledby", heading.id)
  group.append(heading)
  return group
}

function boundedText(records, empty = "None") {
  const values = records?.values ?? []
  const extra = records?.omittedCount ? `, and ${records.omittedCount} more` : ""
  return values.length ? values.join(", ") + extra : records?.unfiltered ? "Not filtered" : empty
}

function renderInspector(data) {
  const section = byId("inspector")
  section.replaceChildren()
  if (data.kind !== "inspector") {
    section.append(
      node(
        "p",
        `DAX could not read a canonical inspector for this run (${String(data.reason ?? data.kind).replaceAll("_", " ")}). No fallback state is shown.`,
        "empty-state",
      ),
    )
    return
  }
  if (data.uncertainty.length) {
    const group = inspectorGroup("Uncertainty")
    const list = node("ul", undefined, "gov-warnings")
    for (const entry of data.uncertainty) {
      const item = node("li")
      item.append(icon("info"), node("span", entry))
      list.append(item)
    }
    group.append(list)
    section.append(group)
  }

  const intent = inspectorGroup("Intent and limits")
  intent.append(node("p", data.intent.text, "gov-inspector-intent"))
  const limits = node("dl", undefined, "gov-inspector-facts")
  const fact = (label, value) => limits.append(node("dt", label), node("dd", value))
  fact("Workflow", data.intent.workflow)
  fact("Approval policy", data.intent.approvalPolicy)
  fact("Verification", data.intent.verificationRequired ? "Required" : "Not required")
  fact("Allowed tools", boundedText(data.intent.allowedTools, "Any"))
  fact("Blocked tools", boundedText(data.intent.blockedTools))
  fact("Network allowlist", boundedText(data.intent.networkAllowlist, "No hosts allowed"))
  fact("Expected outputs", boundedText(data.intent.expectedOutputs, "None declared"))
  fact("Forbidden actions", boundedText(data.intent.forbiddenActions))
  intent.append(limits)
  section.append(intent)

  const evidence = inspectorGroup("Evidence chain")
  const chain = node("ol", undefined, "gov-evidence")
  for (const step of data.evidence) {
    const item = node("li", undefined, "gov-evidence-step")
    item.dataset.ok = String(step.ok)
    const mark = node("span", undefined, "gov-evidence-mark")
    mark.setAttribute("aria-hidden", "true")
    if (step.ok) mark.append(icon("check"))
    else mark.append(icon("info"))
    item.append(mark, node("span", step.label, "gov-evidence-label"), node("span", step.value, "gov-evidence-value"))
    if (!step.ok) item.append(node("span", ", needs attention", "visually-hidden"))
    chain.append(item)
  }
  evidence.append(chain)
  if (data.invocations.length) {
    const tools = node("ul", undefined, "gov-invocations")
    tools.setAttribute("aria-label", "Tool calls")
    for (const call of data.invocations) {
      const item = node("li")
      item.append(node("strong", call.tool), node("span", ` ${call.status}`))
      if (call.input) item.append(node("code", call.input))
      tools.append(item)
    }
    if (data.invocationsOmittedCount)
      tools.append(node("li", `${data.invocationsOmittedCount} more tool calls not shown`))
    evidence.append(tools)
  }
  section.append(evidence)

  const approvals = inspectorGroup("Approval history")
  if (!data.approvals.length) approvals.append(node("p", "No approvals were recorded.", "empty-state"))
  else {
    const list = node("ol", undefined, "gov-approval-history")
    for (const approval of data.approvals) {
      const item = node("li")
      const head = node("div", undefined, "gov-approval-head")
      head.append(node("strong", approval.title || approval.type), badge(approval.status))
      item.append(head)
      const meta = [approval.type, approval.risk && `${approval.risk} risk`].filter(Boolean).join(", ")
      item.append(node("p", meta, "hint"))
      const requested = node("p", "Requested ", "hint")
      requested.append(when(approval.requestedAt))
      item.append(requested)
      if (approval.decidedAt || approval.decidedBy) {
        const decided = node("p", `Decided${approval.decidedBy ? ` by ${approval.decidedBy}` : ""} `, "hint")
        if (approval.decidedAt) decided.append(when(approval.decidedAt))
        item.append(decided)
      }
      if (approval.command) item.append(node("code", approval.command))
      if (approval.comment) item.append(node("p", approval.comment))
      list.append(item)
    }
    approvals.append(list)
  }
  section.append(approvals)

  const timeline = inspectorGroup("Timeline")
  const events = node("ol", undefined, "gov-timeline")
  for (const entry of data.timeline) {
    const item = node("li")
    const time = node("time", formatClock(entry.occurredAt))
    time.dateTime = entry.occurredAt
    time.title = formatWhen(entry.occurredAt).title
    item.append(node("span", String(entry.sequence), "gov-timeline-seq"), node("span", entry.event), time)
    if (entry.disposition) item.append(node("span", entry.disposition, "hint"))
    events.append(item)
  }
  if (data.timelineOmittedCount) events.append(node("li", `${data.timelineOmittedCount} earlier events not shown`))
  timeline.append(events)
  timeline.append(
    node("p", `Validated canonical event log, sequence ${data.authority.sequence}. Read only.`, "gov-note"),
  )
  section.append(timeline)
}

/* ---------- Task pane ---------- */

/** The five run phases and the run state in plain words, inside the run state card. */
function renderPhaseRail(run) {
  const { state, phases, current } = runPhases(run)
  const wrap = node("div", undefined, "gov-phases")
  const caption = node("p", undefined, "gov-run-state")
  caption.append(node("span", "Run state: ", "gov-run-state-label"), node("strong", state))
  const list = node("ol", undefined, "gov-phase-list")
  list.setAttribute("aria-label", "Run phases")
  const words = {
    done: "done",
    current: "in progress",
    failed: "stopped here",
    upcoming: "not started",
    skipped: "not reached",
  }
  for (const phase of phases) {
    const item = node("li", undefined, "gov-phase")
    item.dataset.state = phase.state
    if (phase.name === current) item.setAttribute("aria-current", "step")
    const mark = node("span", undefined, "gov-phase-mark")
    mark.setAttribute("aria-hidden", "true")
    item.append(
      mark,
      node("span", phase.label, "gov-phase-name"),
      node("span", `, ${words[phase.state]}`, "visually-hidden"),
    )
    list.append(item)
  }
  wrap.append(caption, list)
  byId("run-state").append(wrap)
}

/** Labelled CLI commands for a decision. The browser only copies them. */
function briefCommands(brief, key) {
  const blocks = []
  const add = (label, command) => {
    if (!command) return
    const group = node("div", undefined, "gov-command")
    group.append(node("p", label, "gov-command-label"), commandBlock(command, `${key}:${label}`))
    blocks.push(group)
  }
  add("Approve in the CLI", brief.approve)
  add("Deny in the CLI", brief.deny)
  add(brief.approve ? "Review in the CLI" : "Review and decide in the CLI or TUI", brief.review)
  return blocks
}

/** A link-styled button that opens one of the review tabs already on the page. */
function reviewLink(text, view, label, focusKey = `brief:${view}`) {
  const link = node("button", text, "gov-link")
  link.type = "button"
  link.dataset.focusKey = focusKey
  if (label) link.setAttribute("aria-label", label)
  link.addEventListener("click", () => openReview(view))
  return link
}

/** Shown after the CLI or TUI decided while this page was open. */
function renderDecisionNotice(section, decided) {
  section.dataset.level = "decided"
  section.dataset.status = decided.status
  const head = node("div", undefined, "gov-brief-head")
  const title = node("h3", "Decision recorded", "gov-brief-title")
  title.id = "gov-brief-title"
  head.append(title)
  if (decided.decidedAt) head.append(when(decided.decidedAt))
  section.append(head, node("p", decided.text, "gov-decided"))
  const next = nextPendingRun()
  if (next && next.runId !== selectedRun?.runId) {
    const button = node("button", undefined, "button primary")
    button.type = "button"
    button.dataset.focusKey = "brief:next-review"
    button.append(node("span", "Open the next review"))
    button.setAttribute("aria-label", `Open the next review: ${next.title || next.runId}`)
    button.addEventListener("click", () => navigate(new URLSearchParams({ run: next.runId }).toString()))
    const actions = node("div", undefined, "gov-actions")
    actions.append(button)
    section.append(actions)
  } else section.append(node("p", "No other runs are waiting for review.", "gov-note"))
}

/**
 * The decision brief, scaled to risk. Warnings come first and cannot be
 * dismissed; there is no pop-up. The browser never approves or denies.
 */
function renderDecisionBrief(run) {
  let section = byId("gov-brief")
  if (!section) {
    section = node("section", undefined, "gov-brief")
    section.id = "gov-brief"
    section.setAttribute("aria-labelledby", "gov-brief-title")
    byId("run-state").after(section)
  }
  // One brief per pending approval, each with its own risk and its own IDs.
  const briefs = pendingApprovals(run)
    .map((approval) => decisionBrief(run, approval))
    .filter(Boolean)
  const decided = briefs.length ? undefined : decisionNotices.get(run.runId)
  section.hidden = !briefs.length && !decided
  section.replaceChildren()
  delete section.dataset.status
  if (decided) {
    renderDecisionNotice(section, decided)
    return
  }
  if (!briefs.length) return
  const order = ["low", "medium", "warn", "blocked"]
  section.dataset.level = briefs.reduce(
    (top, brief) => (order.indexOf(brief.level) > order.indexOf(top) ? brief.level : top),
    "low",
  )
  const head = node("div", undefined, "gov-brief-head")
  const title = node("h3", briefs.length > 1 ? `Your decisions (${briefs.length})` : "Your decision", "gov-brief-title")
  title.id = "gov-brief-title"
  head.append(title)
  if (briefs.length === 1) head.append(briefRiskGroup(briefs[0]))
  section.append(head)
  for (const brief of briefs) {
    const block = briefs.length > 1 ? node("section", undefined, "gov-brief-item") : section
    if (briefs.length > 1) {
      block.dataset.level = brief.level
      const itemHead = node("div", undefined, "gov-brief-head")
      const name = node("h4", brief.title || "Patch approval", "gov-brief-item-title")
      name.id = `gov-brief-${brief.approvalId}`
      block.setAttribute("aria-labelledby", name.id)
      itemHead.append(name, briefRiskGroup(brief), node("code", brief.approvalId, "gov-brief-id"))
      block.append(itemHead)
      section.append(block)
    }
    renderBriefBody(block, brief)
  }
  section.append(
    node("p", "The browser cannot approve or deny edits. Open Approval or run a command in your terminal.", "gov-note"),
  )
}

function riskPill(risk, prefix) {
  const known = risk && risk !== "unknown"
  const text = prefix
    ? known
      ? `${prefix}: ${risk[0].toUpperCase()}${risk.slice(1)}`
      : `${prefix}: Unspecified`
    : known
      ? `${risk[0].toUpperCase()}${risk.slice(1)} risk`
      : "Risk unspecified"
  const pill = node("span", text, "gov-risk")
  pill.dataset.risk = known ? risk : "unknown"
  return pill
}

function briefRiskGroup(brief) {
  const group = node("span", undefined, "gov-risk-group")
  group.append(riskPill(brief.approvalRisk, "Approval risk"))
  if (brief.safeguardRisk && brief.safeguardRisk !== "unknown") {
    group.append(riskPill(brief.safeguardRisk, "Run safeguard risk"))
  }
  return group
}

function renderBriefBody(block, brief) {
  const key = `brief:${brief.approvalId}`
  if (brief.warnings.length) {
    const list = node("ul", undefined, "gov-warnings")
    list.setAttribute("aria-label", "Warnings")
    for (const warning of brief.warnings) {
      const item = node("li")
      item.append(icon("info"), node("span", warning))
      list.append(item)
    }
    block.append(list)
  }
  block.append(node("p", brief.headline, "gov-headline"))
  if (brief.level !== "low") {
    const facts = node("dl", undefined, "gov-facts")
    const fact = (label, value) => {
      const wrap = node("div")
      const dd = node("dd")
      dd.append(value)
      wrap.append(node("dt", label), dd)
      facts.append(wrap)
    }
    fact(
      "What changed",
      reviewLink(
        plural(brief.changes, "file"),
        "changes",
        `${plural(brief.changes, "file")} changed. Open the changes`,
        `${key}:changes`,
      ),
    )
    fact("Checks", reviewLink(brief.checks, "checks", `${brief.checks}. Open the checks`, `${key}:checks`))
    if (brief.consequence) fact("If approved", brief.consequence)
    block.append(facts)
  }
  const actions = node("div", undefined, "gov-actions")
  if (brief.nudge) {
    const openChanges = node("button", undefined, "button primary")
    openChanges.type = "button"
    openChanges.dataset.focusKey = `${key}:open-changes`
    openChanges.append(node("span", "Open changes"))
    openChanges.addEventListener("click", () => openReview("changes"))
    actions.append(openChanges)
  }
  const openApproval = node("button", undefined, brief.nudge ? "button" : "button primary")
  openApproval.type = "button"
  openApproval.dataset.focusKey = `${key}:open-approval`
  openApproval.append(node("span", "Open Approval tab"))
  openApproval.addEventListener("click", () => openReview("approval"))
  actions.append(openApproval)
  block.append(actions)

  const commands = briefCommands(brief, key)
  if (commands.length) {
    const disclosure = node("details", undefined, "gov-cli-disclosure")
    disclosure.open = Boolean(openCliDetails.get(brief.approvalId))
    disclosure.addEventListener("toggle", () => {
      if (disclosure.open) openCliDetails.set(brief.approvalId, true)
      else openCliDetails.delete(brief.approvalId)
    })
    disclosure.append(node("summary", "Terminal approval commands"), ...commands)
    block.append(disclosure)
  }
}

function renderRunState(run, approvalSummary = summarizeApprovals(run)) {
  const card = byId("run-state")
  const summary = runSummary(run, approvalSummary)
  card.replaceChildren()
  card.dataset.tone = summary.tone
  const mark = node("span", undefined, "state-mark")
  mark.setAttribute("aria-hidden", "true")
  const text = node("div", undefined, "state-text")
  text.append(node("h3", summary.title))
  const detail = run.currentStep ?? summary.detail
  if (detail) text.append(node("p", detail, "state-detail"))
  if (summary.code) text.append(node("p", summary.code, "state-code"))
  card.append(mark, text)
  const actions = node("div", undefined, "state-actions")
  const brief = decisionBrief(run)
  if (summary.review && !brief) {
    const open = node("button", undefined, "button" + (summary.tone === "attention" ? " primary" : ""))
    open.type = "button"
    open.dataset.focusKey = "state:open"
    const failedChecks = checkSummary(run.verification).failed > 0
    const view = summary.approvalCommand ? "approval" : failedChecks || !run.patch ? "checks" : "changes"
    open.textContent = {
      approval: "Review approval",
      checks: failedChecks ? "View failed checks" : "View checks",
      changes: "View changes",
    }[view]
    open.addEventListener("click", () => openReview(view))
    actions.append(open)
  }
  if (summary.approvalCommand && !brief) {
    const copy = node("button", undefined, "button")
    copy.type = "button"
    copy.dataset.focusKey = "state:copy"
    copy.title = summary.approvalCommand
    copy.append(icon("terminal"), node("span", "Copy CLI command"))
    copy.addEventListener("click", () => copyText(summary.approvalCommand, copy))
    actions.append(copy)
  }
  if (run.error?.code === "run_interrupted") {
    text.append(node("p", "Check for stranded runs from the DAX CLI.", "state-detail"))
    const recovery = node("button", undefined, "button")
    recovery.type = "button"
    recovery.dataset.focusKey = "state:recover"
    recovery.append(icon("terminal"), node("span", "Copy dax recover"))
    recovery.addEventListener("click", () => copyText("dax recover", recovery))
    actions.append(recovery)
  }
  if (actions.childElementCount) card.append(actions)
}

function renderActivity(run, approvalSummary = summarizeApprovals(run)) {
  const list = byId("milestones")
  list.replaceChildren()
  for (const step of milestones(run, undefined, approvalSummary)) {
    const item = node("li", undefined, "milestone")
    item.dataset.state = step.state
    const mark = node("span", undefined, "milestone-mark")
    mark.setAttribute("aria-hidden", "true")
    if (step.state === "done") mark.append(icon("check"))
    if (step.state === "failed") mark.append(icon("x"))
    const text = node("span", undefined, "milestone-text")
    text.append(node("span", step.label, "milestone-label"))
    // Sub-second steps read as noise; show a duration only from one second up.
    const duration = step.duration >= 1000 ? formatDuration(step.duration) : ""
    const detail = [step.detail, duration && (step.state === "current" ? `${duration} so far` : duration)]
      .filter(Boolean)
      .join(" · ")
    if (detail) text.append(node("span", detail, "milestone-detail"))
    const state = { done: "done", current: "in progress", failed: "failed", upcoming: "not started" }[step.state]
    text.append(node("span", `, ${state}`, "visually-hidden"))
    item.append(mark, text)
    if (step.at) item.append(when(step.at))
    list.append(item)
  }

  renderWorked(run)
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

let workedOpen
let workedRunId

/** "Worked for 3 min" summary over the steps, open while the run is active. */
function renderWorked(run) {
  const details = byId("worked")
  const active = activeStatuses.has(run.status)
  const times = run.activity.map(({ occurredAt }) => Date.parse(occurredAt)).filter(Number.isFinite)
  const start = times.length ? Math.min(...times) : Date.parse(run.createdAt)
  const end = active ? Date.now() : times.length ? Math.max(...times) : start
  const span = Number.isFinite(start) && end >= start ? end - start : 0
  const length = span >= 1000 ? formatDuration(span) : ""
  const label = active
    ? `Working${length ? ` for ${length}` : ""}`
    : run.status === "failed"
      ? `Stopped${length ? ` after ${length}` : ""}`
      : `Worked${length ? ` for ${length}` : ""}`
  byId("worked-label").textContent = label
  details.dataset.active = String(active)
  if (workedRunId !== run.runId) {
    workedRunId = run.runId
    workedOpen = undefined
  }
  details.open = workedOpen ?? active
}

/** A compact summary of the saved patch in the thread; it opens the diff. */
function renderDiffCard(run) {
  const card = byId("diff-card")
  const { files } = splitPatch(run.patch)
  card.hidden = files.length === 0
  if (card.hidden) return
  const totals = diffTotals(files)
  card.replaceChildren()
  const head = node("span", undefined, "diff-card-head")
  head.append(node("strong", `${plural(totals.files, "file")} changed`))
  const stat = node("span", undefined, "diff-stat")
  stat.append(node("span", `+${totals.added}`, "add"), node("span", `−${totals.removed}`, "del"))
  head.append(stat)
  const names = node("span", undefined, "diff-card-files")
  for (const file of files.slice(0, 3)) names.append(node("span", visiblePath(file.path)))
  if (files.length > 3) names.append(node("span", `+${files.length - 3} more`))
  card.append(head, names, node("span", "View changes", "diff-card-action"))
  card.setAttribute(
    "aria-label",
    `${plural(totals.files, "file")} changed, ${totals.added} lines added, ${totals.removed} removed. View changes`,
  )
}

function openReview(view = "changes") {
  selectReviewView(view)
  if (wideScreen.matches) setReviewPanel({ hidden: false })
  else focusPane("review")
  tabs.find((tab) => tab.dataset.view === view)?.focus()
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
  byId("project-page").hidden = mode !== "project"
  byId("chat-head").hidden = mode !== "chat"
  byId("chat-thread").hidden = mode !== "chat"
  byId("chat-dock").hidden = mode !== "chat"
  byId("task-dock").hidden = mode !== "new"
  byId("workspace-composer").hidden = mode !== "chat" && mode !== "new"
  for (const link of document.querySelectorAll(".composer-modes a")) {
    if (mode === (link.dataset.composerRoute ? "new" : "chat")) link.setAttribute("aria-current", "page")
    else link.removeAttribute("aria-current")
  }
  if (mode !== "new") closeScope({ focusTrigger: false })
  if (mode !== "chat") {
    chat.close()
    chat.markCurrent()
  }
  setTemplateMenu(false)
  syncRailCurrent()
}

function renderSafeguards(safeguards) {
  renderSafeguardStrip(safeguards)
  const panel = byId("run-safeguards")
  const list = byId("safeguard-values")
  list.replaceChildren()
  const add = (label, value) => list.append(node("dt", label), node("dd", value))
  const addList = (label, records) => {
    if (!records?.values.length) return
    const extra = records.omittedCount ? ` · ${records.omittedCount} more` : ""
    add(label, records.values.join(", ") + extra)
  }
  if (safeguards) {
    addList("Allowed paths", safeguards.allowedPaths)
    addList("Excluded paths", safeguards.forbiddenPaths)
    addList("Required checks", safeguards.checks)
    addList("Recorded allowed hosts", safeguards.network?.hosts)
  }
  // Risk, time limit, sandbox, network and trust stay visible in the strip above.
  panel.querySelector("summary").textContent = "Scope and checks"
  panel.hidden = list.childElementCount === 0
}

/** Safeguards that are always visible on a run. Warnings cannot be hidden. */
function renderSafeguardStrip(safeguards) {
  let strip = byId("gov-safeguards")
  if (!strip) {
    strip = node("section", undefined, "gov-safeguards")
    strip.id = "gov-safeguards"
    strip.setAttribute("aria-labelledby", "gov-safeguards-title")
    byId("run-safeguards").before(strip)
  }
  strip.hidden = !safeguards
  strip.replaceChildren()
  if (!safeguards) return
  const items = prioritizedSafeguardItems(safeguards, project?.trust)
  const warnings = items.filter((item) => item.tone === "warn").length
  const title = node("h3", "Safeguards", "gov-safeguards-title")
  title.id = "gov-safeguards-title"
  if (warnings) {
    const count = node("span", `${warnings} to check`, "gov-safeguards-count")
    title.append(" ", count)
  }
  const list = node("dl", undefined, "gov-safeguard-list")
  for (const item of items) {
    const wrap = node("div", undefined, "gov-safeguard")
    if (item.tone) wrap.dataset.tone = item.tone
    const value = node("dd")
    if (item.tone === "warn") {
      value.append(icon("info"), node("span", "Warning: ", "visually-hidden"))
    }
    value.append(node("span", item.value))
    wrap.append(node("dt", item.label), value)
    if (item.names?.length) wrap.append(node("dd", item.names.join(", "), "gov-safeguard-names"))
    if (item.hint) wrap.append(node("dd", item.hint, "gov-safeguard-hint"))
    if (item.command) {
      const command = node("dd", undefined, "gov-safeguard-command")
      command.append(commandBlock(item.command, "safeguard"))
      wrap.append(command)
    }
    list.append(wrap)
  }
  strip.append(title, list)
}

function renderRun(run) {
  const runChanged = selectedRun?.runId !== run.runId
  const previousStatus = runChanged ? undefined : selectedRun?.status
  const decided = runChanged ? undefined : decisionNotice(selectedRun, run)
  if (decided) {
    decisionNotices.set(run.runId, decided)
    toast(decided.text)
    announce(decided.text)
  }
  selectedRun = run
  if (runChanged) {
    // Each run opens on its most useful review tab, not the last one used.
    chosenView = undefined
    // A run the current filter hides would leave the history with no selection.
    if (runFilter !== "all" && !matchesStatusFilter(run)) setRunFilter("all")
  } else if (!decided && previousStatus && previousStatus !== run.status) {
    const message = {
      waiting_approval: "Ready for your review",
      failed: "Run failed",
      completed: "Run completed",
      cancelled: "Run cancelled",
    }[run.status]
    if (message) {
      toast(message)
      announce(message)
    } else {
      announce(`Run status: ${statusLabel(run.status)}`)
    }
  }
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
    byId("run-safeguards").open = false
  }
  setTitle(`${run.intent?.slice(0, 60) || "Worker run"} · DAX`)
  syncProjectContext(run)
  byId("status").replaceWith(Object.assign(badge(run.status), { id: "status" }))
  const copyRunId = byId("copy-run-id")
  copyRunId.dataset.runId = run.runId
  copyRunId.title = `Copy run ID (${run.runId})`
  const created = byId("created")
  const createdAt = formatWhen(run.createdAt)
  created.textContent = createdAt.text ? `Started ${createdAt.text}` : ""
  created.title = createdAt.title
  created.dateTime = run.createdAt
  const approvalSummary = summarizeApprovals(run)
  renderRunState(run, approvalSummary)
  renderPhaseRail(run)
  renderDecisionBrief(run)
  renderSafeguards(run.safeguards)
  renderActivity(run, approvalSummary)

  const checks = checkSummary(run.verification)
  byId("change-count").textContent = String(run.changeCount)
  const checkCount = byId("check-count")
  checkCount.textContent = checks.total ? (checks.failed ? `${checks.failed} failed` : String(checks.total)) : "0"
  checkCount.dataset.tone = checks.failed
    ? "bad"
    : checks.total && checks.passed < checks.total
      ? "warn"
      : checks.total
        ? "good"
        : ""
  const pendingApproval = approvalSummary.pendingCount > 0 || (run.status === "waiting_approval" && approvalSummary.rejectedCount === 0 && approvalSummary.unknownCount === 0)
  byId("approval-dot").hidden = !pendingApproval
  byId("review-pane-dot").hidden = !pendingApproval
  const reviewStatus =
    approvalSummary.status === "approved" && run.status === "waiting_approval"
      ? "pending"
      : approvalSummary.status ?? (run.status === "waiting_approval" || !run.patch ? run.status : undefined)
  const reviewStatusText =
    approvalSummary.status === "approved" && run.status === "waiting_approval"
      ? "Waiting for approval"
      : approvalSummary.status
        ? approvalSummary.label
        : reviewStatus
          ? statusLabel(reviewStatus)
          : ""
  const statusBadge = reviewStatus ? badge(reviewStatus, reviewStatusText) : node("span", "", "pill")
  statusBadge.id = "review-status"
  statusBadge.hidden = !reviewStatus
  byId("review-status").replaceWith(statusBadge)

  renderPatch(run)
  renderDiffCard(run)
  renderChecks(run.verification)
  renderApprovals(run)
  reviewedRunId = run.runId
  const nextView = resolveRunReviewView({
    runChanged,
    routeView: route.view,
    savedView: selectedViews.get(run.runId),
    chosenView,
    currentView,
    pendingApproval,
    checksFailed: Boolean(checks.failed),
  })
  showView(nextView)
  setReviewVisible(true)
  globalThis.requestAnimationFrame(syncTitleToggle)
}

function showNotice(message) {
  selectedRun = undefined
  lastRunSnapshot = undefined
  setReviewVisible(false)
  setTitle("Notice · DAX")
  syncProjectContext()
  setMode("notice")
  byId("notice").textContent = message
  focusRouteTarget(byId("notice"))
}

function showSection(section) {
  selectedRun = undefined
  lastRunSnapshot = undefined
  setReviewVisible(false)
  setMode("project")
  const info = sections[section]
  setTitle(info.title + " · DAX")
  syncProjectContext()
  byId("project-title").textContent = info.title
  byId("section-summary").textContent = info.summary
  byId("section-status").hidden = !info.endpoint
  byId("section-status").textContent = info.endpoint ? "Loading…" : ""
  byId("project-body").replaceChildren(...(info.endpoint ? [skeleton(undefined, 3, "cards")] : []))
  byId("launch-workspace-link").hidden = section !== "project" || !new URLSearchParams(location.search).has("project")
  if (!info.endpoint) {
    renderGovernance()
    focusRouteTarget(byId("project-title"))
  }
}

const shortcuts = [
  [isMac ? "⌘ K" : "Ctrl K", "Open the command palette"],
  [isMac ? "⌘ Shift Enter" : "Ctrl Shift Enter", "Create a new conversation"],
  ["Enter", "Send a message or start the composed task"],
  ["Shift Enter", "New line in the composer"],
  ["Esc", "Close a menu, editor, or the history panel"],
  [isMac ? "⌥ 1 2 3 4" : "Alt 1 2 3 4", "Switch review tabs: Changes, Checks, Approval, Inspector"],
  ["?", "Show keyboard shortcuts"],
  ["← →", "Resize the focused pane divider (Shift for bigger steps)"],
  ["Home End", "Smallest or largest width (divider focused)"],
  ["Double-click", "Reset a pane divider to its usual width"],
]

function projectCard(title, iconName) {
  const card = node("section", undefined, "project-card")
  const heading = node("h3")
  heading.append(icon(iconName), title)
  card.append(heading)
  return card
}

function renderProjects({ current, projects }) {
  const body = byId("project-body")
  const cards = projects
    .sort((a, b) => Number(b.id === current) - Number(a.id === current) || b.updated - a.updated)
    .map((item) => {
      const name = item.name || projectDisplayName(item.repository, "Local workspace")
      const card = projectCard(name, "folder")
      const active = item.id === current
      card.append(
        badge(active ? "passed" : "skipped", active ? "Current workspace" : "Previously opened"),
        node("p", item.repository, "project-path"),
        node("p", item.git ? "Git repository" : "Local directory", "hint"),
      )
      if (active || item.git) {
        const action = node("a", active ? "Open workspace" : "Switch project", "button")
        action.href = active ? reviewProjectUrl("/review") : reviewProjectUrl("/review?section=project", item.id)
        action.setAttribute("aria-label", (active ? "Open " : "Switch to ") + name)
        card.append(action)
      }
      return card
    })
  body.replaceChildren(...(cards.length ? cards : [node("p", "No workspaces opened with DAX yet.", "empty-state")]))
}

const connectionLabels = {
  connected: "Connected",
  disabled: "Disconnected",
  failed: "Connection failed",
  needs_auth: "Sign-in required",
  needs_client_registration: "Registration required",
  needs_trust: "Needs project trust",
  pending: "Not started",
}

// Set from the inventory response. Holds the config file and the version the
// editor's changes are based on, or why project servers cannot be managed.
let mcpManage = { available: false, reason: "Loading…" }

function shellQuote(part) {
  return /^[A-Za-z0-9_\-./:=@%+,]+$/.test(part) ? part : "'" + part.replaceAll("'", "'\\''") + "'"
}

function editorField(title, field, help) {
  const label = node("label", undefined, "extension-field")
  label.append(node("span", title, "extension-field-title"), field)
  if (help) label.append(node("span", help, "hint"))
  return label
}

function textInput(value = "", placeholder = "") {
  const input = node("input", undefined, "skill-search")
  input.value = value
  input.placeholder = placeholder
  input.autocomplete = "off"
  input.spellcheck = false
  return input
}

/**
 * Header or environment rows. Saved values are never sent to the browser; a
 * saved row with an empty field keeps its value, and typing replaces it.
 */
function secretRows(kind, saved = []) {
  const noun = kind === "header" ? "header" : "variable"
  const wrap = node("fieldset", undefined, "extension-secrets")
  wrap.append(node("legend", kind === "header" ? "Headers" : "Environment variables", "extension-field-title"))
  wrap.append(
    node(
      "p",
      "Project config lives in your repository, so values must reference your environment, for example " +
        (kind === "header" ? "Bearer {env:API_TOKEN}." : "{env:API_TOKEN}."),
      "hint",
    ),
  )
  const list = node("div", undefined, "extension-secret-list")
  const rows = []
  function addRow(entry) {
    const row = node("div", undefined, "extension-secret-row")
    const name = textInput(entry?.name ?? "", kind === "header" ? "Authorization" : "API_TOKEN")
    name.setAttribute("aria-label", (kind === "header" ? "Header" : "Variable") + " name")
    name.readOnly = Boolean(entry)
    const value = textInput(entry && !entry.masked ? (entry.value ?? "") : "", "{env:API_TOKEN}")
    value.setAttribute("aria-label", (entry?.name ?? "New " + noun) + " value")
    if (entry?.masked) value.placeholder = "Saved value hidden. Leave blank to keep it."
    const remove = node("button", "Remove", "text-button")
    remove.type = "button"
    remove.setAttribute("aria-label", "Remove " + noun + (entry ? " " + entry.name : ""))
    const record = { row, name, value, saved: entry }
    remove.addEventListener("click", () => {
      rows.splice(rows.indexOf(record), 1)
      row.remove()
    })
    row.append(name, value, remove)
    list.append(row)
    rows.push(record)
    return record
  }
  for (const entry of saved) addRow(entry)
  const add = node("button", kind === "header" ? "Add header" : "Add variable", "text-button")
  add.type = "button"
  add.addEventListener("click", () => addRow().name.focus())
  wrap.append(list, add)
  return {
    element: wrap,
    read() {
      return rows
        .filter(({ name, value, saved }) => saved || name.value.trim() || value.value.trim())
        .map(({ name, value, saved }) =>
          saved?.masked && !value.value
            ? { name: saved.name, keep: true }
            : { name: name.value.trim(), value: value.value },
        )
    },
  }
}

function connectionEditor(server, done) {
  const editing = Boolean(server)
  const form = node("form", undefined, "extension-editor")
  form.noValidate = true
  const name = textInput(server?.name ?? "", "docs")
  name.required = true
  name.readOnly = editing
  name.maxLength = 64
  form.append(editorField("Server name", name, editing ? undefined : "Letters, numbers, dashes or underscores."))

  const typeGroup = node("fieldset", undefined, "extension-type")
  typeGroup.append(node("legend", "Server type", "extension-field-title"))
  const types = {}
  for (const [value, title] of [
    ["remote", "Remote URL"],
    ["local", "Local command"],
  ]) {
    const option = node("label", undefined, "extension-type-option")
    const radio = node("input")
    radio.type = "radio"
    radio.name = "mcp-type-" + (server?.name ?? "new")
    radio.value = value
    radio.checked = (server?.type ?? "remote") === value
    radio.disabled = editing
    types[value] = radio
    option.append(radio, title)
    typeGroup.append(option)
  }
  form.append(typeGroup)

  const remote = node("div", undefined, "extension-editor")
  // Saved URLs and arguments can hold keys, so they are never sent back here.
  // Like the secret fields, a blank field keeps the saved value.
  const savedUrl = editing && server.type === "remote"
  const url = textInput("", "https://example.com/mcp")
  url.type = "url"
  if (savedUrl) url.placeholder = `Saved URL on ${server.host ?? "this server"} is hidden. Leave blank to keep it.`
  remote.append(
    editorField(
      "Server URL",
      url,
      savedUrl
        ? "Type a full URL to replace the saved one. HTTPS, or HTTP for localhost."
        : "HTTPS, or HTTP for localhost.",
    ),
  )
  const headers = secretRows("header", server?.headers)
  remote.append(headers.element)

  const local = node("div", undefined, "extension-editor")
  const command = textInput(server?.program ?? "", "npx")
  const args = node("textarea", undefined, "skill-search extension-args")
  args.rows = 3
  args.spellcheck = false
  args.placeholder = "-y\n@modelcontextprotocol/server-filesystem\n./docs"
  const savedArgs = editing && server.type === "local" ? (server.argumentCount ?? 0) : 0
  const plural = (count) => `${count} saved argument${count === 1 ? "" : "s"}`
  let clearArgs = false
  const clear = node("button", "Remove saved arguments", "text-button")
  clear.type = "button"
  clear.hidden = !savedArgs
  function syncArgs() {
    if (!savedArgs) return
    args.placeholder = clearArgs
      ? "Saved arguments will be removed. Type new ones, one per line, or leave blank."
      : `${plural(savedArgs)} hidden. Leave blank to keep them, or type new ones to replace them.`
    clear.textContent = clearArgs ? "Keep saved arguments" : "Remove saved arguments"
  }
  clear.addEventListener("click", () => {
    clearArgs = !clearArgs
    syncArgs()
  })
  syncArgs()
  const environment = secretRows("variable", server?.environment)
  local.append(
    node(
      "p",
      "Local servers run a program on this computer. You will confirm the exact command before it is saved, and DAX starts it only after the project is trusted.",
      "hint",
    ),
    editorField("Command", command),
    editorField("Arguments", args, "One argument per line."),
    clear,
    environment.element,
  )
  form.append(remote, local)

  const enabled = node("input")
  enabled.type = "checkbox"
  enabled.checked = server ? server.enabled !== false : true
  const enabledLabel = node("label", undefined, "extension-check")
  enabledLabel.append(enabled, "Start this server with DAX")
  form.append(enabledLabel)

  const actions = node("div", undefined, "extension-actions")
  const save = node("button", editing ? "Save changes" : "Add server", "button primary")
  save.type = "submit"
  const cancel = node("button", "Cancel", "button")
  cancel.type = "button"
  actions.append(save, cancel)
  const feedback = node("div", undefined, "extension-feedback")
  feedback.setAttribute("role", "status")
  feedback.hidden = true

  const confirm = node("div", undefined, "extension-confirm")
  confirm.hidden = true
  confirm.setAttribute("role", "group")
  confirm.setAttribute("aria-label", "Confirm the command")

  function syncType() {
    remote.hidden = !types.remote.checked
    local.hidden = !types.local.checked
  }
  for (const radio of Object.values(types)) radio.addEventListener("change", syncType)
  syncType()

  function busy(on) {
    for (const element of form.querySelectorAll("button, input, textarea")) {
      if (on) {
        element.dataset.wasDisabled = String(element.disabled)
        element.disabled = true
      } else element.disabled = element.dataset.wasDisabled === "true"
    }
  }

  function show(message, reload) {
    feedback.hidden = false
    feedback.replaceChildren(node("p", message, "hint"))
    if (reload) {
      const again = node("button", "Reload", "button")
      again.type = "button"
      again.addEventListener("click", () => load())
      feedback.append(again)
    }
  }

  function payload(confirmation) {
    const typedArgs = args.value
      .split("\n")
      .map((line) => line.replace(/\r$/, ""))
      .filter((line) => line.length)
    const server = types.remote.checked
      ? {
          type: "remote",
          ...(savedUrl && !url.value.trim() ? { keepUrl: true } : { url: url.value.trim() }),
          headers: headers.read(),
          enabled: enabled.checked,
        }
      : {
          type: "local",
          command: command.value.trim(),
          ...(savedArgs && !clearArgs && !typedArgs.length ? { keepArgs: true } : { args: typedArgs }),
          environment: environment.read(),
          enabled: enabled.checked,
          ...(confirmation ? { confirmation } : {}),
        }
    return { action: editing ? "edit" : "add", name: name.value.trim(), version: mcpManage.version, server }
  }

  async function send(body, success) {
    busy(true)
    show("Saving…")
    try {
      const result = await read("/review/extensions/definition", undefined, body)
      if (result.status === "confirm") {
        busy(false)
        feedback.hidden = true
        askToConfirm(result)
        return
      }
      announce(success)
      await load()
    } catch (error) {
      busy(false)
      show(error.message, error.code === "stale")
    }
  }

  function askToConfirm(result) {
    form.inert = true
    confirm.hidden = false
    const allow = node("button", "Save and allow this command", "button primary")
    allow.type = "button"
    const back = node("button", "Back to editing", "button")
    back.type = "button"
    const list = node("ul", undefined, "inventory-list")
    for (const variable of result.environment) list.append(node("li", variable))
    confirm.replaceChildren(
      node("p", "DAX will run this command on this computer once the project is trusted:", "extension-field-title"),
      node("pre", result.command.map(shellQuote).join(" "), "skill-content extension-command"),
      ...(result.keptArguments
        ? [node("p", `Followed by its ${plural(result.keptArguments)}, unchanged and not shown.`, "hint")]
        : []),
      ...(result.environment.length ? [node("p", "With these environment variables:", "hint"), list] : []),
      node("div", undefined, "extension-actions"),
    )
    confirm.lastElementChild.append(allow, back)
    back.addEventListener("click", () => {
      confirm.hidden = true
      form.inert = false
      save.focus()
    })
    allow.addEventListener("click", async () => {
      confirm.hidden = true
      form.inert = false
      await send(payload(result.confirmation), (editing ? "Saved " : "Added ") + name.value.trim())
    })
    allow.focus()
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault()
    if (!name.value.trim()) return show("Enter a server name.")
    if (types.remote.checked && !savedUrl && !url.value.trim()) return show("Enter the server URL.")
    if (types.local.checked && !command.value.trim()) return show("Enter the command to run.")
    send(payload(), (editing ? "Saved " : "Added ") + name.value.trim())
  })
  cancel.addEventListener("click", () => done?.())

  if (editing) {
    const remove = node("button", "Remove server", "button extension-danger")
    remove.type = "button"
    let armed = false
    remove.addEventListener("click", () => {
      if (!armed) {
        armed = true
        remove.textContent = "Confirm removal"
        show(
          `Removing ${server.name} deletes it from ${mcpManage.file ?? "the project config"} and clears its stored sign-in.`,
        )
        return
      }
      send({ action: "remove", name: server.name, version: mcpManage.version }, "Removed " + server.name)
    })
    form.addEventListener("input", () => {
      if (!armed) return
      armed = false
      remove.textContent = "Remove server"
      feedback.hidden = true
    })
    actions.append(remove)
  }
  form.append(actions, feedback)
  const wrap = node("div", undefined, "extension-editor-wrap")
  wrap.append(form, confirm)
  return wrap
}

function serverOrigin(server) {
  if (server.scope === "inherited")
    return server.note ?? "Inherited from your global config. Read-only here; change it in that file."
  if (!server.editable)
    return (server.note ? server.note + " " : "") + (server.definedIn ? "Defined in " + server.definedIn + "." : "")
  return (server.note ? server.note + " " : "") + "Saved in " + (server.definedIn ?? mcpManage.file) + "."
}

function renderConnection(server) {
  const row = node("article", undefined, "extension-item")
  const header = node("div", undefined, "extension-item-head")
  const label = node("div", undefined, "extension-identity")
  const state = node("span")
  const scope = node("span", server.scope === "project" ? "Project" : "Inherited", "extension-scope")
  scope.dataset.scope = server.scope
  label.append(node("h4", server.name), scope, state)
  const change = node("button", undefined, "button")
  change.type = "button"
  header.append(label, change)
  const target =
    server.type === "local" && server.program
      ? shellQuote(server.program) +
        (server.argumentCount
          ? ` · ${server.argumentCount} saved argument${server.argumentCount === 1 ? "" : "s"}`
          : "")
      : server.host && server.host + (server.urlPathHidden ? "/…" : "")
  const origin = node("p", serverOrigin(server), "hint")
  const message = node("p", undefined, "hint")
  message.setAttribute("role", "status")
  message.hidden = true
  const details = node("details", undefined, "extension-disclosure")
  const summary = node("summary", "Tools")
  const catalog = node("div", undefined, "extension-details")
  catalog.setAttribute("aria-live", "polite")
  details.append(summary, catalog)
  row.append(header)
  if (target) row.append(node("p", target, "project-path"))
  row.append(origin, message)
  if (server.status === "needs_trust") {
    change.hidden = true
    message.hidden = false
    message.textContent =
      "DAX holds local project servers until you trust this repository. Run dax trust in the repository to review and allow it."
  } else row.append(details)
  if (server.editable && mcpManage.available) {
    const edit = node("details", undefined, "extension-disclosure")
    const editSummary = node("summary", "Edit server")
    edit.append(editSummary)
    edit.addEventListener("toggle", () => {
      if (edit.open && edit.childElementCount === 1)
        edit.append(
          connectionEditor(server, () => {
            edit.open = false
            editSummary.focus()
          }),
        )
    })
    row.append(edit)
  }
  let status = server.status
  let catalogRequest

  function sync() {
    const connected = status === "connected"
    state.replaceChildren(
      badge(connected ? "passed" : status === "failed" ? "failed" : "skipped", connectionLabels[status] ?? status),
    )
    change.textContent = connected ? "Disconnect" : status === "disabled" ? "Connect" : "Retry connection"
    change.setAttribute("aria-label", change.textContent + " · " + server.name)
  }

  async function loadTools() {
    catalogRequest?.abort()
    catalogRequest = new AbortController()
    const { signal } = catalogRequest
    summary.textContent = "Tools"
    catalog.replaceChildren(skeleton("Loading tools…", 3))
    try {
      const result = await read("/review/extensions/tools?" + new URLSearchParams({ name: server.name }), signal)
      if (signal.aborted) return
      status = result.status
      sync()
      const tools = [...result.tools].sort((left, right) => left.name.localeCompare(right.name))
      summary.textContent = status === "connected" ? `Tools (${tools.length})` : "Tools"
      catalog.replaceChildren()
      if (!tools.length) {
        catalog.append(
          node(
            "p",
            status === "connected" ? "This connection exposes no tools." : "Connect to view available tools.",
            "hint",
          ),
        )
        return
      }
      const list = node("ul", undefined, "inventory-list")
      for (const tool of tools) {
        const entry = node("li")
        entry.append(node("strong", tool.name))
        if (tool.description) entry.append(node("span", tool.description, "hint"))
        list.append(entry)
      }
      catalog.append(list)
    } catch (error) {
      if (!signal.aborted) catalog.replaceChildren(node("p", error.message, "hint"))
    }
  }

  details.addEventListener("toggle", () => {
    if (details.open && !change.disabled) loadTools()
    else if (!details.open) catalogRequest?.abort()
  })
  change.addEventListener("click", async () => {
    const action = status === "connected" ? "disconnect" : "connect"
    catalogRequest?.abort()
    change.disabled = true
    message.hidden = false
    message.textContent = action === "connect" ? "Connecting…" : "Disconnecting…"
    try {
      const result = await read("/review/extensions/connection", undefined, { name: server.name, action })
      status = result.status
      if (status === "connected" || status === "disabled") {
        message.hidden = true
        announce(server.name + " · " + connectionLabels[status])
      } else {
        message.textContent =
          status === "failed"
            ? "Could not connect. Check the server configuration and retry."
            : "Complete authentication or registration in the DAX CLI, then retry here."
      }
    } catch (error) {
      message.textContent = error.message
    } finally {
      change.disabled = false
      summary.textContent = "Tools"
      sync()
      if (details.open) loadTools()
    }
  })
  sync()
  return row
}

/** MCP servers for this project. `data.readOnly` renders the panel with every control disabled. */
function mcpCard(data) {
  mcpManage = data.manage ?? { available: false, reason: "Loading…" }
  const connections = projectCard("MCP connections", "terminal")
  connections.classList.add("extensions-wide")
  const head = node("div", undefined, "extension-item-head")
  const intro = data.readOnly
    ? "This server is read-only. Set DAX_SERVER_PASSWORD and sign in to add, edit or remove MCP servers."
    : mcpManage.available
      ? `Project servers are saved in ${mcpManage.file}, the same file dax mcp add uses. Inherited servers come from your global config and are read-only here.`
      : mcpManage.reason
  const add = node("button", "Add server", "button")
  add.type = "button"
  add.disabled = Boolean(data.readOnly) || !mcpManage.available
  if (add.disabled) add.title = data.readOnly ? "Requires an authenticated DAX server" : mcpManage.reason
  head.append(node("p", intro, "hint"), add)
  connections.append(head)
  const editor = node("div")
  editor.hidden = true
  connections.append(editor)
  add.addEventListener("click", () => {
    editor.hidden = false
    add.disabled = true
    editor.replaceChildren(
      connectionEditor(undefined, () => {
        editor.hidden = true
        editor.replaceChildren()
        add.disabled = false
        add.focus()
      }),
    )
    editor.querySelector("input")?.focus()
  })
  if (data.readOnly) return connections
  if (!data.servers.length) connections.append(node("p", "No MCP servers configured.", "hint"))
  for (const server of data.servers) connections.append(renderConnection(server))
  return connections
}

function renderPlugins(data, { focusSkills }) {
  const body = byId("project-body")

  const skills = projectCard("Skills", "list")
  const overview = projectCard("Loaded plugins", "command")
  const list = node("ul", undefined, "inventory-list")
  for (const plugin of data.plugins) {
    const row = node("li")
    row.append(node("strong", plugin.name), node("span", plugin.kind, "hint"))
    list.append(row)
  }
  overview.append(data.plugins.length ? list : node("p", "No plugins loaded.", "hint"))
  if (!data.skills.length) skills.append(node("p", "No skills available.", "hint"))
  else {
    const search = node("input", undefined, "skill-search")
    search.type = "search"
    search.placeholder = "Search skills"
    search.setAttribute("aria-label", "Search skills")
    const empty = node("p", "No skills match your search.", "hint")
    empty.setAttribute("role", "status")
    empty.hidden = true
    const entries = [...data.skills]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((skill) => {
        const details = node("details", undefined, "extension-disclosure skill-entry")
        const summary = node("summary")
        const title = node("span", undefined, "skill-title")
        title.append(node("strong", skill.name), node("span", skill.description, "hint"))
        summary.append(title)
        const description = node("div", undefined, "extension-details")
        description.setAttribute("aria-live", "polite")
        details.append(summary, description)
        details.addEventListener("toggle", async () => {
          if (!details.open || details.dataset.load) return
          details.dataset.load = "pending"
          description.replaceChildren(node("p", "Loading skill…", "hint"))
          try {
            const { content } = await read("/review/extensions/skill?" + new URLSearchParams({ name: skill.name }))
            description.replaceChildren(node("pre", content, "skill-content"))
            details.dataset.load = "done"
          } catch (error) {
            description.replaceChildren(node("p", error.message + " Close and reopen to retry.", "hint"))
            delete details.dataset.load
          }
        })
        return { details, text: (skill.name + " " + skill.description).toLowerCase() }
      })
    search.addEventListener("input", () => {
      const query = search.value.trim().toLowerCase()
      for (const { details, text } of entries) details.hidden = !text.includes(query)
      empty.hidden = entries.some(({ details }) => !details.hidden)
    })
    skills.append(search, empty, ...entries.map(({ details }) => details))
  }
  body.replaceChildren(mcpCard(data), skills, overview)
  if (focusSkills) {
    pendingRouteFocus = false
    const heading = skills.querySelector("h3")
    heading.tabIndex = -1
    heading.focus({ preventScroll: true })
  }
}

function renderAccount({ access, operator, model }) {
  const body = byId("project-body")
  const local = projectCard("Local server access", "shield")
  local.append(
    badge(
      access === "authenticated" ? "passed" : "skipped",
      access === "authenticated" ? "Authenticated" : "Read-only",
    ),
    node(
      "p",
      operator ? `Operator: ${operator}` : "Set DAX_SERVER_PASSWORD on the server to enable chat and task launch.",
      "hint",
    ),
  )
  const provider = projectCard("Chat model", "command")
  provider.append(
    node("p", model?.name || (access === "read-only" ? "Available with local access." : "No chat model available.")),
  )
  const appearance = projectCard("Appearance", "sun")
  const toggle = node("button", "Switch color theme", "button")
  toggle.type = "button"
  toggle.addEventListener("click", () => byId("theme").click())
  appearance.append(toggle)
  body.replaceChildren(local, provider, appearance)
}

function renderGovernance() {
  const body = byId("project-body")
  body.replaceChildren()

  const repo = projectCard("Repository", "folder")
  repo.append(node("p", project?.repository ?? "Unknown", "project-path"))
  repo.append(node("p", project?.git ? "Git repository" : "Not a Git repository", "hint"))
  body.append(repo)

  const launch = projectCard("Launching", "shield")
  const blocker = launchBlocker()
  launch.append(badge(blocker ? "skipped" : "passed", blocker ? "Read-only" : "Launching is on"))
  launch.append(
    node(
      "p",
      blocker || "Tasks run in a disposable checkout, use only the paths you allow, and wait for your review.",
      "hint",
    ),
  )
  body.append(launch)

  const runtime = projectCard("Runtime tool approvals", "shield")
  runtime.id = "gov-runtime"
  runtime.append(skeleton("Loading runtime approvals…", 2))
  body.append(runtime)
  loadRuntimeApprovals()

  const counts = projectCard("Runs", "list")
  const stats = node("div", undefined, "project-stats")
  const groups = Object.fromEntries(queueGroups)
  for (const [label, value, filter] of [
    ["Waiting for review", groups["Needs review"]?.length ?? 0, "attention"],
    ["In progress", groups["In progress"]?.length ?? 0, "active"],
    ["Recent", groups.Recent?.length ?? 0, "all"],
  ]) {
    const stat = node("button", undefined, "project-stat")
    stat.type = "button"
    stat.append(node("strong", String(value)), node("span", label))
    stat.addEventListener("click", () => {
      setRunFilter(filter)
      setRail(true)
    })
    stats.append(stat)
  }
  counts.append(stats)
  body.append(counts)

  const workers = projectCard("Workers", "terminal")
  const workerList = node("ul", undefined, "project-list")
  for (const option of quickWorker.options) workerList.append(node("li", option.textContent))
  workers.append(workerList)
  body.append(workers)

  const saved = projectCard("Saved paths and checks", "path")
  const recent = readRecent()
  if (!recent.length)
    saved.append(node("p", "Paths and checks you launch with are saved here on this browser.", "hint"))
  for (const [index, item] of recent.entries()) {
    const row = node("div", undefined, "saved-scope")
    const text = node("div", undefined, "saved-scope-text")
    text.append(node("code", item.paths.join(", ")), node("code", item.checks.join(", ")))
    const use = node("button", "Use", "button")
    use.type = "button"
    use.addEventListener("click", () => {
      scope.paths = [...item.paths]
      scope.checks = [...item.checks]
      navigate("new", { focusComposer: true })
      syncComposer()
      toast("Paths and checks added to the composer")
    })
    const remove = node("button", undefined, "icon-button")
    remove.type = "button"
    remove.setAttribute("aria-label", `Remove saved paths ${item.paths.join(", ")}`)
    remove.title = "Remove"
    remove.append(icon("close"))
    remove.addEventListener("click", () => {
      writeRecent(recent.filter((_, position) => position !== index))
      renderGovernance()
      toast("Removed")
    })
    row.append(text, use, remove)
    saved.append(row)
  }
  body.append(saved)

  const keys = projectCard("Keyboard shortcuts", "keyboard")
  const list = node("dl", undefined, "shortcut-list")
  for (const [key, label] of shortcuts) list.append(node("dt", key), node("dd", label))
  keys.append(list)
  body.append(keys)

  const recovery = projectCard("Recovery and approvals", "terminal")
  recovery.append(node("p", "Inspect interrupted runs and discover pending approvals from the CLI.", "hint"))
  for (const command of ["dax recover", "dax approvals"]) recovery.append(commandBlock(command))
  body.append(recovery)
}

/* ---------- Runtime tool approvals ---------- */

let runtimeRequest

/** Pending tool calls from the TUI, with risk and where to decide. Read only. */
async function loadRuntimeApprovals() {
  runtimeRequest?.abort()
  const controller = new AbortController()
  runtimeRequest = controller
  let data
  let reason
  try {
    data = await read("/review/runtime-approvals", controller.signal)
  } catch (error) {
    if (error?.name === "AbortError") return
    reason = error.message
  }
  if (controller.signal.aborted) return
  setRuntimeCount(data?.items.length ?? 0)
  const card = byId("gov-runtime")
  if (card) renderRuntimeApprovals(card, data, reason)
}

function setRuntimeCount(count) {
  const railBtn = byId("rail-governance")
  const railBadge = byId("rail-governance-badge")
  if (railBadge && railBtn) {
    railBadge.hidden = !count
    railBadge.textContent = count ? String(count) : ""
    railBtn.setAttribute(
      "aria-label",
      count ? `Governance, ${plural(count, "runtime tool approval")} waiting` : "Governance",
    )
  }
  const menuLink = document.querySelector('#workspace-menu [data-workspace-section="governance"]')
  if (!menuLink) return
  let badge = menuLink.querySelector(".gov-nav-count")
  if (!count) {
    badge?.remove()
    menuLink.removeAttribute("aria-description")
    return
  }
  if (!badge) {
    badge = node("span", undefined, "gov-nav-count")
    badge.setAttribute("aria-hidden", "true")
    menuLink.append(badge)
  }
  badge.textContent = String(count)
  menuLink.setAttribute("aria-description", `${plural(count, "runtime tool approval")} waiting in the TUI`)
}

function renderRuntimeApprovals(card, data, reason) {
  card.replaceChildren(card.firstElementChild)
  if (!data) {
    card.append(node("p", reason || "Runtime approvals could not be loaded.", "hint"))
    return
  }
  card.append(
    node(
      "p",
      "Tool calls waiting for an operator. The browser shows them; answer them in a TUI attached to this server.",
      "hint",
    ),
  )
  if (!data.items.length) {
    card.append(node("p", "No tool calls are waiting for approval.", "empty-state"))
    return
  }
  const list = node("ul", undefined, "gov-runtime-list")
  for (const item of data.items) {
    const entry = node("li", undefined, "gov-runtime-item")
    entry.dataset.risk = item.risk.level
    const head = node("div", undefined, "gov-runtime-head")
    const risk = node("span", item.risk.label, "gov-risk")
    risk.dataset.risk = { normal: "low", privacy: "high", critical: "critical" }[item.risk.level]
    head.append(node("strong", item.action), risk)
    entry.append(head)
    const meta = node("p", item.title || item.runId, "hint")
    meta.append(" · ", when(new Date(item.createdAt).toISOString()))
    entry.append(meta)
    if (item.detail) entry.append(node("code", item.detail, "gov-runtime-detail"))
    if (item.risk.reason) entry.append(node("p", item.risk.reason))
    if (item.risk.suggestion) entry.append(node("p", item.risk.suggestion, "hint"))
    entry.append(node("p", item.decide.tui, "gov-command-label"))
    if (item.decide.attach) entry.append(commandBlock(item.decide.attach, `runtime:${item.id}`))
    list.append(entry)
  }
  card.append(list)
}

function showStarter() {
  selectedRun = undefined
  lastRunSnapshot = undefined
  setReviewVisible(false)
  setMode("new")
  setTitle("New task · DAX")
  syncProjectContext()
  applyTaskDraft()
  focusRouteTarget(byId("starter-title"))
}

/**
 * Chat can hand a task to the composer through session storage. The draft is
 * read once, cleared whatever it held, and only prefills: nothing starts until
 * the operator presses Start run.
 */
function applyTaskDraft() {
  if (!projectLoaded || !project) return
  let raw
  try {
    raw = globalThis.sessionStorage.getItem(taskDraftKey)
    if (raw === null) {
      renderDraftConfirmBox()
      return
    }
    globalThis.sessionStorage.removeItem(taskDraftKey)
  } catch {
    renderDraftConfirmBox()
    return
  }
  const evaluated = evaluateTaskDraft(raw, draftProjectKey(project.repository, route.project))
  if (!evaluated.ok) {
    if (evaluated.reason === "project_mismatch") {
      showLaunchError("Ignored a saved chat draft from a different project workspace.")
      announce("Ignored a saved chat draft from a different project workspace.")
    }
    renderDraftConfirmBox()
    return
  }
  const draft = evaluated.draft
  const hasUnsentEdits = Boolean(quickIntent.value.trim() || scope.paths.length || scope.checks.length)
  const differsFromComposer =
    quickIntent.value.trim() !== draft.task ||
    scope.paths.join("\n") !== draft.paths.join("\n") ||
    scope.checks.join("\n") !== draft.checks.join("\n")
  if (hasUnsentEdits && differsFromComposer) {
    draftState.pendingOverwrite = draft
    renderDraftConfirmBox()
    announce("A chat task draft is ready. Choose whether to replace your current unsubmitted edits.")
    return
  }
  commitIncomingDraft(draft)
}

function commitIncomingDraft(draft) {
  showLaunchError("")
  quickIntent.value = draft.task
  scope.paths = [...draft.paths]
  scope.checks = [...draft.checks]
  draftState.active = true
  draftState.chatId = draft.chatId
  draftState.projectKey = draft.projectKey ?? draftProjectKey(project?.repository, route.project)
  draftState.pathsConfirmed = false
  draftState.checksConfirmed = false
  draftState.pendingOverwrite = undefined
  growComposer()
  syncComposer()
  if (!quickIntent.disabled) quickIntent.focus()
  announce("Editable task draft from chat added. Confirm allowed paths and verification checks before starting.")
}

function clearDraftState() {
  draftState.active = false
  draftState.chatId = undefined
  draftState.projectKey = undefined
  draftState.pathsConfirmed = false
  draftState.checksConfirmed = false
  draftState.pendingOverwrite = undefined
}

function renderDraftConfirmBox() {
  const box = byId("draft-confirm-box")
  if (!box) return
  const visible = draftState.active || Boolean(draftState.pendingOverwrite)
  box.hidden = !visible
  if (!visible) return

  const repoName = projectDisplayName(project?.repository)
  const meta = byId("draft-banner-meta")
  if (meta) {
    meta.textContent = `${repoName ? `Project-bound to ${repoName}` : "Project-bound"} · Paths and checks require explicit confirmation before starting.`
  }
  const backBtn = byId("draft-back-chat")
  if (backBtn) backBtn.hidden = !draftState.chatId

  const overwrite = byId("draft-overwrite-prompt")
  if (overwrite) overwrite.hidden = !draftState.pendingOverwrite

  const grid = byId("draft-confirm-grid")
  if (grid) grid.hidden = !draftState.active
  if (!draftState.active) return

  const syncRow = (mode, values, confirmed) => {
    const check = byId(`confirm-${mode}`)
    const status = byId(`confirm-${mode}-status`)
    const preview = byId(`confirm-${mode}-preview`)
    const row = byId(`confirm-${mode}-row`)
    const hasValues = values.length > 0
    if (check) {
      check.disabled = !hasValues || startingTask
      check.checked = hasValues && confirmed
    }
    if (status) {
      status.dataset.confirmed = hasValues && confirmed ? "true" : "false"
      status.textContent = hasValues && confirmed ? "Confirmed" : hasValues ? "Unconfirmed" : "Required"
    }
    if (row) row.dataset.confirmed = hasValues && confirmed ? "true" : "false"
    if (preview) {
      preview.textContent = hasValues
        ? values.join(", ")
        : mode === "paths"
          ? "Add allowed paths before confirming"
          : "Add verification checks before confirming"
    }
  }
  syncRow("paths", scope.paths, draftState.pathsConfirmed)
  syncRow("checks", scope.checks, draftState.checksConfirmed)
}

function showChat() {
  selectedRun = undefined
  lastRunSnapshot = undefined
  setReviewVisible(false)
  setTitle(route.chatId ? "Conversation · DAX" : "Chat · DAX")
  syncProjectContext()
  setMode("chat")
  chat.open(route.chatId)
  focusRouteTarget(byId("chat-title"))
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
  if (wanted.chatScreen) {
    if (!background || conversation.dataset.mode !== "chat") showChat()
  } else if (wanted.section) {
    if (!background || conversation.dataset.mode !== "project") showSection(wanted.section)
  } else if (conversation.dataset.mode === "chat") {
    showNotice("Loading workspace…")
  }
  try {
    let selected = wanted.run
    try {
      const overview = await read("/review/runs", request.signal)
      if (!request.isCurrent()) return
      const pending = overview.activeRuns.filter((run) => run.status === "waiting_approval")
      const active = overview.activeRuns.filter((run) => run.status !== "waiting_approval")
      if (!wanted.chatScreen && !wanted.fresh && !wanted.section)
        selected ??= pending[0]?.runId ?? active[0]?.runId ?? overview.recentRuns[0]?.runId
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
      if (!selected && !wanted.chatScreen && !wanted.fresh && !wanted.section)
        throw new Error("Could not load the review workspace. Refresh to try again.", { cause: error })
    }
    if (wanted.chatScreen) {
      syncQueue()
      return
    }
    if (wanted.section) {
      syncQueue()
      const section = wanted.section
      const { endpoint } = sections[section]
      if (!endpoint) {
        renderGovernance()
        return
      }
      const status = byId("section-status")
      try {
        const data = await read("/review/" + endpoint, request.signal)
        if (!request.isCurrent()) return
        if (section === "account" && data.access === "authenticated") {
          try {
            data.model = (await read("/review/chats/model", request.signal)).model
          } catch {
            data.model = null
          }
          if (!request.isCurrent()) return
        }
        if (section === "project") renderProjects(data)
        if (section === "plugins") renderPlugins(data, { focusSkills: wanted.skills })
        if (section === "account") renderAccount(data)
        status.hidden = true
        if (!background) focusRouteTarget(byId("project-title"))
      } catch (error) {
        if (!request.isCurrent()) return
        if (section === "plugins" && error.status === 403) {
          // Show the controls this server would offer, disabled, so the reason is visible.
          byId("project-body").replaceChildren(mcpCard({ readOnly: true }))
          status.textContent = "Plugin inventory is available when the local server is authenticated."
        } else {
          byId("project-body").replaceChildren()
          status.textContent = error.message
        }
        if (wanted.skills) {
          pendingRouteFocus = false
          byId("project-title").focus({ preventScroll: true })
        } else if (!background) {
          focusRouteTarget(byId("project-title"))
        }
      }
      return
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
      if (!background) focusRouteTarget(byId("intent"))
    } else if (snapshot !== lastRunSnapshot) {
      preservingPlace(() => renderRun(run))
    }
    if (!background) pendingRouteFocus = false
    lastRunSnapshot = snapshot
    syncQueue()
  } catch (error) {
    if (!request.isCurrent() || error?.name === "AbortError") return
    syncQueue()
    if (!wanted.chatScreen && (!background || !selectedRun)) showNotice(error.message)
  } finally {
    request.finish()
    if (!requests.busy) delete button.dataset.busy
    connectReviewStream()
    scheduleRefresh()
  }
}

/* ---------- Live decisions ---------- */

let refreshTimer
let waitingSince
let reviewStream
let streamTimer

/**
 * Active runs are checked every 5 seconds. A run waiting on an operator is
 * checked every 5 seconds at first, backing off to every 30 seconds, because a
 * CLI decision happens in another process and sends no stream event. Nothing
 * is checked while the tab is hidden.
 */
function scheduleRefresh() {
  globalThis.clearTimeout(refreshTimer)
  if (document.hidden) return
  const run = conversation.dataset.mode === "run" ? selectedRun : undefined
  let delay
  if (activeStatuses.has(run?.status)) delay = 5_000
  else if (summarizeApprovals(run).pendingCount > 0 || run?.status === "waiting_approval") {
    if (waitingSince?.runId !== run.runId) waitingSince = { runId: run.runId, at: Date.now() }
    delay = waitingRefreshDelay(Date.now() - waitingSince.at)
  } else return
  refreshTimer = globalThis.setTimeout(() => {
    if (palette.open) scheduleRefresh()
    else load({ background: true })
  }, delay)
}

/** Decisions made through this DAX server (for example an attached TUI) arrive at once. */
function connectReviewStream() {
  if (document.hidden || typeof globalThis.EventSource !== "function") return
  const target = new URL(reviewProjectUrl("/review/events"), location.href).href
  if (reviewStream?.url === target) return
  reviewStream?.close()
  reviewStream = new globalThis.EventSource(target)
  reviewStream.addEventListener("message", ({ data }) => {
    let event
    try {
      event = JSON.parse(data)
    } catch {
      return
    }
    if (!isReviewEvent(event)) return
    globalThis.clearTimeout(streamTimer)
    streamTimer = globalThis.setTimeout(() => load({ background: true }), 250)
  })
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    globalThis.clearTimeout(refreshTimer)
    globalThis.clearTimeout(streamTimer)
    reviewStream?.close()
    reviewStream = undefined
    return
  }
  // Back on the tab: check once now, which also reconnects and reschedules.
  load({ background: true })
})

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

function navigate(search, { focusComposer = false, focusChat = false } = {}) {
  const url = reviewProjectUrl("/review" + (search ? "?" + search : ""))
  if (location.pathname + location.search !== url) history.pushState(null, "", url)
  route = readRoute()
  markCurrent()
  if (narrowScreen.matches) setRail(false)
  if (route.fresh) {
    pendingRouteFocus = !focusComposer
    showStarter()
    if (focusComposer) (quickIntent.disabled ? byId("starter-title") : quickIntent).focus()
    load()
    return
  }
  pendingRouteFocus = !(route.chatScreen && focusChat)
  focusPane("task")
  load()
  if (route.chatScreen && focusChat) chat.focus()
}

async function loadProject() {
  try {
    project = await read("/review/project")
  } catch {
    project = undefined
  }
  projectLoaded = true
  const currentProjectKey = draftProjectKey(project?.repository, route.project)
  if (draftState.active && draftState.projectKey && currentProjectKey !== draftState.projectKey) {
    clearDraftState()
  }
  chat.setProject(project, route.project)
  if (conversation.dataset.mode === "new") applyTaskDraft()
  syncComposer()
  const name = projectDisplayName(project?.repository)
  syncProjectContext(selectedRun)
  const crumb = byId("project-name")
  crumb.textContent = name || "DAX"
  const projectSwitch = byId("project-switch")
  if (projectSwitch) {
    projectSwitch.title = name ? `Workspace: ${name} · Open Projects` : "Projects & repositories"
  }
  byId("workspace-menu-heading").textContent = name || "DAX workspace"
  byId("workspace-menu-access").textContent = project
    ? project.canChat
      ? "Local access enabled"
      : "Read-only workspace"
    : "Workspace unavailable"
  const starterProject = byId("starter-project")
  starterProject.textContent = name || "This project"
  starterProject.parentElement.title = name ? `Repository: ${name}` : "Repository"
  byId("launch-state").hidden = !project || project.canStartRuns
  renderHome()
  if (project?.repository && visitRepository !== project.repository) {
    visitRepository = project.repository
    previousVisit = undefined
    try {
      const key = `dax-last-visit:${visitRepository}`
      const value = globalThis.localStorage.getItem(key)
      const timestamp = value === null ? NaN : Number(value)
      const now = Date.now()
      if (timestamp > 0 && timestamp < now) previousVisit = timestamp
      globalThis.localStorage.setItem(key, String(now))
    } catch {
      // A visit summary is optional when browser storage is unavailable.
    }
    renderHome()
  }
  if (route.section === "governance" && conversation.dataset.mode === "project") renderGovernance()
  if (selectedRun && conversation.dataset.mode === "run")
    preservingPlace(() => renderSafeguardStrip(selectedRun.safeguards))
  if (project?.canStartRuns) loadRuntimeApprovals()
}

/* ---------- Composer: start a governed task in place ---------- */

const quickIntent = byId("quick-intent")
const quickWorker = byId("quick-worker")
const quickModel = byId("quick-model")
const quickSubmit = byId("quick-submit")
const scopePopover = byId("scope-popover")
const scopeInput = byId("scope-input")
const scope = { paths: [], checks: [] }
const draftState = {
  active: false,
  chatId: undefined,
  projectKey: undefined,
  pathsConfirmed: false,
  checksConfirmed: false,
  pendingOverwrite: undefined,
}
let scopeMode = "paths"
let scopeTrigger

function setScope(mode, values) {
  const next = [...values]
  const changed = next.join("\n") !== scope[mode].join("\n")
  scope[mode] = next
  if (changed && draftState.active) {
    if (mode === "paths") draftState.pathsConfirmed = false
    if (mode === "checks") draftState.checksConfirmed = false
  }
}

const scopeCopy = {
  paths: {
    title: "Allowed paths",
    hint: "Repository paths or globs the worker may change, one per line.",
    placeholder: "src/**",
    noun: "path",
  },
  checks: {
    title: "Verification checks",
    hint: "Commands DAX runs after the worker finishes, one per line.",
    placeholder: "bun test",
    noun: "check",
  },
}

function recentKey() {
  return `dax-recent-scopes:${project?.repository ?? "workspace"}`
}

function readRecent() {
  try {
    const stored = JSON.parse(globalThis.localStorage.getItem(recentKey()) ?? "[]")
    return Array.isArray(stored)
      ? stored.filter((item) => Array.isArray(item?.paths) && Array.isArray(item?.checks))
      : []
  } catch {
    return []
  }
}

function writeRecent(list) {
  try {
    globalThis.localStorage.setItem(recentKey(), JSON.stringify(list))
  } catch {
    // Recent scopes are a convenience; launching works without storage.
  }
}

function launchBlocker() {
  if (!project) return "DAX could not load this project. Refresh to try again."
  if (!project.git) return "Open dax web from a Git repository to start tasks."
  if (!project.canStartRuns)
    return "Read-only workspace. Start dax web with DAX_SERVER_PASSWORD set to launch tasks here."
  return ""
}

function missingForLaunch() {
  const missing = []
  if (!quickIntent.value.trim()) missing.push("task")
  if (!scope.paths.length) missing.push("paths")
  if (!scope.checks.length) missing.push("checks")
  if (quickWorker.value === "antigravity" && !quickModel.value) missing.push("model")
  if (draftState.active) {
    if (scope.paths.length && !draftState.pathsConfirmed) missing.push("confirm-paths")
    if (scope.checks.length && !draftState.checksConfirmed) missing.push("confirm-checks")
  }
  return missing
}

function summarizeScope(values) {
  if (values.length === 0) return "Required"
  return values.length === 1 ? values[0] : `${values[0]} +${values.length - 1}`
}

function syncComposer() {
  const blocker = projectLoaded ? launchBlocker() : ""
  const access = byId("composer-access")
  access.textContent = blocker
  access.hidden = !blocker
  for (const mode of ["paths", "checks"]) {
    const chip = byId(`${mode}-chip`)
    const values = scope[mode]
    byId(`${mode}-value`).textContent = summarizeScope(values)
    chip.dataset.filled = values.length ? "true" : "false"
    chip.title = values.length ? values.join("\n") : `Add ${scopeCopy[mode].noun}s`
    chip.setAttribute("aria-label", `${scopeCopy[mode].title}: ${values.length ? values.join(", ") : "none yet"}. Edit`)
  }
  const blocked = !projectLoaded || Boolean(blocker)
  for (const control of [
    "quick-intent",
    "template-toggle",
    "paths-chip",
    "checks-chip",
    "quick-worker",
    "quick-model",
    "edit-paths-btn",
    "edit-checks-btn",
  ])
    byId(control).disabled = blocked || startingTask
  const missing = missingForLaunch()
  quickSubmit.disabled = blocked || startingTask || missing.length > 0
  renderDraftConfirmBox()
  const hint = byId("composer-hint")
  if (startingTask) hint.textContent = "Starting…"
  else if (blocked) hint.textContent = ""
  else {
    const labels = {
      task: "a task description",
      paths: "allowed paths",
      checks: "verification checks",
      model: "a model",
      "confirm-paths": "confirmation for allowed paths",
      "confirm-checks": "confirmation for verification checks",
    }
    const required = missing.map((field) => labels[field])
    hint.textContent = required.length
      ? `${missing.every((f) => f.startsWith("confirm-")) ? "Confirm" : "Add"} ${new Intl.ListFormat("en").format(required)} to start.`
      : "Enter to start"
  }
  speakComposerHint(hint.textContent)
  schedulePreflight()
}

/**
 * Reads a changed composer hint aloud through the polite live region, once
 * typing settles, and only while someone is working in the composer.
 */
let spokenHint = ""
let hintTimer
function speakComposerHint(text) {
  globalThis.clearTimeout(hintTimer)
  if (!text || text === spokenHint) return
  const active = document.activeElement
  if (!byId("task-dock").contains(active)) return
  hintTimer = globalThis.setTimeout(() => {
    if (!byId("task-dock").contains(document.activeElement)) return
    spokenHint = text
    announce(text)
  }, 700)
}

/* ---------- Composer preflight ---------- */

let preflightTimer
let preflightRequest
let preflightKey
let preflightOpen = false

function preflightPanel() {
  let panel = byId("gov-preflight")
  if (!panel) {
    panel = node("details", undefined, "gov-preflight")
    panel.id = "gov-preflight"
    panel.addEventListener("toggle", () => {
      preflightOpen = panel.open
    })
    byId("quick-task").after(panel)
  }
  return panel
}

function schedulePreflight() {
  globalThis.clearTimeout(preflightTimer)
  preflightTimer = globalThis.setTimeout(runPreflight, 500)
}

/** Fills the preflight panel. Keeps its open state and the reader's place. */
function renderPreflight(summary, build, { busy = false, tone } = {}) {
  const panel = preflightPanel()
  panel.open = preflightOpen
  panel.setAttribute("aria-busy", String(busy))
  if (tone) panel.dataset.tone = tone
  else delete panel.dataset.tone
  const head = node("summary")
  head.append(node("span", "Preflight", "gov-preflight-title"), node("span", summary, "gov-preflight-summary"))
  const body = node("div", undefined, "gov-preflight-body")
  build?.(body)
  panel.replaceChildren(head, body)
}

async function runPreflight() {
  if (conversation.dataset.mode !== "new" || !projectLoaded) return
  const blocker = launchBlocker()
  if (blocker) {
    preflightKey = undefined
    renderPreflight("Not available", (body) =>
      body.append(
        node(
          "p",
          project?.canStartRuns === false
            ? "Preflight runs when the local server is authenticated, like starting a task."
            : blocker,
          "gov-note",
        ),
      ),
    )
    return
  }
  const preflightMissing = missingForLaunch().filter((item) => item !== "confirm-paths" && item !== "confirm-checks")
  if (preflightMissing.length) {
    preflightKey = undefined
    renderPreflight("Add a task, paths and checks", (body) =>
      body.append(node("p", "The preflight shows the plan, likely writes and approvals before you start.", "gov-note")),
    )
    return
  }
  const workerId = quickWorker.value
  const model = workerId === "antigravity" ? modelOptions?.find((option) => option.id === quickModel.value) : undefined
  const request = {
    task: quickIntent.value,
    workerId,
    writeScope: scope.paths,
    verification: scope.checks,
    ...(model ? { modelId: model.id, modelName: model.name } : {}),
  }
  const key = JSON.stringify(request)
  if (key === preflightKey) return
  preflightKey = key
  preflightRequest?.abort()
  const controller = new AbortController()
  preflightRequest = controller
  renderPreflight("Checking…", undefined, { busy: true })
  try {
    const data = await read("/review/runs/preflight", controller.signal, request)
    if (controller.signal.aborted) return
    preservingPlace(() => renderPreflightResult(data))
  } catch (error) {
    if (error?.name === "AbortError") return
    renderPreflight(
      "Needs attention",
      (body) => {
        const item = node("p", undefined, "gov-preflight-problem")
        item.append(icon("info"), node("span", error.message))
        body.append(item)
      },
      { tone: "warn" },
    )
  }
}

function renderPreflightResult(data) {
  const policy = data.policy
  const risk = `${policy.risk[0].toUpperCase()}${policy.risk.slice(1)} risk`
  const summary = `${risk} · ${policy.effective} · ${plural(data.plan.length, "step")}`
  renderPreflight(
    summary,
    (body) => {
      const block = (title, items, ordered = false) => {
        if (!items.length) return
        const group = node("section", undefined, "gov-preflight-group")
        group.append(node("h3", title))
        const list = node(ordered ? "ol" : "ul")
        for (const item of items) list.append(node("li", item))
        group.append(list)
        body.append(group)
      }
      block(
        "Execution plan",
        data.plan.map((step) => `${step.title}: ${step.description}`),
        true,
      )
      block("Likely writes", data.likelyWrites)
      block("Approval forecast", data.approvalForecast)
      block("Validation commands", data.validation)
      block("Success criteria", data.successCriteria)
      const group = node("section", undefined, "gov-preflight-group")
      group.append(node("h3", "Policy profile"))
      const facts = node("dl", undefined, "gov-inspector-facts")
      const fact = (label, value) => facts.append(node("dt", label), node("dd", value))
      fact("Effective policy", policy.effective)
      if (policy.tuiDefault) fact("TUI default", policy.tuiDefault)
      fact("Execution", policy.executionMode)
      fact("Risk", risk)
      fact("Time limit", formatDuration(policy.timeoutMs))
      fact("Worker network", policy.network)
      group.append(facts)
      body.append(group)
      if (data.warnings?.length) block("Notes", data.warnings)
    },
    { tone: policy.risk === "critical" || policy.risk === "high" ? "warn" : undefined },
  )
}

function growComposer() {
  quickIntent.style.height = "auto"
  quickIntent.style.height = `${Math.min(quickIntent.scrollHeight, Math.round(globalThis.innerHeight * 0.3))}px`
}

function showLaunchError(message) {
  const error = byId("launch-error")
  error.textContent = message
  error.hidden = !message
}

async function refreshModels() {
  const showModels = quickWorker.value === "antigravity"
  byId("model-pick").hidden = !showModels
  syncComposer()
  if (!showModels || modelOptions) return
  quickModel.replaceChildren(
    Object.assign(node("option", "Loading models…"), { value: "", disabled: true, selected: true }),
  )
  try {
    const { models } = await read("/runs/agy/models")
    modelOptions = models
    const first = Object.assign(node("option", models.length ? "Choose a model" : "No models found"), {
      value: "",
      disabled: true,
      selected: true,
    })
    quickModel.replaceChildren(
      first,
      ...models.map((model) => Object.assign(node("option", model.name), { value: model.id })),
    )
    if (!models.length)
      showLaunchError("No authenticated Antigravity models were found. Check `agy models` in your terminal.")
  } catch {
    modelOptions = undefined
    quickModel.replaceChildren(
      Object.assign(node("option", "Models unavailable"), { value: "", disabled: true, selected: true }),
    )
    showLaunchError("DAX could not load Antigravity models. Check `agy models` in your terminal.")
  } finally {
    syncComposer()
  }
}

/* Scope editor: one popover edits either the allowed paths or the checks. */

function openScope(mode, { reason = false } = {}) {
  scopeMode = mode
  scopeTrigger = byId(`${mode}-chip`)
  const copy = scopeCopy[mode]
  byId("scope-title").textContent = copy.title
  byId("scope-hint").textContent = reason ? `Add at least one ${copy.noun} to start this task. ${copy.hint}` : copy.hint
  scopeInput.placeholder = copy.placeholder
  scopeInput.value = scope[mode].join("\n")
  renderRecentScopes()
  scopePopover.hidden = false
  for (const name of ["paths", "checks"]) byId(`${name}-chip`).setAttribute("aria-expanded", String(name === mode))
  scopeInput.focus()
}

function closeScope({ save = true, focusTrigger = true } = {}) {
  if (scopePopover.hidden) return
  if (save) setScope(scopeMode, lines(scopeInput.value))
  scopePopover.hidden = true
  for (const name of ["paths", "checks"]) byId(`${name}-chip`).setAttribute("aria-expanded", "false")
  syncComposer()
  if (focusTrigger) scopeTrigger?.focus()
}

function renderRecentScopes() {
  const box = byId("scope-recent")
  box.replaceChildren()
  const seen = new Set()
  const options = []
  for (const item of readRecent()) {
    const values = item[scopeMode]
    const key = values.join("\n")
    if (!values.length || seen.has(key)) continue
    seen.add(key)
    options.push(values)
  }
  if (!options.length) return
  box.append(node("p", "Recently used", "scope-recent-title"))
  for (const values of options.slice(0, 5)) {
    const option = node("button", values.join(", "), "scope-option")
    option.type = "button"
    option.addEventListener("click", () => {
      scopeInput.value = values.join("\n")
      scopeInput.focus()
    })
    box.append(option)
  }
}

for (const mode of ["paths", "checks"]) {
  byId(`${mode}-chip`).addEventListener("click", () => {
    if (!scopePopover.hidden && scopeMode === mode) closeScope()
    else {
      if (!scopePopover.hidden) closeScope({ focusTrigger: false })
      openScope(mode)
    }
  })
}
byId("scope-done").addEventListener("click", () => closeScope())
byId("scope-clear").addEventListener("click", () => {
  scopeInput.value = ""
  scopeInput.focus()
})
scopePopover.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault()
    event.stopPropagation()
    closeScope()
  } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault()
    closeScope()
  }
})
document.addEventListener("pointerdown", (event) => {
  if (scopePopover.hidden) return
  if (scopePopover.contains(event.target) || event.target.closest?.(".tray-chip, #edit-paths-btn, #edit-checks-btn"))
    return
  closeScope({ focusTrigger: false })
})

/* Templates fill the composer; nothing runs until the person sends it. */

function renderTemplates() {
  const grid = byId("template-cards")
  grid.replaceChildren()
  for (const template of taskTemplates) {
    const card = node("button", undefined, "template-card")
    card.type = "button"
    card.dataset.template = template.id
    const top = node("span", undefined, "template-top")
    top.append(icon("sparkle", "icon template-icon"), node("span", "Try", "template-try"))
    card.append(top, node("span", template.title, "template-title"), node("span", template.detail, "template-detail"))
    card.addEventListener("click", () => applyTemplate(template))
    grid.append(card)
  }
}

function setTemplateMenu(open) {
  const menu = byId("templates")
  if (!menu || menu.hidden === !open) return
  menu.hidden = !open
  byId("template-toggle").setAttribute("aria-expanded", String(open))
  if (open) {
    closeScope({ focusTrigger: false })
    menu.querySelector(".template-card")?.focus()
  }
}

function applyTemplate(template) {
  setTemplateMenu(false)
  quickIntent.value = template.task
  setScope("paths", template.paths)
  setScope("checks", template.checks)
  showLaunchError("")
  growComposer()
  syncComposer()
  quickIntent.focus()
  quickIntent.setSelectionRange(quickIntent.value.length, quickIntent.value.length)
  toast(`${template.title}: finish the description, then press Enter`)
}

async function launchTask() {
  showLaunchError("")
  startingTask = true
  syncComposer()
  const workerId = quickWorker.value
  const model = workerId === "antigravity" ? modelOptions?.find((option) => option.id === quickModel.value) : undefined
  try {
    const response = await fetch(reviewProjectUrl("/review/runs"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        task: quickIntent.value,
        workerId,
        writeScope: scope.paths,
        verification: scope.checks,
        ...(model ? { modelId: model.id, modelName: model.name } : {}),
      }),
    })
    const result = await response.json().catch(() => null)
    if (!response.ok) throw new Error(result?.error || `DAX could not start the task (HTTP ${response.status}).`)
    writeRecent(addRecentScope(readRecent(), scope))
    clearDraftState()
    scope.paths = []
    scope.checks = []
    quickIntent.value = ""
    renderDraftConfirmBox()
    growComposer()
    toast("Task started")
    navigate(new URLSearchParams({ run: result.runId }).toString())
  } catch (failure) {
    showLaunchError(failure.message)
  } finally {
    startingTask = false
    syncComposer()
  }
}

byId("confirm-paths").addEventListener("change", (event) => {
  draftState.pathsConfirmed = Boolean(event.target.checked && scope.paths.length)
  showLaunchError("")
  syncComposer()
})
byId("confirm-checks").addEventListener("change", (event) => {
  draftState.checksConfirmed = Boolean(event.target.checked && scope.checks.length)
  showLaunchError("")
  syncComposer()
})
byId("edit-paths-btn").addEventListener("click", () => openScope("paths"))
byId("edit-checks-btn").addEventListener("click", () => openScope("checks"))
byId("draft-back-chat").addEventListener("click", () => {
  if (draftState.chatId) navigate(new URLSearchParams({ chat: draftState.chatId }).toString())
})
byId("draft-discard").addEventListener("click", () => {
  clearDraftState()
  quickIntent.value = ""
  scope.paths = []
  scope.checks = []
  showLaunchError("")
  growComposer()
  syncComposer()
  if (!quickIntent.disabled) quickIntent.focus()
})
byId("draft-replace-btn").addEventListener("click", () => {
  if (draftState.pendingOverwrite) commitIncomingDraft(draftState.pendingOverwrite)
})
byId("draft-keep-btn").addEventListener("click", () => {
  draftState.pendingOverwrite = undefined
  renderDraftConfirmBox()
})

quickIntent.addEventListener("input", () => {
  growComposer()
  syncComposer()
})
quickIntent.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.metaKey || event.ctrlKey || event.isComposing) return
  event.preventDefault()
  if (quickIntent.disabled || !quickIntent.value.trim()) return
  const missing = missingForLaunch()
  if (missing.includes("paths") || missing.includes("checks")) {
    openScope(missing.includes("paths") ? "paths" : "checks", { reason: true })
    return
  }
  if (missing.includes("model")) {
    showLaunchError("Choose an Antigravity model to start this task.")
    quickModel.focus()
    return
  }
  if (missing.includes("confirm-paths")) {
    showLaunchError("Confirm allowed write paths before starting this draft.")
    byId("confirm-paths").focus()
    return
  }
  if (missing.includes("confirm-checks")) {
    showLaunchError("Confirm verification checks before starting this draft.")
    byId("confirm-checks").focus()
    return
  }
  byId("quick-task").requestSubmit()
})
byId("quick-task").addEventListener("submit", (event) => {
  event.preventDefault()
  if (!quickSubmit.disabled) launchTask()
})
quickWorker.addEventListener("change", () => {
  showLaunchError("")
  refreshModels()
})
quickModel.addEventListener("change", () => {
  showLaunchError("")
  syncComposer()
})

/* ---------- Layout: rail, panes, divider ---------- */

const narrowScreen = globalThis.matchMedia("(max-width: 759px)")
const wideScreen = globalThis.matchMedia("(min-width: 1120px)")
const runToggle = byId("runs-toggle")
const taskPane = byId("task-pane-button")
const reviewPane = byId("review-pane-button")

/* ---------- Resizable panes ---------- */

// Each separator resizes one pane. A width someone chose is kept per browser;
// what applies on screen is that width held inside the room the window has.
const paneStore = paneStorage()
const chosenWidths = readPaneWidths(paneStore)
const paneLabels = { sidebar: "Sidebar", review: "Review panel" }
const paneControls = {
  sidebar: { divider: byId("sidebar-divider"), property: "--sidebar-width" },
  review: { divider: byId("review-divider"), property: "--review-width" },
}
const shownWidths = {}

function paneShown(pane) {
  if (pane === "sidebar") return !narrowScreen.matches && workspace.dataset.rail === "open"
  return (
    wideScreen.matches &&
    workspace.dataset.review === "visible" &&
    workspace.dataset.reviewHidden === undefined &&
    workspace.dataset.reviewWide === undefined
  )
}

/** Room each pane shares with the main column, given the other pane's width. */
function paneRooms() {
  const rail = wideScreen.matches ? byId("workspace").querySelector(".rail").offsetWidth : 0
  const total = workspace.clientWidth - rail
  const review = paneShown("review") ? paneSizes.review.min : 0
  const sidebarRoom = total - review
  const sidebar = paneShown("sidebar") ? clampPane("sidebar", paneWidth("sidebar"), sidebarRoom) : 0
  return { sidebar: sidebarRoom, review: total - sidebar }
}

function paneWidth(pane) {
  return chosenWidths[pane] ?? paneDefault(pane, globalThis.innerWidth)
}

function applyPanes() {
  const rooms = paneRooms()
  for (const [pane, { divider, property }] of Object.entries(paneControls)) {
    const width = clampPane(pane, paneWidth(pane), rooms[pane])
    shownWidths[pane] = width
    workspace.style.setProperty(property, `${width}px`)
    divider.setAttribute("aria-valuemin", String(paneSizes[pane].min))
    divider.setAttribute("aria-valuemax", String(paneMaximum(pane, rooms[pane])))
    divider.setAttribute("aria-valuenow", String(width))
    divider.setAttribute("aria-valuetext", `${paneLabels[pane]} ${width} pixels wide`)
  }
}

function choosePaneWidth(pane, width, { save = true } = {}) {
  if (width === undefined) delete chosenWidths[pane]
  else chosenWidths[pane] = clampPane(pane, width, paneRooms()[pane])
  applyPanes()
  if (save) writePaneWidth(paneStore, pane, chosenWidths[pane])
}

for (const [pane, { divider }] of Object.entries(paneControls)) {
  const target = pane === "sidebar" ? byId("run-sidebar") : byId("review-panel")
  const widthAt = (event) => {
    const box = target.getBoundingClientRect()
    return pane === "sidebar" ? event.clientX - box.left : box.right - event.clientX
  }
  divider.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return
    event.preventDefault()
    divider.setPointerCapture(event.pointerId)
    divider.focus({ preventScroll: true })
    workspace.dataset.resizing = pane
  })
  divider.addEventListener("pointermove", (event) => {
    if (divider.hasPointerCapture(event.pointerId)) choosePaneWidth(pane, widthAt(event), { save: false })
  })
  divider.addEventListener("lostpointercapture", () => {
    if (workspace.dataset.resizing !== pane) return
    delete workspace.dataset.resizing
    writePaneWidth(paneStore, pane, chosenWidths[pane])
  })
  divider.addEventListener("dblclick", () => {
    choosePaneWidth(pane, undefined)
    announce(`${paneLabels[pane]} width reset`)
  })
  divider.addEventListener("keydown", (event) => {
    if (event.altKey || event.metaKey || event.ctrlKey) return
    const next = paneKeyWidth(pane, shownWidths[pane], event.key, {
      shift: event.shiftKey,
      room: paneRooms()[pane],
    })
    if (next === undefined) return
    event.preventDefault()
    choosePaneWidth(pane, next)
  })
}
new globalThis.ResizeObserver(() => applyPanes()).observe(workspace)
wideScreen.addEventListener("change", applyPanes)
narrowScreen.addEventListener("change", applyPanes)

function setRail(open) {
  const sidebar = byId("run-sidebar")
  const hadFocus = sidebar.contains(document.activeElement)
  workspace.dataset.rail = open ? "open" : "closed"
  applyPanes()
  runToggle.setAttribute("aria-expanded", String(open))
  runToggle.setAttribute("aria-label", open ? "Hide workspace history" : "Show workspace history")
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
  applyPanes()
}

function syncRail() {
  setRail(!narrowScreen.matches)
}

runToggle.addEventListener("click", () => {
  const open = workspace.dataset.rail !== "open"
  setRail(open)
  if (open && narrowScreen.matches) byId("new-chat").focus()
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

byId("search-toggle").addEventListener("click", () => {
  const open = byId("search-row").hidden
  setSearch(open, { focus: open })
  if (!open) byId("search-toggle").focus()
})
byId("rail-search").addEventListener("click", () => openPalette())
byId("rail-new").addEventListener("click", () => navigate("", { focusChat: true }))
byId("rail-runs").addEventListener("click", () => {
  setRunFilter("all")
  setRail(true)
  if (route.chatScreen || route.fresh || route.section) {
    navigate("runs")
    if (narrowScreen.matches) setRail(true)
  }
})
byId("rail-queue").addEventListener("click", openQueue)
byId("rail-project").addEventListener("click", () => navigate("section=project"))
byId("rail-governance").addEventListener("click", () => navigate("section=governance"))
byId("project-switch").addEventListener("click", () => navigate("section=project"))
byId("chat-model-button").addEventListener("click", () => navigate("section=account"))
for (const button of document.querySelectorAll("[data-filter]")) {
  button.addEventListener("click", () => setRunFilter(button.dataset.filter))
}
byId("diff-card").addEventListener("click", () => openReview("changes"))
byId("expand-all").addEventListener("click", () => setAllFiles(true))
byId("collapse-all").addEventListener("click", () => setAllFiles(false))
byId("wrap-lines").addEventListener("click", () => setWrap(byId("wrap-lines").getAttribute("aria-pressed") !== "true"))

function openQueue() {
  setRunFilter("attention")
  setRail(true)
  const pending = queueGroups.find(([title]) => title === "Needs review")?.[1] ?? []
  if (pending.length && !pending.some((item) => item.runId === selectedRun?.runId)) {
    navigate(new URLSearchParams({ run: pending[0].runId }).toString())
  } else if (route.chatScreen || route.fresh || route.section) {
    navigate("runs")
    if (narrowScreen.matches) setRail(true)
  }
}

function setAllFiles(open) {
  for (const block of byId("patch").querySelectorAll(".patch-file")) block.open = open
}

function setWrap(wrap, { persist = true } = {}) {
  byId("wrap-lines").setAttribute("aria-pressed", String(wrap))
  byId("patch").dataset.wrap = String(wrap)
  if (!persist) return
  try {
    globalThis.localStorage.setItem("dax-diff-wrap", wrap ? "1" : "0")
  } catch {
    // The choice still applies for this page.
  }
}
/** The waiting run after the one on screen, wrapping to the first. */
function nextPendingRun() {
  const pending = queueGroups.find(([title]) => title === "Needs review")?.[1] ?? []
  if (!pending.length) return undefined
  const index = pending.findIndex((item) => item.runId === selectedRun?.runId)
  return pending[(index + 1) % pending.length]
}

byId("next-review").addEventListener("click", () => {
  const next = nextPendingRun()
  if (next && next.runId !== selectedRun?.runId) navigate(new URLSearchParams({ run: next.runId }).toString())
  else if (next) toast("This is the only run waiting for review")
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
  applyPanes()
}

byId("review-toggle").addEventListener("click", () => {
  const hide = workspace.dataset.reviewHidden === undefined
  setReviewPanel({ hidden: hide, wide: false })
  if (!hide) tabs.find((tab) => tab.getAttribute("aria-selected") === "true")?.focus()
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
  tab.addEventListener("click", () => selectReviewView(tab.dataset.view))
}
document.querySelector(".review-bar .tabs")?.addEventListener("keydown", (event) => {
  const current = tabs.indexOf(event.target.closest?.('[role="tab"]'))
  if (current === -1) return
  let next
  if (event.key === "ArrowRight") next = (current + 1) % tabs.length
  else if (event.key === "ArrowLeft") next = (current - 1 + tabs.length) % tabs.length
  else if (event.key === "Home") next = 0
  else if (event.key === "End") next = tabs.length - 1
  if (next === undefined) return
  event.preventDefault()
  const target = tabs[next]
  selectReviewView(target.dataset.view)
  target.focus()
})
byId("run-filter").addEventListener("input", () => {
  renderQueue()
  chat.setFilter(byId("run-filter").value)
})
byId("run-filter").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    const first =
      byId("run-list").querySelector(".run-link") ?? byId("chat-list").querySelector(".chat-link")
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
  chat.refresh()
  load()
})
byId("new-chat").addEventListener("click", () => chat.create())
for (const id of ["new-task", "run-new-task"])
  byId(id).addEventListener("click", () => navigate("new", { focusComposer: true }))
for (const link of document.querySelectorAll("[data-composer-route]")) {
  link.href = reviewProjectUrl(link.getAttribute("href"))
  link.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    const destination = link.dataset.composerRoute
    navigate(destination, { focusComposer: destination === "new", focusChat: destination === "" })
  })
}
byId("search-key").textContent = isMac ? "⌘K" : "Ctrl K"
byId("new-chat").title = isMac ? "New chat (⌘⇧Enter)" : "New chat (Ctrl+Shift+Enter)"
globalThis.addEventListener("popstate", () => {
  const previousProject = loadedProjectId
  route = readRoute()
  pendingRouteFocus = true
  if (route.project !== previousProject) {
    loadedProjectId = route.project
    project = undefined
    projectLoaded = false
    clearDraftState()
    syncProjectContext(selectedRun)
    syncProjectNavigationUrls()
    loadProject()
    chat.setProject(undefined, route.project)
    chat.refresh()
  }
  load()
})
globalThis.addEventListener("resize", () => {
  growComposer()
  syncTitleToggle()
})
syncRail()

/* ---------- Theme ---------- */

const workspaceMenu = byId("workspace-menu")
const workspaceMenuButton = byId("workspace-menu-button")
workspaceMenu.addEventListener("toggle", () => {
  workspaceMenuButton.setAttribute("aria-expanded", String(workspaceMenu.matches(":popover-open")))
})
for (const link of workspaceMenu.querySelectorAll("[data-workspace-section]")) {
  link.href = reviewProjectUrl(link.getAttribute("href"))
  link.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    workspaceMenu.hidePopover()
    navigate("section=" + link.dataset.workspaceSection)
  })
}
byId("workspace-review-queue").addEventListener("click", () => {
  workspaceMenu.hidePopover()
  workspaceMenuButton.focus()
  openQueue()
})
byId("workspace-help").addEventListener("click", () => {
  workspaceMenu.hidePopover()
  workspaceMenuButton.focus()
  openShortcuts()
})

themeButton.addEventListener("click", () => {
  theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark"
  renderTheme()
  try {
    globalThis.localStorage.setItem(themeKey, theme)
  } catch {
    // The change still applies for the current page.
  }
})

/* ---------- Keyboard ---------- */

/* ---------- Command palette and shortcuts ---------- */

const palette = byId("palette")
const paletteInput = byId("palette-input")
const paletteList = byId("palette-list")
let paletteItems = []
let paletteIndex = 0
let paletteReturn

function paletteCommands() {
  const dark = document.documentElement.dataset.theme !== "light"
  const pending = queueGroups.find(([title]) => title === "Needs review")?.[1] ?? []
  const commands = [
    { label: "New chat", keywords: "start conversation message", icon: "compose", run: () => chat.create() },
    {
      label: "New task",
      keywords: "start governed worker run",
      icon: "shield",
      run: () => navigate("new", { focusComposer: true }),
    },
    ...(pending.length
      ? [
          {
            label: "Next review",
            keywords: "approve pending queue",
            icon: "inbox",
            run: () => byId("next-review").click(),
          },
        ]
      : []),
    { label: "Open review queue", keywords: "pending approvals waiting", icon: "inbox", run: openQueue },
    {
      label: "Show all runs",
      keywords: "history list",
      icon: "list",
      run: () => byId("rail-runs").click(),
    },
    ...Object.entries(sections).map(([section, info]) => ({
      label: "Open " + info.title,
      keywords: info.summary,
      icon: info.icon,
      run: () => navigate("section=" + section),
    })),
    {
      label: "Open workspace menu",
      keywords: "account settings projects help",
      icon: "info",
      run: () => workspaceMenuButton.click(),
    },
    {
      label: dark ? "Switch to light theme" : "Switch to dark theme",
      keywords: "theme appearance mode",
      icon: dark ? "sun" : "moon",
      run: () => byId("theme").click(),
    },
    { label: "Refresh", keywords: "reload update", icon: "refresh", run: () => byId("refresh").click() },
    { label: "Keyboard shortcuts", keywords: "help keys", icon: "keyboard", run: openShortcuts },
  ]
  if (selectedRun) {
    commands.splice(
      2,
      0,
      { label: "View changes", keywords: "diff patch review", icon: "panel", run: () => openReview("changes") },
      { label: "View checks", keywords: "tests verification", icon: "check-circle", run: () => openReview("checks") },
      { label: "Copy run ID", keywords: "clipboard identifier", icon: "copy", run: () => byId("copy-run-id").click() },
    )
    if (wideScreen.matches) {
      const hidden = workspace.dataset.reviewHidden !== undefined
      commands.push({
        label: hidden ? "Show review panel" : "Hide review panel",
        keywords: "panel sidebar right",
        icon: "panel",
        run: () => byId("review-toggle").click(),
      })
    }
  }
  return commands
}

function renderPalette() {
  const query = paletteInput.value.trim()
  const actions = rankCommands(query, paletteCommands()).map((command) => ({ ...command, kind: "Actions" }))
  const runs = queueGroups
    .flatMap(([, items]) => items)
    .filter((item) => query && matchesFilter(item, query))
    .slice(0, 8)
    .map((item) => ({
      kind: "Runs",
      label: item.title || item.runId,
      detail: statusLabel(item.status),
      tone: statusTone(item.status),
      run: () => navigate(new URLSearchParams({ run: item.runId }).toString()),
    }))
  const conversations = chat
    .items()
    .filter((item) => query && item.title.toLowerCase().includes(query.toLowerCase()))
    .slice(0, 8)
    .map((item) => ({ kind: "Conversations", label: item.title, icon: "sparkle", run: () => chat.openItem(item.id) }))
  paletteItems = [...conversations, ...runs, ...actions]
  paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1))
  paletteList.replaceChildren()
  let group
  for (const [index, item] of paletteItems.entries()) {
    if (item.kind !== group) {
      group = item.kind
      const heading = node("li", group, "palette-group")
      heading.setAttribute("role", "presentation")
      paletteList.append(heading)
    }
    const option = node("li", undefined, "palette-option")
    option.id = `palette-option-${index}`
    option.setAttribute("role", "option")
    option.setAttribute("aria-selected", String(index === paletteIndex))
    if (item.tone) option.dataset.tone = item.tone
    if (item.icon) option.append(icon(item.icon))
    else {
      const dot = node("span", undefined, "status-dot")
      dot.setAttribute("aria-hidden", "true")
      option.append(dot)
    }
    option.append(node("span", item.label, "palette-label"))
    if (item.detail) option.append(node("span", item.detail, "palette-detail"))
    option.addEventListener("pointermove", () => selectPalette(index, false))
    option.addEventListener("click", () => runPalette(index))
    paletteList.append(option)
  }
  if (!paletteItems.length) {
    const empty = node("li", "No matching conversations, runs or actions.", "palette-empty")
    empty.setAttribute("role", "presentation")
    paletteList.append(empty)
  }
  paletteInput.setAttribute("aria-activedescendant", paletteItems.length ? `palette-option-${paletteIndex}` : "")
}

function selectPalette(index, scroll = true) {
  if (!paletteItems.length) return
  paletteIndex = (index + paletteItems.length) % paletteItems.length
  for (const option of paletteList.querySelectorAll(".palette-option")) {
    option.setAttribute("aria-selected", String(option.id === `palette-option-${paletteIndex}`))
  }
  paletteInput.setAttribute("aria-activedescendant", `palette-option-${paletteIndex}`)
  if (scroll) byId(`palette-option-${paletteIndex}`)?.scrollIntoView({ block: "nearest" })
}

function runPalette(index) {
  const item = paletteItems[index]
  if (!item) return
  paletteReturn = undefined
  palette.close()
  item.run()
}

function openPalette() {
  if (palette.open) return
  closeScope({ focusTrigger: false })
  paletteReturn = document.activeElement
  paletteInput.value = ""
  paletteIndex = 0
  renderPalette()
  palette.showModal()
  paletteInput.focus()
}

paletteInput.addEventListener("input", () => {
  paletteIndex = 0
  renderPalette()
})
paletteInput.addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown") selectPalette(paletteIndex + 1)
  else if (event.key === "ArrowUp") selectPalette(paletteIndex - 1)
  else if (event.key === "Enter") runPalette(paletteIndex)
  else return
  event.preventDefault()
})
palette.addEventListener("close", () => {
  if (paletteReturn?.isConnected) paletteReturn.focus()
})
palette.addEventListener("click", (event) => {
  if (event.target === palette) palette.close()
})

const shortcutSheet = byId("shortcuts")

function openShortcuts() {
  if (shortcutSheet.open) return
  const list = byId("shortcut-list")
  list.replaceChildren()
  for (const [key, label] of shortcuts) list.append(node("dt", key), node("dd", label))
  shortcutSheet.showModal()
  byId("shortcuts-close").focus()
}

byId("shortcuts-close").addEventListener("click", () => shortcutSheet.close())
shortcutSheet.addEventListener("click", (event) => {
  if (event.target === shortcutSheet) shortcutSheet.close()
})

function isTyping(target) {
  return (
    target instanceof globalThis.HTMLElement &&
    (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
  )
}

document.addEventListener("keydown", (event) => {
  if (palette.open || shortcutSheet.open) return
  if (workspaceMenu.matches(":popover-open")) {
    if (event.key === "Escape") {
      event.preventDefault()
      workspaceMenu.hidePopover()
      workspaceMenuButton.focus()
    }
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key === "Enter" && !event.isComposing) {
    event.preventDefault()
    chat.create()
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault()
    openPalette()
    return
  }
  if (event.key === "?" && !isTyping(event.target)) {
    event.preventDefault()
    openShortcuts()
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

try {
  setWrap(globalThis.localStorage.getItem("dax-diff-wrap") !== "0", { persist: false })
} catch {
  setWrap(true, { persist: false })
}
byId("template-toggle").addEventListener("click", () => setTemplateMenu(byId("templates").hidden))
byId("templates").addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault()
    event.stopPropagation()
    setTemplateMenu(false)
    byId("template-toggle").focus()
  }
})
document.addEventListener("pointerdown", (event) => {
  if (byId("templates").hidden) return
  if (event.target.closest?.("#templates, #template-toggle")) return
  setTemplateMenu(false)
})
byId("worked").addEventListener("toggle", (event) => {
  workedOpen = event.currentTarget.open
})
byId("filter-toggle").addEventListener("click", () => {
  const filters = byId("run-filters")
  const open = filters.hidden
  filters.hidden = !open
  byId("filter-toggle").setAttribute("aria-expanded", String(open))
  if (!open && runFilter !== "all") setRunFilter("all")
})
document.addEventListener("keydown", (event) => {
  if (!event.altKey || event.metaKey || event.ctrlKey || palette.open) return
  const view = { Digit1: "changes", Digit2: "checks", Digit3: "approval", Digit4: "inspector" }[event.code]
  if (!view || byId("review-panel").hidden) return
  event.preventDefault()
  openReview(view)
})
for (const key of document.querySelectorAll(".tab-key")) {
  key.textContent = key.textContent.replace("⌥", isMac ? "⌥" : "Alt+")
  const button = key.closest("button")
  if (button) button.title = `Shortcut: ${key.textContent}`
}

renderTemplates()
syncRailCurrent()
syncComposer()
growComposer()
loadProject()
chat.refresh()
load()
