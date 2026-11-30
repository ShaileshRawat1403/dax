import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { rename, stat, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { applyEdits, modify, parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser"
import { z } from "zod"
import { Config } from "@/config/config"
import { Flag } from "@/flag/flag"
import { Instance } from "@/project/instance"
import { Filesystem } from "@/util/filesystem"
import { Lock } from "@/util/lock"

// Project MCP servers live in the same dax.json(c) the CLI writes with
// `dax mcp add`. This module is the one place that reads and edits that file
// for MCP entries, so the web workspace and the CLI cannot drift apart.

const SCHEMA_URL = "https://dax.ai/config.json"
const FORMATTING = { formattingOptions: { tabSize: 2, insertSpaces: true } }
const CONFIRMATION_TTL_MS = 5 * 60 * 1000
const MAX_ENTRIES = 32

/** Same lookup `dax mcp add` has always used: first existing file wins, else dax.json. */
export async function resolveConfigPath(baseDir: string, global = false) {
  const candidates = [path.join(baseDir, "dax.json"), path.join(baseDir, "dax.jsonc")]
  if (!global) candidates.push(path.join(baseDir, ".dax", "dax.json"), path.join(baseDir, ".dax", "dax.jsonc"))
  for (const candidate of candidates) {
    if (await Bun.file(candidate).exists()) return candidate
  }
  return candidates[0]
}

export type McpConfigErrorCode =
  | "invalid"
  | "not_found"
  | "name_taken"
  | "stale"
  | "unavailable"
  | "confirmation_required"
  | "file_error"

export class McpConfigError extends Error {
  constructor(
    readonly code: McpConfigErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message)
    this.name = "McpConfigError"
  }
}

// ---------- validation ----------

const RESERVED_NAMES = new Set(["constructor", "prototype", "__proto__"])
/** Line breaks, NUL and other control characters never belong in these values. */
function hasControl(value: string) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}
const BRACE_REFERENCE = /\{(env|file):/i

export const serverName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "Use letters, numbers, dashes or underscores (up to 64).")
  .refine((name) => !RESERVED_NAMES.has(name.toLowerCase()), "Choose a different server name.")

export const serverUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    if (!URL.canParse(value) || /[{}]/.test(value)) return false
    const url = new URL(value)
    if (url.username || url.password || url.hash || url.search) return false
    if (url.protocol === "https:") return true
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  }, "Enter an HTTPS URL without a password, query or fragment. Plain HTTP works only for localhost.")

const commandPart = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !hasControl(value), "Remove line breaks and control characters.")
    .refine((value) => !BRACE_REFERENCE.test(value), "Commands cannot use {env:} or {file:} substitution.")

const secretInput = (nameRule: z.ZodString) =>
  z
    .object({
      name: nameRule,
      value: z
        .string()
        .max(4096)
        .refine((value) => !hasControl(value), "Remove line breaks and control characters.")
        .optional(),
      keep: z.literal(true).optional(),
    })
    .strict()
    .refine(
      (entry) => (entry.value === undefined) !== (entry.keep === undefined),
      "Enter a value or keep the saved one.",
    )

export const headerName = z
  .string()
  .trim()
  .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/, "Header names use letters, numbers and dashes.")
export const environmentName = z
  .string()
  .trim()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "Variable names use letters, numbers and underscores.")

const version = z.string().min(1).max(128)

const remoteInput = z
  .object({
    type: z.literal("remote"),
    // The saved URL never reaches the browser, so an edit either sends a new
    // URL or asks to keep the saved one.
    url: serverUrl.optional(),
    keepUrl: z.literal(true).optional(),
    headers: z.array(secretInput(headerName)).max(MAX_ENTRIES).default([]),
    enabled: z.boolean().default(true),
  })
  .strict()

const localInput = z
  .object({
    type: z.literal("local"),
    command: commandPart(1024).pipe(z.string().trim().min(1, "Enter the command to run.")),
    // Arguments can carry keys, so they are write-only like secrets: send new
    // arguments, or keep the saved ones.
    args: z.array(commandPart(4096)).max(64).optional(),
    keepArgs: z.literal(true).optional(),
    environment: z.array(secretInput(environmentName)).max(MAX_ENTRIES).default([]),
    enabled: z.boolean().default(true),
    confirmation: z.string().max(512).optional(),
  })
  .strict()

const definition = z.discriminatedUnion("type", [remoteInput, localInput])

export const McpChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), name: serverName, version, server: definition }).strict(),
  z.object({ action: z.literal("edit"), name: serverName, version, server: definition }).strict(),
  z.object({ action: z.literal("remove"), name: serverName, version }).strict(),
])
export type McpChange = z.infer<typeof McpChange>

/**
 * A secret value that is safe to keep in a file that lives in the repository:
 * it carries at least one `{env:NAME}` reference and at most a short static
 * prefix such as "Bearer ". Everything else is treated as a literal secret.
 */
export function isReferenceValue(value: string) {
  const reference = /\{env:[A-Za-z_][A-Za-z0-9_]*\}/g
  if (!reference.test(value)) return false
  const rest = value.replace(/\{env:[A-Za-z_][A-Za-z0-9_]*\}/g, "")
  return rest.length <= 16 && /^[A-Za-z .:_-]*$/.test(rest)
}

// ---------- reading ----------

type RawEntry = Record<string, unknown>

async function readText(file: string) {
  return Bun.file(file)
    .text()
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined
      throw new McpConfigError("file_error", `DAX could not read ${display(file)}.`)
    })
}

function parseText(text: string | undefined, file: string): Record<string, unknown> {
  if (text === undefined) return {}
  const errors: ParseError[] = []
  const data = parseJsonc(text, errors, { allowTrailingComma: true })
  if (errors.length) {
    const first = errors[0]
    const line = text.slice(0, first.offset).split("\n").length
    throw new McpConfigError(
      "file_error",
      `${display(file)} has a ${printParseErrorCode(first.error)} error on line ${line}. Fix the file, then reload.`,
    )
  }
  return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
}

function mcpSection(data: Record<string, unknown>): Record<string, RawEntry> {
  const section = data.mcp
  if (!section || typeof section !== "object" || Array.isArray(section)) return {}
  const result: Record<string, RawEntry> = {}
  for (const [name, entry] of Object.entries(section)) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) result[name] = entry as RawEntry
  }
  return result
}

function fingerprint(text: string | undefined) {
  return text === undefined ? "absent" : createHash("sha256").update(text).digest("hex")
}

function display(file: string) {
  try {
    const relative = path.relative(Instance.worktree, file)
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return relative
  } catch {
    // Outside an instance the absolute path is the clearest label.
  }
  return file
}

/** Project config files in the order Config loads them (lowest precedence first). */
async function projectFiles() {
  const files: string[] = []
  for (const name of ["dax.jsonc", "dax.json"]) {
    files.push(...(await Filesystem.findUp(name, Instance.directory, Instance.worktree)).toReversed())
  }
  for await (const directory of Filesystem.up({
    targets: [".dax"],
    start: Instance.directory,
    stop: Instance.worktree,
  })) {
    for (const name of ["dax.jsonc", "dax.json"]) {
      const file = path.join(directory, name)
      if (await Bun.file(file).exists()) files.push(file)
    }
  }
  return [...new Set(files)]
}

async function loadConfig() {
  return Config.get().catch((error: unknown) => {
    const file = (error as { data?: { path?: unknown } })?.data?.path
    throw new McpConfigError(
      "file_error",
      typeof file === "string"
        ? `DAX could not load ${display(file)}. Fix the file, then reload.`
        : "DAX could not load its configuration. Fix the config file, then reload.",
    )
  })
}

export type ManagementState = { available: true; file: string; version: string } | { available: false; reason: string }

/** Where project servers are written, or why they cannot be. */
export async function managementTarget(): Promise<ManagementState> {
  // Same scope rule as `dax mcp add`. The root check keeps a non-repository
  // instance (whose worktree is "/") from ever choosing a file to write.
  if (Instance.project.vcs !== "git" || path.dirname(Instance.worktree) === Instance.worktree)
    return { available: false, reason: "Open DAX in a Git repository to manage project MCP servers." }
  if (Flag.DAX_DISABLE_PROJECT_CONFIG)
    return { available: false, reason: "Project configuration is turned off (DAX_DISABLE_PROJECT_CONFIG)." }
  // The first config load adds "$schema" to files that lack it. Let that
  // happen before fingerprinting so it never looks like an outside edit.
  await loadConfig()
  const file = await resolveConfigPath(Instance.worktree)
  return { available: true, file, version: fingerprint(await readText(file)) }
}

export type SecretView = { name: string; value?: string; masked: boolean }

export type ServerView = {
  name: string
  scope: "project" | "inherited"
  editable: boolean
  type?: "remote" | "local"
  /** Scheme and host only. A URL path or query can carry a key. */
  host?: string
  /** The saved URL has a path or query that is kept on the server. */
  urlPathHidden?: boolean
  /** The program a local server runs. Its arguments stay on the server. */
  program?: string
  argumentCount?: number
  headers?: SecretView[]
  environment?: SecretView[]
  enabled: boolean
  definedIn?: string
  needsTrust?: boolean
  note?: string
}

function secretView(values: unknown): SecretView[] {
  if (!values || typeof values !== "object" || Array.isArray(values)) return []
  return Object.entries(values as Record<string, unknown>).map(([name, value]) =>
    typeof value === "string" && isReferenceValue(value) ? { name, value, masked: false } : { name, masked: true },
  )
}

/** What the browser may see of a server URL: its scheme and host. */
function urlView(value: unknown): Pick<ServerView, "host" | "urlPathHidden"> {
  if (typeof value !== "string" || !URL.canParse(value)) return { urlPathHidden: true }
  const url = new URL(value)
  return { host: url.origin, urlPathHidden: url.pathname !== "/" || Boolean(url.search) || Boolean(url.hash) }
}

/**
 * Lists every MCP server this project can see. Project servers in the target
 * file are editable; everything else is shown read-only. Secret values never
 * leave this function unless they are pure `{env:NAME}` references.
 */
export async function listServers(): Promise<{ target: ManagementState; servers: ServerView[] }> {
  const effective = (await loadConfig()).mcp ?? {}
  const target = await managementTarget()
  const files = target.available ? await projectFiles() : []
  if (target.available && !files.includes(target.file)) files.push(target.file)
  const definitions = new Map<string, { file: string; entry: RawEntry }[]>()
  for (const file of files) {
    for (const [name, entry] of Object.entries(mcpSection(parseText(await readText(file), file)))) {
      definitions.set(name, [...(definitions.get(name) ?? []), { file, entry }])
    }
  }
  const globalNames = new Set(Object.keys((await Config.getGlobal()).mcp ?? {}))
  const servers: ServerView[] = []

  for (const [name, found] of definitions) {
    const own = target.available ? found.find((item) => item.file === target.file) : undefined
    const last = found.at(-1)!
    const parsed = Config.Mcp.safeParse(last.entry)
    if (!parsed.success) {
      // A bare `{ enabled }` toggle in a project file switches an inherited server.
      if (name in effective || globalNames.has(name)) continue
      servers.push({
        name,
        scope: "project",
        editable: false,
        enabled: false,
        definedIn: display(last.file),
        note: "This entry is not a valid MCP server. Fix it in the file.",
      })
      continue
    }
    const entry = parsed.data
    const view: ServerView = {
      name,
      scope: "project",
      editable: Boolean(own) && found.length === 1 && Config.Mcp.safeParse(own!.entry).success,
      type: entry.type,
      enabled: entry.enabled !== false,
      definedIn: display(last.file),
    }
    if (entry.type === "local") {
      view.needsTrust = !(name in effective)
      view.program = entry.command[0]
      view.argumentCount = Math.max(0, entry.command.length - 1)
      if (view.editable) view.environment = secretView(entry.environment)
    } else {
      Object.assign(view, urlView(entry.url))
      if (view.editable) view.headers = secretView(entry.headers)
    }
    if (found.length > 1) view.note = "Defined in more than one project file. Edit those files directly."
    else if (globalNames.has(name)) view.note = "Overrides a server with the same name from your global config."
    servers.push(view)
  }

  for (const [name, raw] of Object.entries(effective)) {
    if (definitions.has(name)) continue
    const parsed = Config.Mcp.safeParse(raw)
    servers.push({
      name,
      scope: "inherited",
      editable: false,
      type: parsed.success ? parsed.data.type : undefined,
      ...(parsed.success && parsed.data.type === "remote" ? urlView(parsed.data.url) : {}),
      enabled: (raw as { enabled?: boolean }).enabled !== false,
    })
  }
  // A project toggle can switch an inherited server off; keep showing it as inherited.
  for (const [name, found] of definitions) {
    if (servers.some((server) => server.name === name)) continue
    if (!(name in effective) && !globalNames.has(name)) continue
    servers.push({
      name,
      scope: "inherited",
      editable: false,
      enabled: (found.at(-1)!.entry as { enabled?: boolean }).enabled !== false,
      note: "Switched by " + display(found.at(-1)!.file) + ".",
    })
  }
  servers.sort((left, right) => left.name.localeCompare(right.name))
  // The browser only needs the file's place in the repository.
  return { target: target.available ? { ...target, file: display(target.file) } : target, servers }
}

// ---------- writing ----------

const confirmationKey = randomBytes(32)

function confirmationDigest(payload: string, expires: number) {
  return createHmac("sha256", confirmationKey).update(`${expires}\0${payload}`).digest("base64url")
}

function confirmationPayload(file: string, version: string, name: string, entry: unknown) {
  return JSON.stringify([file, version, name, entry])
}

export function issueConfirmation(payload: string, now = Date.now()) {
  const expires = now + CONFIRMATION_TTL_MS
  return `${expires}.${confirmationDigest(payload, expires)}`
}

export function checkConfirmation(token: string | undefined, payload: string, now = Date.now()) {
  if (!token) return false
  const [expiresText, digest] = token.split(".", 2)
  const expires = Number(expiresText)
  if (!Number.isSafeInteger(expires) || expires < now || !digest) return false
  const expected = Buffer.from(confirmationDigest(payload, expires))
  const actual = Buffer.from(digest)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

function resolveSecrets(
  label: string,
  inputs: { name: string; value?: string; keep?: true }[],
  saved: unknown,
): Record<string, string> | undefined {
  const previous = saved && typeof saved === "object" && !Array.isArray(saved) ? (saved as Record<string, unknown>) : {}
  const result: Record<string, string> = {}
  const seen = new Set<string>()
  for (const input of inputs) {
    const key = label === "header" ? input.name.toLowerCase() : input.name
    if (seen.has(key)) throw new McpConfigError("invalid", `The ${label} ${input.name} is listed twice.`)
    seen.add(key)
    if (input.keep) {
      const value = previous[input.name]
      if (typeof value !== "string")
        throw new McpConfigError("invalid", `There is no saved value for the ${label} ${input.name}. Enter one.`)
      result[input.name] = value
      continue
    }
    const value = input.value!
    if (!isReferenceValue(value))
      throw new McpConfigError(
        "invalid",
        `Project config is part of your repository, so the ${label} ${input.name} must use an environment reference like {env:API_TOKEN} or Bearer {env:API_TOKEN}. Set the real value in your environment.`,
      )
    result[input.name] = value
  }
  return Object.keys(result).length ? result : undefined
}

async function writeAtomically(file: string, text: string, expected: string) {
  const mode = await stat(file)
    .then((info) => info.mode & 0o777)
    .catch(() => 0o644)
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  await writeFile(temporary, text, { mode, flag: "wx" })
  try {
    // Last look before replacing: another editor may have saved meanwhile.
    // Known limit: an editor outside DAX that saves in the instant between this
    // check and the rename below can still lose that save. No lock exists that
    // every editor honours; DAX's own writers are serialized by the lock above.
    if (fingerprint(await readText(file)) !== expected) throw staleError(file)
    await rename(temporary, file)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

function staleError(file: string) {
  return new McpConfigError(
    "stale",
    `${display(file)} changed on disk since this page loaded. DAX did not overwrite it. Reload to see the latest version.`,
  )
}

/** Writes one MCP entry (or removes it with `undefined`) while keeping comments and formatting. */
export function editMcpEntry(text: string | undefined, name: string, entry: unknown) {
  const base = text ?? `{\n  "$schema": "${SCHEMA_URL}"\n}\n`
  return applyEdits(base, modify(base, ["mcp", name], entry, FORMATTING))
}

/** The CLI entry point: same file choice and same writer as the web workspace. */
export async function writeMcpEntry(file: string, name: string, entry: Config.Mcp) {
  using _ = await Lock.write("mcp-config:" + file)
  const text = await readText(file)
  await writeAtomically(file, editMcpEntry(text, name, entry), fingerprint(text))
}

export type ChangeResult =
  | { status: "saved" | "removed"; file: string; version: string }
  | {
      status: "confirm"
      confirmation: string
      /** The program and the arguments typed in this request. */
      command: string[]
      /** Saved arguments that stay as they are. Their values are never returned. */
      keptArguments: number
      environment: string[]
    }

/**
 * Applies a web change to the project config file. The caller must already
 * have established that the request comes from the authenticated operator.
 */
export async function applyChange(change: McpChange): Promise<ChangeResult> {
  const target = await managementTarget()
  if (!target.available) throw new McpConfigError("unavailable", target.reason)
  const { file } = target
  using _ = await Lock.write("mcp-config:" + file)
  const text = await readText(file)
  const current = fingerprint(text)
  if (change.version !== current) throw staleError(file)

  const servers = mcpSection(parseText(text, file))
  const existing = Object.hasOwn(servers, change.name) ? servers[change.name] : undefined
  const listing = await listServers()
  const known = listing.servers.find((server) => server.name === change.name)

  if (change.action === "add") {
    const clash = listing.servers.find((server) => server.name.toLowerCase() === change.name.toLowerCase())
    if (clash || existing)
      throw new McpConfigError(
        "name_taken",
        clash?.scope === "inherited"
          ? `${change.name} is already used by an inherited server. Choose another name.`
          : `A server named ${change.name} already exists.`,
      )
  } else if (!existing || !known?.editable) {
    throw new McpConfigError(
      "not_found",
      known && !known.editable
        ? `${change.name} is not editable here. ${known.scope === "inherited" ? "It comes from your global config." : "Edit its file directly."}`
        : `${change.name} is not a project server.`,
    )
  }

  if (change.action === "remove") {
    const next = editMcpEntry(text, change.name, undefined)
    await writeAtomically(file, next, current)
    return { status: "removed", file: display(file), version: fingerprint(next) }
  }

  const input = change.server
  if (existing && existing.type !== input.type)
    throw new McpConfigError("invalid", "The server type cannot change. Remove the server and add it again.")

  // Keep settings this form does not manage, such as oauth and timeout.
  const preserved: RawEntry = {}
  if (existing) {
    for (const [key, value] of Object.entries(existing)) {
      if (!["type", "url", "headers", "command", "environment", "enabled"].includes(key)) preserved[key] = value
    }
  }

  let entry: RawEntry
  let keptArguments = 0
  if (input.type === "remote") {
    if ((input.url === undefined) === (input.keepUrl === undefined))
      throw new McpConfigError("invalid", "Enter the server URL, or keep the saved one.")
    const url = input.keepUrl ? existing?.url : input.url
    if (typeof url !== "string") throw new McpConfigError("invalid", "There is no saved URL to keep. Enter one.")
    entry = { type: "remote", url, ...preserved }
    const headers = resolveSecrets("header", input.headers, existing?.headers)
    if (headers) entry.headers = headers
  } else {
    if (input.keepArgs && input.args !== undefined)
      throw new McpConfigError("invalid", "Enter new arguments or keep the saved ones, not both.")
    let args = input.args ?? []
    if (input.keepArgs) {
      const saved = existing?.command
      if (!Array.isArray(saved) || !saved.every((part) => typeof part === "string"))
        throw new McpConfigError("invalid", "There are no saved arguments to keep. Enter them.")
      args = saved.slice(1)
      keptArguments = args.length
    }
    entry = { type: "local", command: [input.command, ...args], ...preserved }
    const environment = resolveSecrets("variable", input.environment, existing?.environment)
    if (environment) entry.environment = environment
  }
  if (!input.enabled) entry.enabled = false

  const checked = Config.Mcp.safeParse(entry)
  if (!checked.success) throw new McpConfigError("invalid", "This server definition is not valid.")

  if (input.type === "local") {
    const payload = confirmationPayload(file, current, change.name, entry)
    if (!checkConfirmation(input.confirmation, payload)) {
      return {
        status: "confirm",
        confirmation: issueConfirmation(payload),
        command: [input.command, ...(input.keepArgs ? [] : (input.args ?? []))],
        keptArguments,
        environment: Object.keys((entry.environment as Record<string, string> | undefined) ?? {}),
      }
    }
  }

  const next = editMcpEntry(text, change.name, entry)
  parseText(next, file)
  await writeAtomically(file, next, current)
  return { status: "saved", file: display(file), version: fingerprint(next) }
}
