import { Hono, type Context } from "hono"
import { z } from "zod"
import { Instance } from "@/project/instance"
import { Plugin } from "@/plugin"
import { MCP } from "@/mcp"
import { applyChange, listServers, McpChange, McpConfigError, type McpConfigErrorCode } from "@/mcp/config-file"
import { Skill } from "@/skill/skill"
import { SessionStatus } from "@/session/status"
import { getSecrets } from "@/secrets/secrets-loader"

const changing = Instance.state(() => new Set<string>())
const connectionAction = z.object({ name: z.string().min(1), action: z.enum(["connect", "disconnect"]) }).strict()

const errorStatus: Record<McpConfigErrorCode, 400 | 404 | 409 | 422> = {
  invalid: 400,
  not_found: 404,
  name_taken: 409,
  stale: 409,
  unavailable: 409,
  confirmation_required: 409,
  file_error: 422,
}

/** Live work in this project. Reloading config now would cut it off. */
function projectBusy() {
  return Object.values(SessionStatus.list()).some((status) => status.type !== "idle")
}

/**
 * Writes from a browser must come from this exact origin. `Sec-Fetch-Site` and
 * `Origin` are set by the browser and cannot be forged by page script; a JSON
 * content type forces a CORS preflight for any cross-origin attempt.
 */
function rejectCrossOrigin(c: Context) {
  const site = c.req.header("sec-fetch-site")
  if (site && site !== "same-origin") return c.json({ error: "Use the DAX workspace origin." }, 403)
  const origin = c.req.header("origin")
  if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "Use the DAX workspace origin." }, 403)
  if (c.req.header("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json")
    return c.json({ error: "Send the change as JSON." }, 415)
  return undefined
}

export function WebExtensionRoutes() {
  return new Hono()
    .use(async (c, next) => {
      // Read-only servers (no DAX_SERVER_PASSWORD) never expose the inventory or
      // accept changes here. The server-wide guard rejects writes as well.
      if (!(await getSecrets()).serverPassword)
        return c.json({ error: "Plugin inventory requires local access.", readOnly: true }, 403)
      if (!["GET", "HEAD"].includes(c.req.method)) {
        const rejected = rejectCrossOrigin(c)
        if (rejected) return rejected
      }
      return next()
    })
    .get("/", async (c) => {
      const [sources, statuses, skills, listing] = await Promise.all([
        Plugin.toolsFromSources(),
        MCP.status(),
        Skill.all(),
        listServers(),
      ])
      const plugins = new Map<string, { name: string; kind: string }>()
      for (const { origin } of sources) {
        const [kind, specifier] = origin
        if (!specifier) continue
        const name = specifier.startsWith("file:") ? new URL(specifier).pathname.split("/").at(-1) : specifier
        if (!name || !/^[a-z0-9@/_.+-]+$/i.test(name)) continue
        plugins.set(specifier, { name, kind: kind === "internal" ? "Built in" : "Configured" })
      }
      const views = new Map(listing.servers.map((server) => [server.name, server]))
      const names = [...new Set([...Object.keys(statuses), ...views.keys()])].sort((a, b) => a.localeCompare(b))
      return c.json({
        plugins: [...plugins.values()],
        manage: listing.target,
        servers: names.map((name) => {
          const view = views.get(name)
          const live = Object.hasOwn(statuses, name) ? statuses[name].status : undefined
          const status = live ?? (view?.needsTrust ? "needs_trust" : view?.enabled === false ? "disabled" : "pending")
          return { scope: "inherited", editable: false, ...view, name, status }
        }),
        skills: skills.map(({ name, description }) => ({ name, description })),
      })
    })
    .get("/tools", async (c) => {
      const name = c.req.query("name")
      const statuses = await MCP.status()
      if (!name || !Object.hasOwn(statuses, name)) return c.json({ error: "MCP connection not found." }, 404)
      const status = statuses[name].status
      const tools = status === "connected" ? await MCP.toolCatalog(name) : []
      return c.json({ status, tools: tools.map(({ name, description }) => ({ name, description })) })
    })
    .post("/connection", async (c) => {
      const input = connectionAction.safeParse(await c.req.json().catch(() => null))
      if (!input.success) return c.json({ error: "Select a configured connection and an action." }, 400)
      const { name, action } = input.data
      const active = changing()
      if (active.has(name)) return c.json({ error: "This connection is already changing. Try again shortly." }, 409)
      active.add(name)
      try {
        const statuses = await MCP.status()
        if (!Object.hasOwn(statuses, name)) return c.json({ error: "MCP connection not found." }, 404)
        if (action === "connect" && statuses[name].status !== "connected") await MCP.connect(name)
        if (action === "disconnect" && statuses[name].status !== "disabled") await MCP.disconnect(name)
        const current = (await MCP.status())[name]
        if (!current) return c.json({ error: "MCP connection not found." }, 404)
        return c.json({ status: current.status })
      } finally {
        active.delete(name)
      }
    })
    .post("/definition", async (c) => {
      const input = McpChange.safeParse(await c.req.json().catch(() => null))
      if (!input.success) {
        const issue = input.error.issues[0]
        const custom = issue?.code === "custom" || issue?.code === "invalid_format" || issue?.code === "too_big"
        return c.json({ error: custom ? issue.message : "Check the server details and try again." }, 400)
      }
      const change = input.data
      const active = changing()
      if (active.has(change.name))
        return c.json({ error: "This connection is already changing. Try again shortly." }, 409)
      if (projectBusy())
        return c.json(
          { error: "DAX is working in this project. Save MCP changes when the current work finishes.", code: "busy" },
          409,
        )
      active.add(change.name)
      try {
        const result = await applyChange(change)
        if (result.status === "confirm") return c.json(result)
        // Stored sign-in belongs to the server definition that was just removed.
        if (result.status === "removed") await MCP.removeAuth(change.name)
        // Reload this project so config, trust and MCP connections pick up the file.
        await Instance.dispose()
        return c.json(result)
      } catch (error) {
        if (error instanceof McpConfigError)
          return c.json({ error: error.message, code: error.code }, errorStatus[error.code])
        throw error
      } finally {
        active.delete(change.name)
      }
    })
    .get("/skill", async (c) => {
      const name = c.req.query("name")
      const skill = (await Skill.all()).find((entry) => entry.name === name)
      if (!skill) return c.json({ error: "Skill not found in this workspace." }, 404)
      return c.json({ content: skill.content })
    })
}
