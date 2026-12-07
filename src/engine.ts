/**
 * The embedded agent engine: opencode 2.4.3 as a library (`@opencode/sdk`, MIT), on this repo's one copy of
 * effect 4.1.7. Nothing outside this file and `protocol/fromOpencode.ts` names opencode, so the engine can be
 * replaced (oh-my-pi, our own loop on effect/ai) without touching the CodeRpcs contract.
 *
 * The config is the "hardened" one of the phase-0 spike (track "egress"): with it and `egress.ts` a session with
 * shell, webfetch, Code Mode and a PTY made 0 outbound connections besides inference.
 */
import type { AbsolutePath } from "@opencode/schema/schema"
import { OpenCode } from "@opencode/sdk/effect"
import { Context, Effect, Layer, Schema } from "effect"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { CALL_TAG_HEADER, type Egress } from "./egress.ts"

export const ENGINE = { name: "opencode", version: "2.4.3" } as const
export const PROVIDER_ID = "impact"

export interface EngineOptions {
  readonly appVersion: string
  readonly inferenceBaseUrl: string
  /** Model id as Impact's /v1 knows it. */
  readonly model: string
  readonly callTag: string
  /** impactd's own state directory (never opencode's `~/.local/share/opencode`). */
  readonly dataDir: string
  readonly egress: Egress
}

/** opencode brands locations; a resolved path is one. */
export const absolutePath = (directory: string) => path.resolve(directory) as AbsolutePath

export class EngineStartFailed extends Schema.TaggedError<EngineStartFailed>()("EngineStartFailed", {
  message: Schema.String,
}) {}

/** opencode's built-in plugins that discover models on a local server (`createLocalProviderPlugin` in its core). */
export const LOCAL_MODEL_DISCOVERY = ["opencode.provider.lmstudio", "opencode.provider.ollama", "opencode.provider.vllm"] as const

/** opencode's native v2 config: one provider (Impact), nothing that installs, fetches or reads project config. */
export const hardenedConfig = (options: Pick<EngineOptions, "inferenceBaseUrl" | "model" | "callTag">) => ({
  model: `${PROVIDER_ID}/${options.model}`,
  share: "disabled",
  update: "disable",
  automations: false,
  lsp: false,
  formatter: false,
  websearch: false,
  // "-<id>" removes a built-in plugin. These three poll a local model server (LM Studio on 127.0.0.1:1234, Ollama on
  // :11434, vLLM's :8000/health) from boot on; the egress guard would refuse them, but they should not be tried.
  plugins: LOCAL_MODEL_DISCOVERY.map((id) => `-${id}`),
  // The last matching policy wins: deny everything, then allow Impact.
  policies: [
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: PROVIDER_ID, effect: "allow" },
    { action: "plugin.use", resource: "*", effect: "deny" },
    { action: "websearch.use", resource: "*", effect: "deny" },
  ],
  providers: {
    [PROVIDER_ID]: {
      name: "Impact",
      package: "@opencode/ai/providers/openai-compatible",
      settings: {
        baseURL: options.inferenceBaseUrl,
        // Placeholder: `egress.ts` replaces Authorization on tagged requests; the key never enters the config.
        apiKey: "impactd-injects-the-key",
        headers: { [CALL_TAG_HEADER]: options.callTag },
      },
      models: {
        [options.model]: {
          name: options.model,
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          limit: { context: 200000, output: 32000 },
        },
      },
    },
  },
})

export class Engine extends Context.Service<Engine, OpenCode.Interface>()("impactd/Engine") {
  static readonly layer = (options: EngineOptions) =>
    Layer.effect(
      Engine,
      Effect.gen(function* () {
        mkdirSync(options.dataDir, { recursive: true })
        const engine = yield* OpenCode.create({
          app: { name: "impactd", version: options.appVersion },
          database: { path: path.join(options.dataDir, "engine.db") },
          // The durable per-session log (seq) is what CodeRpcs.SessionEvents replays after a reconnect.
          events: { persist: true },
          models: { fetch: false },
          fetch: options.egress.injected,
          config: {
            content: JSON.stringify(hardenedConfig(options)),
            project: false,
            claude: false,
            directory: path.join(options.dataDir, "config"),
          },
          instructions: { claude: false },
          // Warnings and errors only, to stderr; opencode's own log never sees the key (spike, [V]).
          log: { level: "warn", emit: (entry) => console.error(JSON.stringify({ level: entry.level, message: entry.message })) },
        }).pipe(Effect.mapError((cause) => new EngineStartFailed({ message: String(cause) })))
        return Engine.of(engine)
      }),
    )
}
