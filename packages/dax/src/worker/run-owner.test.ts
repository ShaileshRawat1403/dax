import { expect, spyOn, test } from "bun:test"
import os from "node:os"
import { currentBoot, ownerLiveness, processStart } from "./run-owner"

test.skipIf(process.platform !== "darwin")("blocked process probes leave recovery uncertain", () => {
  const spawn = spyOn(Bun, "spawnSync").mockImplementation(() => {
    throw new Error("Process inspection is unavailable")
  })
  try {
    expect(currentBoot()).toBeNull()
    expect(processStart(process.pid)).toBeNull()
    expect(ownerLiveness({ pid: process.pid, host: os.hostname(), boot: null, start: "recorded" }).state).toBe(
      "unknown",
    )
  } finally {
    spawn.mockRestore()
  }
})

test.skipIf(process.platform !== "linux")("recovery cannot infer liveness across PID namespaces", () => {
  expect(
    ownerLiveness({
      pid: process.pid,
      host: os.hostname(),
      boot: currentBoot(),
      start: "recorded",
      pidNamespace: "different",
    }).state,
  ).toBe("unknown")
})
