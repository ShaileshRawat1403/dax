/* global document, location */
const byId = (id) => document.getElementById(id)
const tabs = [...document.querySelectorAll("[data-view]")]
const requestedRun = new URLSearchParams(location.search).get("run")
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
const statusLabels = {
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
}
let downloadUrl
let canStartTask = false
let startingTask = false
let selectedRunStatus
let queueGroups = []
let selectedQueueRun
let modelOptions

function node(tag, text, className) {
  const element = document.createElement(tag)
  if (text !== undefined) element.textContent = text
  if (className) element.className = className
  return element
}

function date(value) {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? dateFormat.format(parsed) : ""
}

function label(status) {
  return statusLabels[status] ?? status.replaceAll("_", " ")
}

function badge(status) {
  const element = node("span", label(status), "pill")
  element.dataset.status = status
  return element
}

function panel(heading, status) {
  const element = node("div", undefined, "panel")
  const header = node("div", undefined, "panel-head")
  header.append(node("h2", heading))
  if (status) header.append(badge(status))
  const body = node("div", undefined, "inset")
  element.append(header, body)
  return { element, body }
}

async function read(path) {
  const response = await fetch(path, { headers: { Accept: "application/json" }, cache: "no-store" })
  if (response.status === 404) throw new Error("Run not found in this project.")
  if (!response.ok) throw new Error(`DAX could not load this data (HTTP ${response.status}).`)
  return response.json()
}

function renderQueue() {
  const nav = byId("run-list")
  const filter = byId("run-filter").value.trim().toLowerCase()
  nav.replaceChildren()
  for (const [title, groupItems] of queueGroups) {
    const items = groupItems.filter((item) => `${item.title ?? ""} ${item.runId}`.toLowerCase().includes(filter))
    if (items.length === 0) continue
    const group = node("section", undefined, "run-group")
    group.append(node("h3", title))
    for (const item of items) {
      const link = node("a", undefined, "run-link")
      link.href = "/review?" + new URLSearchParams({ run: item.runId })
      if (item.runId === selectedQueueRun) link.setAttribute("aria-current", "page")
      link.append(
        node("strong", item.title || item.runId),
        node("small", [label(item.status), date(item.updatedAt)].filter(Boolean).join(" · ")),
      )
      group.append(link)
    }
    nav.append(group)
  }
  if (filter && nav.childElementCount === 0) nav.append(node("p", "No matching runs.", "inset hint"))
}

function visiblePath(path) {
  return path.replace(/[\p{Cc}\p{Cf}]/gu, (character) => `\\u{${character.codePointAt(0).toString(16).toUpperCase()}}`)
}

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
  if (run.changes.length) {
    const list = node("ul", undefined, "files")
    for (const file of run.changes) list.append(node("li", visiblePath(file)))
    const more = run.changeCount - run.changes.length
    if (more > 0) list.append(node("li", `+${more} more in the patch`))
    const wrap = node("div", undefined, "inset")
    wrap.append(node("p", "Changed files", "hint"), list)
    files.append(wrap)
  }

  if (!run.patch) {
    patch.append(node("p", "This run has no saved patch.", "inset hint"))
    return
  }

  downloadUrl = URL.createObjectURL(new Blob([run.patch], { type: "application/octet-stream" }))
  download.href = downloadUrl
  download.hidden = false

  const preview = run.patch.slice(0, 250_000)
  const sections = preview.split(/\n(?=diff --git )/)
  for (const [index, section] of sections.entries()) {
    const block = node("details", undefined, "patch-file")
    const heading = section.split("\n", 1)[0]
    const hasHeading = heading.startsWith("diff --git ")
    block.append(node("summary", hasHeading ? heading.slice(11) : "Patch"))
    const code = node("pre", undefined, "patch-code")
    code.tabIndex = 0
    code.setAttribute("aria-label", "Patch text")
    function populate() {
      if (!block.open || code.hasChildNodes()) return
      const fragment = document.createDocumentFragment()
      for (const line of (hasHeading ? section.slice(heading.length + 1) : section).split("\n")) {
        const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith("@@") ? "hunk" : ""
        fragment.append(node("span", line, `line ${kind}`))
      }
      code.append(fragment)
    }
    block.append(code)
    block.open = index === 0
    populate()
    block.addEventListener("toggle", populate)
    patch.append(block)
  }
  if (preview.length < run.patch.length) {
    patch.append(node("p", "Preview shortened. Download the saved patch to see it in full.", "inset hint"))
  }
}

function renderChecks(verification) {
  const section = byId("checks")
  section.replaceChildren()
  if (verification.checks.length === 0) {
    section.append(node("p", "No check results were recorded for this run.", "callout"))
  }
  for (const check of verification.checks) {
    const { element, body } = panel(check.label, check.status)
    body.append(node("pre", check.command, "output"))
    const exitCode = check.exitCode === null ? "" : ` · Exit ${check.exitCode}`
    body.append(node("p", `${check.required ? "Required" : "Optional"} · ${check.durationMs} ms${exitCode}`, "hint"))
    for (const [title, output] of [
      ["Standard output", check.stdoutPreview],
      ["Standard error", check.stderrPreview],
    ]) {
      if (!output) continue
      body.append(node("p", title, "hint"), node("pre", output, "output"))
    }
    section.append(element)
  }
  if (verification.checksOmittedCount) {
    section.append(
      node("p", `${verification.checksOmittedCount} additional check results are outside this view.`, "inset hint"),
    )
  }
}

function renderApprovals(run) {
  const section = byId("approval")
  section.replaceChildren()
  if (!run.approvals.length) section.append(node("p", "No patch approval was requested.", "callout"))
  for (const approval of run.approvals) {
    const { element, body } = panel(approval.title || "Patch approval", approval.status)
    if (approval.reason) body.append(node("p", approval.reason, "hint"))
    if (approval.expectedConsequence) body.append(node("p", approval.expectedConsequence))
    if (approval.status === "pending") {
      body.append(
        node("p", "Open this approval in the DAX CLI.", "hint"),
        node("pre", `dax approvals --session ${run.runId}`, "output"),
      )
    }
    section.append(element)
  }
}

function renderRun(run) {
  selectedRunStatus = run.status
  byId("intent").textContent = run.intent || "Worker run"
  byId("repository").textContent = run.repository || ""
  byId("status").replaceWith(Object.assign(badge(run.status), { id: "status" }))
  byId("run-id").textContent = run.runId
  const created = byId("created")
  created.textContent = date(run.createdAt)
  created.dateTime = run.createdAt
  const error = byId("run-error")
  error.hidden = !run.error
  error.textContent = run.error ? [run.error.code, run.error.message].filter(Boolean).join("\n") : ""
  byId("change-count").textContent = String(run.changeCount)
  byId("check-count").textContent = String(run.verification.checks.length + run.verification.checksOmittedCount)
  renderPatch(run)
  renderChecks(run.verification)
  renderApprovals(run)
  byId("notice").hidden = true
  byId("review").hidden = false
}

function showNotice(message) {
  selectedRunStatus = undefined
  const notice = byId("notice")
  notice.textContent = message
  notice.hidden = false
  byId("review").hidden = true
}

async function load() {
  const button = byId("refresh")
  const queueStatus = byId("queue-status")
  button.disabled = true
  try {
    let selected = requestedRun
    try {
      const overview = await read("/review/runs")
      const pending = overview.activeRuns.filter((run) => run.status === "waiting_approval")
      const active = overview.activeRuns.filter((run) => run.status !== "waiting_approval")
      selected ??= pending[0]?.runId ?? active[0]?.runId ?? overview.recentRuns[0]?.runId
      queueStatus.textContent = pending.length ? `${pending.length} awaiting review` : "No runs awaiting review"
      queueGroups = [
        ["Needs review", pending],
        ["In progress", active],
        ["Recent", overview.recentRuns],
      ]
      selectedQueueRun = selected
      renderQueue()
    } catch {
      queueStatus.textContent = "Could not load worker runs."
      queueGroups = []
      renderQueue()
      if (!selected) throw new Error("Could not load the review workspace. Refresh to try again.")
    }
    if (!selected) {
      showNotice("No worker runs in this project yet. Start one in DAX to see its changes and checks here.")
      return
    }
    const run = await read("/review/runs/" + encodeURIComponent(selected))
    if (run.kind !== "worker_review") {
      const message =
        run.kind === "not_worker"
          ? "This run is not a worker run."
          : `DAX could not read a canonical worker review (${run.reason}).`
      showNotice(message)
      return
    }
    renderRun(run)
  } catch (error) {
    showNotice(error.message)
  } finally {
    button.disabled = false
  }
}

for (const tab of tabs) {
  tab.addEventListener("click", () => {
    for (const item of tabs) {
      item.setAttribute("aria-pressed", String(item === tab))
      byId(item.dataset.view).hidden = item !== tab
    }
  })
}
const taskDialog = byId("task-dialog")
const taskWorker = byId("task-worker")
const taskModel = byId("task-model")
const startTask = byId("start-task")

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

async function openTask() {
  if (taskDialog.open) return
  const access = byId("task-access")
  canStartTask = false
  syncTaskAvailability()
  byId("task-error").hidden = true
  access.hidden = false
  access.textContent = "Loading project…"
  taskDialog.showModal()
  refreshModels()
  try {
    const project = await read("/review/project")
    byId("task-repository").textContent = project.git ? project.repository : ""
    canStartTask = project.git && project.canStartRuns
    access.hidden = canStartTask
    if (!project.git) access.textContent = "Open dax web from a Git repository to start a task."
    else if (!project.canStartRuns)
      access.textContent = "Start dax web with DAX_SERVER_PASSWORD configured to launch tasks from this workspace."
  } catch {
    access.textContent = "DAX could not load the project. Close the form and reopen it to try again."
  } finally {
    syncTaskAvailability()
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

byId("run-filter").addEventListener("input", renderQueue)
byId("refresh").addEventListener("click", load)
byId("new-task").addEventListener("click", openTask)
byId("cancel-task").addEventListener("click", () => taskDialog.close())
taskDialog.addEventListener("cancel", (event) => {
  if (startingTask) event.preventDefault()
})
taskWorker.addEventListener("change", refreshModels)
taskModel.addEventListener("change", syncTaskAvailability)

setInterval(() => {
  if (document.hidden || taskDialog.open || byId("refresh").disabled) return
  if (["created", "compiled", "queued", "running"].includes(selectedRunStatus)) load()
}, 5_000)
load()
