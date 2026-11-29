import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import {
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { Config } from "../config/config"
import { Log } from "../util/log"
import { NamedError } from "@dax-ai/util/error"
import z from "zod/v4"
import { Instance } from "../project/instance"
import { Installation } from "../installation"
import { withTimeout } from "@/util/timeout"
import { validIssuer, McpOAuthProvider } from "./oauth-provider"
import { McpOAuthCallback } from "./oauth-callback"
import { McpAuth } from "./auth"
import { ProjectMcpServers } from "./project-servers"
import { BusEvent } from "../bus/bus-event"
import { Bus } from "@/bus"
import { TuiEvent } from "@/cli/cmd/tui/event"
import open from "open"
import { CapabilityIdentityError } from "@/capability/dynamic-identity"
import { createMcpToolCatalog, mcpExecutionIdentity, mcpToolSummary } from "./tool-identity"
import type { CapabilityDescriptor } from "@/capability/capability-types"
import { executableFacts, type ExecutableFacts } from "@/capability/implementation-binding"
import {
  bindMcpPromptRead,
  bindMcpResourceRead,
  requireMcpPromptRead,
  requireMcpResourceRead,
} from "./resource-identity"

/**
 * A local MCP server is a child process declared by configuration, and DAX
 * harvests `.env` files from every ancestor directory into its own environment.
 * Spreading the whole environment therefore handed every provider API key and
 * every project secret to any server the config named. Pass only what a process
 * needs to start; anything else a server requires is declared in its own
 * `environment` block, where the operator can see it.
 */
// The executable each local server was last launched from, per instance
// directory, as the launch itself resolved it.
const launches = new Map<string, ExecutableFacts>()

function baseEnvironment(): Record<string, string> {
  const allowed = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TMPDIR",
    "TZ",
    // Windows needs these to resolve anything at all.
    "SystemRoot",
    "SystemDrive",
    "COMSPEC",
    "PATHEXT",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
  ]
  const result: Record<string, string> = {}
  for (const key of allowed) {
    const value = process.env[key]
    if (value !== undefined) result[key] = value
  }
  return result
}

export namespace MCP {
  const log = Log.create({ service: "mcp" })
  const DEFAULT_TIMEOUT = 30_000

  export const Resource = z
    .object({
      name: z.string(),
      uri: z.string(),
      description: z.string().optional(),
      mimeType: z.string().optional(),
      client: z.string(),
    })
    .meta({ ref: "McpResource" })
  export type Resource = z.infer<typeof Resource>

  export const ToolSummary = z
    .object({
      server: z.string(),
      name: z.string(),
      description: z.string().optional(),
    })
    .meta({ ref: "McpToolSummary" })
  export type ToolSummary = z.infer<typeof ToolSummary>

  export const PromptSummary = z
    .object({
      server: z.string(),
      name: z.string(),
      description: z.string().optional(),
    })
    .meta({ ref: "McpPromptSummary" })
  export type PromptSummary = z.infer<typeof PromptSummary>

  export const ToolsChanged = BusEvent.define(
    "mcp.tools.changed",
    z.object({
      server: z.string(),
    }),
  )

  export const BrowserOpenFailed = BusEvent.define(
    "mcp.browser.open.failed",
    z.object({
      mcpName: z.string(),
      url: z.string(),
    }),
  )

  export const Failed = NamedError.create(
    "MCPFailed",
    z.object({
      name: z.string(),
    }),
  )

  type MCPClient = Client

  export const Status = z
    .discriminatedUnion("status", [
      z
        .object({
          status: z.literal("connected"),
        })
        .meta({
          ref: "MCPStatusConnected",
        }),
      z
        .object({
          status: z.literal("disabled"),
        })
        .meta({
          ref: "MCPStatusDisabled",
        }),
      z
        .object({
          status: z.literal("failed"),
          error: z.string(),
        })
        .meta({
          ref: "MCPStatusFailed",
        }),
      z
        .object({
          status: z.literal("needs_auth"),
        })
        .meta({
          ref: "MCPStatusNeedsAuth",
        }),
      z
        .object({
          status: z.literal("needs_client_registration"),
          error: z.string(),
        })
        .meta({
          ref: "MCPStatusNeedsClientRegistration",
        }),
    ])
    .meta({
      ref: "MCPStatus",
    })
  export type Status = z.infer<typeof Status>

  export const Ping = z
    .object({
      name: z.string(),
      status: Status,
      latency_ms: z.number(),
      tools: z.number(),
      prompts: z.number(),
      resources: z.number(),
      detail: z.string().optional(),
    })
    .meta({ ref: "McpPing" })
  export type Ping = z.infer<typeof Ping>

  export const Inspect = z
    .object({
      name: z.string(),
      status: Status,
      tools: ToolSummary.array(),
      prompts: PromptSummary.array(),
      resources: Resource.array(),
    })
    .meta({ ref: "McpInspect" })
  export type Inspect = z.infer<typeof Inspect>

  type State = {
    clients: Record<string, MCPClient>
    status: Record<string, Status>
    catalog: ReturnType<typeof createMcpToolCatalog>
    revisions: Map<string, number>
    pending: Set<Promise<unknown>>
    disposed: boolean
  }

  function installClient(s: State, serverName: string, client: MCPClient) {
    s.clients[serverName] = client
    s.status[serverName] = { status: "connected" }
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      if (s.disposed || s.clients[serverName] !== client) return
      s.catalog.invalidate(serverName)
      log.info("tools list changed notification received", { server: serverName })
      await Bus.publish(ToolsChanged, { server: serverName })
    })
    const resourceChanged = () => {
      if (s.disposed || s.clients[serverName] !== client) return
      s.revisions.set(serverName, (s.revisions.get(serverName) ?? 0) + 1)
      log.info("resource notification received", { server: serverName })
    }
    client.setNotificationHandler(ResourceListChangedNotificationSchema, resourceChanged)
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, resourceChanged)
    const previousClose = client.onclose
    client.onclose = () => {
      if (!s.disposed && s.clients[serverName] === client) {
        s.catalog.invalidate(serverName)
        s.revisions.set(serverName, (s.revisions.get(serverName) ?? 0) + 1)
        delete s.clients[serverName]
        s.status[serverName] = { status: "failed", error: "MCP connection closed" }
      }
      previousClose?.()
    }
  }

  export const executionIdentity = mcpExecutionIdentity
  /** This instance's valid MCP tools with their server, raw name and listed definition. Performs no discovery. */
  /** The executable this instance last launched for a local server, as that launch resolved it. */
  export function launchFacts(server: string): ExecutableFacts | undefined {
    return launches.get(`${Instance.directory}\0${server}`)
  }

  export async function catalogEntries() {
    const existing = state.peek()
    if (!existing) return Object.freeze([])
    return (await existing).catalog.entries()
  }

  /** The configured server and the server's own name for a bound tool. */
  export const toolSummary = mcpToolSummary

  /**
   * This instance's currently valid MCP tool descriptors. It reads state the
   * instance already created and never creates it: initializing MCP state
   * connects to configured servers and launches local ones, which a listing
   * must not cause.
   */
  export async function capabilities(): Promise<readonly CapabilityDescriptor[]> {
    const existing = state.peek()
    if (!existing) return Object.freeze([])
    return (await existing).catalog.list()
  }

  // Store transports for OAuth servers to allow finishing auth
  type TransportWithAuth = StreamableHTTPClientTransport | SSEClientTransport
  const pendingOAuthTransports = Instance.state(
    () => new Map<string, TransportWithAuth>(),
    async (transports) => {
      await Promise.allSettled([...transports.values()].map((transport) => transport.close()))
    },
  )

  // Prompt cache types
  type PromptInfo = Awaited<ReturnType<MCPClient["listPrompts"]>>["prompts"][number]

  type ResourceInfo = Awaited<ReturnType<MCPClient["listResources"]>>["resources"][number]
  type McpEntry = NonNullable<Config.Info["mcp"]>[string]
  function isMcpConfigured(entry: McpEntry): entry is Config.Mcp {
    return typeof entry === "object" && entry !== null && "type" in entry
  }

  const state = Instance.state(
    async () => {
      const cfg = await Config.get()
      const config = await ProjectMcpServers.effective(cfg)
      const clients: Record<string, MCPClient> = {}
      const status: Record<string, Status> = {}
      const s: State = {
        clients,
        status,
        catalog: createMcpToolCatalog(),
        revisions: new Map(),
        pending: new Set(),
        disposed: false,
      }

      await Promise.all(
        Object.entries(config).map(async ([key, mcp]) => {
          if (!isMcpConfigured(mcp)) {
            log.error("Ignoring MCP config entry without type", { key })
            return
          }

          // If disabled by config, mark as disabled without trying to connect
          if (mcp.enabled === false) {
            status[key] = { status: "disabled" }
            return
          }

          const result = await create(key, mcp).catch(() => undefined)
          if (!result) return

          status[key] = result.status

          if (result.mcpClient) {
            installClient(s, key, result.mcpClient)
          }
        }),
      )
      return s
    },
    async (state) => {
      state.disposed = true
      state.catalog.dispose()
      // A connection still being created must settle and close before disposal
      // completes; it may not install itself into an abandoned instance.
      await Promise.allSettled(state.pending)
      await Promise.all(
        Object.values(state.clients).map((client) =>
          client.close().catch((error) => {
            log.error("Failed to close MCP client", {
              error,
            })
          }),
        ),
      )
    },
  )

  // Helper function to fetch prompts for a specific client
  async function fetchPromptsForClient(clientName: string, client: Client) {
    const prompts = await client.listPrompts().catch((e) => {
      log.error("failed to get prompts", { clientName, error: e.message })
      return undefined
    })

    if (!prompts) {
      return
    }

    const commands: Record<string, PromptInfo & { client: string }> = {}

    for (const prompt of prompts.prompts) {
      const sanitizedClientName = clientName.replace(/[^a-zA-Z0-9_-]/g, "_")
      const sanitizedPromptName = prompt.name.replace(/[^a-zA-Z0-9_-]/g, "_")
      const key = sanitizedClientName + ":" + sanitizedPromptName

      commands[key] = { ...prompt, client: clientName }
    }
    return commands
  }

  async function fetchResourcesForClient(clientName: string, client: Client) {
    const resources = await client.listResources().catch((e) => {
      log.error("failed to get prompts", { clientName, error: e.message })
      return undefined
    })

    if (!resources) {
      return
    }

    const commands: Record<string, ResourceInfo & { client: string }> = {}

    for (const resource of resources.resources) {
      const sanitizedClientName = clientName.replace(/[^a-zA-Z0-9_-]/g, "_")
      const sanitizedResourceName = resource.name.replace(/[^a-zA-Z0-9_-]/g, "_")
      const key = sanitizedClientName + ":" + sanitizedResourceName

      commands[key] = { ...resource, client: clientName }
    }
    return commands
  }

  /**
   * Adds a new MCP server configuration and optionally connects to it.
   *
   * @param name - Unique name identifier for the MCP server
   * @param mcp - MCP configuration (local, remote, or OAuth)
   * @returns Result with status and optionally the connection
   */
  export async function add(name: string, mcp: Config.Mcp) {
    const s = await state()
    if (s.disposed) throw new CapabilityIdentityError("stale")
    const revision = (s.revisions.get(name) ?? 0) + 1
    s.revisions.set(name, revision)
    s.catalog.invalidate(name)
    const existingClient = s.clients[name]
    delete s.clients[name]
    s.status[name] = { status: "disabled" }
    const work = (async () => {
      // Invalidate before awaiting shutdown or discovery, never retarget prepared calls.
      if (existingClient)
        await existingClient.close().catch((error) => {
          log.error("Failed to close existing MCP client", { name, error })
        })
      if (s.disposed || s.revisions.get(name) !== revision) throw new CapabilityIdentityError("stale")
      const result = await create(name, mcp)
      if (s.disposed || s.revisions.get(name) !== revision) {
        await result?.mcpClient?.close()
        throw new CapabilityIdentityError("stale")
      }
      if (!result) {
        const status = {
          status: "failed" as const,
          error: "unknown error",
        }
        s.status[name] = status
        return {
          status,
        }
      }
      if (!result.mcpClient) {
        s.status[name] = result.status
        return {
          status: s.status,
        }
      }
      installClient(s, name, result.mcpClient)

      return {
        status: s.status,
      }
    })()
    s.pending.add(work)
    try {
      return await work
    } finally {
      s.pending.delete(work)
    }
  }

  async function create(key: string, mcp: Config.Mcp) {
    if (mcp.enabled === false) {
      log.info("mcp server disabled", { key })
      return {
        mcpClient: undefined,
        status: { status: "disabled" as const },
      }
    }

    log.info("found", { key, type: mcp.type })
    let mcpClient: MCPClient | undefined
    let status: Status | undefined = undefined

    if (mcp.type === "remote") {
      // OAuth is enabled by default for remote servers unless explicitly disabled with oauth: false
      const oauthDisabled = mcp.oauth === false
      const oauthConfig = typeof mcp.oauth === "object" ? mcp.oauth : undefined
      let authProvider: McpOAuthProvider | undefined

      if (!oauthDisabled) {
        authProvider = new McpOAuthProvider(
          await ProjectMcpServers.credentialName(key),
          mcp.url,
          {
            clientId: oauthConfig?.clientId,
            clientSecret: oauthConfig?.clientSecret,
            expectedIssuer: oauthConfig?.expectedIssuer,
            scope: oauthConfig?.scope,
          },
          {
            onRedirect: async (url) => {
              log.info("oauth redirect requested", { key, url: url.toString() })
              // Store the URL - actual browser opening is handled by startAuth
            },
          },
        )
      }

      const transports: Array<{ name: string; transport: TransportWithAuth }> = [
        {
          name: "StreamableHTTP",
          transport: new StreamableHTTPClientTransport(new URL(mcp.url), {
            authProvider,
            requestInit: mcp.headers ? { headers: mcp.headers } : undefined,
          }),
        },
        {
          name: "SSE",
          transport: new SSEClientTransport(new URL(mcp.url), {
            authProvider,
            requestInit: mcp.headers ? { headers: mcp.headers } : undefined,
          }),
        },
      ]

      let lastError: Error | undefined
      const connectTimeout = mcp.timeout ?? DEFAULT_TIMEOUT
      for (const { name, transport } of transports) {
        try {
          const client = new Client({
            name: "dax",
            version: Installation.VERSION,
          })
          await withTimeout(client.connect(transport), connectTimeout)
          mcpClient = client
          log.info("connected", { key, transport: name })
          status = { status: "connected" }
          break
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error))

          // Handle OAuth-specific errors
          if (error instanceof UnauthorizedError) {
            log.info("mcp server requires authentication", { key, transport: name })

            // Check if this is a "needs registration" error
            if (lastError.message.includes("registration") || lastError.message.includes("client_id")) {
              status = {
                status: "needs_client_registration" as const,
                error: "Server does not support dynamic client registration. Please provide clientId in config.",
              }
              // Show toast for needs_client_registration
              Bus.publish(TuiEvent.ToastShow, {
                title: "MCP Authentication Required",
                message: `Server "${key}" requires a pre-registered client ID. Add clientId to your config.`,
                variant: "warning",
                duration: 8000,
              }).catch((e) => log.debug("failed to show toast", { error: e }))
            } else {
              // Store transport for later finishAuth call
              pendingOAuthTransports().set(key, transport)
              status = { status: "needs_auth" as const }
              // Show toast for needs_auth
              Bus.publish(TuiEvent.ToastShow, {
                title: "MCP Authentication Required",
                message: `Server "${key}" requires authentication. Run: dax mcp auth ${key}`,
                variant: "warning",
                duration: 8000,
              }).catch((e) => log.debug("failed to show toast", { error: e }))
            }
            break
          }

          log.debug("transport connection failed", {
            key,
            transport: name,
            url: mcp.url,
            error: lastError.message,
          })
          status = {
            status: "failed" as const,
            error: lastError.message,
          }
        }
      }
    }

    if (mcp.type === "local") {
      const [cmd, ...args] = mcp.command
      const cwd = Instance.directory
      const env: Record<string, string> = {
        ...baseEnvironment(),
        ...(cmd === "dax" ? { BUN_BE_BUN: "1" } : {}),
        ...mcp.environment,
      }
      // Resolve once, with the launch's own PATH and directory, and start
      // exactly that file. What a review describes is what this launches.
      const launched = executableFacts(cmd, { PATH: env.PATH, cwd })
      launches.set(`${Instance.directory}\0${key}`, launched)
      const transport = new StdioClientTransport({
        stderr: "pipe",
        command: launched.form === "described" ? launched.path : cmd,
        args,
        cwd,
        env,
      })
      transport.stderr?.on("data", (chunk: Buffer) => {
        log.info(`mcp stderr: ${chunk.toString()}`, { key })
      })

      const connectTimeout = mcp.timeout ?? DEFAULT_TIMEOUT
      try {
        const client = new Client({
          name: "dax",
          version: Installation.VERSION,
        })
        await withTimeout(client.connect(transport), connectTimeout)
        mcpClient = client
        status = {
          status: "connected",
        }
      } catch (error) {
        log.error("local mcp startup failed", {
          key,
          command: mcp.command,
          cwd,
          error: error instanceof Error ? error.message : String(error),
        })
        status = {
          status: "failed" as const,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }

    if (!status) {
      status = {
        status: "failed" as const,
        error: "Unknown error",
      }
    }

    if (!mcpClient) {
      return {
        mcpClient: undefined,
        status,
      }
    }

    const result = await withTimeout(mcpClient.listTools(), mcp.timeout ?? DEFAULT_TIMEOUT).catch((err) => {
      log.error("failed to get tools from client", { key, error: err })
      return undefined
    })
    if (!result) {
      await mcpClient.close().catch((error) => {
        log.error("Failed to close MCP client", {
          error,
        })
      })
      status = {
        status: "failed",
        error: "Failed to get tools",
      }
      return {
        mcpClient: undefined,
        status: {
          status: "failed" as const,
          error: "Failed to get tools",
        },
      }
    }

    log.info("create() successfully created client", { key, toolCount: result.tools.length })
    return {
      mcpClient,
      status,
    }
  }

  /**
   * Gets the connection status of all configured MCP servers.
   * Returns status for all MCP servers in config, not just connected ones.
   *
   * @returns Record mapping server name to Status (connected, disabled, failed, needs_auth)
   */
  export async function status() {
    const s = await state()
    const cfg = await Config.get()
    const config = await ProjectMcpServers.effective(cfg)
    const result: Record<string, Status> = {}

    // Include all configured MCPs from config, not just connected ones
    for (const [key, mcp] of Object.entries(config)) {
      if (!isMcpConfigured(mcp)) continue
      result[key] = s.status[key] ?? { status: "disabled" }
    }

    return result
  }

  /**
   * Gets all connected MCP clients.
   *
   * @returns Map of client name to MCP client instance
   */
  export async function clients() {
    return state().then((state) => state.clients)
  }

  /**
   * Connects to an MCP server by name.
   * Creates client transport (stdio, HTTP, or SSE) and initializes the MCP client.
   *
   * @param name - Server name from config
   */
  export async function connect(name: string) {
    const cfg = await Config.get()
    const config = await ProjectMcpServers.effective(cfg)
    const mcp = config[name]
    if (!mcp) {
      log.error("MCP config not found", { name })
      return
    }

    if (!isMcpConfigured(mcp)) {
      log.error("Ignoring MCP connect request for config without type", { name })
      return
    }

    await add(name, { ...mcp, enabled: true })
  }

  /**
   * Disconnects from an MCP server by closing the client connection.
   *
   * @param name - Server name to disconnect from
   */
  export async function disconnect(name: string) {
    const s = await state()
    if (s.disposed) throw new CapabilityIdentityError("stale")
    s.revisions.set(name, (s.revisions.get(name) ?? 0) + 1)
    s.catalog.invalidate(name)
    const client = s.clients[name]
    delete s.clients[name]
    s.status[name] = { status: "disabled" }
    if (client) {
      await client.close().catch((error) => {
        log.error("Failed to close MCP client", { name, error })
      })
    }
  }

  /**
   * Lists all available tools from all connected MCP servers.
   * Combines tools from multiple MCP clients into a single dictionary.
   *
   * @returns Record mapping tool name to MCP Tool definition
   */
  export async function tools() {
    const ownerDirectory = Instance.directory
    const s = await state()
    const cfg = await Config.get()
    const config = await ProjectMcpServers.effective(cfg)
    const clientsSnapshot = { ...s.clients }
    const defaultTimeout = cfg.experimental?.mcp_timeout

    return s.catalog.discover(
      Object.entries(clientsSnapshot).flatMap(([clientName, client]) => {
        // Only include tools from connected MCPs (skip disabled ones)
        if (s.status[clientName]?.status !== "connected") {
          return []
        }

        const mcpConfig = config[clientName]
        const entry = isMcpConfigured(mcpConfig) ? mcpConfig : undefined
        const timeout = entry?.timeout ?? defaultTimeout
        return [
          {
            name: clientName,
            client,
            timeout,
            check() {
              if (
                Instance.directory !== ownerDirectory ||
                s.disposed ||
                s.clients[clientName] !== client ||
                s.status[clientName]?.status !== "connected"
              ) {
                throw new CapabilityIdentityError("stale")
              }
              const current = config[clientName]
              const configured = isMcpConfigured(current) ? current : undefined
              if ((configured?.timeout ?? cfg.experimental?.mcp_timeout) !== timeout) {
                s.catalog.invalidate(clientName)
                throw new CapabilityIdentityError("changed")
              }
            },
            async failed(error: unknown) {
              log.error("failed to get tools", { clientName, error })
              s.status[clientName] = { status: "failed", error: error instanceof Error ? error.message : String(error) }
              delete s.clients[clientName]
              await client.close().catch((error) => log.error("Failed to close MCP client", { error }))
            },
          },
        ]
      }),
    )
  }

  /**
   * Lists all available prompts from all connected MCP servers.
   *
   * @returns Record mapping prompt name to PromptInfo with client metadata
   */
  export async function prompts() {
    const s = await state()
    const clientsSnapshot = await clients()

    const prompts = Object.fromEntries<PromptInfo & { client: string }>(
      (
        await Promise.all(
          Object.entries(clientsSnapshot).map(async ([clientName, client]) => {
            if (s.status[clientName]?.status !== "connected") {
              return []
            }

            return Object.entries((await fetchPromptsForClient(clientName, client)) ?? {})
          }),
        )
      ).flat(),
    )

    return prompts
  }

  /**
   * Lists all available resources from all connected MCP servers.
   *
   * @returns Record mapping resource URI to ResourceInfo with client metadata
   */
  export async function resources() {
    const s = await state()
    const clientsSnapshot = await clients()

    const result = Object.fromEntries<ResourceInfo & { client: string }>(
      (
        await Promise.all(
          Object.entries(clientsSnapshot).map(async ([clientName, client]) => {
            if (s.status[clientName]?.status !== "connected") {
              return []
            }

            return Object.entries((await fetchResourcesForClient(clientName, client)) ?? {})
          }),
        )
      ).flat(),
    )

    return result
  }

  /**
   * Gets a catalog of all available tools from MCP servers.
   * Similar to tools() but returns ToolSummary objects with server metadata.
   *
   * @param name - Optional server name to filter results
   * @returns Array of ToolSummary with server, name, and description
   */
  export async function toolCatalog(name?: string) {
    // Operator inventory must share discovery ordering: raw SDK listTools calls
    // also change its cached output validators and task requirements.
    return Object.values(await tools())
      .map(mcpToolSummary)
      .filter((tool) => !name || tool.server === name)
  }

  /**
   * Gets a catalog of all available prompts from MCP servers.
   *
   * @param name - Optional server name to filter results
   * @returns Array of PromptSummary with server, name, and description
   */
  export async function promptCatalog(name?: string) {
    const all = await prompts()
    return Object.values(all)
      .filter((item) => !name || item.client === name)
      .map((item) => ({
        server: item.client,
        name: item.name,
        description: item.description,
      }))
  }

  /**
   * Gets a catalog of all available resources from MCP servers.
   *
   * @param name - Optional server name to filter results
   * @returns Array of ResourceInfo filtered by server
   */
  export async function resourceCatalog(name?: string) {
    const all = await resources()
    return Object.values(all).filter((item) => !name || item.client === name)
  }

  /**
   * Inspects an MCP server's status, tools, prompts, and resources.
   *
   * @param name - Server name to inspect
   * @returns Inspect object with status and catalog information
   */
  export async function inspect(name: string): Promise<Inspect> {
    const statuses = await status()
    return {
      name,
      status: statuses[name] ?? { status: "disabled" },
      tools: await toolCatalog(name),
      prompts: await promptCatalog(name),
      resources: await resourceCatalog(name),
    }
  }

  /**
   * Pings an MCP server to check connectivity and latency.
   *
   * @param name - Server name to ping
   * @returns Ping result with latency, tool count, and status
   */
  export async function ping(name: string): Promise<Ping> {
    const statuses = await status()
    const current = statuses[name]
    if (!current) {
      return {
        name,
        status: { status: "failed", error: `MCP server not found: ${name}` },
        latency_ms: 0,
        tools: 0,
        prompts: 0,
        resources: 0,
        detail: "Server is not configured.",
      }
    }

    if (current.status !== "connected") {
      return {
        name,
        status: current,
        latency_ms: 0,
        tools: 0,
        prompts: 0,
        resources: 0,
        detail: current.status === "failed" ? current.error : undefined,
      }
    }

    const started = performance.now()
    const [tools, promptInfo, resourceInfo] = await Promise.all([
      toolCatalog(name),
      promptCatalog(name),
      resourceCatalog(name),
    ])
    const latency = Math.round(performance.now() - started)

    return {
      name,
      status: current,
      latency_ms: latency,
      tools: tools.length,
      prompts: promptInfo.length,
      resources: resourceInfo.length,
      detail: latency > 0 ? `Round-trip inventory completed in ${latency}ms.` : undefined,
    }
  }

  /**
   * Gets a prompt from an MCP server with optional arguments.
   *
   * @param clientName - Server/client name
   * @param name - Prompt name to retrieve
   * @param args - Optional arguments for the prompt
   * @returns Prompt result or undefined if not found
   */
  export async function getPrompt(clientName: string, name: string, args?: Record<string, string>) {
    const s = await state()
    const client = s.clients[clientName]

    if (!client) {
      log.warn("client not found for prompt", {
        clientName,
      })
      return undefined
    }

    // Resource notifications do not replace a prompt's source, so the owner
    // check follows the connection rather than the resource revision.
    const ownerDirectory = Instance.directory
    const checkOwner = () => {
      if (s.disposed || Instance.directory !== ownerDirectory || s.clients[clientName] !== client)
        throw new CapabilityIdentityError("stale")
    }
    const binding = bindMcpPromptRead({ clientName, name, client, checkOwner })
    const selected = { binding, clientName, name, client }
    requireMcpPromptRead(selected)
    try {
      const result = await client.getPrompt({
        name: name,
        arguments: args,
      })
      requireMcpPromptRead(selected)
      return result
    } catch (error) {
      requireMcpPromptRead(selected)
      if (error instanceof CapabilityIdentityError) throw error
      log.error("failed to get prompt from MCP server", {
        clientName,
        promptName: name,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  /**
   * Reads a resource from an MCP server by URI.
   *
   * @param clientName - Server/client name
   * @param resourceUri - Resource URI to read
   * @returns Resource contents or undefined if not found
   */
  export async function readResource(clientName: string, resourceUri: string) {
    const s = await state()
    const client = s.clients[clientName]

    if (!client) {
      log.warn("client not found for prompt", {
        clientName: clientName,
      })
      return undefined
    }

    const revision = s.revisions.get(clientName) ?? 0
    const ownerDirectory = Instance.directory
    const checkOwner = () => {
      if (
        s.disposed ||
        Instance.directory !== ownerDirectory ||
        s.clients[clientName] !== client ||
        s.status[clientName]?.status !== "connected" ||
        (s.revisions.get(clientName) ?? 0) !== revision
      )
        throw new CapabilityIdentityError("stale")
    }
    const binding = bindMcpResourceRead({ clientName, uri: resourceUri, client, checkOwner })
    const selected = { binding, clientName, uri: resourceUri, client }
    requireMcpResourceRead(selected)
    try {
      const result = await client.readResource({ uri: resourceUri })
      requireMcpResourceRead(selected)
      return result
    } catch (error) {
      requireMcpResourceRead(selected)
      if (error instanceof CapabilityIdentityError) throw error
      log.error("failed to read resource from MCP server", {
        clientName,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  /**
   * Start OAuth authentication flow for an MCP server.
   * Returns the authorization URL that should be opened in a browser.
   */
  export async function startAuth(mcpName: string): Promise<{ authorizationUrl: string }> {
    const cfg = await Config.get()
    const mcpConfig = (await ProjectMcpServers.effective(cfg))[mcpName]

    if (!mcpConfig) {
      throw new Error(`MCP server not found: ${mcpName}`)
    }

    if (!isMcpConfigured(mcpConfig)) {
      throw new Error(`MCP server ${mcpName} is disabled or missing configuration`)
    }

    if (mcpConfig.type !== "remote") {
      throw new Error(`MCP server ${mcpName} is not a remote server`)
    }

    if (mcpConfig.oauth === false) {
      throw new Error(`MCP server ${mcpName} has OAuth explicitly disabled`)
    }

    // Start the callback server
    await McpOAuthCallback.ensureRunning()

    // Generate and store a cryptographically secure state parameter BEFORE creating the provider
    // The SDK will call provider.state() to read this value
    const oauthState = Array.from(crypto.getRandomValues(new Uint8Array(32)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
    await McpAuth.updateOAuthState(await ProjectMcpServers.credentialName(mcpName), oauthState)

    // Create a new auth provider for this flow
    // OAuth config is optional - if not provided, we'll use auto-discovery
    const oauthConfig = typeof mcpConfig.oauth === "object" ? mcpConfig.oauth : undefined
    let capturedUrl: URL | undefined
    const authProvider = new McpOAuthProvider(
      await ProjectMcpServers.credentialName(mcpName),
      mcpConfig.url,
      {
        clientId: oauthConfig?.clientId,
        clientSecret: oauthConfig?.clientSecret,
        expectedIssuer: oauthConfig?.expectedIssuer,
        scope: oauthConfig?.scope,
      },
      {
        onRedirect: async (url) => {
          capturedUrl = url
        },
      },
    )

    // Create transport with auth provider
    const transport = new StreamableHTTPClientTransport(new URL(mcpConfig.url), {
      authProvider,
    })

    // Try to connect - this will trigger the OAuth flow
    try {
      const client = new Client({
        name: "dax",
        version: Installation.VERSION,
      })
      await client.connect(transport)
      await client.close()
      // If we get here, we're already authenticated
      return { authorizationUrl: "" }
    } catch (error) {
      if (error instanceof UnauthorizedError && capturedUrl) {
        // Store transport for finishAuth
        pendingOAuthTransports().set(mcpName, transport)
        return { authorizationUrl: capturedUrl.toString() }
      }
      throw error
    }
  }

  /** Reserve the existing loopback callback before handing the URL to the browser. */
  export async function beginBrowserAuth(name: string) {
    const { authorizationUrl } = await startAuth(name)
    if (!authorizationUrl) {
      await connect(name)
      return { authorizationUrl, completion: Promise.resolve((await status())[name]) }
    }
    const credential = await ProjectMcpServers.credentialName(name)
    const oauthState = await McpAuth.getOAuthState(credential)
    if (!oauthState) throw new Error("OAuth state is unavailable.")
    const completion = (async () => {
      try {
        const code = await McpOAuthCallback.waitForCallback(oauthState)
        if ((await McpAuth.getOAuthState(credential)) !== oauthState) throw new Error("OAuth state changed.")
        return await finishAuth(name, code)
      } finally {
        if ((await McpAuth.getOAuthState(credential)) === oauthState) {
          await McpAuth.clearOAuthState(credential)
          const transport = pendingOAuthTransports().get(name)
          pendingOAuthTransports().delete(name)
          await transport?.close()
        }
      }
    })()
    return { authorizationUrl, completion }
  }

  /**
   * Complete OAuth authentication after user authorizes in browser.
   * Opens the browser and waits for callback.
   */
  export async function authenticate(mcpName: string): Promise<Status> {
    const { authorizationUrl } = await startAuth(mcpName)

    if (!authorizationUrl) {
      // Already authenticated
      const s = await state()
      return s.status[mcpName] ?? { status: "connected" }
    }

    // Get the state that was already generated and stored in startAuth()
    const oauthState = await McpAuth.getOAuthState(await ProjectMcpServers.credentialName(mcpName))
    if (!oauthState) {
      throw new Error("OAuth state not found - this should not happen")
    }

    // The SDK has already added the state parameter to the authorization URL
    // We just need to open the browser
    log.info("opening browser for oauth", { mcpName, url: authorizationUrl, state: oauthState })

    // Register the callback BEFORE opening the browser to avoid race condition
    // when the IdP has an active SSO session and redirects immediately
    const callbackPromise = McpOAuthCallback.waitForCallback(oauthState)

    try {
      const subprocess = await open(authorizationUrl)
      // The open package spawns a detached process and returns immediately.
      // We need to listen for errors which fire asynchronously:
      // - "error" event: command not found (ENOENT)
      // - "exit" with non-zero code: command exists but failed (e.g., no display)
      await new Promise<void>((resolve, reject) => {
        // Give the process a moment to fail if it's going to
        const timeout = setTimeout(() => resolve(), 500)
        subprocess.on("error", (error) => {
          clearTimeout(timeout)
          reject(error)
        })
        subprocess.on("exit", (code) => {
          if (code !== null && code !== 0) {
            clearTimeout(timeout)
            reject(new Error(`Browser open failed with exit code ${code}`))
          }
        })
      })
    } catch (error) {
      // Browser opening failed (e.g., in remote/headless sessions like SSH, devcontainers)
      // Emit event so CLI can display the URL for manual opening
      log.warn("failed to open browser, user must open URL manually", { mcpName, error })
      Bus.publish(BrowserOpenFailed, { mcpName, url: authorizationUrl })
    }

    // Wait for callback using the already-registered promise
    const code = await callbackPromise

    // Validate and clear the state
    const storedState = await McpAuth.getOAuthState(await ProjectMcpServers.credentialName(mcpName))
    if (storedState !== oauthState) {
      await McpAuth.clearOAuthState(await ProjectMcpServers.credentialName(mcpName))
      throw new Error("OAuth state mismatch - potential CSRF attack")
    }

    await McpAuth.clearOAuthState(await ProjectMcpServers.credentialName(mcpName))

    // Finish auth
    return finishAuth(mcpName, code)
  }

  /**
   * Complete OAuth authentication with the authorization code.
   */
  export async function finishAuth(mcpName: string, authorizationCode: string): Promise<Status> {
    const transport = pendingOAuthTransports().get(mcpName)

    if (!transport) {
      throw new Error(`No pending OAuth flow for MCP server: ${mcpName}`)
    }

    try {
      // Call finishAuth on the transport
      await transport.finishAuth(authorizationCode)

      // Clear the code verifier after successful auth
      await McpAuth.clearCodeVerifier(await ProjectMcpServers.credentialName(mcpName))

      // Now try to reconnect
      const cfg = await Config.get()
      const mcpConfig = (await ProjectMcpServers.effective(cfg))[mcpName]

      if (!mcpConfig) {
        throw new Error(`MCP server not found: ${mcpName}`)
      }

      if (!isMcpConfigured(mcpConfig)) {
        throw new Error(`MCP server ${mcpName} is disabled or missing configuration`)
      }

      // Re-add the MCP server to establish connection
      pendingOAuthTransports().delete(mcpName)
      const result = await add(mcpName, { ...mcpConfig, enabled: true })

      const statusRecord = result.status as Record<string, Status>
      return statusRecord[mcpName] ?? { status: "failed", error: "Unknown error after auth" }
    } catch (error) {
      log.error("failed to finish oauth", { mcpName, error })
      return {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * Remove OAuth credentials for an MCP server.
   */
  export async function removeAuth(mcpName: string): Promise<void> {
    const credential = await ProjectMcpServers.credentialName(mcpName)
    const oauthState = await McpAuth.getOAuthState(credential)
    if (oauthState) McpOAuthCallback.cancelPending(oauthState)
    await McpAuth.remove(credential)
    const transport = pendingOAuthTransports().get(mcpName)
    pendingOAuthTransports().delete(mcpName)
    await transport?.close()
    log.info("removed oauth credentials", { mcpName })
  }

  /**
   * Check if an MCP server supports OAuth (remote servers support OAuth by default unless explicitly disabled).
   */
  export async function supportsOAuth(mcpName: string): Promise<boolean> {
    const cfg = await Config.get()
    const mcpConfig = (await ProjectMcpServers.effective(cfg))[mcpName]
    if (!mcpConfig) return false
    if (!isMcpConfigured(mcpConfig)) return false
    return mcpConfig.type === "remote" && mcpConfig.oauth !== false
  }

  /**
   * Check if an MCP server has stored OAuth tokens.
   */
  export async function hasStoredTokens(mcpName: string): Promise<boolean> {
    const entry = await McpAuth.get(await ProjectMcpServers.credentialName(mcpName))
    return !!entry?.tokens
  }

  export type AuthStatus = "authenticated" | "expired" | "not_authenticated"

  /**
   * Get the authentication status for an MCP server.
   */
  export async function getAuthStatus(mcpName: string): Promise<AuthStatus> {
    const config = (await ProjectMcpServers.effective(await Config.get()))[mcpName]
    if (!config || !isMcpConfigured(config) || config.type !== "remote") return "not_authenticated"
    const entry = await McpAuth.getForUrl(await ProjectMcpServers.credentialName(mcpName), config.url)
    if (!entry?.tokens || !validIssuer(entry.tokens.issuer)) return "not_authenticated"
    const expired = await McpAuth.isTokenExpired(await ProjectMcpServers.credentialName(mcpName))
    return expired ? "expired" : "authenticated"
  }
}
