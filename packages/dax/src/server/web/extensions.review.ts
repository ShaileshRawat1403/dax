import { Hono } from "hono"
import { z } from "zod"
import { Instance } from "@/project/instance"
import { Plugin } from "@/plugin"
import { MCP } from "@/mcp"
import { Config } from "@/config/config"
import { ProjectMcpServers } from "@/mcp/project-servers"
import { Skill } from "@/skill/skill"
import { getSecrets } from "@/secrets/secrets-loader"

const changing = Instance.state(() => new Set<string>())
const authorizing = Instance.state(() => new Map<string, string>())
const serverName = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/i)
  .refine((name) => name !== "constructor")
const serverAddress = z
  .string()
  .trim()
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return (
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    )
  })
const definitionAction = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["add", "edit"]), name: serverName, url: serverAddress }).strict(),
  z.object({ action: z.literal("remove"), name: serverName }).strict(),
])
const authAction = z.object({ name: serverName }).strict()

const connectionAction = z.object({ name: z.string().min(1), action: z.enum(["connect", "disconnect"]) }).strict()

export function WebExtensionRoutes() {
  return new Hono()
    .use(async (c, next) => {
      if (!(await getSecrets()).serverPassword) return c.json({ error: "Plugin inventory requires local access." }, 403)
      if (c.req.method === "POST") {
        const origin = c.req.header("origin")
        if (origin && origin !== new URL(c.req.url).origin)
          return c.json({ error: "Use the DAX workspace origin." }, 403)
        if (c.req.header("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json")
          return c.json({ error: "Send the action as JSON." }, 415)
      }
      return next()
    })
    .get("/", async (c) => {
      const [sources, servers, skills, managed] = await Promise.all([
        Plugin.toolsFromSources(),
        MCP.status(),
        Skill.all(),
        ProjectMcpServers.list(),
      ])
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
        servers: Object.entries(servers).map(([name, { status }]) => ({
          name,
          status,
          ...(Object.hasOwn(managed, name) ? { url: managed[name].url } : {}),
        })),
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
      const input = definitionAction.safeParse(await c.req.json().catch(() => null))
      if (!input.success)
        return c.json({ error: "Enter a server name and an HTTPS URL. HTTP is available for localhost fixtures." }, 400)
      const { name, action } = input.data
      const active = changing()
      if (active.has(name)) return c.json({ error: "This connection is already changing." }, 409)
      active.add(name)
      try {
        const managed = await ProjectMcpServers.list()
        if (action !== "add" && !Object.hasOwn(managed, name))
          return c.json({ error: "This definition is managed by DAX configuration." }, 404)
        if (action === "add" && Object.hasOwn(await ProjectMcpServers.effective(await Config.get()), name))
          return c.json({ error: "A connection with this name already exists." }, 409)
        if (action !== "add") {
          await MCP.disconnect(name)
          if (action === "remove" || managed[name].url !== input.data.url) await MCP.removeAuth(name)
        }
        if (action === "remove") {
          await ProjectMcpServers.remove(name)
          authorizing().delete(name)
          return c.json({ removed: true })
        }
        await ProjectMcpServers.save(name, { type: "remote", url: input.data.url, enabled: false })
        authorizing().delete(name)
        return c.json({ saved: true })
      } finally {
        active.delete(name)
      }
    })
    .post("/oauth", async (c) => {
      const input = authAction.safeParse(await c.req.json().catch(() => null))
      if (!input.success) return c.json({ error: "Select a project-managed server." }, 400)
      const { name } = input.data
      const active = changing()
      if (active.has(name)) return c.json({ error: "This connection is already changing." }, 409)
      active.add(name)
      const flows = authorizing()
      flows.set(name, "pending")
      try {
        if (!Object.hasOwn(await ProjectMcpServers.list(), name)) {
          flows.delete(name)
          active.delete(name)
          return c.json({ error: "OAuth here is available for project-managed servers." }, 404)
        }
        const { authorizationUrl, completion } = await MCP.beginBrowserAuth(name)
        void completion
          .then((status) => {
            flows.set(name, status?.status === "connected" ? "connected" : "failed")
          })
          .catch(() => {
            flows.set(name, "failed")
          })
          .finally(() => active.delete(name))
        return c.json({ authorizationUrl })
      } catch {
        flows.set(name, "failed")
        active.delete(name)
        return c.json({ error: "Could not start sign-in. Check the server configuration and retry." }, 502)
      }
    })
    .get("/oauth", async (c) => {
      const name = c.req.query("name")
      if (!name || !Object.hasOwn(await ProjectMcpServers.list(), name))
        return c.json({ error: "MCP connection not found." }, 404)
      return c.json({ status: authorizing().get(name) ?? "idle" })
    })
    .get("/skill", async (c) => {
      const name = c.req.query("name")
      const skill = (await Skill.all()).find((entry) => entry.name === name)
      if (!skill) return c.json({ error: "Skill not found in this workspace." }, 404)
      return c.json({ content: skill.content })
    })
}
