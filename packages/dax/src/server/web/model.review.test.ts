import { expect, test } from "bun:test"
import * as model from "./model.review.js"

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
