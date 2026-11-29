import { test, expect, jest } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import type { Readable, Writable } from "node:stream"
import { OWNER_WATCH, processGroupGone, startAntigravityProcess } from "./antigravity-process"
import { processGroupAlive } from "./worker-sandbox"
import { AntigravityStop } from "./antigravity-stream"
import { isProcessRunning } from "@/util/process-running"

// AGY process ownership needs POSIX process groups; the runtime refuses Windows.
const posixTest = test.skipIf(process.platform === "win32")

const fake = `
const readline = require('node:readline');
const emit = x => console.log(JSON.stringify(x));
emit({event:'init',conversation_id:'c',init:{cwd:process.cwd(),model:'fake',tools:[],permission_mode:'request-review'}});
let turns=0;
readline.createInterface({input:process.stdin}).on('line',line=>{
 JSON.parse(line); turns++;
 emit({event:'step_update',step_update:{conversation_id:'c',step_index:turns,state:'DONE',step_type:'agent_response',text_delta:'hello'}});
 emit({event:'result',result:{conversation_id:'c',status:'SUCCESS',response:'hello',duration_seconds:turns,num_turns:turns,usage:{input_tokens:turns,output_tokens:turns,thinking_tokens:0,cache_read_tokens:0,total_tokens:turns*2}}});
});`

const start = (script = fake, timeoutMs = 5000) =>
  startAntigravityProcess({
    command: [process.execPath, "-e", script],
    cwd: process.cwd(),
    model: "fake",
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs,
    onRecord: async () => {},
  })

// Resolves to the rejection message so stop-reason assertions stay synchronous.
const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )

posixTest("official conversation stays alive across two turns and closes only on finish", async () => {
  const worker = start()
  try {
    expect((await worker.send("one")).num_turns).toBe(1)
    expect((await worker.send("two")).num_turns).toBe(2)
    worker.finish()
    expect((await worker.done).exitCode).toBe(0)
  } finally {
    worker.cancel()
    await worker.done.catch(() => {})
  }
})

posixTest("a ready conversation waits for the operator past the former five-minute idle kill", async () => {
  jest.useFakeTimers()
  const worker = start(fake, 60 * 60 * 1000)
  try {
    expect((await worker.send("one")).num_turns).toBe(1)
    // Operator think time: only the declared attempt deadline may end a ready conversation.
    jest.advanceTimersByTime(10 * 60 * 1000)
    jest.useRealTimers()
    expect((await worker.send("two")).num_turns).toBe(2)
    worker.finish()
    expect((await worker.done).exitCode).toBe(0)
  } finally {
    jest.useRealTimers()
    worker.cancel()
    await worker.done.catch(() => {})
  }
})

posixTest("a process that never initializes reports an initialization timeout", async () => {
  jest.useFakeTimers()
  const worker = start("setInterval(()=>{},1000)", 60 * 60 * 1000)
  try {
    jest.advanceTimersByTime(30_000)
    // Fake timers also hold the process-tree kill escalation delay.
    jest.advanceTimersByTime(1_000)
    jest.useRealTimers()
    expect(await rejection(worker.done)).toStartWith(AntigravityStop.initialization)
  } finally {
    jest.useRealTimers()
    worker.cancel()
    await worker.done.catch(() => {})
  }
})

// Each stop reason gets its own test, so a failure names the behaviour that broke.
posixTest("the recorded failure names a release as what ended the process", async () => {
  const released = start("process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)")
  released.cancel(AntigravityStop.released)
  expect(await rejection(released.done)).toStartWith(AntigravityStop.released)
})

// Three sequential crashes prove the exit wins every time. Each stop also waits
// until the worker's process group is confirmed gone, which takes about two
// seconds on some Linux hosts, so this test gets more than the default limit.
posixTest(
  "the recorded failure names a crash as what ended the process",
  async () => {
    // A crash during a turn closes stdout and exits together; the exit must win deterministically.
    const crash = `console.log(JSON.stringify({event:'init',conversation_id:'c',init:{cwd:process.cwd(),model:'fake',tools:[],permission_mode:'request-review'}}));
      require('node:readline').createInterface({input:process.stdin}).on('line',()=>process.exit(7))`
    for (let attempt = 0; attempt < 3; attempt++) {
      const crashed = start(crash)
      expect(await rejection(crashed.send("one"))).toBe(`${AntigravityStop.exit} (7).`)
      expect(await rejection(crashed.done)).toStartWith(`${AntigravityStop.exit} (7).`)
    }
  },
  20_000,
)

posixTest("the recorded failure names malformed output as what ended the process", async () => {
  const malformed = start("console.log('not-json'); setInterval(()=>{},1000)")
  expect(await rejection(malformed.done)).toStartWith(AntigravityStop.protocol)
})

posixTest("malformed output stops the process", async () => {
  const worker = start("console.log('not-json'); setInterval(()=>{},1000)")
  expect(await rejection(worker.done)).not.toBe("resolved")
})

posixTest("zero exit without a result never succeeds", async () => {
  const worker = start("setTimeout(()=>process.exit(0),50)")
  const turn = worker.send("hello")
  expect(await rejection(turn)).not.toBe("resolved")
  expect(await rejection(worker.done)).not.toBe("resolved")
})

posixTest("cancellation and timeout terminate a worker ignoring TERM", async () => {
  const script = "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"
  const cancelled = start(script)
  cancelled.cancel()
  expect(await rejection(cancelled.done)).toContain("cancelled")
  const timed = start(script, 300)
  expect(await rejection(timed.done)).toContain("timed out")
})

posixTest("ownership pipe kills the worker after abrupt DAX parent death", async () => {
  const modulePath = new URL("./antigravity-process.ts", import.meta.url).pathname
  const child = `console.log(JSON.stringify({event:'init',conversation_id:'c',init:{cwd:process.cwd(),model:'fake',tools:[String(process.pid)],permission_mode:'request-review'}})); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)`
  const parentScript = `import { startAntigravityProcess } from ${JSON.stringify(modulePath)};
    const worker = startAntigravityProcess({command:[${JSON.stringify(process.execPath)},'-e',${JSON.stringify(child)}],cwd:process.cwd(),model:'fake',env:{},timeoutMs:5000,onRecord:async r=>{if(r.event==='init')console.log(r.init.tools[0])}});
    worker.done.catch(()=>{});`
  const parent = Bun.spawn([process.execPath, "-e", parentScript], { stdout: "pipe", stderr: "pipe" })
  let pid: number | undefined
  try {
    const reader = parent.stdout.getReader()
    const first = await reader.read()
    pid = Number(new TextDecoder().decode(first.value).trim())
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true)
    parent.kill("SIGKILL")
    await parent.exited
    const alive = () => isProcessRunning(pid!)
    for (let attempt = 0; attempt < 40 && alive(); attempt++) await Bun.sleep(50)
    expect(alive()).toBe(false)
  } finally {
    parent.kill("SIGKILL")
    if (pid && pid > 1) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // Already reaped by the ownership watcher.
      }
    }
  }
})

posixTest("the ownership watcher reaps the AGY group under every POSIX shell on this host", async () => {
  // Debian and Ubuntu use dash for /bin/sh while macOS uses bash; both must reap.
  const child = "console.log(process.pid); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"
  const alive = isProcessRunning
  for (const shell of ["/bin/sh", "/bin/dash", "/bin/bash"].filter((path) => existsSync(path))) {
    const owned = spawn(shell, ["-c", OWNER_WATCH, "dax-agy-owner", process.execPath, "-e", child], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore", "pipe"],
    })
    const pid = Number(
      await new Promise<string>((resolve) => (owned.stdout as Readable).once("data", (chunk) => resolve(String(chunk)))),
    )
    try {
      expect(alive(pid)).toBe(true)
      // DAX death closes the only writer of the ownership pipe.
      const lease = owned.stdio[3] as Writable
      lease.destroy()
      for (let attempt = 0; attempt < 40 && alive(pid); attempt++) await Bun.sleep(50)
      expect({ shell, alive: alive(pid) }).toEqual({ shell, alive: false })
    } finally {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        // Already reaped by the ownership watcher.
      }
    }
  }
}, 20_000)

posixTest("process-group exit is confirmed only after its last member is gone", async () => {
  // Stands in for a killed watcher not yet reaped: the group still exists for a
  // moment after DAX's kill returns, so an immediate check would misreport it.
  const lingering = spawn("/bin/sh", ["-c", "sleep 0.4"], { detached: true, stdio: "ignore" })
  const pgid = lingering.pid!
  try {
    expect(processGroupAlive(pgid)).toBe(true)
    expect(await processGroupGone(pgid, 50)).toBe(false)
    expect(await processGroupGone(pgid, 5_000)).toBe(true)
  } finally {
    try {
      process.kill(-pgid, "SIGKILL")
    } catch {
      // Already exited.
    }
  }
})
