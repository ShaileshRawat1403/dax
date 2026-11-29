import { readFileSync } from "node:fs"

/**
 * True while a process is still running.
 *
 * `process.kill(pid, 0)` alone also succeeds for a zombie: a process that has
 * already exited but that its parent has not collected yet. A killed process
 * that was handed to PID 1 stays a zombie for good in containers whose PID 1
 * does not collect children (common in Docker and sandboxed CI), so on Linux
 * the process state is read as well and a zombie counts as exited.
 */
export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (process.platform !== "linux") return true
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    // The state follows the command name, which is wrapped in parentheses and
    // may itself contain spaces or parentheses.
    const state = stat.slice(stat.lastIndexOf(")") + 2).charAt(0)
    return state !== "Z" && state !== "X"
  } catch {
    // The process disappeared between the two checks.
    return false
  }
}
