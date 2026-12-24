import type { IntegrationOAuthMethodRegistration } from "@opencode/plugin/effect/integration"
import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import type { Mcp } from "@opencode/schema/mcp"
import { Clock, Deferred, Effect, Exit, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { hostname } from "node:os"
import { Credential } from "../../credential.js"
import { Integration } from "../../integration.js"
import { Provider } from "../../provider.js"
import type { PluginInternal } from "../internal.js"
import { activeCredential, credentialSettings, storedCredential } from "./credential-settings.js"
import { ProviderRefresh } from "./refresh.js"
import {
  cmjobsDir,
  decodeBlock,
  decodeServer,
  issuedCmKey,
  pythonCommand,
  serverPrefix,
  toServerConfig,
  usesCmKey,
  withoutKeys,
  type Block,
} from "./tokenproxy-mcp.js"

// ThankGodForOpenCode: TokenProxy is built in and its Amazon Ergo model is the default, so a user only sets the key.
export const providerID = Provider.ID.make("tokenproxy")
export const integrationID = Integration.ID.make("tokenproxy")
export const envName = "TOKENPROXY_API_KEY"
export const defaultModelID = "tokenproxy/ergo"
export const baseURL = "https://api.aidcec-ai-agent.com/v1"
// The codeacc site signs people in with their email (RFC 8628 device flow) and hands out their TokenProxy key.
export const loginURL = "https://codeacc.aidcec-ai-agent.com"
export const loginEnvName = "TOKENPROXY_LOGIN_URL"
export const clientID = "thankgod-opencode"
export const methodID = Integration.MethodID.make("email")
export const accessRevokedMessage =
  "Your coding-agent access was turned off or this sign-in was revoked. Run `opencode auth login` to sign in again."
// TokenProxy speaks OpenAI chat completions; the Responses API package would call /v1/responses, which it doesn't serve.
const modelPackage = "@opencode/ai/providers/openai-compatible"
const deviceGrant = "urn:ietf:params:oauth:grant-type:device_code"
// Polls a little after each interval so a clock difference never earns a `slow_down`.
const pollingMargin = 250
// A refresh token is single use, so concurrent refreshes of one credential share an exchange.
const refreshRetention = 60_000
// How often an email login asks codeacc whether its MCP server list changed (PLAN-MCP.md section 6.1).
export const entitlementsInterval = "5 minutes"
export const entitlementsPath = "/api/agent/entitlements"

// The names TokenProxy accepts for its catalog rows, Ergo first.
const models: ReadonlyArray<{
  readonly id: string
  readonly name: string
  readonly input: ReadonlyArray<"text" | "image">
  readonly context: number
  readonly output: number
}> = [
  { id: defaultModelID, name: "Amazon Ergo 1.0", input: ["text"], context: 1_000_000, output: 131_072 },
  { id: "tokenproxy/pro", name: "Pro", input: ["text", "image"], context: 300_000, output: 10_000 },
  { id: "tokenproxy/fast", name: "Fast", input: ["text"], context: 128_000, output: 10_000 },
  { id: "tokenproxy/vision", name: "Vision", input: ["text", "image"], context: 300_000, output: 10_000 },
  { id: "tokenproxy/local", name: "Local Qwen", input: ["text"], context: 32_768, output: 8_192 },
]

const Device = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  verification_uri_complete: Schema.optional(Schema.String),
  expires_in: Schema.Number,
  interval: Schema.optional(Schema.Number),
})
const Token = Schema.Struct({
  access_token: Schema.optional(Schema.String),
  refresh_token: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Number),
  tokenproxy_base_url: Schema.optional(Schema.String),
  email: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  error_description: Schema.optional(Schema.String),
  interval: Schema.optional(Schema.Number),
  codeacc_token: Schema.optional(Schema.String),
  codeacc_token_expires_in: Schema.optional(Schema.Number),
  // Validated per entry later, so one bad entry never fails the sign-in.
  mcp: Schema.optional(Schema.Unknown),
})
const Metadata = Schema.Struct({
  email: Schema.optional(Schema.String),
  baseURL: Schema.optional(Schema.String),
  loginURL: Schema.optional(Schema.String),
  mcp: Schema.optional(Schema.Unknown),
  codeaccToken: Schema.optional(Schema.String),
  codeaccTokenExpires: Schema.optional(Schema.Number),
  cmKey: Schema.optional(Schema.String),
})
const decodeDevice = Schema.decodeUnknownOption(Device)
const decodeToken = Schema.decodeUnknownOption(Token)
const decodeMetadata = Schema.decodeUnknownOption(Metadata)
const refreshing = new Map<string, { attempt: Deferred.Deferred<Credential.OAuth, Error>; until: number }>()

export const TokenProxyPlugin = define({
  id: "opencode.provider.tokenproxy",
  effect: Effect.fn(function* (ctx) {
    const http = yield* HttpClient.HttpClient
    const scope = yield* Effect.scope
    const mcp = yield* codeaccMcp(ctx, http)
    // An email login stores the TokenProxy base URL codeacc issued it for. The model resolver sends the login's key
    // (the OAuth access token) as the API key, like a pasted key.
    const login = yield* credentialSettings(ctx, integrationID, (value) => {
      if (value.type !== "oauth" || value.methodID !== methodID) return {}
      const url = Option.getOrUndefined(decodeMetadata(value.metadata))?.baseURL
      return url ? { baseURL: url } : {}
    })
    yield* ctx.integration.transform((editor) => {
      editor.update(integrationID, (integration) => {
        integration.name = "TokenProxy"
      })
      editor.method.update({ integrationID, method: { type: "key", label: "TokenProxy API key" } })
      editor.method.update({ integrationID, method: { type: "env", names: [envName] } })
      editor.method.update(oauth(http, (previous, next) => mcp.refreshed(previous, next).pipe(Effect.forkIn(scope))))
    })
    yield* ctx.provider.transform((editor) => {
      const url = typeof login.settings.baseURL === "string" ? login.settings.baseURL : baseURL
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: "TokenProxy",
          integrationID,
          package: modelPackage,
          settings: { baseURL: url, provider: providerID },
        },
        models: models.map((item) => ({
          ...Model.Info.default(providerID, Model.ID.make(item.id)),
          name: item.name,
          package: modelPackage,
          capabilities: { tools: true, input: [...item.input], output: ["text" as const] },
          limit: { context: item.context, output: item.output },
        })),
      })
    })
    // Ergo for new sessions unless something already chose a default; config's `model` is applied later and wins.
    yield* ctx.model.transform((editor) => {
      if (editor.default.get() || !editor.get(providerID, defaultModelID)) return
      editor.default.set(providerID, defaultModelID)
    })
  }),
} satisfies PluginInternal.InternalPlugin)

const oauth = (
  http: HttpClient.HttpClient,
  refreshed: (previous: Credential.OAuth, next: Credential.OAuth) => Effect.Effect<unknown>,
) =>
  ({
    integrationID,
    method: { id: methodID, type: "oauth", label: "Sign in with email (codeacc)" },
    label: (value) => Option.getOrUndefined(decodeMetadata(value.metadata))?.email,
    authorize: () =>
      Effect.gen(function* () {
        // Captured once so the authorize call, the polling and later refreshes all talk to the same site.
        const site = currentLoginURL()
        const response = yield* post(http, site, "/oauth/device/authorize", {
          client_id: clientID,
          device_name: hostname().slice(0, 80),
        })
        const device = Option.getOrUndefined(decodeDevice(response.body))
        if (!device)
          return yield* Effect.fail(new Error(`Could not start the email sign-in at ${site} (HTTP ${response.status})`))
        const deadline = (yield* Clock.currentTimeMillis) + device.expires_in * 1000

        const poll = (wait: number): Effect.Effect<Credential.OAuth, Error> =>
          Effect.gen(function* () {
            yield* Effect.sleep(wait + pollingMargin)
            if ((yield* Clock.currentTimeMillis) > deadline)
              return yield* Effect.fail(new Error("The sign-in code expired. Run `opencode auth login` again."))
            const reply = yield* post(http, site, "/oauth/token", {
              grant_type: deviceGrant,
              device_code: device.device_code,
              client_id: clientID,
            })
            const token = Option.getOrUndefined(decodeToken(reply.body))
            if (token?.access_token && token.refresh_token) return yield* credential(site, token, undefined)
            if (token?.error === "authorization_pending") return yield* poll(wait)
            if (token?.error === "slow_down") return yield* poll(token.interval ? token.interval * 1000 : wait + 5000)
            if (token?.error === "access_denied")
              return yield* Effect.fail(
                new Error("The sign-in was denied or your email is not on the coding-agent list."),
              )
            if (token?.error === "expired_token")
              return yield* Effect.fail(new Error("The sign-in code expired. Run `opencode auth login` again."))
            return yield* Effect.fail(new Error(`Email sign-in failed: ${failure(reply.status, token)}`))
          })

        return {
          mode: "auto" as const,
          url: device.verification_uri_complete ?? device.verification_uri,
          instructions: `Enter code: ${device.user_code}`,
          expiresAt: deadline,
          callback: poll(Math.max(device.interval ?? 5, 0) * 1000),
        }
      }),
    refresh: (value) => {
      const site = Option.getOrUndefined(decodeMetadata(value.metadata))?.loginURL ?? currentLoginURL()
      return singleFlight(
        `${site}\0${value.refresh}`,
        Effect.gen(function* () {
          const reply = yield* post(http, site, "/oauth/token", {
            grant_type: "refresh_token",
            refresh_token: value.refresh,
            client_id: clientID,
          })
          const token = Option.getOrUndefined(decodeToken(reply.body))
          if (token?.access_token && token.refresh_token) {
            const next = yield* credential(site, token, value)
            // A refresh can carry a new MCP list (a new `mcp.rev` or a fresh `codeacc_jwt` token).
            yield* refreshed(value, next)
            return next
          }
          if (token?.error === "invalid_grant" || token?.error === "access_denied")
            return yield* Effect.fail(new Error(accessRevokedMessage))
          return yield* Effect.fail(new Error(`TokenProxy sign-in refresh failed: ${failure(reply.status, token)}`))
        }),
      )
    },
    // Signs this device out at codeacc; the key itself stays valid for the user's other devices.
    revoke: (value) => {
      const site = Option.getOrUndefined(decodeMetadata(value.metadata))?.loginURL ?? currentLoginURL()
      return post(http, site, "/oauth/revoke", {
        token: value.refresh,
        token_type_hint: "refresh_token",
        client_id: clientID,
      }).pipe(
        Effect.flatMap((reply) =>
          reply.status >= 200 && reply.status < 300
            ? Effect.void
            : Effect.fail(new Error(`codeacc sign-out failed: HTTP ${reply.status}`)),
        ),
        // Removal waits on this, so give up quickly.
        Effect.timeout("5 seconds"),
      )
    },
  }) satisfies IntegrationOAuthMethodRegistration

function currentLoginURL() {
  return (process.env[loginEnvName]?.trim() || loginURL).replace(/\/+$/, "")
}

function post(http: HttpClient.HttpClient, site: string, path: string, form: Record<string, string>) {
  return http
    .execute(
      HttpClientRequest.post(`${site}${path}`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bodyUrlParams(form),
      ),
    )
    .pipe(
      Effect.flatMap((response) =>
        response.json.pipe(
          Effect.orElseSucceed((): unknown => undefined),
          Effect.map((body) => ({ status: response.status, body })),
        ),
      ),
      Effect.timeout("30 seconds"),
      Effect.mapError((cause) => new Error(`Could not reach ${site}`, { cause })),
    )
}

function failure(status: number, token: typeof Token.Type | undefined) {
  return token?.error_description || token?.error || `HTTP ${status}`
}

function credential(site: string, token: typeof Token.Type, previous: Credential.OAuth | undefined) {
  return Effect.map(Clock.currentTimeMillis, (now) =>
    Credential.OAuth.make({
      type: "oauth",
      methodID,
      access: token.access_token ?? "",
      refresh: token.refresh_token ?? "",
      expires: now + (token.expires_in ?? 3600) * 1000,
      metadata: {
        ...previous?.metadata,
        loginURL: site,
        ...(token.email ? { email: token.email } : {}),
        ...(token.tokenproxy_base_url ? { baseURL: token.tokenproxy_base_url.replace(/\/+$/, "") } : {}),
        ...(token.codeacc_token
          ? {
              codeaccToken: token.codeacc_token,
              codeaccTokenExpires: now + (token.codeacc_token_expires_in ?? 3600) * 1000,
            }
          : {}),
        ...mcpMetadata(Option.getOrUndefined(decodeBlock(token.mcp)), previous?.metadata),
      },
    }),
  )
}

/**
 * The `mcp` and `cmKey` metadata for a newly received block. The one-time `cm_key` moves to `cmKey`; without one the
 * previous `cmKey` is kept while a `cm_personal_key` entry remains. A response without a block changes neither.
 */
function mcpMetadata(block: Block | undefined, previous: Record<string, unknown> | undefined) {
  if (!block) return {}
  const cmKey = issuedCmKey(block) ?? (usesCmKey(block) ? metadataOf(previous)?.cmKey : undefined)
  return { mcp: withoutKeys(block), cmKey }
}

function metadataOf(metadata: unknown) {
  return Option.getOrUndefined(decodeMetadata(metadata))
}

/**
 * Registers the `codeacc-<id>` MCP servers the active email login is entitled to and keeps them current. Every
 * failure here is logged and swallowed: a throw in the transform would disable the plugin and its models with it.
 */
const codeaccMcp = Effect.fnUntraced(function* (ctx: Context, http: HttpClient.HttpClient) {
  const credentials = yield* Credential.Service
  const state = { servers: [] as ReadonlyArray<readonly [string, Mcp.ServerConfig]> }

  // The active email login, read without refreshing it; undefined for a key, env var or no login.
  const activeLogin = Effect.gen(function* () {
    const { credential } = yield* storedCredential(ctx, integrationID).pipe(
      Effect.provideService(Credential.Service, credentials),
    )
    if (credential?.type !== "oauth" || credential.methodID !== methodID) return undefined
    return credential
  })
  const activeMetadata = Effect.map(activeLogin, (credential) => credential?.metadata)

  const derive = Effect.fnUntraced(function* (metadata: Record<string, unknown> | undefined) {
    const meta = metadataOf(metadata)
    const block = Option.getOrUndefined(decodeBlock(meta?.mcp))
    if (!block) return []
    const env = process.env
    const projectDir = ctx.location.directory
    const servers = block.servers.map((raw) => {
      const entry = Option.getOrUndefined(decodeServer(raw))
      if (!entry) return { warning: "skipped an invalid codeacc MCP server entry" }
      const local = entry.transport === "local"
      const python = local ? pythonCommand() : undefined
      const binDir = local ? cmjobsDir(env) : undefined
      if (local && !python)
        return { warning: `skipped codeacc MCP server ${entry.id}: Python 3.10 or newer was not found on PATH` }
      if (local && !binDir)
        return { warning: `skipped codeacc MCP server ${entry.id}: the bundled mcp/cmjobs/cmjobs_mcp.py is missing` }
      const config = toServerConfig(raw, { env, binDir, projectDir, cmKey: meta?.cmKey, python })
      if (!config) return { warning: `skipped codeacc MCP server ${entry.id}: unsupported or invalid entry` }
      return { server: [`${serverPrefix}${entry.id}`, config] as const }
    })
    yield* Effect.forEach(
      servers.flatMap((item) => ("warning" in item && item.warning ? [item.warning] : [])),
      (warning) => Effect.logWarning(warning),
      { discard: true },
    )
    return servers.flatMap((item) => ("server" in item && item.server ? [item.server] : []))
  })

  // Applies a login's list and reloads MCP only when the derived configs changed.
  const sync = (metadata: Record<string, unknown> | undefined) =>
    Effect.gen(function* () {
      const next = yield* derive(metadata)
      if (JSON.stringify(next) === JSON.stringify(state.servers)) return
      state.servers = next
      yield* ctx.mcp.reload()
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("codeacc MCP servers were not updated", { cause })))

  const poll = Effect.gen(function* () {
    // Resolving refreshes a login near expiry, which also renews its codeacc token.
    const { connection, credential } = yield* activeCredential(ctx, integrationID)
    if (connection?.type !== "credential" || credential?.type !== "oauth" || credential.methodID !== methodID) return
    const meta = metadataOf(credential.metadata)
    if (!meta?.codeaccToken) return
    const rev = Option.getOrUndefined(decodeBlock(meta.mcp))?.rev
    const site = meta.loginURL ?? currentLoginURL()
    const reply = yield* http
      .execute(
        HttpClientRequest.get(`${site}${entitlementsPath}`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${meta.codeaccToken}`,
            ...(rev === undefined ? {} : { "if-none-match": `"${rev}"` }),
          }),
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          response.status === 200
            ? response.json.pipe(
                Effect.orElseSucceed((): unknown => undefined),
                Effect.map((body) => ({ status: response.status, body })),
              )
            : Effect.succeed({ status: response.status, body: undefined as unknown }),
        ),
        Effect.timeout("30 seconds"),
        Effect.option,
      )
    // 304 and 401 keep the list (the next refresh brings a new token), as do 429, 503 and network errors.
    if (Option.isNone(reply)) return
    const metadata = entitlementsMetadata(reply.value, credential.metadata)
    if (!metadata) return
    yield* credentials.update(Credential.ID.make(connection.id), {
      value: Credential.OAuth.make({ ...credential, metadata }),
    })
    yield* sync(metadata)
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("codeacc entitlements check failed", { cause })))

  state.servers = yield* derive(yield* activeMetadata).pipe(Effect.orElseSucceed(() => []))
  yield* ctx.mcp.transform((editor) => {
    // Never throws: a throw here would take the TokenProxy models down with the plugin.
    try {
      const names = new Set(state.servers.map(([name]) => name))
      editor
        .list()
        .filter(([name]) => name.startsWith(serverPrefix) && !names.has(name))
        .forEach(([name]) => editor.remove(name))
      state.servers.forEach(([name, config]) => {
        try {
          editor.set(name, config)
        } catch {
          // Already decoded as an `Mcp.ServerConfig`; a refusal here only skips this one server.
        }
      })
    } catch {
      // See above.
    }
  })
  // Login, logout and account switches.
  yield* ProviderRefresh.onSwitch(integrationID, activeMetadata.pipe(Effect.flatMap(sync)))
  yield* Effect.sleep(entitlementsInterval).pipe(Effect.andThen(poll), Effect.forever, Effect.forkScoped)

  return {
    /** Applies a refreshed login's list when it belongs to the active login. */
    refreshed: (previous: Credential.OAuth, next: Credential.OAuth) =>
      Effect.gen(function* () {
        const credential = yield* activeLogin
        if (!credential) return
        if (credential.refresh !== previous.refresh && credential.refresh !== next.refresh) return
        yield* sync(next.metadata)
      }),
  }
})

/** The metadata after an entitlements reply, or undefined to keep the stored list. */
function entitlementsMetadata(reply: { status: number; body: unknown }, metadata: Record<string, unknown> | undefined) {
  // The member lost coding-agent access: no MCP servers and no CM key.
  if (reply.status === 403)
    return Object.fromEntries(Object.entries(metadata ?? {}).filter(([key]) => key !== "mcp" && key !== "cmKey"))
  if (reply.status !== 200) return undefined
  const block = Option.getOrUndefined(decodeBlock(reply.body))
  if (!block) return undefined
  return { ...metadata, ...mcpMetadata(block, metadata) }
}

// Joins refreshes of the same refresh token onto one exchange; codeacc treats a reused refresh token as stolen and
// signs the device out. Successes are kept briefly so late callers holding the old token reuse the result.
function singleFlight(key: string, effect: Effect.Effect<Credential.OAuth, Error>) {
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    refreshing.forEach((entry, entryKey) => {
      if (entry.until < now) refreshing.delete(entryKey)
    })
    const existing = refreshing.get(key)
    if (existing) return yield* Deferred.await(existing.attempt)
    const attempt = Deferred.makeUnsafe<Credential.OAuth, Error>()
    refreshing.set(key, { attempt, until: Number.POSITIVE_INFINITY })
    return yield* effect.pipe(
      Effect.onExit((exit) =>
        Effect.map(Clock.currentTimeMillis, (settledAt) => {
          if (Exit.isSuccess(exit)) refreshing.set(key, { attempt, until: settledAt + refreshRetention })
          if (Exit.isFailure(exit)) refreshing.delete(key)
          Deferred.doneUnsafe(attempt, exit)
        }),
      ),
    )
  })
}
