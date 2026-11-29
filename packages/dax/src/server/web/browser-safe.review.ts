import os from "node:os"
import path from "node:path"
import { redactDeep, redactEvidenceText } from "@/worker/evidence-redaction"

// The one redaction step every governance web route uses before a response
// leaves the server. It removes credentials and replaces absolute paths:
//
// - credentials: known secret values from the environment, bearer values,
//   secret-named assignments and flags (including quoted values with spaces),
//   URL user information, every URL query value, private key blocks and
//   common token formats;
// - paths: inside the project they become project-relative; anything else
//   becomes home-relative ("~/…") or, outside the home folder, only its last
//   part ("…/name").
//
// A passwordless ("public") response gets the strictest form: home paths are
// reduced to their last part as well.

export type Audience = "public" | "operator"

export type BrowserSafeOptions = {
  audience: Audience
  /** Project folders whose contents are shown relative to the first one. */
  projectRoots: string[]
  /** The operator's home folder; defaults to the OS home. */
  home?: string
  env?: NodeJS.ProcessEnv
}

const SECRET_NAME =
  "(?:[A-Za-z0-9_.-]*(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|authorization|credential|cookie|session[_-]?id)[A-Za-z0-9_.-]*)"
// A quoted value, an auth scheme with its value ("Bearer abc"), or a bare word.
const QUOTED_OR_BARE = `("[^"]*"|'[^']*'|(?:bearer|basic|digest|token)\\s+[^\\s"',;&]+|[^\\s"',;&]+)`
// name=value, name: value, "name": "value", with the whole quoted value.
const SECRET_ASSIGNMENT = new RegExp(`(["']?${SECRET_NAME}["']?\\s*[:=]\\s*)${QUOTED_OR_BARE}`, "gi")
// --password value, --api-key=value, -H "Authorization: …" is covered above.
const SECRET_FLAG = new RegExp(`(--${SECRET_NAME}(?:=|\\s+))${QUOTED_OR_BARE}`, "gi")
// NAME=value where an upper-case variable name says the value is secret, such as MY_SERVICE_KEY.
const ENV_ASSIGNMENT =
  /\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Z0-9_]*=)("[^"]*"|'[^']*'|\S+)/g
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi
// Every query value, in URLs and in path?query strings.
const QUERY_VALUE = /([?&][^=&#\s"'<>?]+=)[^&#\s"'<>]+/g
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g
const TOKEN_FORMATS =
  /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g
const REDACTED = "[REDACTED]"

/**
 * Secret values named somewhere in the text, so the same value can be removed
 * wherever else it appears in a response, for example repeated in prose.
 */
export function namedSecrets(value: string): string[] {
  const found = new Set<string>()
  const add = (raw: string | undefined) => {
    const secret = raw
      ?.replace(/^["']|["']$/g, "")
      .replace(/^(?:bearer|basic|digest|token)\s+/i, "")
      .trim()
    if (secret && secret.length >= 6 && !secret.includes(REDACTED)) found.add(secret)
  }
  for (const pattern of [ENV_ASSIGNMENT, SECRET_ASSIGNMENT, SECRET_FLAG])
    for (const match of value.matchAll(new RegExp(pattern.source, pattern.flags))) add(match[2])
  for (const match of value.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/([^\s/@"'<>]+)@/gi)) {
    const [, userinfo] = match
    add(userinfo.includes(":") ? userinfo.slice(userinfo.indexOf(":") + 1) : userinfo)
  }
  return [...found].sort((a, b) => b.length - a.length)
}

/** Removes credentials from text. */
export function redactCredentials(value: string, env?: NodeJS.ProcessEnv): string {
  return redactEvidenceText(value, env)
    .replace(PRIVATE_KEY, "[REDACTED PRIVATE KEY]")
    .replace(URL_USERINFO, `$1${REDACTED}@`)
    .replace(ENV_ASSIGNMENT, `$1${REDACTED}`)
    .replace(SECRET_ASSIGNMENT, `$1${REDACTED}`)
    .replace(SECRET_FLAG, `$1${REDACTED}`)
    .replace(QUERY_VALUE, `$1${REDACTED}`)
    .replace(TOKEN_FORMATS, REDACTED)
}

// An absolute POSIX path not preceded by a word character, a dot, a colon or
// a slash (so URL paths and relative paths are left alone), a file:// URL, or
// a Windows drive path.
const SEGMENTS = String.raw`(?:[^\s"'<>:;,()[\]{}|*?\\/]+\/?)+`
const ABSOLUTE_PATH = new RegExp(
  [
    String.raw`file:\/\/\/` + SEGMENTS,
    String.raw`(?<![\w.:/~\\])\/` + SEGMENTS,
    String.raw`(?<![\w])[A-Za-z]:\\(?:[^\s"'<>:;,()[\]{}|*?\\]+\\?)+`,
  ].join("|"),
  "g",
)

function variants(folder: string) {
  const resolved = path.resolve(folder)
  // macOS reports temporary folders through /private as well as /var and /tmp.
  const alternate = resolved.startsWith("/private/") ? resolved.slice("/private".length) : `/private${resolved}`
  return [resolved, alternate]
}

function within(folder: string, target: string) {
  return target === folder || target.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep)
}

function lastPart(target: string) {
  const trimmed = target.replace(/[\\/]+$/, "")
  return trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? ""
}

export function createBrowserSafe(options: BrowserSafeOptions) {
  const roots = options.projectRoots
    .filter((root) => root && path.resolve(root) !== path.parse(path.resolve(root)).root)
    .flatMap(variants)
  const home = variants(options.home ?? os.homedir()).filter((folder) => folder !== path.parse(folder).root)

  function mapPath(match: string) {
    const raw = match.startsWith("file:///") ? match.slice("file://".length) : match
    const trailing = /[\\/]$/.test(raw) ? "/" : ""
    const target = raw.replace(/\\/g, "/").replace(/\/+$/, "") || "/"
    for (const root of roots) {
      if (within(root, target)) return (path.relative(root, target) || ".") + trailing
    }
    const name = lastPart(target)
    for (const folder of home) {
      if (within(folder, target)) {
        if (options.audience === "public") return target === folder ? "~" : `~/…/${name}${trailing}`
        const relative = path.relative(folder, target)
        return (relative ? `~/${relative}` : "~") + trailing
      }
    }
    return name ? `…/${name}${trailing}` : "…"
  }

  function text(value: string, learned: string[] = namedSecrets(value)): string {
    let redacted = value
    for (const secret of learned) redacted = redacted.replaceAll(secret, REDACTED)
    return redactCredentials(redacted, options.env).replace(ABSOLUTE_PATH, mapPath)
  }

  /** Applies the redaction to every string in a structure, keys left as they are. */
  function deep<T>(value: T): T {
    const walked = redactDeep(value, options.env)
    // A secret named in one field is removed from every field of the response.
    const strings: string[] = []
    const collect = (item: unknown): void => {
      if (typeof item === "string") strings.push(item)
      else if (Array.isArray(item)) item.forEach(collect)
      else if (item && typeof item === "object") Object.values(item).forEach(collect)
    }
    collect(value)
    const learned = [...new Set(strings.flatMap((item) => namedSecrets(item)))].sort((a, b) => b.length - a.length)
    const visit = (item: unknown): unknown => {
      if (typeof item === "string") return text(item, learned)
      if (Array.isArray(item)) return item.map(visit)
      if (item && typeof item === "object")
        return Object.fromEntries(
          Object.entries(item as Record<string, unknown>).map(([key, entry]) => [key, visit(entry)]),
        )
      return item
    }
    return visit(walked) as T
  }

  return { text, deep, audience: options.audience }
}

export type BrowserSafe = ReturnType<typeof createBrowserSafe>
