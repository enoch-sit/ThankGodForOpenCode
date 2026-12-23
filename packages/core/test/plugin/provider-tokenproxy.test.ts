import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProviderPlugins } from "@opencode/core/plugin/provider"
import {
  accessRevokedMessage,
  baseURL,
  clientID,
  defaultModelID,
  envName,
  integrationID,
  loginEnvName,
  loginURL,
  methodID,
  providerID,
  TokenProxyPlugin,
} from "@opencode/core/plugin/provider/tokenproxy"
import { Provider } from "@opencode/core/provider"
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { withEnv } from "../fixture/env"
import { drain } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { chatHeaders, pick } from "./chat-request"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const key = "test-tokenproxy-key"
const local = "http://localhost:4600"
const issuedBaseURL = "http://localhost:4710/v1"

const install = Effect.gen(function* () {
  const plugin = yield* Plugin.Service
  yield* TokenProxyPlugin.effect(yield* PluginHost.make(plugin, "test"))
})

// A fake codeacc: replies are queued per path and every request is recorded with its form.
const fixture = Effect.fn(function* () {
  const requests: { path: string; url: string; form: Record<string, string> }[] = []
  const replies = new Map<string, Response[]>()
  const reply = (path: string, ...responses: Response[]) =>
    replies.set(path, [...(replies.get(path) ?? []), ...responses])
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie)
      const url = new URL(web.url)
      const form = Object.fromEntries(new URLSearchParams(yield* Effect.promise(() => web.text())))
      requests.push({ path: url.pathname, url: web.url, form })
      const next = replies.get(url.pathname)?.shift()
      if (!next) return yield* Effect.die(new Error(`Unexpected request: ${web.url}`))
      return HttpClientResponse.fromWeb(request, next)
    }),
  )
  const plugin = yield* Plugin.Service
  yield* TokenProxyPlugin.effect(yield* PluginHost.make(plugin, "test")).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
  )
  const integrations = yield* Integration.Service
  const credentials = yield* Credential.Service
  // Moves the TestClock until the sign-in settles; each step lets the fake's replies land.
  const settle = Effect.fn(function* (attemptID: Integration.AttemptID) {
    for (let step = 0; step < 200; step++) {
      const status = yield* integrations.oauth.status({ integrationID, attemptID })
      if (status.status !== "pending") return status
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
      yield* TestClock.adjust("1 second")
    }
    return yield* Effect.die(new Error("sign-in never settled"))
  })
  const connect = integrations.oauth.connect({ integrationID, methodID })
  return { requests, reply, integrations, credentials, settle, connect }
})

const device = (extra: Record<string, unknown> = {}) =>
  Response.json({
    device_code: "device-code-1",
    user_code: "BCDF-GHJK",
    verification_uri: `${local}/device`,
    verification_uri_complete: `${local}/device?user_code=BCDF-GHJK`,
    expires_in: 600,
    interval: 1,
    ...extra,
  })
const oauthError = (error: string, extra: Record<string, unknown> = {}) =>
  Response.json({ error, ...extra }, { status: 400 })
const tokens = (access = "tp-key-1", refresh = "tgr_refresh-1") =>
  Response.json(
    {
      token_type: "Bearer",
      access_token: access,
      expires_in: 3600,
      refresh_token: refresh,
      tokenproxy_base_url: `${issuedBaseURL}/`,
      email: "member@example.test",
      allowed_models: ["tokenproxy/ergo"],
    },
    { headers: { "cache-control": "no-store" } },
  )
const stored = (overrides: Partial<Credential.OAuth> = {}) =>
  Credential.OAuth.make({
    type: "oauth",
    methodID,
    access: "tp-key-stored",
    refresh: `tgr_${crypto.randomUUID()}`,
    expires: Number.MAX_SAFE_INTEGER,
    metadata: { email: "member@example.test", baseURL: issuedBaseURL, loginURL: local },
    ...overrides,
  })
const connectionOf = (saved: Credential.Info) => ({
  type: "credential" as const,
  id: saved.id,
  label: saved.label,
  method: "oauth" as const,
})

describe("TokenProxyPlugin", () => {
  it.effect("is the first built-in provider plugin", () =>
    Effect.sync(() => {
      expect(ProviderPlugins[0]).toBe(TokenProxyPlugin)
      expect(envName).toBe("TOKENPROXY_API_KEY")
      expect(loginURL).toBe("https://codeacc.aidcec-ai-agent.com")
      expect(loginEnvName).toBe("TOKENPROXY_LOGIN_URL")
    }),
  )

  it.effect("defaults to TokenProxy's Ergo with only the env var set", () =>
    withEnv({ [envName]: key }, () =>
      Effect.gen(function* () {
        yield* install
        const providers = yield* Provider.Service
        const models = yield* Model.Service
        expect((yield* providers.available()).map((provider): string => provider.id)).toContain("tokenproxy")
        expect(yield* models.default()).toMatchObject({ providerID: "tokenproxy", id: defaultModelID })
        const record = (yield* providers.snapshot()).records.get(providerID)
        expect(Array.from(record?.models.keys() ?? [], String)).toEqual([
          "tokenproxy/ergo",
          "tokenproxy/pro",
          "tokenproxy/fast",
          "tokenproxy/vision",
          "tokenproxy/local",
        ])
        expect((yield* providers.get(providerID))?.settings?.baseURL).toBe(baseURL)
        expect(baseURL).toBe("https://api.aidcec-ai-agent.com/v1")
        expect(pick(yield* chatHeaders(providerID, defaultModelID), ["authorization"])).toEqual({
          authorization: `Bearer ${key}`,
        })
      }),
    ),
  )

  it.effect("stays unavailable without the key", () =>
    withEnv({ [envName]: undefined }, () =>
      Effect.gen(function* () {
        yield* install
        const providers = yield* Provider.Service
        const models = yield* Model.Service
        expect((yield* providers.available()).map((provider): string => provider.id)).not.toContain("tokenproxy")
        expect((yield* models.default())?.providerID).not.toBe("tokenproxy")
      }),
    ),
  )

  it.effect("keeps a configured default model", () =>
    withEnv({ [envName]: key }, () =>
      Effect.gen(function* () {
        yield* install
        const models = yield* Model.Service
        // Registered after provider plugins, like the config plugin's default.
        yield* models.transform((editor) => editor.default.set(providerID, Model.ID.make("tokenproxy/fast")))
        expect(yield* models.default()).toMatchObject({ providerID: "tokenproxy", id: "tokenproxy/fast" })
      }),
    ),
  )

  it.effect("offers email sign-in next to the key and env methods", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      expect((yield* test.integrations.get(integrationID))?.methods).toEqual([
        { type: "key", label: "TokenProxy API key" },
        { type: "env", names: [envName] },
        { id: methodID, type: "oauth", label: "Sign in with email (codeacc)" },
      ])
      expect(test.requests).toHaveLength(0)
    }),
  )
})

describe("TokenProxyPlugin email sign-in", () => {
  it.effect("polls through pending and slow_down, then stores the TokenProxy key", () =>
    withEnv({ [loginEnvName]: `${local}/` }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        test.reply("/oauth/device/authorize", device())
        test.reply(
          "/oauth/token",
          oauthError("authorization_pending"),
          oauthError("slow_down", { interval: 3 }),
          oauthError("authorization_pending"),
          tokens(),
        )
        const attempt = yield* test.connect
        expect(attempt.url).toBe(`${local}/device?user_code=BCDF-GHJK`)
        expect(attempt.instructions).toBe("Enter code: BCDF-GHJK")
        expect((yield* test.settle(attempt.attemptID)).status).toBe("complete")

        const [authorize, ...polls] = test.requests
        expect(authorize.url).toBe(`${local}/oauth/device/authorize`)
        expect(authorize.form.client_id).toBe(clientID)
        expect(authorize.form.device_name?.length).toBeGreaterThan(0)
        expect(polls).toHaveLength(4)
        for (const poll of polls)
          expect(poll.form).toEqual({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: "device-code-1",
            client_id: clientID,
          })

        const saved = (yield* test.credentials.list(integrationID))[0]
        if (saved?.value.type !== "oauth") throw new Error("Expected OAuth credential")
        expect(saved.value.access).toBe("tp-key-1")
        expect(saved.value.refresh).toBe("tgr_refresh-1")
        expect(saved.value.expires).toBeGreaterThan(3_000_000)
        expect(saved.value.metadata).toEqual({
          email: "member@example.test",
          baseURL: issuedBaseURL,
          loginURL: local,
        })
        expect(saved.label).toBe("member@example.test")
        expect(yield* test.integrations.connection.active(integrationID)).toMatchObject({
          type: "credential",
          label: "member@example.test",
        })
      }),
    ),
  )

  for (const outcome of [
    { error: "access_denied", message: "denied" },
    { error: "expired_token", message: "expired" },
    { error: "invalid_client", message: "Email sign-in failed: invalid_client" },
  ]) {
    it.effect(`fails the sign-in on ${outcome.error}`, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        test.reply("/oauth/device/authorize", device())
        test.reply("/oauth/token", oauthError("authorization_pending"), oauthError(outcome.error))
        const attempt = yield* test.connect
        const status = yield* test.settle(attempt.attemptID)
        expect(status.status).toBe("failed")
        expect(status.status === "failed" ? status.message : "").toContain(outcome.message)
        expect(yield* test.credentials.list(integrationID)).toEqual([])
      }),
    )
  }

  it.effect("stops polling when the device code's lifetime ends", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      test.reply("/oauth/device/authorize", device({ expires_in: 3 }))
      test.reply("/oauth/token", oauthError("authorization_pending"), oauthError("authorization_pending"))
      const attempt = yield* test.connect
      const status = yield* test.settle(attempt.attemptID)
      expect(status.status === "failed" ? status.message : "").toContain("expired")
    }),
  )

  it.effect("uses the codeacc site by default", () =>
    withEnv({ [loginEnvName]: undefined }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        test.reply("/oauth/device/authorize", oauthError("server_error"))
        const error = yield* test.connect.pipe(Effect.flip)
        expect(test.requests[0]?.url).toBe(`${loginURL}/oauth/device/authorize`)
        expect(error.message).toContain(loginURL)
      }),
    ),
  )

  it.effect("sends the email login's key as the API key to the base URL the login issued", () =>
    withEnv({ [envName]: undefined }, () =>
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        yield* credentials.create({ integrationID, value: stored() })
        yield* fixture()
        const providers = yield* Provider.Service
        expect((yield* providers.available()).map((provider): string => provider.id)).toContain("tokenproxy")
        expect((yield* providers.get(providerID))?.settings?.baseURL).toBe(issuedBaseURL)
        expect(pick(yield* chatHeaders(providerID, defaultModelID), ["authorization"])).toEqual({
          authorization: "Bearer tp-key-stored",
        })
      }),
    ),
  )

  it.effect("switches to the issued base URL when a login lands after the plugin loaded", () =>
    withEnv({ [envName]: undefined }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        const providers = yield* Provider.Service
        expect((yield* providers.get(providerID))?.settings?.baseURL).toBe(baseURL)
        yield* test.credentials.create({ integrationID, value: stored() })
        yield* drain
        expect((yield* providers.get(providerID))?.settings?.baseURL).toBe(issuedBaseURL)
      }),
    ),
  )

  it.effect("refreshes an expired login and keeps its metadata", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      test.reply("/oauth/token", tokens("tp-key-2", "tgr_refresh-2"))
      const saved = yield* test.credentials.create({ integrationID, value: stored({ expires: 1, refresh: "tgr_old" }) })
      const resolved = yield* test.integrations.connection.resolve(connectionOf(saved))
      if (resolved?.type !== "oauth") throw new Error("Expected OAuth credential")
      expect(resolved.access).toBe("tp-key-2")
      expect(resolved.refresh).toBe("tgr_refresh-2")
      expect(resolved.metadata).toEqual({ email: "member@example.test", baseURL: issuedBaseURL, loginURL: local })
      const refreshes = test.requests.filter((request) => request.path === "/oauth/token")
      expect(refreshes).toHaveLength(1)
      expect(refreshes[0]?.url).toBe(`${local}/oauth/token`)
      expect(refreshes[0]?.form).toEqual({ grant_type: "refresh_token", refresh_token: "tgr_old", client_id: clientID })
    }),
  )

  it.effect("says to sign in again when codeacc refuses the refresh (invalid_grant)", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      // Rejections are not shared, so discovery and this resolve may each send one refresh.
      test.reply("/oauth/token", oauthError("invalid_grant"), oauthError("invalid_grant"))
      const saved = yield* test.credentials.create({ integrationID, value: stored({ expires: 1 }) })
      const error = yield* test.integrations.connection.resolve(connectionOf(saved)).pipe(Effect.flip)
      expect(error.message).toBe(accessRevokedMessage)
      expect(error.message).toContain("opencode auth login")
    }),
  )

  it.effect("signs the device out at codeacc when the login is removed", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      test.reply("/oauth/revoke", Response.json({}))
      const saved = yield* test.credentials.create({ integrationID, value: stored({ refresh: "tgr_bye" }) })
      yield* test.integrations.connection.remove(saved.id)
      const revoke = test.requests.find((request) => request.path === "/oauth/revoke")
      expect(revoke?.url).toBe(`${local}/oauth/revoke`)
      expect(revoke?.form).toEqual({ token: "tgr_bye", token_type_hint: "refresh_token", client_id: clientID })
      expect(yield* test.credentials.list(integrationID)).toEqual([])
    }),
  )
})
