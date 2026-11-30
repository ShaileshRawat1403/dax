import type { Argv } from "yargs"
import { cmd } from "./cmd"
import { bootstrap } from "../bootstrap"
import { listInterruptedRuns, markRunInterrupted } from "@/state/recovery"
import type { RunState } from "@/state/run-state"
import { renderTable } from "@/util/table"
import { Locale } from "@/util/locale"
import { recoverSnapshotPins, type SnapshotPinReport } from "@/worker/recover-pins"

export type StrandedRunRow = {
  runId: string
  status: string
  updatedAt: number
}

export function toStrandedRunRow(state: RunState): StrandedRunRow {
  return {
    runId: state.runId,
    status: state.status,
    updatedAt: Date.parse(state.updatedAt),
  }
}

export function formatStrandedRunTable(rows: StrandedRunRow[]): string {
  if (rows.length === 0) return "No stranded runs."

  return renderTable(
    [
      { header: "Run ID", minWidth: 16 },
      { header: "Stuck In", minWidth: 12 },
      { header: "Last Updated", minWidth: 16 },
    ],
    rows.map((row) => [row.runId, row.status, Locale.todayTimeOrDateTime(row.updatedAt)]),
  )
}

/** Plain-language lines for the worker runs whose snapshot pins recovery looked at. */
export function formatSnapshotPinLines(reports: SnapshotPinReport[]): string[] {
  if (reports.length === 0) return []
  const lines = ["Worker runs that stopped before asking for approval, and their snapshot pins:"]
  for (const report of reports) {
    const pins = report.snapshotPins
    const status = report.status ?? "unknown"
    const closed = report.closedOut
      ? ` Closed out as interrupted${report.ownerGone ? ` (${report.ownerGone})` : ""}.`
      : ""
    if (pins.action === "would_release") {
      lines.push(`  ${report.runId} (${status}): --apply closes the run out and releases its pins.`)
    } else if (pins.action === "released") {
      lines.push(`  ${report.runId} (${status}):${closed} Pins released.`)
    } else {
      lines.push(`  ${report.runId} (${status}):${closed} Pins kept. ${pins.reason}`)
    }
  }
  return lines
}

/** JSON rows for snapshot pin reports, in the same row shape as stranded runs plus the pin outcome. */
function snapshotPinRows(reports: SnapshotPinReport[]) {
  return reports.map((report) => ({
    runId: report.runId,
    status: report.status,
    updatedAt: report.lastActivityAt,
    closedOut: report.closedOut,
    ...(report.ownerGone ? { ownerGone: report.ownerGone } : {}),
    snapshotPins: report.snapshotPins,
  }))
}

export const RecoverCommand = cmd({
  command: "recover",
  describe: "list runs whose process died mid-flight and close them out",
  builder: (yargs: Argv) =>
    yargs
      .option("apply", {
        alias: "a",
        describe: "close out stranded runs as failed (defaults to listing only)",
        type: "boolean",
        default: false,
      })
      .option("format", {
        describe: "output format",
        type: "string",
        choices: ["table", "json"],
        default: "table",
      }),
  handler: async (args) => {
    await bootstrap(process.cwd(), async () => {
      const stranded = await listInterruptedRuns()

      if (!args.apply) {
        const rows = stranded.map(toStrandedRunRow)
        const pins = await recoverSnapshotPins({ apply: false })
        if (args.format === "json") {
          console.log(JSON.stringify([...rows, ...snapshotPinRows(pins)], null, 2))
          return
        }
        const pinLines = formatSnapshotPinLines(pins)
        if (rows.length > 0 || pinLines.length === 0) console.log(formatStrandedRunTable(rows))
        if (pinLines.length > 0) console.log(`${rows.length > 0 ? "\n" : ""}${pinLines.join("\n")}`)
        const closable = rows.length + pins.filter((report) => report.snapshotPins.action === "would_release").length
        if (closable > 0) {
          console.log(`\nRun with --apply to close out ${closable} stranded run${closable === 1 ? "" : "s"}.`)
        }
        return
      }

      const closed: RunState[] = []
      for (const state of stranded) {
        const result = await markRunInterrupted(state.runId)
        if (result) closed.push(result)
      }
      const pins = await recoverSnapshotPins({ apply: true })

      if (args.format === "json") {
        console.log(JSON.stringify([...closed.map(toStrandedRunRow), ...snapshotPinRows(pins)], null, 2))
        return
      }

      const pinLines = formatSnapshotPinLines(pins)
      if (closed.length === 0 && pinLines.length === 0) {
        console.log("No stranded runs found.")
        return
      }
      if (closed.length > 0) {
        console.log(`Closed out ${closed.length} stranded run${closed.length === 1 ? "" : "s"}:`)
        console.log(formatStrandedRunTable(closed.map(toStrandedRunRow)))
      }
      if (pinLines.length > 0) console.log(`${closed.length > 0 ? "\n" : ""}${pinLines.join("\n")}`)
    })
  },
})
