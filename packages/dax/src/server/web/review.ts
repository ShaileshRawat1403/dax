import { Hono } from "hono"
import { Identifier } from "@/id/id"
import { Session } from "@/session"
import { Storage } from "@/storage/storage"
import { RunGateway } from "../run-gateway"
import page from "./index.review.html" with { type: "text" }
import styles from "./style.review.css" with { type: "text" }
import client from "./client.review.js" with { type: "text" }

// Bun honors the text import attribute at runtime. TypeScript resolves the
// file extensions as HTML or JavaScript modules regardless of that attribute.
function embeddedText(asset: unknown): string {
  if (typeof asset !== "string") throw new TypeError("DAX review assets must be loaded as text")
  return asset
}

export function WebReviewRoutes() {
  return new Hono()
    .use(async (c, next) => {
      c.header("Cache-Control", "no-store")
      c.header("X-Content-Type-Options", "nosniff")
      c.header("Referrer-Policy", "no-referrer")
      c.header(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      )
      await next()
    })
    .get("/", (c) => c.html(embeddedText(page)))
    .get("/review.css", (c) => c.body(styles, 200, { "Content-Type": "text/css; charset=utf-8" }))
    .get("/review.js", (c) => c.body(embeddedText(client), 200, { "Content-Type": "text/javascript; charset=utf-8" }))
    .get("/runs", async (c) => c.json(await RunGateway.getOverview(50, "worker_run")))
    .get("/runs/:id", async (c) => {
      const parsed = Identifier.schema("session").safeParse(c.req.param("id"))
      if (!parsed.success) return c.json({ error: "Run not found in this project." }, 404)
      try {
        return c.json(await RunGateway.getWorkerReview(parsed.data))
      } catch (error) {
        if (error instanceof Storage.NotFoundError || error instanceof Session.IdentityMismatchError)
          return c.json({ error: "Run not found in this project." }, 404)
        throw error
      }
    })
}
