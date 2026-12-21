import { define } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import { Effect } from "effect"
import { Integration } from "../../integration.js"
import { Provider } from "../../provider.js"
import type { PluginInternal } from "../internal.js"

// ThankGodForOpenCode: TokenProxy is built in and its Amazon Ergo model is the default, so a user only sets the key.
export const providerID = Provider.ID.make("tokenproxy")
export const integrationID = Integration.ID.make("tokenproxy")
export const envName = "TOKENPROXY_API_KEY"
export const defaultModelID = "tokenproxy/ergo"
export const baseURL = "https://api.aidcec-ai-agent.com/v1"
// TokenProxy speaks OpenAI chat completions; the Responses API package would call /v1/responses, which it doesn't serve.
const modelPackage = "@opencode/ai/providers/openai-compatible"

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

export const TokenProxyPlugin = define({
  id: "opencode.provider.tokenproxy",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.integration.transform((editor) => {
      editor.update(integrationID, (integration) => {
        integration.name = "TokenProxy"
      })
      editor.method.update({ integrationID, method: { type: "key", label: "TokenProxy API key" } })
      editor.method.update({ integrationID, method: { type: "env", names: [envName] } })
    })
    yield* ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: "TokenProxy",
          integrationID,
          package: modelPackage,
          settings: { baseURL, provider: providerID },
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
