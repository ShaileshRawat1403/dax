import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { Instance } from "@/project/instance"
import { InstanceBootstrap } from "@/project/bootstrap"
import { Project } from "@/project/project"
import { Plugin } from "@/plugin"
import { MCP } from "@/mcp"
import { Skill } from "@/skill/skill"
import { getSecrets } from "@/secrets/secrets-loader"
import { ExternalWorkerId } from "@/worker/worker-adapter"
import { buildGovernedWorkerRunRequest } from "../worker-launch-request"
import { Identifier } from "@/id/id"
import { Session } from "@/session"
import { Storage } from "@/storage/storage"
import { RunGateway } from "../run-gateway"
import { streamInstanceEvents } from "../instance-events"
import { WebChatRoutes } from "./chat.review"
import page from "./index.review.html" with { type: "text" }
import styles from "./style.review.css" with { type: "text" }
// @ts-expect-error TypeScript reads these ES modules' exports; Bun's text loader supplies the default string.
import client from "./client.review.js" with { type: "text" }
// @ts-expect-error See above.
import model from "./model.review.js" with { type: "text" }
// @ts-expect-error See above.
import chat from "./client.chat.js" with { type: "text" }

// Bun honors the text import attribute at runtime. TypeScript resolves the
// file extensions as HTML or JavaScript modules regardless of that attribute.
function embeddedText(asset: unknown): string {
  if (typeof asset !== "string") throw new TypeError("DAX review assets must be loaded as text")
  return asset
}

const launchInput = z
  .object({
    workerId: ExternalWorkerId,
    task: z.string().trim().min(1).max(20_000),
    writeScope: z.array(z.string().trim().min(1).max(512)).min(1).max(100),
    verification: z.array(z.string().trim().min(1).max(512)).min(1).max(20),
    modelId: z.string().trim().min(1).max(512).optional(),
    modelName: z.string().trim().min(1).max(512).optional(),
  })
  .strict()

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
    .get("/model.js", (c) => c.body(embeddedText(model), 200, { "Content-Type": "text/javascript; charset=utf-8" }))
    .get("/chat.js", (c) => c.body(embeddedText(chat), 200, { "Content-Type": "text/javascript; charset=utf-8" }))
    .use(async (c, next) => {
      const selected = c.req.query("project")
      if (selected === undefined) return next()
      if (!(await getSecrets()).serverPassword)
        return c.json({ error: "Switching projects requires local access." }, 403)
      if (c.req.query("directory") !== undefined || c.req.header("x-dax-directory") !== undefined)
        return c.json({ error: "Select the project by ID." }, 400)
      const registered = (await Project.list()).find(
        ({ id, vcs }) => id === selected && id !== "global" && vcs === "git",
      )
      const missing = () => c.json({ error: "The selected repository is unavailable in DAX." }, 404)
      if (!registered || !path.isAbsolute(registered.worktree)) return missing()
      const directory = await realpath(registered.worktree).catch(() => undefined)
      if (!directory || directory !== path.resolve(registered.worktree) || directory === path.dirname(directory))
        return missing()
      const current = () => Instance.project.id === selected && Instance.worktree === directory
      return Instance.provide({
        directory,
        init: async () => {
          if (!current()) throw new HTTPException(404, { res: missing() })
          // Repository-local env files would otherwise change process-wide credentials for other tabs.
          await InstanceBootstrap({ loadEnvironment: false })
        },
        fn: () => (current() ? next() : missing()),
      })
    })
    .get("/events", streamInstanceEvents)
    .route("/chats", WebChatRoutes())
    .get("/projects", async (c) => {
      const current = Instance.project
      const projects = (await getSecrets()).serverPassword ? await Project.list() : []
      return c.json({
        current: current.id,
        projects: [current, ...projects.filter((project) => project.id !== current.id && project.id !== "global")].map(
          ({ id, name, worktree, vcs, time }) => ({
            id,
            name,
            repository: id === "global" ? Instance.directory : worktree,
            git: vcs === "git",
            updated: time.updated,
          }),
        ),
      })
    })
    .get("/extensions", async (c) => {
      if (!(await getSecrets()).serverPassword) return c.json({ error: "Plugin inventory requires local access." }, 403)
      const [sources, servers, skills] = await Promise.all([Plugin.toolsFromSources(), MCP.status(), Skill.all()])
      const plugins = new Map<string, { name: string; kind: string }>()
      for (const { origin } of sources) {
        const [kind, specifier] = origin
        if (!specifier) continue
        const name = specifier.startsWith("file:") ? new URL(specifier).pathname.split("/").at(-1) : specifier
        if (!name || !/^[a-z0-9@/_.+-]+$/i.test(name)) continue
        plugins.set(specifier, { name, kind: kind === "internal" ? "Built in" : "Configured" })
      }
      return c.json({
        plugins: [...plugins.values()],
        servers: Object.entries(servers).map(([name, { status }]) => ({ name, status })),
        skills: skills.map(({ name, description }) => ({ name, description })),
      })
    })
    .get("/account", async (c) => {
      const { serverPassword, serverUsername } = await getSecrets()
      return c.json({
        access: serverPassword ? "authenticated" : "read-only",
        operator: serverPassword ? (serverUsername ?? "dax") : null,
      })
    })
    .get("/project", async (c) => {
      const canWrite = Boolean((await getSecrets()).serverPassword)
      return c.json({
        repository: Instance.project.id === "global" ? Instance.directory : Instance.worktree,
        git: Instance.project.vcs === "git",
        canStartRuns: canWrite,
        canChat: canWrite,
      })
    })
    .post("/runs", async (c) => {
      const origin = c.req.header("origin")
      if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "Use the DAX workspace origin." }, 403)
      if (c.req.header("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
        return c.json({ error: "Send the task as JSON." }, 415)
      }
      if (Instance.project.vcs !== "git") return c.json({ error: "Open DAX in a Git repository to start a task." }, 400)
      const parsed = launchInput.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) return c.json({ error: "Enter a task, write scope, and verification commands." }, 400)
      let request
      try {
        request = buildGovernedWorkerRunRequest({ ...parsed.data, repoPath: Instance.worktree })
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : "DAX could not validate this task." }, 400)
      }
      const run = await RunGateway.createRun({
        ...request,
        metadata: { ...request.metadata, initiatedBy: "web-worker-launcher" },
      })
      if (run.workflowClass !== "worker_run")
        return c.json({ error: "DAX did not start a worker run.", runId: run.runId }, 409)
      return c.json({ runId: run.runId })
    })
    .get("/runs", async (c) => c.json(await RunGateway.getOverview(50, "worker_run", Instance.containsPath)))
    .get("/runs/:id", async (c) => {
      const parsed = Identifier.schema("session").safeParse(c.req.param("id"))
      if (!parsed.success) return c.json({ error: "Run not found in this project." }, 404)
      try {
        return c.json(await RunGateway.getWorkerReview(parsed.data, Instance.containsPath))
      } catch (error) {
        if (error instanceof Storage.NotFoundError || error instanceof Session.IdentityMismatchError)
          return c.json({ error: "Run not found in this project." }, 404)
        throw error
      }
    })
}
