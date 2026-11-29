import { Bus } from "@/bus"
import { Log } from "../util/log"
import type { Context } from "hono"
import { streamSSE } from "hono/streaming"

const log = Log.create({ service: "server" })

export function streamInstanceEvents(c: Context) {
  log.info("event connected")
  return streamSSE(c, async (stream) => {
    void stream.writeSSE({
      data: JSON.stringify({
        type: "server.connected",
        properties: {},
      }),
    })
    const unsub = Bus.subscribeAll(async (event) => {
      await stream.writeSSE({
        data: JSON.stringify(event),
      })
      if (event.type === Bus.InstanceDisposed.type) {
        void stream.close()
      }
    })

    // Send heartbeat every 30s to prevent WKWebView timeout (60s default)
    const heartbeat = setInterval(() => {
      void stream.writeSSE({
        data: JSON.stringify({
          type: "server.heartbeat",
          properties: {},
        }),
      })
    }, 30000)

    await new Promise<void>((resolve) => {
      stream.onAbort(() => {
        clearInterval(heartbeat)
        unsub()
        resolve()
        log.info("event disconnected")
      })
    })
  })
}
