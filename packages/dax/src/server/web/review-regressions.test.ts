// Regression tests from Codex's Tier 2 review of feat/web-governance at
// cb917bc1 and ff900a9a (artifacts/tier-2-review.txt), adapted to module imports.
import { expect, test } from "bun:test"
import { decisionBrief } from "./governance.review.js"
import { redactAllForBrowser } from "./inspector.review"

test("decision brief reserves the clean headline for passing checks", () => {
  const brief = decisionBrief({
    runId: "run_fixture",
    approvals: [{ approvalId: "apr_fixture", status: "pending", risk: "low" }],
    safeguards: { risk: "low", network: { mode: "none" } },
    verification: { checks: [{ label: "Unit tests", status: "timed_out" }] },
  })!
  expect(brief.headline).not.toContain("checks passed")
})

test("Inspector redacts the complete fixture credential", () => {
  const evidence = { command: 'test password="fixture first SECOND_CANARY"' }
  expect(redactAllForBrowser(evidence, {}).command).not.toContain("SECOND_CANARY")
})
