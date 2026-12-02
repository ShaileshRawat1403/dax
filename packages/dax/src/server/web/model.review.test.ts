import { expect, test } from "bun:test"
import * as model from "./model.review.js"

test("the visit briefing counts only distinct updated runs with operator outcomes", () => {
  const runs = [
    { runId: "review", status: "waiting_approval", updatedAt: "2026-11-29T10:00:01Z" },
    { runId: "review", status: "waiting_approval", updatedAt: "2026-11-29T10:00:01Z" },
    { runId: "old", status: "completed", updatedAt: "2026-11-29T09:00:00Z" },
    { runId: "new", status: "failed", updatedAt: "2026-11-29T10:10:00Z" },
    { runId: "active", status: "running", updatedAt: "2026-11-29T10:12:00Z" },
  ]
  expect(model.visitBriefing(runs, undefined)).toEqual([])
  expect(model.visitBriefing(runs, Date.parse("2026-11-29T10:00:00Z"))).toEqual(["1 ready for review", "1 failed"])
})

const patch = [
  "diff --git a/src/retry.ts b/src/retry.ts",
  "index 1111111..2222222 100644",
  "--- a/src/retry.ts",
  "+++ b/src/retry.ts",
  "@@ -1,3 +1,4 @@",
  "-export const attempts = 1",
  "+export const attempts = 3",
  "+export const backoff = 100",
  " export const name = 'retry'",
  "diff --git a/test/retry.test.ts b/test/retry.test.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/test/retry.test.ts",
  "@@ -0,0 +1 @@",
  "+test('retries', () => {})",
  "",
].join("\n")

const at = (minute: number) => `2026-11-29T10:${String(minute).padStart(2, "0")}:00.000Z`
const reviewRun = {
  runId: "ses_review",
  status: "waiting_approval",
  createdAt: at(0),
  changeCount: 2,
  patch,
  error: null,
  verification: {
    checks: [
      { status: "passed", label: "Unit tests" },
      { status: "passed", label: "Types" },
    ],
    checksOmittedCount: 0,
  },
  approvals: [{ status: "pending", title: "Approve governed worker changes" }],
  activity: [
    { eventType: "contract_compiled", occurredAt: at(0) },
    { eventType: "execution_queued", occurredAt: at(0) },
    { eventType: "execution_started", occurredAt: at(1) },
    { eventType: "worker_sandbox_recorded", occurredAt: at(1) },
    { eventType: "mutation_recorded", occurredAt: at(4) },
    { eventType: "verification_recorded", occurredAt: at(5) },
    { eventType: "draft_created", occurredAt: at(5) },
    { eventType: "approval_requested", occurredAt: at(6) },
  ],
}

test("splitPatch reports per-file paths, status, line counts, and gutter numbers", () => {
  const { files, truncated } = model.splitPatch(patch)
  expect(truncated).toBe(false)
  expect(files.map((file: { path: string }) => file.path)).toEqual(["src/retry.ts", "test/retry.test.ts"])
  expect(files[0]).toMatchObject({ status: "modified", added: 2, removed: 1 })
  expect(files[1]).toMatchObject({ status: "added", added: 1, removed: 0 })
  // File headers are not counted or rendered as additions and deletions.
  expect(files[0].body[0]).toEqual({ kind: "hunk", text: "@@ -1,3 +1,4 @@" })
  expect(files[0].body.slice(1)).toEqual([
    { kind: "del", text: "-export const attempts = 1", old: 1 },
    { kind: "add", text: "+export const attempts = 3", new: 1 },
    { kind: "add", text: "+export const backoff = 100", new: 2 },
    { kind: "", text: " export const name = 'retry'", old: 2, new: 3 },
  ])
  expect(model.splitPatch(patch, 40).truncated).toBe(true)
  expect(model.splitPatch(null).files).toEqual([])
})

test("milestones condense a pending review into four steps with one current step", () => {
  const steps = model.milestones(reviewRun)
  expect(steps.map((step: { key: string; state: string }) => [step.key, step.state])).toEqual([
    ["created", "done"],
    ["worker", "done"],
    ["checks", "done"],
    ["review", "current"],
  ])
  expect(steps[1].detail).toBe("Changed 2 files")
  expect(steps[2].detail).toBe("All 2 checks passed")
  expect(steps[3].detail).toContain("DAX CLI")
})

test("milestones show running, failed, and completed runs without fabricated steps", () => {
  const running = model.milestones({
    ...reviewRun,
    status: "running",
    patch: null,
    changeCount: 0,
    approvals: [],
    verification: { checks: [], checksOmittedCount: 0 },
    activity: reviewRun.activity.slice(0, 4),
  })
  expect(running.map((step: { state: string }) => step.state)).toEqual(["done", "current", "upcoming", "upcoming"])

  const failed = model.milestones({
    ...reviewRun,
    status: "failed",
    patch: null,
    approvals: [],
    error: { code: "execution_error", message: "worker missing" },
    verification: { checks: [], checksOmittedCount: 0 },
    activity: [
      { eventType: "contract_compiled", occurredAt: at(0) },
      { eventType: "run_failed", occurredAt: at(1) },
    ],
  })
  expect(failed.map((step: { key: string; state: string }) => [step.key, step.state])).toEqual([
    ["created", "done"],
    ["outcome", "failed"],
  ])
  expect(failed[1].detail).toBe("execution error")

  const completed = model.milestones({
    ...reviewRun,
    status: "completed",
    approvals: [{ status: "approved" }],
    activity: [
      ...reviewRun.activity,
      { eventType: "approval_resolved", occurredAt: at(7) },
      { eventType: "workflow_completed", occurredAt: at(8) },
    ],
  })
  expect(completed.at(-2)).toMatchObject({ key: "review", state: "done", detail: "Approved" })
  expect(completed.at(-1)).toMatchObject({ key: "outcome", state: "done" })
})

test("runSummary points a pending review at the CLI approval command", () => {
  expect(model.runSummary(reviewRun)).toMatchObject({
    tone: "attention",
    title: "Ready for your review",
    detail: "2 files changed · All 2 checks passed",
    review: true,
    approvalCommand: "dax approvals --session ses_review",
  })
  const failedChecks = model.checkSummary({
    checks: [{ status: "failed" }, { status: "passed" }],
    checksOmittedCount: 1,
  })
  expect(failedChecks).toMatchObject({ failed: 1, total: 3, tone: "bad", text: "1 of 3 checks failed" })
})

test("formatWhen keeps list timestamps short and the full date in the tooltip", () => {
  const now = Date.parse("2026-11-29T10:30:00.000Z")
  expect(model.formatWhen("2026-11-29T10:29:40.000Z", now, "en-US").text).toBe("just now")
  expect(model.formatWhen("2026-11-29T10:18:00.000Z", now, "en-US").text).toBe("12 min ago")
  expect(model.formatWhen("2025-03-02T10:00:00.000Z", now, "en-US").text).toMatch(/2025/)
  expect(model.formatWhen("2026-11-29T10:18:00.000Z", now, "en-US").title).toMatch(/2026/)
  expect(model.formatWhen("not a date", now)).toEqual({ text: "", title: "" })
})

test("run search matches every word against title, ID, and status label", () => {
  const item = { runId: "ses_abc123", title: "Retry transient failures", status: "waiting_approval" }
  expect(model.matchesFilter(item, "retry review")).toBe(true)
  expect(model.matchesFilter(item, "ABC123")).toBe(true)
  expect(model.matchesFilter(item, "retry completed")).toBe(false)
  expect(model.visiblePath("a‮b.ts")).toBe("a\\u{202E}b.ts")
})

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd,
  })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`)
  return result.stdout.toString()
}

test("splitPatch reads exact paths from a real Git patch with quoted, Unicode, and duplicate names", async () => {
  const { mkdtemp, mkdir, writeFile, rm, rename } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const root = await mkdtemp(path.join(tmpdir(), "dax-web-patch-"))
  try {
    // Quotes and tabs are not valid in Windows file names.
    const portable = process.platform !== "win32"
    const original = [
      "src/util.ts",
      "lib/util.ts",
      "docs/naïve café.md",
      "sp ace/file name.ts",
      "old/ünïcode.ts",
      "gone/ß.ts",
      ...(portable ? ['notes/say "hi".txt', "notes/tab\there.ts"] : []),
    ]
    git(root, "init", "--quiet")
    for (const name of original) {
      await mkdir(path.join(root, path.dirname(name)), { recursive: true })
      await writeFile(path.join(root, name), `${name}\nline two\nline three\n`)
    }
    git(root, "add", "-A")
    git(root, "commit", "--quiet", "-m", "base")
    for (const name of original.filter((name) => !name.startsWith("old/") && !name.startsWith("gone/"))) {
      await writeFile(path.join(root, name), `${name}\nline two changed\nline three\n`)
    }
    await mkdir(path.join(root, "new"))
    await rename(path.join(root, "old/ünïcode.ts"), path.join(root, "new/ünïcode.ts"))
    await rm(path.join(root, "gone/ß.ts"))
    await writeFile(path.join(root, "ícon.bin"), new Uint8Array([0, 1, 2, 3]))
    git(root, "add", "-A")

    const expected = [
      "src/util.ts",
      "lib/util.ts",
      "docs/naïve café.md",
      "sp ace/file name.ts",
      "new/ünïcode.ts",
      "gone/ß.ts",
      "ícon.bin",
      ...(portable ? ['notes/say "hi".txt', "notes/tab\there.ts"] : []),
    ].sort()
    for (const quotePath of ["true", "false"]) {
      const patch = git(root, "-c", `core.quotePath=${quotePath}`, "diff", "--cached", "--find-renames")
      const { files } = model.splitPatch(patch)
      const paths = files.map((file: { path: string }) => file.path)
      expect(paths.toSorted()).toEqual(expected)
      expect(paths).not.toContain("Patch")
      const byPath = new Map(files.map((file: { path: string }) => [file.path, file]))
      expect(byPath.get("new/ünïcode.ts")).toMatchObject({
        status: "renamed",
        previousPath: "old/ünïcode.ts",
        body: [{ kind: "meta", text: "Renamed from old/ünïcode.ts" }],
      })
      expect(byPath.get("gone/ß.ts")).toMatchObject({ status: "deleted", removed: 3 })
      expect(byPath.get("ícon.bin")).toMatchObject({ status: "added", added: 0 })
      expect(byPath.get("src/util.ts")).toMatchObject({ added: 1, removed: 1 })
      expect(byPath.get("lib/util.ts")).toMatchObject({ added: 1, removed: 1 })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("readGitPath decodes Git C-quoted names", () => {
  expect(model.readGitPath('"a/say \\"hi\\".txt" "b/x"')).toEqual({ name: 'a/say "hi".txt', rest: ' "b/x"' })
  expect(model.readGitPath('"a/na\\303\\257ve\\tx"')).toEqual({ name: "a/naïve\tx", rest: "" })
  expect(model.readGitPath("a/plain")).toBeUndefined()
})

const composed = "caf\u00e9.md"
const decomposed = "cafe\u0301.md"

test("matchSections uses exact paths and falls back to NFC only for a unique pair", () => {
  const sections = [{ path: composed }, { path: decomposed }, { path: "src/util.ts" }]
  const both = model.matchSections([composed, decomposed, "src/util.ts"], sections)
  expect(both.get(composed)).toBe(sections[0])
  expect(both.get(decomposed)).toBe(sections[1])
  expect(both.get("src/util.ts")).toBe(sections[2])

  // A change list recorded in the other normalization still finds its only counterpart.
  const single = model.matchSections([composed], [{ path: decomposed }])
  expect(single.get(composed)?.path).toBe(decomposed)

  // "\u00c5", "A\u030a" and the Angstrom sign "\u212b" are distinct names with one NFC form.
  const ringed = "\u00c5.md"
  const ringedDecomposed = "A\u030a.md"
  const angstrom = "\u212b.md"
  // Two NFC-equal candidates are ambiguous, so nothing is guessed.
  expect(model.matchSections([ringed], [{ path: ringedDecomposed }, { path: angstrom }]).size).toBe(0)
  // Two unmatched changes competing for one section are ambiguous too.
  expect(model.matchSections([ringedDecomposed, angstrom], [{ path: ringed }]).size).toBe(0)
  // An exact match claims its section before any fallback is considered.
  const claimed = model.matchSections([ringed, angstrom], [{ path: ringed }, { path: ringedDecomposed }])
  expect(claimed.get(ringed)?.path).toBe(ringed)
  expect(claimed.get(angstrom)?.path).toBe(ringedDecomposed)
})

test("splitPatch keeps composed and decomposed names from real Git as distinct sections", async () => {
  const { mkdtemp, writeFile, readdir, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const root = await mkdtemp(path.join(tmpdir(), "dax-web-nfc-"))
  try {
    git(root, "init", "--quiet")
    await writeFile(path.join(root, composed), "composed\n")
    await writeFile(path.join(root, decomposed), "decomposed\n")
    // Normalization-insensitive file systems (macOS by default) store one file.
    if ((await readdir(root)).filter((name) => name.endsWith(".md")).length !== 2) return
    git(root, "add", "-A")
    git(root, "commit", "--quiet", "-m", "base")
    await writeFile(path.join(root, composed), "composed changed\n")
    await writeFile(path.join(root, decomposed), "decomposed changed\n")
    git(root, "add", "-A")
    for (const quotePath of ["true", "false"]) {
      const { files } = model.splitPatch(git(root, "-c", `core.quotePath=${quotePath}`, "diff", "--cached"))
      const paths = files.map((file: { path: string }) => file.path)
      expect(paths.toSorted()).toEqual([composed, decomposed].toSorted())
      const matches = model.matchSections([composed, decomposed], files)
      expect(matches.get(composed)?.path).toBe(composed)
      expect(matches.get(decomposed)?.path).toBe(decomposed)
      expect(matches.get(composed)?.body.at(-1).text).toBe("+composed changed")
      expect(matches.get(decomposed)?.body.at(-1).text).toBe("+decomposed changed")
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("splitPatch states binary and mode-only changes from real Git patches", async () => {
  const { mkdtemp, writeFile, chmod, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const root = await mkdtemp(path.join(tmpdir(), "dax-web-binary-"))
  try {
    const modes = process.platform !== "win32"
    git(root, "init", "--quiet")
    await writeFile(path.join(root, "data.bin"), new Uint8Array([0, 1, 2, 3]))
    await writeFile(path.join(root, "gone.bin"), new Uint8Array([0, 9, 9]))
    await writeFile(path.join(root, "run.sh"), "echo hi\n")
    git(root, "add", "-A")
    git(root, "commit", "--quiet", "-m", "base")
    await writeFile(path.join(root, "data.bin"), new Uint8Array([0, 7, 7, 7, 7]))
    await writeFile(path.join(root, "new.bin"), new Uint8Array([0, 5]))
    git(root, "rm", "--quiet", "gone.bin")
    if (modes) await chmod(path.join(root, "run.sh"), 0o755)
    git(root, "add", "-A")

    for (const [patch, data] of [
      [git(root, "diff", "--cached", "--binary"), "The saved patch includes the binary data."],
      [git(root, "diff", "--cached"), "The saved patch records the change without the binary data."],
    ]) {
      expect(patch).toContain(data.includes("includes") ? "GIT binary patch" : "Binary files")
      const files = new Map(model.splitPatch(patch).files.map((file: { path: string }) => [file.path, file]))
      expect(files.get("data.bin")).toMatchObject({
        binary: true,
        status: "modified",
        body: [{ kind: "meta", text: `Binary content changed. ${data}` }],
      })
      expect(files.get("new.bin")).toMatchObject({
        binary: true,
        status: "added",
        body: [{ kind: "meta", text: `Binary file added. ${data}` }],
      })
      expect(files.get("gone.bin")).toMatchObject({
        binary: true,
        status: "deleted",
        body: [{ kind: "meta", text: `Binary file deleted. ${data}` }],
      })
      if (modes) {
        expect(files.get("run.sh")).toMatchObject({
          binary: false,
          body: [{ kind: "meta", text: "Mode changed from 100644 to 100755" }],
        })
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("createLatest lets only the most recent request finish rendering", () => {
  const latest = model.createLatest()
  const first = latest.start()
  expect(latest.busy).toBe(true)
  const second = latest.start()
  expect(first.signal.aborted).toBe(true)
  expect(first.isCurrent()).toBe(false)
  expect(second.isCurrent()).toBe(true)
  first.finish()
  expect(latest.busy).toBe(true)
  second.finish()
  expect(latest.busy).toBe(false)
})

test("milestones report how long the worker and checks took", () => {
  const steps = model.milestones({
    ...reviewRun,
    verification: {
      checks: [
        { status: "passed", label: "Unit tests", durationMs: 1500 },
        { status: "passed", label: "Types", durationMs: 2500 },
      ],
      checksOmittedCount: 0,
    },
  })
  const byKey: Record<string, { duration?: number }> = Object.fromEntries(
    steps.map((step: { key: string; duration?: number }) => [step.key, step]),
  )
  // Worker started at minute 1 and recorded changes at minute 4.
  expect(byKey.worker?.duration).toBe(3 * 60_000)
  expect(byKey.checks?.duration).toBe(4000)
  expect(model.formatDuration(byKey.worker?.duration ?? 0)).toBe("3 min 0 s")

  const running = model.milestones(
    { ...reviewRun, status: "running", patch: null, approvals: [], activity: reviewRun.activity.slice(0, 3) },
    Date.parse(at(3)),
  )
  expect(running.find((step: { key: string }) => step.key === "worker")).toMatchObject({
    state: "current",
    duration: 2 * 60_000,
  })
})

test("templates only suggest checks DAX accepts", async () => {
  const { isWhitelistedVerificationCommand } = await import("@/tool/shell-whitelist")
  expect(model.taskTemplates.length).toBeGreaterThan(2)
  for (const template of model.taskTemplates) {
    expect(template.task.length).toBeGreaterThan(3)
    expect(template.paths.length).toBeGreaterThan(0)
    for (const check of template.checks) expect(isWhitelistedVerificationCommand(check)).toBe(true)
  }
})

test("lines, diffTotals, and recent scopes stay small and unique", () => {
  expect(model.lines(" src/** \n\nsrc/**\ntest/**")).toEqual(["src/**", "test/**"])
  expect(model.diffTotals(model.splitPatch(patch).files)).toEqual({ files: 2, added: 3, removed: 1, binary: 0 })
  let recent: Array<{ paths: string[]; checks: string[] }> = []
  for (let index = 0; index < 8; index++)
    recent = model.addRecentScope(recent, { paths: [`p${index}`], checks: ["bun test"] })
  expect(recent).toHaveLength(6)
  expect(recent[0]?.paths).toEqual(["p7"])
  recent = model.addRecentScope(recent, { paths: ["p3"], checks: ["bun test"] })
  expect(recent[0]?.paths).toEqual(["p3"])
  expect(recent.filter((item) => item.paths[0] === "p3")).toHaveLength(1)
  expect(model.addRecentScope("not a list", { paths: ["a"], checks: ["b"] })).toEqual([{ paths: ["a"], checks: ["b"] }])
})

test("rankCommands prefers label prefixes and matches keywords", () => {
  const commands = [
    { label: "Open review queue" },
    { label: "Next review" },
    { label: "Review settings" },
    { label: "Switch theme", keywords: "dark light" },
  ]
  expect(model.rankCommands("review", commands).map((command: { label: string }) => command.label)).toEqual([
    "Review settings",
    "Open review queue",
    "Next review",
  ])
  expect(model.rankCommands("dark", commands).map((command: { label: string }) => command.label)).toEqual([
    "Switch theme",
  ])
  expect(model.rankCommands("", commands)).toHaveLength(4)
})

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial))
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  }
}

test("pane widths stay between the pane minimum and the room beside the main column", () => {
  expect(model.clampPane("sidebar", 100, 1400)).toBe(220)
  expect(model.clampPane("sidebar", 300.4, 1400)).toBe(300)
  expect(model.clampPane("sidebar", 900, 1400)).toBe(420)
  expect(model.clampPane("review", 900, 1000)).toBe(1000 - model.mainMinimum)
  // A cramped window never pushes a pane below its minimum.
  expect(model.clampPane("review", 900, 500)).toBe(330)
  expect(model.clampPane("review", Number.NaN, 2000)).toBe(420)
  expect(model.paneMaximum("review", Number.POSITIVE_INFINITY)).toBe(720)
})

test("an unresized review panel scales with the window; the sidebar starts at its usual width", () => {
  expect(model.paneDefault("review", 1440)).toBe(518)
  expect(model.paneDefault("review", 900)).toBe(380)
  expect(model.paneDefault("review", 3000)).toBe(640)
  expect(model.paneDefault("review", Number.NaN)).toBe(420)
  expect(model.paneDefault("sidebar", 1440)).toBe(272)
})

test("arrow keys move each separator the way the arrow points", () => {
  expect(model.paneKeyWidth("sidebar", 272, "ArrowRight", { room: 1400 })).toBe(288)
  expect(model.paneKeyWidth("sidebar", 272, "ArrowLeft", { room: 1400 })).toBe(256)
  expect(model.paneKeyWidth("sidebar", 272, "ArrowRight", { shift: true, room: 1400 })).toBe(336)
  expect(model.paneKeyWidth("review", 420, "ArrowLeft", { room: 1400 })).toBe(444)
  expect(model.paneKeyWidth("review", 420, "ArrowRight", { room: 1400 })).toBe(396)
  expect(model.paneKeyWidth("review", 420, "Home", { room: 1400 })).toBe(330)
  expect(model.paneKeyWidth("review", 420, "End", { room: 1000 })).toBe(580)
  expect(model.paneKeyWidth("review", 340, "ArrowRight", { shift: true, room: 1400 })).toBe(330)
  expect(model.paneKeyWidth("review", 420, "Enter", { room: 1400 })).toBeUndefined()
})

test("pane widths are remembered per browser and survive bad or missing storage", () => {
  const storage = memoryStorage()
  expect(model.readPaneWidths(storage)).toEqual({})
  expect(model.writePaneWidth(storage, "sidebar", 301.6)).toBe(true)
  expect(model.writePaneWidth(storage, "review", 5000)).toBe(true)
  expect(model.readPaneWidths(storage)).toEqual({ sidebar: 302, review: 720 })
  expect(model.writePaneWidth(storage, "sidebar", undefined)).toBe(true)
  expect(model.readPaneWidths(storage)).toEqual({ review: 720 })
  expect(model.writePaneWidth(storage, "review", undefined)).toBe(true)
  expect(storage.items.has(model.paneStorageKey)).toBe(false)
  expect(model.writePaneWidth(storage, "unknown" as never, 300)).toBe(false)

  expect(model.readPaneWidths(memoryStorage({ [model.paneStorageKey]: "{not json" }))).toEqual({})
  expect(
    model.readPaneWidths(memoryStorage({ [model.paneStorageKey]: JSON.stringify({ sidebar: "wide", review: 10 }) })),
  ).toEqual({ review: 330 })
  expect(model.readPaneWidths(undefined)).toEqual({})

  const refusing = {
    getItem: () => {
      throw new Error("SecurityError")
    },
    setItem: () => {
      throw new Error("QuotaExceededError")
    },
    removeItem: () => undefined,
  }
  expect(model.readPaneWidths(refusing)).toEqual({})
  expect(model.writePaneWidth(refusing, "sidebar", 300)).toBe(false)
  expect(model.writePaneWidth(undefined, "sidebar", 300)).toBe(false)

  const blocked = Object.defineProperty({}, "localStorage", {
    get() {
      throw new Error("SecurityError")
    },
  })
  expect(model.paneStorage(blocked)).toBeUndefined()
  const fine = memoryStorage()
  expect(model.paneStorage({ localStorage: fine })).toBe(fine)
})

test("check outcomes read plainly, with one check named in the singular", () => {
  expect(model.statusLabel("timed_out")).toBe("Timed out")
  expect(model.statusLabel("error")).toBe("Error")
  expect(model.statusLabel("some_new_state")).toBe("some new state")
  expect(model.checkSummary({ checks: [{ status: "timed_out" }], checksOmittedCount: 0 }).text).toBe(
    "0 of 1 check passed",
  )
  expect(model.checkSummary({ checks: [{ status: "passed" }, { status: "skipped" }], checksOmittedCount: 0 }).text).toBe(
    "1 of 2 checks passed",
  )
})

test("milestones aggregate multi-approval states without inferring approval when missing", () => {
  const mixedPending = {
    ...reviewRun,
    status: "waiting_approval",
    approvals: [{ status: "approved" }, { status: "pending" }],
    activity: [...reviewRun.activity, { eventType: "approval_resolved", occurredAt: at(7) }],
  }
  expect(model.milestones(mixedPending).find((step) => step.key === "review")).toMatchObject({
    label: "Waiting for review",
    state: "current",
    detail: "Approve or deny in the DAX CLI",
  })

  const mixedRejected = {
    ...reviewRun,
    status: "failed",
    approvals: [{ status: "approved" }, { status: "rejected" }],
    activity: [...reviewRun.activity, { eventType: "approval_resolved", occurredAt: at(7) }],
  }
  expect(model.milestones(mixedRejected).find((step) => step.key === "review")).toMatchObject({
    state: "failed",
    detail: "Denied",
  })

  const resolvedWithoutDecision = {
    ...reviewRun,
    status: "completed",
    approvals: [],
    activity: [...reviewRun.activity, { eventType: "approval_resolved", occurredAt: at(7) }],
  }
  const missingReview = model.milestones(resolvedWithoutDecision).find((step) => step.key === "review")
  expect(missingReview).toMatchObject({
    state: "done",
    detail: "Decision recorded",
  })
  expect(missingReview?.detail).not.toBe("Approved")

  const unknownEntry = {
    ...reviewRun,
    status: "running",
    approvals: [{ status: "approved" }, { status: undefined }],
  }
  expect(model.milestones(unknownEntry).find((step) => step.key === "review")).toMatchObject({
    label: "Review status unknown",
    state: "current",
    detail: "Confirm approval outcome in the DAX CLI",
  })

  const allApproved = {
    ...reviewRun,
    status: "completed",
    approvals: [{ status: "approved" }, { status: "approved" }],
    activity: [...reviewRun.activity, { eventType: "approval_resolved", occurredAt: at(7) }],
  }
  expect(model.milestones(allApproved).find((step) => step.key === "review")).toMatchObject({
    state: "done",
    detail: "All 2 approved",
  })
})

test("defaultReviewView prioritizes explicit selection, then pending approval, then failed checks", () => {
  expect(model.defaultReviewView({ explicitView: "changes", pendingApproval: true, checksFailed: true })).toBe(
    "changes",
  )
  expect(model.defaultReviewView({ explicitView: "inspector", pendingApproval: true, checksFailed: false })).toBe(
    "inspector",
  )
  expect(model.defaultReviewView({ explicitView: "unknown", pendingApproval: true, checksFailed: false })).toBe(
    "approval",
  )
  expect(model.defaultReviewView({ pendingApproval: false, checksFailed: true })).toBe("checks")
  expect(model.defaultReviewView({ pendingApproval: false, checksFailed: false })).toBe("changes")
})

test("projectDisplayName extracts browser-safe repository basenames cleanly", () => {
  expect(model.projectDisplayName("/Users/dev/Work/acme-payments-api")).toBe("acme-payments-api")
  expect(model.projectDisplayName("C:\\Users\\builder\\repo\\")).toBe("repo")
  expect(model.projectDisplayName("", "Fallback")).toBe("Fallback")
  expect(model.projectDisplayName(undefined, "")).toBe("")
})

test("resolveRunReviewView preserves explicit selections across both polling intervals and run switches", () => {
  // Unvisited pending run opens Approval initially
  expect(
    model.resolveRunReviewView({
      runChanged: true,
      pendingApproval: true,
      checksFailed: true,
    }),
  ).toBe("approval")

  // User clicks Changes; 5s fast poll and 30s slow poll keep explicit selection even as run state changes
  expect(
    model.resolveRunReviewView({
      runChanged: false,
      routeView: "changes",
      savedView: "changes",
      chosenView: "changes",
      currentView: "changes",
      pendingApproval: true,
      checksFailed: true,
    }),
  ).toBe("changes")
  expect(
    model.resolveRunReviewView({
      runChanged: false,
      savedView: "changes",
      currentView: "changes",
      pendingApproval: false,
      checksFailed: true,
    }),
  ).toBe("changes")

  // Switching to an unvisited pending Run B resets to Approval
  expect(
    model.resolveRunReviewView({
      runChanged: true,
      savedView: undefined,
      chosenView: undefined,
      currentView: "changes",
      pendingApproval: true,
      checksFailed: false,
    }),
  ).toBe("approval")

  // Navigating back via browser history to Run A restores its saved tab
  expect(
    model.resolveRunReviewView({
      runChanged: true,
      routeView: "changes",
      savedView: "changes",
      currentView: "approval",
      pendingApproval: true,
      checksFailed: false,
    }),
  ).toBe("changes")
})

test("homeSuggestions only recommends actions supported by current workspace capabilities", () => {
  const readOnly = model.homeSuggestions({
    projectName: "acme-api",
    canChat: false,
    canStartRuns: false,
    pendingCount: 2,
    latestRun: { runId: "run_1", title: "Fix retry", status: "waiting_approval" },
  })
  expect(readOnly.every((item: { kind: string }) => item.kind === "route")).toBe(true)
  expect(readOnly.some((item: { route?: string }) => item.route === "new")).toBe(false)

  const chatOnly = model.homeSuggestions({
    projectName: "acme-api",
    canChat: true,
    canStartRuns: false,
    pendingCount: 0,
  })
  expect(chatOnly.some((item: { kind: string }) => item.kind === "prompt")).toBe(true)
  expect(chatOnly.some((item: { route?: string }) => item.route === "new")).toBe(false)

  const fullAccess = model.homeSuggestions({
    projectName: "acme-api",
    canChat: true,
    canStartRuns: true,
    pendingCount: 1,
    latestRun: { runId: "run_2", title: "Harden auth middleware", status: "failed" },
  })
  expect(fullAccess.map((item: { id: string }) => item.id)).toEqual([
    "map-repo",
    "follow-up-run",
    "task-templates",
  ])
})

test("parseAssistantBlocks structures markdown blocks and preserves raw script tags safely as text", () => {
  const input = [
    "### Summary",
    "",
    "Inspect `src/http/retry.ts` and update **MAX_RETRIES**.",
    "",
    "1. Add jitter",
    "2. Run `bun test`",
    "",
    "```ts",
    "const x = '<script>alert(1)</script>'",
    "```",
  ].join("\n")

  const blocks = model.parseAssistantBlocks(input)
  expect(blocks.map((block: { type: string }) => block.type)).toEqual(["heading", "paragraph", "list", "code"])
  expect(blocks[1]).toEqual({
    type: "paragraph",
    lines: [
      [
        { type: "text", text: "Inspect " },
        { type: "code", text: "src/http/retry.ts" },
        { type: "text", text: " and update " },
        { type: "strong", text: "MAX_RETRIES" },
        { type: "text", text: "." },
      ],
    ],
  })
  expect(blocks[2]).toMatchObject({ type: "list", ordered: true })
  expect(blocks[3]).toEqual({
    type: "code",
    lang: "ts",
    content: "const x = '<script>alert(1)</script>'",
  })

  const xssParagraph = model.parseAssistantBlocks("<script>alert(1)</script> stays literal")
  expect(xssParagraph[0]).toEqual({
    type: "paragraph",
    lines: [[{ type: "text", text: "<script>alert(1)</script> stays literal" }]],
  })
})
