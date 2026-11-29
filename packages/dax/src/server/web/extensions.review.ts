import { Hono } from "hono"
import { z } from "zod"
import { Instance } from "@/project/instance"
import { Plugin } from "@/plugin"
import { MCP } from "@/mcp"
import { Skill } from "@/skill/skill"
import { getSecrets } from "@/secrets/secrets-loader"

const changing = Instance.state(() => new Set<string>())
const connectionAction = z.object({ name: z.string().min(1), action: z.enum(["connect", "disconnect"]) }).strict()

export function WebExtensionRoutes() {
  return new Hono()
    .use(async (c, next) => {
      if (!(await getSecrets()).serverPassword) return c.json({ error: "Plugin inventory requires local access." }, 403)
      return next()
    })
    .get("/", async (c) => {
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
    .get("/tools", async (c) => {
      const name = c.req.query("name")
      const statuses = await MCP.status()
      if (!name || !Object.hasOwn(statuses, name)) return c.json({ error: "MCP connection not found." }, 404)
      const status = statuses[name].status
      const tools = status === "connected" ? await MCP.toolCatalog(name) : []
      return c.json({ status, tools: tools.map(({ name, description }) => ({ name, description })) })
    })
    .post("/connection", async (c) => {
      const origin = c.req.header("origin")
      if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "Use the DAX workspace origin." }, 403)
      if (c.req.header("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json")
        return c.json({ error: "Send the connection action as JSON." }, 415)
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
    .get("/skill", async (c) => {
      const name = c.req.query("name")
      const skill = (await Skill.all()).find((entry) => entry.name === name)
      if (!skill) return c.json({ error: "Skill not found in this workspace." }, 404)
      return c.json({ content: skill.content })
    })
}
