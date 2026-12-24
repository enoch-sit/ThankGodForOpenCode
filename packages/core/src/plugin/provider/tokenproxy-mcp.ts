import { Mcp } from "@opencode/schema/mcp"
import { Option, Schema } from "effect"
import { existsSync } from "node:fs"
import path from "node:path"
import { which } from "../../util/which.js"

// ThankGodForOpenCode: codeacc hands each member the MCP servers of their groups (PLAN-MCP.md section 4.1). This file
// turns one entry into an OpenCode server config. Nothing from the network ever becomes a command line: the only
// local server is the `cmjobs-student` preset, whose argv is built here.

/** The prefix of every server name TokenProxy registers; it is reserved for codeacc. */
export const serverPrefix = "codeacc-"
export const localPreset = "cmjobs-student"
/** Test override for the folder holding `cmjobs_mcp.py`. */
export const cmjobsDirEnvName = "THANKGOD_CMJOBS_DIR"
export const cmjobsScript = "cmjobs_mcp.py"

export const CodeaccServer = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/)),
  name: Schema.String,
  transport: Schema.Literals(["remote", "local"]),
  url: Schema.String,
  auth: Schema.Literals(["none", "oauth", "codeacc_jwt", "cm_personal_key"]),
  local_preset: Schema.optional(Schema.String),
  codemode: Schema.optional(Schema.Boolean),
  timeout: Schema.optional(
    Schema.Struct({
      startup: Schema.optional(Schema.Number),
      catalog: Schema.optional(Schema.Number),
      execution: Schema.optional(Schema.Number),
    }),
  ),
  protocol: Schema.optional(Mcp.Protocol),
  token: Schema.optional(Schema.String),
  cm_key: Schema.optional(Schema.String),
  // Declared only so an entry that carries one is refused instead of having it silently dropped.
  command: Schema.optional(Schema.Unknown),
})
export type CodeaccServer = typeof CodeaccServer.Type

/** The `mcp` block of a codeacc token or entitlements response. */
export const Block = Schema.Struct({
  rev: Schema.optional(Schema.Number),
  servers: Schema.Array(Schema.Unknown),
})
export type Block = typeof Block.Type

export const decodeServer = Schema.decodeUnknownOption(CodeaccServer)
export const decodeBlock = Schema.decodeUnknownOption(Block)
const decodeConfig = Schema.decodeUnknownOption(Mcp.ServerConfig)

export interface Options {
  readonly env: Readonly<Record<string, string | undefined>>
  /** The folder holding `cmjobs_mcp.py`, or undefined when it is not installed. */
  readonly binDir: string | undefined
  /** The current Location's absolute directory. */
  readonly projectDir: string
  readonly cmKey: string | undefined
  /** The Python command prefix, such as `["python3"]` or `["py", "-3"]`, or undefined when none was found. */
  readonly python: ReadonlyArray<string> | undefined
}

/** Converts one codeacc server entry, or returns undefined for anything outside PLAN-MCP.md section 9.2's table. */
export function toServerConfig(input: unknown, options: Options): Mcp.ServerConfig | undefined {
  const entry = Option.getOrUndefined(decodeServer(input))
  if (!entry || entry.command !== undefined || !allowedURL(entry.url, options.env)) return undefined
  const common = {
    ...(entry.codemode !== undefined ? { codemode: entry.codemode } : {}),
    ...(entry.timeout ? { timeout: entry.timeout } : {}),
    ...(entry.protocol ? { protocol: entry.protocol } : {}),
  }
  return Option.getOrUndefined(decodeConfig(convert(entry, options, common)))
}

function convert(entry: CodeaccServer, options: Options, common: Record<string, unknown>) {
  if (entry.transport === "remote") {
    if (entry.local_preset !== undefined) return undefined
    if (entry.auth === "oauth") {
      const token = options.env[tokenEnvName(entry.id)]?.trim()
      if (!token) return { type: "remote", url: entry.url, ...common }
      return { type: "remote", url: entry.url, headers: { Authorization: `Bearer ${token}` }, oauth: false, ...common }
    }
    if (entry.auth === "codeacc_jwt") {
      if (!entry.token) return undefined
      return {
        type: "remote",
        url: entry.url,
        headers: { Authorization: `Bearer ${entry.token}` },
        oauth: false,
        ...common,
      }
    }
    if (entry.auth === "none") return { type: "remote", url: entry.url, oauth: false, ...common }
    return undefined
  }
  if (entry.local_preset !== localPreset) return undefined
  if (entry.auth !== "cm_personal_key" && entry.auth !== "none") return undefined
  if (!options.python?.length || !options.binDir || !path.isAbsolute(options.projectDir)) return undefined
  return {
    type: "local",
    command: [
      ...options.python,
      path.join(options.binDir, cmjobsScript),
      "--allow-writes",
      "--root",
      options.projectDir,
      "--url",
      entry.url,
    ],
    cwd: options.projectDir,
    environment: { CM_URL: entry.url, ...(options.cmKey ? { CM_GROUP_KEY: options.cmKey } : {}) },
    ...(entry.codemode !== undefined ? { codemode: entry.codemode } : {}),
    ...(entry.timeout ? { timeout: entry.timeout } : {}),
  }
}

/** The PAT fallback variable of an `oauth` entry: `aifite` reads `AIFITE_MCP_TOKEN`. */
export function tokenEnvName(id: string) {
  return `${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_MCP_TOKEN`
}

/**
 * `https:` only, without userinfo. Plain http to 127.0.0.1 or localhost is allowed only while `TOKENPROXY_LOGIN_URL`
 * itself points at a local http codeacc, for local end-to-end runs.
 */
export function allowedURL(url: string, env: Options["env"]) {
  if (url.length > 2048 || !URL.canParse(url)) return false
  const parsed = new URL(url)
  if (parsed.username || parsed.password) return false
  if (parsed.protocol === "https:") return true
  return parsed.protocol === "http:" && loopback(parsed) && localLogin(env.TOKENPROXY_LOGIN_URL)
}

function localLogin(value: string | undefined) {
  const url = value?.trim()
  if (!url || !URL.canParse(url)) return false
  const parsed = new URL(url)
  return parsed.protocol === "http:" && loopback(parsed)
}

function loopback(url: URL) {
  return url.hostname === "127.0.0.1" || url.hostname === "localhost"
}

/**
 * The first Python on PATH: `python`, `python3`, then `py -3` on Windows; `python3`, then `python` elsewhere.
 */
export function pythonCommand(
  platform: NodeJS.Platform = process.platform,
  find: (name: string) => string | null | undefined = (name) => which(name),
): ReadonlyArray<string> | undefined {
  const candidates = platform === "win32" ? ["python", "python3", "py"] : ["python3", "python"]
  const found = candidates.find((name) => find(name))
  if (!found) return undefined
  return found === "py" ? ["py", "-3"] : [found]
}

/** The folder holding `cmjobs_mcp.py`: `THANKGOD_CMJOBS_DIR`, else `mcp/cmjobs` next to the binary. */
export function cmjobsDir(
  env: Options["env"] = process.env,
  execPath = process.execPath,
  exists: (file: string) => boolean = existsSync,
) {
  const dir = env[cmjobsDirEnvName]?.trim() || path.join(path.dirname(execPath), "mcp", "cmjobs")
  return exists(path.join(dir, cmjobsScript)) ? dir : undefined
}

/** Drops each entry's one-time `cm_key`, which is kept only as the credential's `cmKey`. */
export function withoutKeys(block: Block): Block {
  return {
    ...block,
    servers: block.servers.map((server) => {
      if (typeof server !== "object" || server === null || !("cm_key" in server)) return server
      return Object.fromEntries(Object.entries(server).filter(([key]) => key !== "cm_key"))
    }),
  }
}

/** Whether any valid entry of the block uses a CM personal key. */
export function usesCmKey(block: Block) {
  return block.servers.some((server) => Option.getOrUndefined(decodeServer(server))?.auth === "cm_personal_key")
}

/** The `cm_key` a token response carries for a `cm_personal_key` entry, if any. */
export function issuedCmKey(block: Block) {
  return block.servers
    .map((server) => Option.getOrUndefined(decodeServer(server)))
    .find((entry) => entry?.auth === "cm_personal_key" && entry.cm_key)?.cm_key
}
