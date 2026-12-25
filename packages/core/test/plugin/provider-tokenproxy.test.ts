import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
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
import type { Mcp as McpSchema } from "@opencode/schema/mcp"
import { describe, expect } from "bun:test"
import { Effect, Layer, type Types } from "effect"
import path from "node:path"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { withEnv } from "../fixture/env"
import { advance, drain } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { chatHeaders, pick } from "./chat-request"
import { emptyMcp } from "../fixture/mcp"
import { makePluginTestLayer, PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const key = "test-tokenproxy-key"
const local = "http://localhost:4600"
const issuedBaseURL = "http://localhost:4710/v1"

const install = Effect.gen(function* () {
  const plugin = yield* Plugin.Service
  yield* TokenProxyPlugin.effect(yield* PluginHost.make(plugin, "test"))
})

// A fake codeacc: replies are queued per path and every request is recorded with its form.
// `offline` fails the request like a network error.
const fixture = Effect.fn(function* () {
  const requests: {
    path: string
    url: string
    method: string
    headers: Record<string, string>
    form: Record<string, string>
  }[] = []
  const replies = new Map<string, (Response | "offline")[]>()
  const reply = (path: string, ...responses: (Response | "offline")[]) =>
    replies.set(path, [...(replies.get(path) ?? []), ...responses])
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie)
      const url = new URL(web.url)
      const form = Object.fromEntries(new URLSearchParams(yield* Effect.promise(() => web.text())))
      const headers = Object.fromEntries(web.headers.entries())
      requests.push({ path: url.pathname, url: web.url, method: web.method, headers, form })
      const next = replies.get(url.pathname)?.shift()
      if (!next) return yield* Effect.die(new Error(`Unexpected request: ${web.url}`))
      if (next === "offline")
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, description: "offline" }),
        })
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
const tokens = (access = "tp-key-1", refresh = "tgr_refresh-1", extra: Record<string, unknown> = {}) =>
  Response.json(
    {
      ...extra,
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

// Records the plugin's MCP transforms so a test can read the servers they set, and counts reloads.
const recorded = {
  transforms: new Set<(editor: Mcp.Editor) => void>(),
  reloads: 0,
}
const recordingMcp = Layer.effect(
  Mcp.Service,
  Effect.sync(() => {
    recorded.transforms.clear()
    recorded.reloads = 0
    return Mcp.Service.of({
      ...emptyMcp,
      transform: (callback) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            recorded.transforms.add(callback)
            return { dispose: Effect.sync(() => recorded.transforms.delete(callback)) }
          }),
          (registration) => registration.dispose,
        ),
      reload: () =>
        Effect.sync(() => {
          recorded.reloads++
        }),
    })
  }),
)
const mcpIt = testEffect(makePluginTestLayer(undefined, undefined, [Mcp.node.replace(recordingMcp)]))

// Applies every recorded transform to an empty server map, like a rebuild.
const servers = () => {
  const map = new Map<string, Types.DeepMutable<McpSchema.ServerConfig>>()
  const editor: Mcp.Editor = {
    list: () => Array.from(map, ([name, config]) => [Mcp.ServerName.make(name), config] as const),
    get: (name) => map.get(name),
    set: (name, config) => map.set(name, structuredClone(config) as Types.DeepMutable<McpSchema.ServerConfig>),
    update: (name, update) => {
      const config = map.get(name)
      if (config) update(config)
    },
    remove: (name) => map.delete(name),
  }
  recorded.transforms.forEach((transform) => transform(editor))
  return Object.fromEntries(map)
}
const names = () => Object.keys(servers()).toSorted()

const vendored = path.resolve(import.meta.dir, "../../../cli/mcp/cmjobs")
const aifite = {
  id: "aifite",
  name: "AIFITE",
  transport: "remote",
  url: "https://aifite.eduhk.hk/api/mcp",
  auth: "oauth",
  codemode: true,
}
const compute = {
  id: "compute",
  name: "Compute Management",
  transport: "local",
  local_preset: "cmjobs-student",
  url: "https://compute.aidcec-ai-agent.com",
  auth: "cm_personal_key",
  codemode: false,
}
const docs = { id: "docs", name: "Docs", transport: "remote", url: "https://docs.example.test/mcp", auth: "none" }
const withMcp = (mcp: unknown, extra: Record<string, unknown> = {}) =>
  stored({
    metadata: {
      email: "member@example.test",
      baseURL: issuedBaseURL,
      loginURL: local,
      codeaccToken: "cat-1",
      codeaccTokenExpires: Number.MAX_SAFE_INTEGER,
      mcp,
      ...extra,
    },
  })
const metadataOf = Effect.fn(function* () {
  const credentials = yield* Credential.Service
  const saved = (yield* credentials.list(integrationID))[0]
  return saved?.value.type === "oauth" ? saved.value.metadata : undefined
})
const expectModels = Effect.gen(function* () {
  const providers = yield* Provider.Service
  expect((yield* providers.available()).map((provider): string => provider.id)).toContain("tokenproxy")
  expect((yield* providers.get(providerID))?.settings?.baseURL).toBe(issuedBaseURL)
})

describe("TokenProxyPlugin codeacc MCP servers", () => {
  mcpIt.effect("stores the MCP list, codeacc token and CM key from the sign-in and registers both servers", () =>
    withEnv({ [loginEnvName]: local, THANKGOD_CMJOBS_DIR: vendored, AIFITE_MCP_TOKEN: undefined }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        expect(names()).toEqual([])
        test.reply("/oauth/device/authorize", device())
        test.reply(
          "/oauth/token",
          tokens("tp-key-1", "tgr_refresh-1", {
            codeacc_token: "cat-login",
            codeacc_token_expires_in: 3600,
            mcp: { rev: 7, servers: [aifite, { ...compute, cm_key: "gk_minted" }] },
          }),
        )
        const attempt = yield* test.connect
        expect((yield* test.settle(attempt.attemptID)).status).toBe("complete")
        const metadata = yield* metadataOf()
        expect(metadata).toMatchObject({
          codeaccToken: "cat-login",
          cmKey: "gk_minted",
          mcp: { rev: 7, servers: [aifite, compute] },
        })
        expect(metadata?.codeaccTokenExpires).toBeGreaterThan(3_000_000)
        // The one-time key lives only in `cmKey`.
        expect(JSON.stringify(metadata?.mcp)).not.toContain("gk_minted")

        yield* advance(() => names().length === 2)
        const directory = (yield* Location.Service).directory
        const registered = servers()
        expect(registered["codeacc-aifite"]).toEqual({ type: "remote", url: aifite.url, codemode: true })
        const local = registered["codeacc-compute"]
        if (local?.type !== "local") throw new Error("Expected the cmjobs-student preset")
        expect(local.command.slice(-6)).toEqual([
          path.join(vendored, "cmjobs_mcp.py"),
          "--allow-writes",
          "--root",
          directory,
          "--url",
          compute.url,
        ])
        expect(local.cwd).toBe(directory)
        expect(local.environment).toEqual({ CM_URL: compute.url, CM_GROUP_KEY: "gk_minted" })
        expect(local.codemode).toBe(false)
        expect(recorded.reloads).toBeGreaterThan(0)
      }),
    ),
  )

  mcpIt.effect("skips bad entries and keeps the models and the other servers", () =>
    withEnv({ [envName]: undefined, AIFITE_MCP_TOKEN: undefined }, () =>
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        yield* credentials.create({
          integrationID,
          value: withMcp({
            rev: 1,
            servers: [
              "junk",
              { ...docs, id: "Bad Id" },
              { ...docs, id: "shell", command: ["sh", "-c", "echo pwned"] },
              { ...compute, id: "other", local_preset: "anything" },
              { ...docs, id: "plain", url: "http://docs.example.test/mcp" },
              aifite,
              docs,
            ],
          }),
        })
        yield* fixture()
        expect(names()).toEqual(["codeacc-aifite", "codeacc-docs"])
        expect(servers()["codeacc-docs"]).toEqual({ type: "remote", url: docs.url, oauth: false })
        yield* expectModels
      }),
    ),
  )

  mcpIt.effect("a malformed MCP block leaves the models and registers nothing", () =>
    withEnv({ [envName]: undefined }, () =>
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        yield* credentials.create({ integrationID, value: withMcp({ rev: "x", servers: "nope" }) })
        yield* fixture()
        expect(names()).toEqual([])
        yield* expectModels
      }),
    ),
  )

  mcpIt.effect("sends the AIFITE_MCP_TOKEN personal access token instead of OAuth when it is set", () =>
    withEnv({ AIFITE_MCP_TOKEN: "pat-aifite" }, () =>
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        yield* credentials.create({ integrationID, value: withMcp({ rev: 1, servers: [aifite] }) })
        yield* fixture()
        expect(servers()["codeacc-aifite"]).toEqual({
          type: "remote",
          url: aifite.url,
          headers: { Authorization: "Bearer pat-aifite" },
          oauth: false,
          codemode: true,
        })
      }),
    ),
  )

  mcpIt.effect("leaves CM_GROUP_KEY unset without a stored key, so cmjobs finds the student's own", () =>
    withEnv({ THANKGOD_CMJOBS_DIR: vendored }, () =>
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        yield* credentials.create({ integrationID, value: withMcp({ rev: 1, servers: [compute] }) })
        yield* fixture()
        const local = servers()["codeacc-compute"]
        expect(local?.type === "local" ? local.environment : undefined).toEqual({ CM_URL: compute.url })
      }),
    ),
  )

  mcpIt.effect("skips the compute preset when the bundled cmjobs_mcp.py is missing", () =>
    withEnv({ THANKGOD_CMJOBS_DIR: path.join(vendored, "missing") }, () =>
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        yield* credentials.create({ integrationID, value: withMcp({ rev: 1, servers: [compute, aifite] }) })
        yield* fixture()
        expect(names()).toEqual(["codeacc-aifite"])
      }),
    ),
  )

  mcpIt.effect("registers nothing for a pasted key or without a login", () =>
    withEnv({ [envName]: key }, () =>
      Effect.gen(function* () {
        yield* fixture()
        expect(names()).toEqual([])
        const providers = yield* Provider.Service
        expect((yield* providers.available()).map((provider): string => provider.id)).toContain("tokenproxy")
      }),
    ),
  )

  mcpIt.effect("keeps cmKey across refreshes and reloads when the refresh brings a new list", () =>
    withEnv({ THANKGOD_CMJOBS_DIR: vendored, AIFITE_MCP_TOKEN: undefined }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        const saved = yield* test.credentials.create({
          integrationID,
          value: Credential.OAuth.make({
            ...withMcp({ rev: 7, servers: [compute] }, { cmKey: "gk_old" }),
            expires: 1,
            refresh: `tgr_${crypto.randomUUID()}`,
          }),
        })
        yield* advance(() => names().includes("codeacc-compute"))
        test.reply(
          "/oauth/token",
          tokens("tp-key-2", "tgr_refresh-2", {
            codeacc_token: "cat-2",
            mcp: { rev: 8, servers: [aifite, compute] },
          }),
        )
        const resolved = yield* test.integrations.connection.resolve(connectionOf(saved))
        if (resolved?.type !== "oauth") throw new Error("Expected OAuth credential")
        expect(resolved.metadata).toMatchObject({
          cmKey: "gk_old",
          codeaccToken: "cat-2",
          mcp: { rev: 8, servers: [aifite, compute] },
        })
        yield* advance(() => names().length === 2)
        const local = servers()["codeacc-compute"]
        expect(local?.type === "local" ? local.environment : undefined).toEqual({
          CM_URL: compute.url,
          CM_GROUP_KEY: "gk_old",
        })
      }),
    ),
  )

  mcpIt.effect("drops cmKey once no cm_personal_key server remains", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const saved = yield* test.credentials.create({
        integrationID,
        value: Credential.OAuth.make({
          ...withMcp({ rev: 7, servers: [compute] }, { cmKey: "gk_old" }),
          expires: 1,
          refresh: `tgr_${crypto.randomUUID()}`,
        }),
      })
      test.reply("/oauth/token", tokens("tp-key-2", "tgr_refresh-2", { mcp: { rev: 9, servers: [aifite] } }))
      const resolved = yield* test.integrations.connection.resolve(connectionOf(saved))
      if (resolved?.type !== "oauth") throw new Error("Expected OAuth credential")
      expect(resolved.metadata?.cmKey).toBeUndefined()
      expect(resolved.metadata?.mcp).toEqual({ rev: 9, servers: [aifite] })
      yield* advance(() => names().join() === "codeacc-aifite")
    }),
  )

  mcpIt.effect("stores a retry-minted cm_key arriving on refresh and reloads codeacc-compute with CM_GROUP_KEY", () =>
    withEnv({ THANKGOD_CMJOBS_DIR: vendored }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        const saved = yield* test.credentials.create({
          integrationID,
          value: Credential.OAuth.make({
            ...withMcp({ rev: 7, servers: [compute] }),
            expires: 1,
            refresh: `tgr_${crypto.randomUUID()}`,
          }),
        })
        yield* advance(() => names().includes("codeacc-compute"))
        const before = servers()["codeacc-compute"]
        expect(before?.type === "local" ? before.environment : undefined).toEqual({ CM_URL: compute.url })

        const reloadsBefore = recorded.reloads
        test.reply(
          "/oauth/token",
          tokens("tp-key-2", "tgr_refresh-2", {
            codeacc_token: "cat-2",
            mcp: { rev: 8, servers: [{ ...compute, cm_key: "gk_retried" }] },
          }),
        )
        const resolved = yield* test.integrations.connection.resolve(connectionOf(saved))
        if (resolved?.type !== "oauth") throw new Error("Expected OAuth credential")
        expect(resolved.metadata).toMatchObject({
          cmKey: "gk_retried",
          codeaccToken: "cat-2",
          mcp: { rev: 8, servers: [compute] },
        })
        expect(JSON.stringify(resolved.metadata?.mcp)).not.toContain("gk_retried")
        yield* advance(() => {
          const entry = servers()["codeacc-compute"]
          return entry?.type === "local" && entry.environment?.CM_GROUP_KEY === "gk_retried"
        })
        expect(recorded.reloads).toBeGreaterThan(reloadsBefore)
      }),
    ),
  )

  mcpIt.effect("reloads codeacc MCP servers when switching between TokenProxy accounts", () =>
    withEnv({ THANKGOD_CMJOBS_DIR: vendored, AIFITE_MCP_TOKEN: undefined }, () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        const entitled = yield* test.credentials.create({
          integrationID,
          value: withMcp({ rev: 7, servers: [aifite, compute] }, { email: "both@example.test", cmKey: "gk_1" }),
        })
        const plain = yield* test.credentials.create({
          integrationID,
          value: withMcp({ rev: 7, servers: [] }, { email: "plain@example.test" }),
        })
        yield* test.integrations.connection.activate(entitled.id)
        yield* advance(() => names().join() === "codeacc-aifite,codeacc-compute")
        const reloadsAfterEntitled = recorded.reloads

        yield* test.integrations.connection.activate(plain.id)
        yield* advance(() => names().length === 0)
        expect(recorded.reloads).toBeGreaterThan(reloadsAfterEntitled)

        const reloadsAfterPlain = recorded.reloads
        yield* test.integrations.connection.activate(entitled.id)
        yield* advance(() => names().join() === "codeacc-aifite,codeacc-compute")
        expect(recorded.reloads).toBeGreaterThan(reloadsAfterPlain)
      }),
    ),
  )

  mcpIt.effect("keeps the list and cmKey when a refresh response has no MCP block", () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const saved = yield* test.credentials.create({
        integrationID,
        value: Credential.OAuth.make({
          ...withMcp({ rev: 7, servers: [aifite] }, { cmKey: "gk_old" }),
          expires: 1,
          refresh: `tgr_${crypto.randomUUID()}`,
        }),
      })
      test.reply("/oauth/token", tokens("tp-key-2", "tgr_refresh-2"))
      const resolved = yield* test.integrations.connection.resolve(connectionOf(saved))
      if (resolved?.type !== "oauth") throw new Error("Expected OAuth credential")
      expect(resolved.metadata).toMatchObject({ cmKey: "gk_old", mcp: { rev: 7, servers: [aifite] } })
    }),
  )

  mcpIt.effect("clears the servers when the login is removed", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const saved = yield* credentials.create({ integrationID, value: withMcp({ rev: 1, servers: [aifite] }) })
      const test = yield* fixture()
      expect(names()).toEqual(["codeacc-aifite"])
      test.reply("/oauth/revoke", Response.json({}))
      yield* test.integrations.connection.remove(saved.id)
      yield* advance(() => names().length === 0)
    }),
  )

  mcpIt.effect("polls entitlements every 5 minutes: keeps the list on 304, 401, 503, 429 and network errors", () =>
    withEnv({ AIFITE_MCP_TOKEN: undefined }, () =>
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        yield* credentials.create({ integrationID, value: withMcp({ rev: 7, servers: [aifite] }, { cmKey: "gk_1" }) })
        const test = yield* fixture()
        expect(names()).toEqual(["codeacc-aifite"])
        const polls = () => test.requests.filter((request) => request.path === "/api/agent/entitlements")
        const poll = Effect.fn(function* (count: number) {
          yield* drain
          yield* TestClock.adjust("5 minutes")
          yield* advance(() => polls().length >= count)
          yield* drain
        })
        const reloads = recorded.reloads
        const replies: (Response | "offline")[] = [
          new Response(null, { status: 304 }),
          Response.json({ error: "invalid_token" }, { status: 401 }),
          Response.json({ error: "temporarily_unavailable" }, { status: 503 }),
          new Response(null, { status: 429 }),
          "offline",
        ]
        for (const [index, response] of replies.entries()) {
          test.reply("/api/agent/entitlements", response)
          yield* poll(index + 1)
          expect(names()).toEqual(["codeacc-aifite"])
          expect(yield* metadataOf()).toMatchObject({ cmKey: "gk_1", mcp: { rev: 7 } })
        }
        expect(recorded.reloads).toBe(reloads)
        const first = polls()[0]
        expect(first?.method).toBe("GET")
        expect(first?.url).toBe(`${local}/api/agent/entitlements`)
        expect(first?.headers.authorization).toBe("Bearer cat-1")
        expect(first?.headers["if-none-match"]).toBe('"7"')
      }),
    ),
  )

  mcpIt.effect("polls entitlements: 200 stores and reloads the new list, 403 clears it and the CM key", () =>
    withEnv({ AIFITE_MCP_TOKEN: undefined }, () =>
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        yield* credentials.create({ integrationID, value: withMcp({ rev: 7, servers: [aifite] }, { cmKey: "gk_1" }) })
        const test = yield* fixture()
        const polls = () => test.requests.filter((request) => request.path === "/api/agent/entitlements")
        const poll = Effect.fn(function* (count: number) {
          yield* drain
          yield* TestClock.adjust("5 minutes")
          yield* advance(() => polls().length >= count)
          yield* drain
        })

        test.reply("/api/agent/entitlements", Response.json({ rev: 8, servers: [aifite, docs] }))
        yield* poll(1)
        yield* advance(() => names().length === 2)
        expect(names()).toEqual(["codeacc-aifite", "codeacc-docs"])
        // No cm_personal_key entry remains, so the old key goes.
        expect(yield* metadataOf()).toMatchObject({ mcp: { rev: 8, servers: [aifite, docs] } })
        expect((yield* metadataOf())?.cmKey).toBeUndefined()
        yield* expectModels

        test.reply("/api/agent/entitlements", Response.json({ error: "access_denied" }, { status: 403 }))
        yield* poll(2)
        expect(polls()[1]?.headers["if-none-match"]).toBe('"8"')
        yield* advance(() => names().length === 0)
        const metadata = yield* metadataOf()
        expect(metadata?.mcp).toBeUndefined()
        expect(metadata?.cmKey).toBeUndefined()
        expect(metadata?.email).toBe("member@example.test")
        yield* expectModels
      }),
    ),
  )
})
