import { expect, test } from "bun:test"
import * as governance from "./governance.review.js"
import * as model from "./model.review.js"

const runId = "ses_review123"
const approvalId = "apr_review"
const passed = { status: "passed", label: "Unit tests", command: "bun test" }
const failed = { status: "failed", label: "Typecheck", command: "bun run typecheck" }

function run(overrides: Record<string, unknown> = {}, approval: Record<string, unknown> = {}) {
  return {
    runId,
    status: "waiting_approval",
    changeCount: 2,
    safeguards: { risk: "low", network: { mode: "none", enforcement: null, hosts: { values: [], omittedCount: 0 } } },
    verification: { checks: [passed], checksOmittedCount: 0 },
    approvals: [
      {
        approvalId,
        status: "pending",
        risk: "low",
        expectedConsequence: "The reviewed patch becomes an approved artifact.",
        ...approval,
      },
    ],
    ...overrides,
  }
}

const approve = `dax approvals resolve ${approvalId} --run ${runId} --decision approve`
const deny = `dax approvals resolve ${approvalId} --run ${runId} --decision deny`
const review = `dax approvals --session ${runId}`

test("risk is normalized and the highest value wins", () => {
  expect(governance.riskLevel("unknown")).toBe("medium")
  expect(governance.riskLevel(undefined)).toBe("medium")
  expect(governance.highestRisk("low", "high", "medium")).toBe("high")
  expect(governance.highestRisk("critical", "low")).toBe("critical")
  expect(governance.highestRisk("low", "low")).toBe("low")
})

test("decision commands use the resolve command and refuse IDs that could carry shell syntax", () => {
  expect(governance.decisionCommands(runId, approvalId)).toEqual({ review, approve, deny })
  expect(governance.decisionCommands(runId, "apr_x; rm -rf ~")).toEqual({ review })
  expect(governance.decisionCommands("ses_$(whoami)", approvalId)).toBeUndefined()
  expect(governance.decisionCommands(runId, undefined)).toEqual({ review })
})

test("no brief is shown when nothing waits for a decision", () => {
  expect(governance.decisionBrief(run({ approvals: [] }))).toBeUndefined()
  expect(governance.decisionBrief(run({}, { status: "approved" }))).toBeUndefined()
  expect(governance.decisionBrief(undefined)).toBeUndefined()
})

test("a clean low-risk run gets one line and the approve command", () => {
  const brief = governance.decisionBrief(run())!
  expect(brief).toMatchObject({ level: "low", risk: "low", warnings: [], nudge: false, approve })
  expect(brief.headline).toBe("Low risk, the check passed, sandbox confirmed.")
  expect(brief.deny).toBeUndefined()
  expect(brief.review).toBeUndefined()
})

test("medium risk gets a short brief with what changed, the checks, and what approval does", () => {
  const brief = governance.decisionBrief(
    run({ verification: { checks: [passed, passed], checksOmittedCount: 0 } }, { risk: "medium" }),
  )!
  expect(brief).toMatchObject({
    level: "medium",
    risk: "medium",
    warnings: [],
    changes: 2,
    checks: "All 2 checks passed",
    consequence: "The reviewed patch becomes an approved artifact.",
    nudge: false,
    approve,
    deny,
  })
})

test("contract risk raises a lower approval risk", () => {
  const brief = governance.decisionBrief(run({ safeguards: { ...run().safeguards, risk: "high" } }))!
  expect(brief.risk).toBe("high")
  expect(brief.level).toBe("warn")
})

test("high risk, a failed check, missing checks, or missing sandbox evidence puts warnings first", () => {
  const high = governance.decisionBrief(run({}, { risk: "high" }))!
  expect(high).toMatchObject({ level: "warn", nudge: true, approve, deny })
  expect(high.warnings).toEqual(["High risk. Read the changes before you decide."])

  const failing = governance.decisionBrief(run({ verification: { checks: [passed, failed], checksOmittedCount: 0 } }))!
  expect(failing.level).toBe("warn")
  expect(failing.checks).toBe("1 of 2 checks passed; 1 failed")
  expect(failing.warnings).toEqual(["1 check failed: Typecheck."])

  const unchecked = governance.decisionBrief(run({ verification: { checks: [], checksOmittedCount: 0 } }))!
  expect(unchecked.level).toBe("warn")
  expect(unchecked.warnings).toEqual(["No check results were recorded for this run."])

  const unsandboxed = governance.decisionBrief(run({ safeguards: { risk: "low", network: null } }))!
  expect(unsandboxed.level).toBe("warn")
  expect(unsandboxed.warnings).toEqual(["No sandbox evidence. DAX has no record that the worker ran in a sandbox."])
  expect(unsandboxed.approve).toBe(approve)
})

test("critical risk withholds the approve command and points to where to review and decide", () => {
  const brief = governance.decisionBrief(run({ safeguards: { risk: "critical", network: null } }))!
  expect(brief.level).toBe("blocked")
  expect(brief.approve).toBeUndefined()
  expect(brief.deny).toBe(deny)
  expect(brief.review).toBe(review)
  expect(brief.nudge).toBe(true)
  expect(brief.warnings[0]).toStartWith("Critical risk.")
  expect(brief.warnings).toContain("No sandbox evidence. DAX has no record that the worker ran in a sandbox.")
})

test("an approval without a safe ID falls back to the review command", () => {
  const brief = governance.decisionBrief(run({}, { approvalId: undefined }))!
  expect(brief.approve).toBeUndefined()
  expect(brief.review).toBe(review)
})

test("a decision from the CLI or TUI is named in plain words", () => {
  expect(governance.decidedByLabel("cli-operator")).toBe("operator in the CLI")
  expect(governance.decidedByLabel("tui-operator")).toBe("operator in the TUI")
  expect(governance.decidedByLabel("release-bot")).toBe("release-bot")
  expect(governance.decidedByLabel(undefined)).toBe("an operator")
})

test("a decision notice appears only when a pending approval was decided between two reads", () => {
  const before = run()
  const approved = run({}, { status: "approved", decidedBy: "cli-operator", decidedAt: "2026-11-29T10:00:00Z" })
  expect(governance.decisionNotice(before, approved)).toEqual({
    status: "approved",
    text: "Approved by operator in the CLI.",
    decidedAt: "2026-11-29T10:00:00Z",
  })
  const denied = run({}, { status: "rejected", decidedBy: "tui-operator" })
  expect(governance.decisionNotice(before, denied)).toMatchObject({
    status: "rejected",
    text: "Denied by operator in the TUI.",
  })
  expect(governance.decisionNotice(before, run({}, { status: "expired" }))).toBeUndefined()
  expect(governance.decisionNotice(before, before)).toBeUndefined()
  expect(governance.decisionNotice(approved, approved)).toBeUndefined()
  expect(governance.decisionNotice(undefined, approved)).toBeUndefined()
  expect(governance.decisionNotice(before, { ...approved, runId: "ses_other" })).toBeUndefined()
})

test("only run and approval events trigger a refresh", () => {
  expect(governance.isReviewEvent({ type: "approval.resolved", properties: {} })).toBe(true)
  expect(governance.isReviewEvent({ type: "run.state_changed", properties: {} })).toBe(true)
  expect(governance.isReviewEvent({ type: "message.part.updated", properties: {} })).toBe(false)
  expect(governance.isReviewEvent(undefined)).toBe(false)
})

test("a waiting run is checked every 5 seconds at first and at most every 30 seconds later", () => {
  expect(governance.waitingRefreshDelay(0)).toBe(5_000)
  expect(governance.waitingRefreshDelay(119_000)).toBe(5_000)
  expect(governance.waitingRefreshDelay(3 * 60_000)).toBe(15_000)
  expect(governance.waitingRefreshDelay(10 * 60_000)).toBe(30_000)
  expect(governance.waitingRefreshDelay(24 * 60 * 60_000)).toBe(30_000)
  expect(governance.waitingRefreshDelay(Number.NaN)).toBe(5_000)
})

test("time limits read in plain units", () => {
  expect(governance.formatLimit(45_000)).toBe("45 s")
  expect(governance.formatLimit(1_800_000)).toBe("30 min")
  expect(governance.formatLimit(7_200_000)).toBe("2 h")
  expect(governance.formatLimit(5_400_000)).toBe("1 h 30 min")
  expect(governance.formatLimit(0)).toBeUndefined()
})

const sandboxed = {
  risk: "medium",
  timeoutMs: 1_800_000,
  sandbox: { provider: "bubblewrap", filesystem: "checkout-write-only" },
  network: {
    mode: "localhost-only",
    enforcement: "cooperative-proxy",
    hosts: { values: ["registry.npmjs.org"], omittedCount: 0 },
    deniedCount: 2,
  },
}

test("safeguards show risk, time limit, sandbox, network and trust", () => {
  expect(governance.safeguardItems(sandboxed, { state: "trusted", command: "dax trust" })).toEqual([
    { label: "Risk", value: "Medium", tone: undefined },
    { label: "Time limit", value: "30 min" },
    { label: "Sandbox", value: "bubblewrap, checkout writes only" },
    {
      label: "Network",
      value: "Local only, filtered by proxy, 1 allowed host, 2 blocked requests",
      tone: undefined,
    },
    { label: "Project trust", value: "Trusted", command: undefined },
  ])
})

test("missing sandbox and network evidence are warnings", () => {
  const items = governance.safeguardItems({ risk: "critical", timeoutMs: 0, sandbox: null, network: null }, undefined)
  expect(items).toEqual([
    { label: "Risk", value: "Critical", tone: "warn" },
    { label: "Sandbox", value: "No sandbox evidence recorded", tone: "warn" },
    { label: "Network", value: "No network evidence recorded", tone: "warn" },
    { label: "Project trust", value: "Not checked for this project yet", command: "dax trust" },
  ])
})

test("withheld trust shows counts always and names only when the server sends them", () => {
  const counts = { plugins: 1, mcp: 2, install: 0, tools: 1 }
  const [readOnly]: Array<Record<string, unknown>> = governance
    .safeguardItems(undefined, { state: "withheld", command: "dax trust", counts, incomplete: false })
    .slice(-1)
  expect(readOnly).toEqual({
    label: "Project trust",
    value: "Withheld: 1 plugin, 2 local MCP servers, 1 tool file",
    tone: "warn",
    command: "dax trust",
    names: undefined,
    hint: "Names are shown when the local server is authenticated.",
  })
  const [signedIn]: Array<{ names?: string[]; value: string }> = governance
    .safeguardItems(undefined, {
      state: "withheld",
      command: "dax trust",
      counts,
      incomplete: true,
      names: { plugins: ["audit-plugin"], mcp: ["local-db", "files"], install: [], tools: ["deploy.ts"] },
    })
    .slice(-1)
  expect(signedIn.names).toEqual(["audit-plugin", "local-db", "files", "deploy.ts"])
  expect(signedIn.value).toEndWith("Some files could not be read")
  expect(governance.safeguardItems(undefined, { state: "nothing_to_trust", command: "dax trust" })).toEqual([
    { label: "Project trust", value: "Nothing to trust", command: undefined },
  ])
})

const phaseStates = (value: ReturnType<typeof governance.runPhases>) =>
  Object.fromEntries(value.phases.map((phase) => [phase.name, phase.state]))
const at = (eventType: string) => ({ eventType, occurredAt: "2026-11-29T10:00:00Z" })

test("run state reads in plain words, and completion says whether it is proven", () => {
  expect(governance.runStateLabel({ status: "queued" })).toBe("Queued, waiting for a worker")
  expect(governance.runStateLabel(run())).toBe("Waiting for your decision")
  expect(governance.runStateLabel({ status: "completed", completion: { proof: "pass", integrityWarning: null } })).toBe(
    "Completed, proven",
  )
  expect(governance.runStateLabel({ status: "completed", completion: { proof: null, integrityWarning: null } })).toBe(
    "Completed, proof unavailable",
  )
  expect(
    governance.runStateLabel({
      status: "completed",
      completion: { proof: "pass", integrityWarning: "completed_with_failing_generic_completion_proof" },
    }),
  ).toBe("Completed, proof unavailable")
})

test("phases follow the run from understanding to complete", () => {
  expect(phaseStates(governance.runPhases({ status: "created", activity: [] }))).toEqual({
    understanding: "current",
    planning: "upcoming",
    executing: "upcoming",
    verifying: "upcoming",
    complete: "upcoming",
  })
  expect(governance.runPhases({ status: "queued", activity: [at("execution_queued")] }).current).toBe("planning")
  const running = governance.runPhases({ status: "running", activity: [at("execution_started")] })
  expect(running.current).toBe("executing")
  expect(running.state).toBe("Running")
  const waiting = governance.runPhases({ ...run(), activity: [at("execution_started"), at("approval_requested")] })
  expect(phaseStates(waiting)).toMatchObject({ executing: "done", verifying: "current", complete: "upcoming" })
  const done = governance.runPhases({
    status: "completed",
    activity: [at("execution_started"), at("verification_recorded")],
    completion: { proof: "pass", integrityWarning: null },
  })
  expect(phaseStates(done)).toEqual({
    understanding: "done",
    planning: "done",
    executing: "done",
    verifying: "done",
    complete: "done",
  })
  expect(done.current).toBe("complete")
})

test("a failed or denied run shows where it stopped", () => {
  const failedChecks = governance.runPhases({
    status: "failed",
    activity: [at("execution_started"), at("verification_recorded")],
    verification: { checks: [failed] },
  })
  expect(phaseStates(failedChecks)).toMatchObject({ executing: "done", verifying: "failed", complete: "skipped" })
  expect(failedChecks.current).toBe("verifying")
  const workerFailed = governance.runPhases({ status: "failed", activity: [at("execution_started")] })
  expect(phaseStates(workerFailed)).toMatchObject({ executing: "failed", verifying: "upcoming" })
  const denied = governance.runPhases({
    status: "cancelled",
    activity: [at("execution_started"), at("approval_requested")],
    approvals: [{ status: "rejected" }],
  })
  expect(phaseStates(denied)).toMatchObject({ verifying: "failed", complete: "skipped" })
})

test("a task draft from chat is read with the server's limits and malformed drafts are dropped", () => {
  expect(governance.taskDraftKey).toBe("dax:task-draft")
  expect(
    governance.parseTaskDraft(
      JSON.stringify({
        task: "  Add a retry test  ",
        paths: ["src/**", " src/** ", "", 42, "x".repeat(600)],
        checks: ["bun test"],
        chatId: "ses_chat_webchat",
      }),
    ),
  ).toEqual({ task: "Add a retry test", paths: ["src/**"], checks: ["bun test"], chatId: "ses_chat_webchat" })
  expect(governance.parseTaskDraft(JSON.stringify({ task: "x", chatId: "../../evil" }))?.chatId).toBeUndefined()
  expect(governance.parseTaskDraft(JSON.stringify({ task: "x".repeat(30_000) }))?.task.length).toBe(20_000)
  expect(
    governance.parseTaskDraft(JSON.stringify({ paths: Array.from({ length: 150 }, (_, i) => `p${i}`) }))?.paths,
  ).toHaveLength(100)
  for (const raw of [
    null,
    undefined,
    "",
    "not json",
    "[]",
    "null",
    JSON.stringify({ task: "  " }),
    JSON.stringify({ task: 7 }),
  ])
    expect(governance.parseTaskDraft(raw as string)).toBeUndefined()
})

test("only a passed check counts as passed: timed out, errored, skipped and unknown checks are named plainly", () => {
  const cases: Array<[string, string]> = [
    ["timed_out", "1 check timed out: Unit tests."],
    ["error", "1 check could not run: Unit tests."],
    ["skipped", "1 check was skipped: Unit tests."],
    ["running", "1 check has no result: Unit tests."],
    ["", "1 check has no result: Unit tests."],
  ]
  for (const [status, warning] of cases) {
    const brief = governance.decisionBrief(
      run({ verification: { checks: [{ status, label: "Unit tests", command: "bun test" }], checksOmittedCount: 0 } }),
    )!
    expect(brief.level).toBe("warn")
    expect(brief.headline).not.toContain("passed")
    expect(brief.warnings).toEqual([warning])
    expect(brief.checks).toStartWith("0 of 1 check passed;")
  }
  const hidden = governance.decisionBrief(run({ verification: { checks: [passed], checksOmittedCount: 2 } }))!
  expect(hidden.level).toBe("warn")
  expect(hidden.warnings).toEqual(["2 check results not shown here, so DAX cannot confirm they passed."])
  expect(hidden.checks).toBe("1 of 3 checks passed; 2 not shown")
  expect(governance.checkStanding({ checks: [passed, passed], checksOmittedCount: 0 })).toMatchObject({
    allPassed: true,
    text: "All 2 checks passed",
  })
})

test("with two pending patches each brief names its own approval, and a critical one offers no approve command", () => {
  const two = run(
    { safeguards: { risk: "medium", network: { mode: "none" } } },
    { approvalId: "apr_first", title: "First change", risk: "medium" },
  )
  ;(two.approvals as Array<Record<string, unknown>>).push({
    approvalId: "apr_second",
    title: "Second change",
    status: "pending",
    risk: "critical",
    expectedConsequence: "The second patch becomes an approved artifact.",
  })
  const [first, second] = governance
    .pendingApprovals(two)
    .map((approval: Record<string, unknown>) => governance.decisionBrief(two, approval)!)
  expect(first.approvalId).toBe("apr_first")
  expect(first.approve).toBe(`dax approvals resolve apr_first --run ${runId} --decision approve`)
  expect(first.deny).toBe(`dax approvals resolve apr_first --run ${runId} --decision deny`)
  expect(first.warnings).toContain("1 other approval also waiting on this run. Decide each one by its own ID.")
  expect(second.approvalId).toBe("apr_second")
  expect(second.level).toBe("blocked")
  expect(second.approve).toBeUndefined()
  expect(second.deny).toBe(`dax approvals resolve apr_second --run ${runId} --decision deny`)
  for (const brief of [first, second]) {
    const other = brief.approvalId === "apr_first" ? "apr_second" : "apr_first"
    expect(JSON.stringify([brief.approve, brief.deny, brief.review])).not.toContain(other)
  }
  // Without an approval the run-level call still describes the first pending one.
  expect(governance.decisionBrief(two)?.approvalId).toBe("apr_first")
  expect(governance.decisionBrief(two, { ...two.approvals[0], status: "approved" })).toBeUndefined()
})

test("summarizeApprovals aggregates multi-approval state without inferring approval from missing entries", () => {
  expect(governance.summarizeApprovals(run({ approvals: [] }))).toEqual({
    total: 0,
    pendingCount: 0,
    approvedCount: 0,
    rejectedCount: 0,
    unknownCount: 0,
    status: undefined,
    label: undefined,
  })

  expect(
    governance.summarizeApprovals(
      run({
        approvals: [
          { approvalId: "apr_1", status: "approved" },
          { approvalId: "apr_2", status: "pending" },
        ],
      }),
    ),
  ).toMatchObject({
    total: 2,
    approvedCount: 1,
    pendingCount: 1,
    status: "pending",
    label: "Approval pending (1 of 2)",
  })

  expect(
    governance.summarizeApprovals(
      run({
        approvals: [
          { approvalId: "apr_1", status: "approved" },
          { approvalId: "apr_2", status: "rejected" },
        ],
      }),
    ),
  ).toMatchObject({
    total: 2,
    approvedCount: 1,
    rejectedCount: 1,
    status: "rejected",
    label: "Denied",
  })

  expect(
    governance.summarizeApprovals(
      run({
        approvals: [{ approvalId: "apr_1", status: "approved" }, { approvalId: "apr_2" }],
      }),
    ),
  ).toMatchObject({
    total: 2,
    approvedCount: 1,
    unknownCount: 1,
    status: "unknown",
    label: "Approval status unknown",
  })

  expect(
    governance.summarizeApprovals(
      run({
        approvals: [
          { approvalId: "apr_1", status: "approved" },
          { approvalId: "apr_2", status: "approved" },
        ],
      }),
    ),
  ).toMatchObject({
    total: 2,
    approvedCount: 2,
    status: "approved",
    label: "All 2 approvals approved",
  })
})

test("decisionBrief separates individual approval risk from safeguard risk while keeping critical gates", () => {
  const highApprovalMediumRun = run(
    { safeguards: { risk: "medium", network: { mode: "none" } } },
    { approvalId: "apr_high", title: "Modify schema", risk: "high" },
  )
  const highBrief = governance.decisionBrief(highApprovalMediumRun)!
  expect(highBrief.approvalRisk).toBe("high")
  expect(highBrief.safeguardRisk).toBe("medium")
  expect(highBrief.risk).toBe("high")
  expect(highBrief.approve).toBe(`dax approvals resolve apr_high --run ${runId} --decision approve`)

  const lowApprovalCriticalRun = run(
    { safeguards: { risk: "critical", network: { mode: "none" } } },
    { approvalId: "apr_low", title: "Minor note", risk: "low" },
  )
  const blockedBrief = governance.decisionBrief(lowApprovalCriticalRun)!
  expect(blockedBrief.approvalRisk).toBe("low")
  expect(blockedBrief.safeguardRisk).toBe("critical")
  expect(blockedBrief.risk).toBe("critical")
  expect(blockedBrief.level).toBe("blocked")
  expect(blockedBrief.approve).toBeUndefined()

  const unknownApprovalRun = run(
    { safeguards: { risk: "low", network: { mode: "none" } } },
    { approvalId: "apr_unknown", title: "Unspecified risk", risk: undefined },
  )
  const unknownBrief = governance.decisionBrief(unknownApprovalRun)!
  expect(unknownBrief.approvalRisk).toBe("unknown")
  expect(unknownBrief.safeguardRisk).toBe("low")
  expect(unknownBrief.risk).toBe("medium")
})

test("runPhases reflects multi-approval pending, rejected, and unknown states accurately", () => {
  const mixedPending = governance.runPhases(
    run({
      status: "waiting_approval",
      approvals: [
        { approvalId: "apr_1", status: "approved" },
        { approvalId: "apr_2", status: "pending" },
      ],
    }),
  )
  expect(mixedPending.current).toBe("verifying")
  expect(mixedPending.phases.find((phase: { name: string }) => phase.name === "verifying")).toMatchObject({
    state: "current",
  })

  const mixedRejected = governance.runPhases(
    run({
      status: "failed",
      activity: [{ eventType: "execution_started" }, { eventType: "approval_requested" }],
      approvals: [
        { approvalId: "apr_1", status: "approved" },
        { approvalId: "apr_2", status: "denied" },
      ],
    }),
  )
  expect(mixedRejected.current).toBe("verifying")
  expect(mixedRejected.phases.find((phase: { name: string }) => phase.name === "verifying")).toMatchObject({
    state: "failed",
  })

  const mixedUnknown = governance.runPhases(
    run({
      status: "completed",
      activity: [{ eventType: "execution_started" }, { eventType: "approval_requested" }],
      approvals: [{ approvalId: "apr_1", status: "approved" }, { approvalId: "apr_2" }],
    }),
  )
  expect(mixedUnknown.phases.find((phase: { name: string }) => phase.name === "verifying")).toMatchObject({
    state: "failed",
  })
})

test("approval aggregation helpers cannot diverge across empty, unknown, pending, denied, and approved combinations", () => {
  const cases = [
    { name: "empty", status: "completed", approvals: [] },
    { name: "waiting empty", status: "waiting_approval", approvals: [] },
    { name: "single unknown", status: "running", approvals: [{ approvalId: "a1", status: undefined }] },
    { name: "single pending", status: "waiting_approval", approvals: [{ approvalId: "a1", status: " Pending " }] },
    { name: "single denied", status: "failed", approvals: [{ approvalId: "a1", status: " DENIED " }] },
    { name: "single rejected", status: "failed", approvals: [{ approvalId: "a1", status: "rejected" }] },
    { name: "single approved", status: "completed", approvals: [{ approvalId: "a1", status: "approved" }] },
    {
      name: "approved + pending",
      status: "waiting_approval",
      approvals: [
        { approvalId: "a1", status: "approved" },
        { approvalId: "a2", status: "pending" },
      ],
    },
    {
      name: "approved + denied",
      status: "failed",
      approvals: [
        { approvalId: "a1", status: "approved" },
        { approvalId: "a2", status: "denied" },
      ],
    },
    {
      name: "approved + unknown",
      status: "completed",
      approvals: [
        { approvalId: "a1", status: "approved" },
        { approvalId: "a2", status: "mystery_state" },
      ],
    },
    {
      name: "denied + pending",
      status: "waiting_approval",
      approvals: [
        { approvalId: "a1", status: "denied" },
        { approvalId: "a2", status: "pending" },
      ],
    },
    {
      name: "denied + unknown",
      status: "failed",
      approvals: [
        { approvalId: "a1", status: "rejected" },
        { approvalId: "a2", status: null },
      ],
    },
  ]

  for (const item of cases) {
    const candidate = run({
      status: item.status,
      activity: [{ eventType: "execution_started" }, { eventType: "approval_requested" }],
      approvals: item.approvals,
    })
    const govSummary = governance.summarizeApprovals(candidate)
    const modelSummary = model.summarizeRunApprovals(candidate.approvals)
    expect(modelSummary, item.name).toEqual(govSummary)

    const phases = governance.runPhases(candidate)
    const verifying = phases.phases.find((phase: { name: string }) => phase.name === "verifying")
    const milestone = model.milestones(candidate).find((step: { key: string }) => step.key === "review")
    const summary = model.runSummary(candidate)
    const stateLabel = governance.runStateLabel(candidate)

    if (govSummary.pendingCount > 0) {
      expect(verifying?.state, item.name).toBe("current")
      expect(milestone?.state, item.name).toBe("current")
      if (item.status === "waiting_approval") {
        expect(summary.title, item.name).toBe("Ready for your review")
        expect(stateLabel, item.name).toBe("Waiting for your decision")
      }
    } else if (govSummary.rejectedCount > 0) {
      expect(verifying?.state, item.name).toBe("failed")
      expect(milestone?.state, item.name).toBe("failed")
    } else if (govSummary.unknownCount > 0) {
      expect(verifying?.state, item.name).toBe("failed")
      expect(milestone?.label, item.name).toBe("Review status unknown")
    } else if (govSummary.status === "approved" && item.status === "completed") {
      expect(verifying?.state, item.name).toBe("done")
      expect(milestone?.state, item.name).toBe("done")
    }
  }
})

test("prioritizedSafeguardItems surfaces warning safeguards ahead of neutral ones without altering safeguardItems", () => {
  const safeguards = {
    risk: "low",
    startedAt: "2026-06-01T12:00:00Z",
    timeoutMs: 60_000,
    sandbox: { provider: "git-worktree", filesystem: "checkout-write-only" },
    network: { mode: "full", enforcement: "none" },
  }
  const trust = { state: "trusted" }
  const baseOrder = governance.safeguardItems(safeguards, trust)
  const prioritized = governance.prioritizedSafeguardItems(safeguards, trust)

  expect(baseOrder[0]?.label).toBe("Risk")
  expect(prioritized[0]).toMatchObject({ label: "Network", tone: "warn" })
  expect(prioritized.map((item: { label: string }) => item.label)).toEqual([
    "Network",
    "Risk",
    "Time limit",
    "Sandbox",
    "Project trust",
  ])
})

test("draftProjectKey and evaluateTaskDraft bind drafts to a project without storing filesystem paths", () => {
  const keyAlpha = governance.draftProjectKey("/private/tmp/work/acme-payments-api")
  const keyBeta = governance.draftProjectKey("/private/tmp/work/acme-docs-portal")
  expect(keyAlpha).toMatch(/^proj_[0-9a-f]{8}$/)
  expect(keyAlpha).not.toContain("acme-payments-api")
  expect(keyAlpha).not.toBe(keyBeta)

  const payload = JSON.stringify({
    task: "Update retry backoff with jitter",
    paths: ["src/http/**"],
    checks: ["bun test"],
    chatId: "ses_chat_webchat",
    projectKey: keyAlpha,
    createdAt: 1700000000000,
  })
  expect(governance.evaluateTaskDraft(payload, keyAlpha)).toMatchObject({
    ok: true,
    draft: {
      task: "Update retry backoff with jitter",
      paths: ["src/http/**"],
      checks: ["bun test"],
      projectKey: keyAlpha,
    },
  })
  expect(governance.evaluateTaskDraft(payload, keyBeta)).toEqual({ ok: false, reason: "project_mismatch" })
  expect(governance.parseTaskDraft(payload, keyBeta)).toBeUndefined()
})

test("buildChatTaskDraft extracts bounded relative paths and safe checks while ignoring failed turns", () => {
  const projectKey = governance.draftProjectKey("/tmp/acme-payments-api")
  const draft = governance.buildChatTaskDraft({
    chatId: "ses_retry_webchat",
    projectKey,
    title: "Refactor retry backoff",
    messages: [
      { role: "user", failed: false, text: ["Inspect retry backoff before editing."] },
      {
        role: "assistant",
        failed: true,
        text: ["Broken reply pointing to `/etc/passwd` and `../secret.txt`"],
      },
      {
        role: "assistant",
        failed: false,
        text: [
          "Plan looks clean:\n1. Update `src/http/retry.ts` and `test/http/retry.test.ts`.\n2. Bound write scope to `src/http/**` and run `bun test`.",
        ],
      },
    ],
  })
  expect(draft.projectKey).toBe(projectKey)
  expect(draft.chatId).toBe("ses_retry_webchat")
  expect(draft.task).toContain("Update src/http/retry.ts")
  expect(draft.paths).toEqual(["src/http/retry.ts", "test/http/retry.test.ts", "src/http/**"])
  expect(draft.paths).not.toContain("/etc/passwd")
  expect(draft.paths).not.toContain("../secret.txt")
  expect(draft.checks).toEqual(["bun test"])
})
