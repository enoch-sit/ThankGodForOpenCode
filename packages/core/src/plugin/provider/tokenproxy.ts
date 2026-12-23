import type { IntegrationOAuthMethodRegistration } from "@opencode/plugin/effect/integration"
import { define } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import { Clock, Deferred, Effect, Exit, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { hostname } from "node:os"
import { Credential } from "../../credential.js"
import { Integration } from "../../integration.js"
import { Provider } from "../../provider.js"
import type { PluginInternal } from "../internal.js"
import { credentialSettings } from "./credential-settings.js"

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
})
const Metadata = Schema.Struct({
  email: Schema.optional(Schema.String),
  baseURL: Schema.optional(Schema.String),
  loginURL: Schema.optional(Schema.String),
})
const decodeDevice = Schema.decodeUnknownOption(Device)
const decodeToken = Schema.decodeUnknownOption(Token)
const decodeMetadata = Schema.decodeUnknownOption(Metadata)
const refreshing = new Map<string, { attempt: Deferred.Deferred<Credential.OAuth, Error>; until: number }>()

export const TokenProxyPlugin = define({
  id: "opencode.provider.tokenproxy",
  effect: Effect.fn(function* (ctx) {
    const http = yield* HttpClient.HttpClient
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
      editor.method.update(oauth(http))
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

const oauth = (http: HttpClient.HttpClient) =>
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
          if (token?.access_token && token.refresh_token) return yield* credential(site, token, value)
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
      },
    }),
  )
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
