// Test fixture: decide a pending approval from a separate process, the way a
// TUI with its own DAX server or `dax approvals resolve` does.
// Usage: bun review-decision.fixture.ts <directory> <runId> <approvalId> <actorId> <approve|deny>
import { bootstrap } from "@/cli/bootstrap"
import { RunGateway } from "../run-gateway"

const [directory, runId, approvalId, actorId, decision] = process.argv.slice(2)
if (!directory || !runId || !approvalId || !actorId || (decision !== "approve" && decision !== "deny")) {
  console.error("usage: <directory> <runId> <approvalId> <actorId> <approve|deny>")
  process.exit(2)
}
await bootstrap(directory, async () => {
  await RunGateway.resolveApproval(runId, approvalId, { decision, actorId, source: "dax" })
})
