/**
 * Run as its own process by the `dax recover` snapshot-pin tests:
 *   bun run worker-run.pin-window.fixture.ts <workspace> <home> crash_after_pin|pause_after_pin
 * with DAX_TEST_HOME=<home>. Runs a real worker_run (scripted worker and
 * verification, real repository, real capture and pinning) and interrupts it
 * right after the pins are created, before the draft and the approval request.
 */
import "./registry"
import { sessionWorkerRun } from "./worker-run.test-fixtures"

const [workspace, home, outcome] = process.argv.slice(2)
if (!workspace || !home || (outcome !== "crash_after_pin" && outcome !== "pause_after_pin")) {
  throw new Error("usage: worker-run.pin-window.fixture.ts <workspace> <home> crash_after_pin|pause_after_pin")
}
try {
  await sessionWorkerRun(workspace, home, outcome)
  console.log("DAX_FIXTURE_DONE")
} catch (error) {
  console.log(`DAX_FIXTURE_ERROR ${error instanceof Error ? error.message : String(error)}`)
}
process.exit(0)
