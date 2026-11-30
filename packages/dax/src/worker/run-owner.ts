/**
 * Which process owns a worker run, so recovery can tell a quiet run from a dead one.
 *
 * The worker run writes this record before it creates a checkout, and so
 * before any pin can exist. It names the process (pid), the machine, the boot
 * of that machine, and the process's start time, so a pid that was reused by
 * another process is not mistaken for the run's own.
 */
import os from "os"
import { readFileSync, readlinkSync } from "fs"
import { z } from "zod"
import { Instance } from "@/project/instance"
import { Storage } from "@/storage/storage"

export const RunOwnerSchema = z
  .object({
    pid: z.number().int().positive(),
    host: z.string(),
    boot: z.string().nullable(),
    start: z.string().nullable(),
    pidNamespace: z.string().nullable().optional(),
  })
  .strict()
export type RunOwner = z.infer<typeof RunOwnerSchema>

export type OwnerLiveness = { state: "live" | "gone" | "unknown"; detail: string }

const ownerKey = (runId: string) => ["worker_run_owner", Instance.project.id, runId]

function probe(command: string, ...args: string[]): string | null {
  try {
    const result = Bun.spawnSync([command, ...args], { stdout: "pipe", stderr: "ignore" })
    return result.exitCode === 0 ? result.stdout.toString().trim() || null : null
  } catch {
    return null
  }
}

function linuxPidNamespace(): string | null {
  try {
    return readlinkSync("/proc/self/ns/pid")
  } catch {
    return null
  }
}

/** This machine's boot, so a record from before a restart is known to be dead. */
export function currentBoot(): string | null {
  if (process.platform === "linux") {
    try {
      return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null
    } catch {
      return null
    }
  }
  if (process.platform === "darwin") {
    return probe("/usr/sbin/sysctl", "-n", "kern.boottime")
  }
  if (process.platform === "win32") {
    return probe(
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')",
    )
  }
  return null
}

/**
 * A token for when process `pid` started, stable for the life of that process,
 * or null when it cannot be read. "zombie" for a process that has exited but
 * not been reaped.
 */
export function processStart(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      // Fields after the command name, which is in parentheses and may contain spaces.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      if (fields[0] === "Z" || fields[0] === "X") return "zombie"
      return fields[19] ?? null
    } catch {
      return null
    }
  }
  if (process.platform === "darwin") {
    if (probe("/bin/ps", "-o", "stat=", "-p", String(pid))?.startsWith("Z")) return "zombie"
    return probe("/bin/ps", "-o", "lstart=", "-p", String(pid))
  }
  if (process.platform === "win32") {
    return probe(
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `try { $p = Get-Process -Id ${pid} -ErrorAction Stop; if ($p.StartTime) { $p.StartTime.ToUniversalTime().ToString('o') } } catch {}`,
    )
  }
  return null
}

/** Record this process as the run's owner. Written before the run can create a checkout or pins. */
export async function recordRunOwner(runId: string): Promise<void> {
  const owner: RunOwner = {
    pid: process.pid,
    host: os.hostname(),
    boot: currentBoot(),
    start: processStart(process.pid),
    ...(process.platform === "linux" ? { pidNamespace: linuxPidNamespace() } : {}),
  }
  await Storage.write(ownerKey(runId), owner)
}

/** The run's owner record, null when there is none, or an error when it cannot be read. */
export async function readRunOwner(runId: string): Promise<RunOwner | null | Error> {
  try {
    return RunOwnerSchema.parse(await Storage.read<unknown>(ownerKey(runId)))
  } catch (error) {
    if (Storage.NotFoundError.isInstance(error)) return null
    return error instanceof Error ? error : new Error(String(error))
  }
}

/**
 * Whether the recorded owner is still running. "gone" only on positive
 * evidence: the machine restarted, the pid no longer exists, the process has
 * exited, or the pid now belongs to a process that started at another time.
 * Anything DAX cannot check is "unknown".
 */
export function ownerLiveness(owner: RunOwner): OwnerLiveness {
  const who = `process ${owner.pid}`
  if (owner.host !== os.hostname()) {
    return { state: "unknown", detail: `${who} ran on another machine (${owner.host})` }
  }
  const boot = currentBoot()
  if (process.platform === "linux") {
    const namespace = linuxPidNamespace()
    if (!boot || boot !== owner.boot || !namespace || namespace !== owner.pidNamespace) {
      return { state: "unknown", detail: `DAX cannot confirm the PID namespace for ${who}` }
    }
  }
  if (owner.boot && boot && owner.boot !== boot) {
    return { state: "gone", detail: `this machine has restarted since ${who} started` }
  }
  try {
    process.kill(owner.pid, 0)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ESRCH") return { state: "gone", detail: `${who} no longer exists` }
    if (code !== "EPERM") return { state: "unknown", detail: `DAX could not check ${who} (${code ?? String(error)})` }
  }
  const start = processStart(owner.pid)
  if (start === "zombie") return { state: "gone", detail: `${who} has exited` }
  if (!owner.start || !start) {
    return { state: "unknown", detail: `a ${who} exists, and DAX cannot confirm it is the run's own` }
  }
  if (start !== owner.start) return { state: "gone", detail: `pid ${owner.pid} now belongs to a different process` }
  return { state: "live", detail: `${who} is still running` }
}
