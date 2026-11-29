import { Agent } from "@/agent/agent"
import { Identifier } from "@/id/id"
import { MCP } from "@/mcp"
import { Instance } from "@/project/instance"
import { Provider } from "@/provider/provider"
import { Session } from "@/session"
import { SessionPrompt } from "@/session/prompt"
import { SessionStatus } from "@/session/status"
import { Storage } from "@/storage/storage"
import { ToolRegistry } from "@/tool/registry"
import { Hono, type MiddlewareHandler } from "hono"
import { z } from "zod"

const newTitle = "New chat"
const suffix = "_webchat"
const denyTools = [{ permission: "*", pattern: "*", action: "deny" }] satisfies Session.Info["permission"]
const chatMessage = z.object({ text: z.string().trim().min(1).max(20_000) }).strict()

// Keep the surface marker on the native session ID. The normal generated ID
// retains its ordering, and titles and other mutable session data can change.
function isChat(session: Session.Info) {
  return (
    session.id.endsWith(suffix) &&
    session.projectID === Instance.project.id &&
    session.directory === Instance.directory &&
    !session.parentID &&
    !session.time.archived &&
    (!session.governingRunId || session.governingRunId === session.id)
  )
}

function chatSummary(session: Session.Info) {
  return { id: session.id, title: session.title, updatedAt: session.time.updated }
}

async function findChat(id: string) {
  if (!id.endsWith(suffix) || !Identifier.schema("session").safeParse(id).success) return
  const session = await Session.get(id).catch((error) => {
    if (error instanceof Storage.NotFoundError || error instanceof Session.IdentityMismatchError) return
    throw error
  })
  if (session && isChat(session)) return session
}

async function chatModel() {
  const agent = await Agent.get("build")
  if (!agent) return
  const model =
    agent.model ??
    (await Provider.defaultModel().catch((error) => {
      if (error instanceof Error && ["no providers found", "no models found"].includes(error.message)) return
      throw error
    }))
  if (!model || model.providerID.startsWith("worker:")) return
  return Provider.getModel(model.providerID, model.modelID).catch((error) => {
    if (error instanceof Provider.ModelNotFoundError) return
    throw error
  })
}

const sameOrigin: MiddlewareHandler = async (c, next) => {
  const origin = c.req.header("origin")
  if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "Use the DAX workspace origin." }, 403)
  await next()
}

export function WebChatRoutes() {
  // The native status starts when the provider loop starts. Reserve the
  // session while resolving the model and preparing the prompt as well.
  const submitting = new Set<string>()
  const modelMissing = "No chat model is configured. Set up a model in the DAX CLI, then refresh."
  const missing = { error: "Conversation not found in this project." }

  return new Hono()
    .get("/", async (c) => {
      const conversations = []
      for await (const session of Session.list()) {
        if (isChat(session)) conversations.push(chatSummary(session))
      }
      return c.json(conversations.sort((a, b) => b.updatedAt - a.updatedAt))
    })
    .get("/model", async (c) => {
      const model = await chatModel()
      return c.json({ model: model ? { name: model.name } : null })
    })
    .post("/", sameOrigin, async (c) => {
      const session = await Session.createNext({
        id: Identifier.descending("session") + suffix,
        title: newTitle,
        directory: Instance.directory,
        permission: denyTools,
      })
      return c.json(chatSummary(session), 201)
    })
    .get("/:id", async (c) => {
      const session = await findChat(c.req.param("id"))
      if (!session) return c.json(missing, 404)
      const history = await Session.messages({ sessionID: session.id })
      const status = SessionStatus.get(session.id)
      return c.json({
        ...chatSummary(session),
        progress: status.type === "idle" && submitting.has(session.id) ? "busy" : status.type,
        messages: history
          .filter(({ info }) => info.role === "user" || !info.summary)
          .map(({ info, parts }) => ({
            id: info.id,
            role: info.role,
            text: parts.flatMap((part) =>
              part.type === "text" && !part.synthetic && !part.ignored ? [part.text] : [],
            ),
            ...(info.role === "assistant"
              ? { parentId: info.parentID, completed: Boolean(info.time.completed), failed: Boolean(info.error) }
              : {}),
          })),
      })
    })
    .post("/:id/message", sameOrigin, async (c) => {
      if (c.req.header("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json")
        return c.json({ error: "Send the message as JSON." }, 415)
      const input = chatMessage.safeParse(await c.req.json().catch(() => null))
      if (!input.success) return c.json({ error: "Enter a message between 1 and 20,000 characters." }, 400)
      const session = await findChat(c.req.param("id"))
      if (!session) return c.json(missing, 404)
      if (submitting.has(session.id) || SessionStatus.get(session.id).type !== "idle")
        return c.json({ error: "DAX is already responding in this conversation." }, 409)
      submitting.add(session.id)
      try {
        const model = await chatModel()
        if (!model) return c.json({ error: modelMissing }, 422)
        // Native permission checks still apply. Turn off each offered alias
        // too so providers receive a conversational prompt with no tools.
        const aliases = [...(await ToolRegistry.ids()), ...Object.keys(await MCP.tools())]
        const tools = Object.fromEntries(["*", ...aliases].map((alias) => [alias, false]))
        if (session.title === newTitle && !(await Session.messages({ sessionID: session.id, limit: 1 })).length) {
          const title = Array.from(input.data.text.replace(/\s+/g, " "))
          await Session.update(session.id, (draft) => {
            draft.title = title.slice(0, 72).join("") + (title.length > 72 ? "…" : "")
          })
        }
        const response = await SessionPrompt.prompt({
          sessionID: session.id,
          agent: "build",
          model: { providerID: model.providerID, modelID: model.id },
          system: "Respond in text. This conversation has no tools.",
          tools,
          parts: [{ type: "text", text: input.data.text }],
        })
        if (response.info.role === "assistant" && response.info.error)
          return c.json({ error: "DAX could not finish the response. Check the model and try a follow-up." }, 502)
        return c.body(null, 204)
      } finally {
        submitting.delete(session.id)
      }
    })
}
