import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProviderPlugins } from "@opencode/core/plugin/provider"
import {
  baseURL,
  defaultModelID,
  envName,
  providerID,
  TokenProxyPlugin,
} from "@opencode/core/plugin/provider/tokenproxy"
import { Provider } from "@opencode/core/provider"
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { withEnv } from "../fixture/env"
import { testEffect } from "../lib/effect"
import { chatHeaders, pick } from "./chat-request"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const key = "test-tokenproxy-key"

const install = Effect.gen(function* () {
  const plugin = yield* Plugin.Service
  yield* TokenProxyPlugin.effect(yield* PluginHost.make(plugin, "test"))
})

describe("TokenProxyPlugin", () => {
  it.effect("is the first built-in provider plugin", () =>
    Effect.sync(() => {
      expect(ProviderPlugins[0]).toBe(TokenProxyPlugin)
      expect(envName).toBe("TOKENPROXY_API_KEY")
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
})
