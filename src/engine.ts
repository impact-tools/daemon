/**
 * The embedded agent engine: opencode 2.4.3 as a library (`@opencode/sdk`, MIT), on this repo's one copy of
 * effect 4.1.7. Nothing outside this file and `protocol/fromOpencode.ts` names opencode: the rest of the daemon (the
 * `CodeRpcs` server in `server/`) sees {@link Engine} (`CodeEngineShape`), which speaks the contract's terms, so the engine can be
 * replaced (oh-my-pi, our own loop on effect/ai) without touching the contract.
 *
 * The config is the "hardened" one of the phase-0 spike (track "egress"): with it and `egress.ts` a session with
 * shell, webfetch, Code Mode and a PTY made 0 outbound connections besides inference. On top of it:
 *
 * - Permissions (`impactRules`): Ask by default (reads, searches, questions and the todo list run by themselves;
 *   shell, edits, subagents and anything outside the session's directory ask), web fetch and search, skills and image
 *   or video generation unavailable to the model, and the daemon's own state directory (`~/.impactd`, its machine
 *   token and key pair) denied to every file action and to any shell command naming it. `auto-edit` and `auto` allow
 *   edits (`auto`'s other asks go to `server/AutoReview.ts`), `bypass` allows everything else too. The rules are the session's
 *   own (`permissions` of the session, which opencode evaluates last and children inherit), so no agent's built-in
 *   rules can widen them; the config carries the same rules for any session made without them.
 * - Restart: opencode resumes a turn a previous process left running ("continue from where you left off"), which
 *   calls the model with nobody present. `stopInterruptedTurns` replaces that sweep: an interrupted turn ends
 *   `interrupted` with reason `shutdown` and the engine makes no model call until the user writes again.
 */
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionStore } from "@opencode/core/session/store"
import type { AbsolutePath } from "@opencode/schema/schema"
import type { Plugin } from "@opencode/plugin/effect"
import { OpenCode } from "@opencode/sdk/effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, DateTime, Effect, Layer, Predicate, References, Schema, Stream } from "effect"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { CALL_TAG_HEADER, type Egress } from "./egress.ts"
import type { CatalogModel, ModelCatalog } from "./models.ts"
import type { CodeEnvelope, FormAnswer, FormAsk, PermissionAsk, Status, Tokens } from "./protocol/contract/CodeEvent.ts"
import {
  AskGone,
  type CodeAgent,
  EngineFailed,
  PERMISSION_MODES,
  type PermissionMode,
  SessionNotFound,
  type VcsFile,
} from "./protocol/contract/CodeRpcs.ts"
import { Mapper, type OcEvent, permissionAsk, sessionsOf } from "./protocol/fromOpencode.ts"

export const ENGINE = { name: "opencode", version: "2.4.3" } as const
export const PROVIDER_ID = "impact"

export interface EngineOptions {
  readonly appVersion: string
  readonly inferenceBaseUrl: string
  /** Model id as Impact's /v1 knows it. */
  readonly model: string
  readonly callTag: string
  /** impactd's own state directory (never opencode's `~/.local/share/opencode`). The agent may never touch it. */
  readonly dataDir: string
  readonly egress: Egress
  /**
   * Impact's models with tools (`models.ts`): the provider offers every one of them, so a client may name any. Without
   * it (`smoke`, tests) only `model` is configured.
   */
  readonly catalog?: ModelCatalog | undefined
  /** Where the engine's own log lines go (one JSON line each): the daemon's log file under `run`, else stderr. */
  readonly writeLog?: ((line: string) => void) | undefined
}

const writeStderr = (line: string) => console.error(line)

/** opencode's global config folder for the embedded engine (`Global.config`): inside the state directory. */
const configDirectory = (dataDir: string) => path.join(dataDir, "config")

/**
 * The machine's added instructions: opencode's global `AGENTS.md`, in the engine's config folder. opencode reads it
 * into every session's instructions and watches its path (the folder, so the file may come and go), so a change
 * reaches a session at its next turn as an instructions update, the earlier text staying in the cached prefix. It
 * sits in the state directory, which the agent's rules deny to every file action.
 */
export const instructionsFile = (dataDir: string) => path.join(configDirectory(dataDir), "AGENTS.md")

/** Writes (or, for empty text, removes) {@link instructionsFile}; untouched when it already says the same. */
export const writeInstructions = (dataDir: string, text: string | undefined) => {
  const file = instructionsFile(dataDir)
  const wanted = text === undefined || text.trim() === "" ? null : `${text.trim()}\n`
  const current = existsSync(file) ? readFileSync(file, "utf8") : null
  if (wanted === current) return
  if (wanted === null) return rmSync(file, { force: true })
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, wanted, { mode: 0o600 })
  renameSync(temporary, file)
}

/** opencode brands locations; a resolved path is one. */
export const absolutePath = (directory: string) => path.resolve(directory) as AbsolutePath

export class EngineStartFailed extends Schema.TaggedError<EngineStartFailed>()("EngineStartFailed", {
  message: Schema.String,
}) {}

/** opencode's built-in plugins that discover models on a local server (`createLocalProviderPlugin` in its core). */
export const LOCAL_MODEL_DISCOVERY = [
  "opencode.provider.lmstudio",
  "opencode.provider.ollama",
  "opencode.provider.vllm",
] as const

// --- permissions

/** One opencode permission rule: the last rule matching an action and resource decides. */
export interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "ask" | "deny"
}

/** Tools the model never gets (opencode drops a tool whose action every rule denies): no web, no skills, no media. */
export const UNAVAILABLE_TOOLS = ["webfetch", "websearch", "skill", "generate_image", "generate_video"] as const

/** opencode's rules match with `\` read as `/`. */
const slashes = (value: string) => value.replaceAll("\\", "/")

/**
 * The rules that keep the agent out of `protectedDir` (the daemon's state directory), from the point of view of a
 * session working in `directory`: opencode names a file inside the session's directory by its relative path and any
 * other by its absolute one, so both forms are denied. A shell command that names the directory is denied too; that
 * is a best effort (a command can build the path), the file rules are the boundary.
 */
export const protectRules = (protectedDir: string, directory?: string): Array<Rule> => {
  const absolute = slashes(path.resolve(protectedDir))
  const names = [absolute]
  if (directory !== undefined) {
    const relative = slashes(path.relative(path.resolve(directory), path.resolve(protectedDir)))
    if (relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)) names.push(relative)
    // The session works inside the protected directory itself: every relative path is in it.
    if (relative === "") names.push("*")
  }
  const fileRules = names.flatMap((name) =>
    (["external_directory", "read", "edit"] as const).flatMap((action) => [
      { action, resource: name, effect: "deny" as const },
      { action, resource: name === "*" ? "*" : `${name}/*`, effect: "deny" as const },
    ]),
  )
  // The folder's own name too when it is a distinctive dot folder (`.impactd`): `cat ~/.impactd/machine.json`.
  const base = path.basename(absolute)
  return [
    ...fileRules,
    { action: "shell", resource: `*${absolute}*`, effect: "deny" },
    ...(base.startsWith(".") && base.length > 2
      ? [{ action: "shell", resource: `*${base}*`, effect: "deny" as const }]
      : []),
  ]
}

/**
 * The permission rules of a session in `mode`, working in `directory` (when known), with `protectedDir` out of reach.
 * Last match wins, so the order is: ask for everything, then what runs by itself (everything in `bypass`), then what is
 * unavailable, then the mode's widening (edits in `auto-edit` and `auto`), and the protected directory last of all, so
 * no mode can reopen it.
 */
export const impactRules = (
  mode: PermissionMode,
  protectedDir: string,
  directory?: string,
  extra: ReadonlyArray<Rule> = [],
): Array<Rule> => [
  { action: "*", resource: "*", effect: "ask" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "question", resource: "*", effect: "allow" },
  { action: "todowrite", resource: "*", effect: "allow" },
  ...(mode === "bypass" ? [{ action: "*", resource: "*", effect: "allow" as const }] : []),
  ...UNAVAILABLE_TOOLS.map((action) => ({ action, resource: "*", effect: "deny" as const })),
  ...(mode === "auto-edit" || mode === "auto" ? [{ action: "edit", resource: "*", effect: "allow" as const }] : []),
  ...extra,
  ...protectRules(protectedDir, directory),
]

/** opencode's native v2 config: one provider (Impact), nothing that installs, fetches or reads project config. */
export const hardenedConfig = (
  options: Pick<EngineOptions, "inferenceBaseUrl" | "model" | "callTag"> & {
    readonly dataDir?: string
    /** The catalogue's entry for `model`, when it has one: its name and limits instead of the defaults. */
    readonly listed?: CatalogModel | undefined
  },
) => ({
  model: `${PROVIDER_ID}/${options.model}`,
  share: "disabled",
  update: "disable",
  automations: false,
  lsp: false,
  formatter: false,
  websearch: false,
  // The agent's plan (`todowrite`, opencode's opt-in flag): shown as the track bar's task list.
  experimental: { todo: true },
  // "-<id>" removes a built-in plugin. These three poll a local model server (LM Studio on 127.0.0.1:1234, Ollama on
  // :11434, vLLM's :8000/health) from boot on; the egress guard would refuse them, but they should not be tried.
  plugins: LOCAL_MODEL_DISCOVERY.map((id) => `-${id}`),
  // The last matching policy wins: deny everything, then allow Impact.
  policies: [
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: PROVIDER_ID, effect: "allow" },
    { action: "plugin.use", resource: "*", effect: "deny" },
    { action: "websearch.use", resource: "*", effect: "deny" },
    { action: "mcp.use", resource: "*", effect: "deny" },
    { action: "skill.use", resource: "*", effect: "deny" },
  ],
  ...(options.dataDir === undefined ? {} : { permissions: impactRules("ask", options.dataDir) }),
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
      // The model the engine starts with. The catalogue's other models come from `catalogPlugin`.
      models: {
        [options.model]: {
          name: options.listed?.name ?? options.model,
          capabilities: {
            tools: true,
            input: options.listed?.vision === true ? ["text", "image"] : ["text"],
            output: ["text"],
          },
          limit: {
            context: options.listed?.contextTokens ?? 200000,
            output: options.listed?.outputTokens ?? 32000,
          },
        },
      },
    },
  },
})

// --- the model catalogue

/**
 * An embedder plugin (opencode's SDK plugins, which `plugin.use` policies do not govern) that adds every model of
 * Impact's catalogue to the Impact provider, and reloads the instance's models whenever the catalogue changes. Models
 * a newer list dropped disappear on that reload: opencode rebuilds the models from the transforms each time.
 */
export const catalogPlugin = (catalog: ModelCatalog): Plugin.Plugin => ({
  id: "impactd.models",
  effect: (ctx) =>
    Effect.gen(function* () {
      yield* ctx.model.transform((models) => {
        for (const model of catalog.current()) {
          models.update(PROVIDER_ID, model.id, (info) => {
            info.name = model.name
            info.capabilities = {
              ...info.capabilities,
              tools: true,
              input: model.vision ? ["text", "image"] : ["text"],
              output: ["text"],
            }
            info.limit = { ...info.limit, context: model.contextTokens, output: model.outputTokens }
          })
        }
      })
      // Run from the catalogue's fiber, with the daemon's logger: opencode's info lines about the reload stay out.
      yield* catalog.subscribe(ctx.model.reload().pipe(Effect.provideService(References.MinimumLogLevel, "Warn")))
    }),
})

// --- restart: interrupted turns end, they are never resumed by themselves

/** The last turn event of a durable log, if any. */
const TURN_EVENTS = new Set([
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
])

/**
 * Replaces opencode's `SessionRestart` sweep (`core/src/session/execution/restart.ts`), which resumes every turn a
 * previous process left running by calling the model again. Here a turn found running at boot ends: a graceful stop
 * already wrote `interrupted`/`shutdown` to its log, a crash wrote nothing and gets it now, and either way the
 * execution claim is released so the session takes the user's next message as a fresh turn. Background jobs of the
 * old process (a backgrounded shell, a subagent) are left as they are: nothing reports them to the model.
 */
export const stopInterruptedTurns = Layer.effect(
  SessionRestart.Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const execution = yield* SessionExecution.Service
    const bus = yield* Bus.Service
    const endTurn = Effect.fnUntraced(function* (sessionID: Parameters<typeof store.release>[0]) {
      let last: string | undefined
      yield* bus.log({ aggregateID: sessionID }).pipe(
        Stream.runForEach((item) =>
          Effect.sync(() => {
            if (TURN_EVENTS.has(item.type)) last = item.type
          }),
        ),
      )
      if (last === "session.execution.started") {
        yield* bus.publish(
          SessionEvent.Execution.Interrupted,
          { sessionID, reason: "shutdown" },
          { commit: () => store.release(sessionID) },
        )
      } else {
        yield* store.release(sessionID)
      }
    })
    return SessionRestart.Service.of({
      resumeSuspendedSessions: Effect.gen(function* () {
        yield* store.releaseOrphanedChildClaims()
        const active = yield* execution.active
        for (const sessionID of yield* store.listSuspended()) {
          if (active.has(sessionID)) continue
          yield* endTurn(sessionID).pipe(
            Effect.catchCause((cause) => Effect.logWarning("engine: could not end an interrupted turn", cause)),
          )
        }
      }),
    })
  }),
)

const restartNode = makeGlobalNode({
  service: SessionRestart.Service,
  layer: stopInterruptedTurns,
  deps: [SessionStore.node, SessionExecution.node, Bus.node],
})

// --- the engine as the daemon sees it

/** An engine event, opaque outside this file and the mapper. */
export type EngineEvent = OcEvent

/** What the server reads of a session. */
export interface EngineSession {
  readonly id: string
  readonly title: string
  readonly directory: string
  readonly parentId?: string | undefined
  readonly agent?: string | undefined
  /** the Impact model id */
  readonly model?: string | undefined
  readonly archived: boolean
  readonly updatedAt: number
  readonly cost: number
  readonly tokens: Tokens
  readonly permissionMode: PermissionMode
}

/** One session's event mapper: assigns `(seq, live)` and keeps what is open for `Synced`. */
export interface SessionMapper {
  readonly head: number
  push(event: EngineEvent, now: number): CodeEnvelope | undefined
  /** `push`, then the live events derived from the event (the plan, the context window). */
  pushAll(event: EngineEvent, now: number): ReadonlyArray<CodeEnvelope>
  synced(): CodeEnvelope
  readonly permissions: () => ReadonlyArray<PermissionAsk>
  readonly forms: () => ReadonlyArray<FormAsk>
  /** The session's status as `Synced` would report it. */
  readonly status: () => Status
  /** Replaces the open permission asks (after a resubscription, from the engine's own list). */
  readonly resetPermissions: (asks: ReadonlyArray<PermissionAsk>) => void
  /** Forgets every open ask (the session was deleted or archived): the live envelopes that resolve them. */
  readonly dropAsks: (now: number) => ReadonlyArray<CodeEnvelope>
}

export interface CodeEngineShape {
  readonly name: string
  readonly version: string
  /** Every engine event, live. Fails when the engine's bus drops this subscriber (overflow): subscribe again. */
  readonly events: Stream.Stream<EngineEvent, EngineFailed>
  /** A session's durable events with seq > `after`, up to its head at the time of the call. */
  readonly log: (sessionId: string, after: number | null) => Stream.Stream<EngineEvent, EngineFailed>
  /** A session's durable head (`null` before its first event). */
  readonly head: (sessionId: string) => Effect.Effect<number | null, EngineFailed>
  /** The sessions an event concerns (its own, and its parent's for a child's creation). */
  readonly sessionsOf: (event: EngineEvent) => ReadonlyArray<string>
  readonly mapper: (sessionId: string) => SessionMapper
  readonly createSession: (input: {
    readonly directory: string
    readonly title?: string | undefined
    readonly agent?: CodeAgent | undefined
    readonly model?: string | undefined
    readonly variant?: string | undefined
    readonly mode: PermissionMode
    /** Rules between the mode's and the protected directory's (`smoke` lets its shell command run unasked). */
    readonly extraRules?: ReadonlyArray<Rule> | undefined
  }) => Effect.Effect<EngineSession, EngineFailed>
  readonly getSession: (sessionId: string) => Effect.Effect<EngineSession, SessionNotFound>
  readonly listSessions: (input: {
    readonly directory?: string | undefined
    readonly archived?: boolean | undefined
    readonly cursor?: string | undefined
    readonly limit: number
  }) => Effect.Effect<{ readonly items: ReadonlyArray<EngineSession>; readonly next: string | null }, EngineFailed>
  readonly deleteSession: (sessionId: string) => Effect.Effect<void, SessionNotFound>
  /** A copy of the session through `messageId` (included; all of it when absent), moved to `directory` when given. */
  readonly forkSession: (input: {
    readonly sessionId: string
    readonly messageId?: string | undefined
    readonly directory?: string | undefined
  }) => Effect.Effect<EngineSession, SessionNotFound | EngineFailed>
  /** Rewinds to just before `messageId`, conversation and files together (staged until the next prompt). */
  readonly revert: (sessionId: string, messageId: string) => Effect.Effect<void, SessionNotFound | EngineFailed>
  readonly unrevert: (sessionId: string) => Effect.Effect<void, SessionNotFound | EngineFailed>
  readonly commands: (
    directory: string,
  ) => Effect.Effect<ReadonlyArray<{ readonly name: string; readonly description?: string | undefined }>, EngineFailed>
  readonly command: (input: {
    readonly sessionId: string
    readonly name: string
    readonly args: string
  }) => Effect.Effect<void, SessionNotFound | EngineFailed>
  readonly cancelJob: (sessionId: string, jobId: string) => Effect.Effect<void, SessionNotFound | EngineFailed>
  readonly renameSession: (sessionId: string, title: string) => Effect.Effect<void, SessionNotFound>
  readonly archiveSession: (sessionId: string, archived: boolean) => Effect.Effect<void, SessionNotFound>
  readonly setMode: (sessionId: string, mode: PermissionMode) => Effect.Effect<void, SessionNotFound>
  readonly prompt: (input: {
    readonly sessionId: string
    readonly messageId: string
    readonly text: string
    readonly files: ReadonlyArray<string>
    readonly delivery?: "steer" | "queue" | undefined
    readonly model?: string | undefined
    readonly variant?: string | undefined
    readonly agent?: CodeAgent | undefined
  }) => Effect.Effect<{ readonly messageId: string }, SessionNotFound | EngineFailed>
  readonly interrupt: (sessionId: string, resume: boolean) => Effect.Effect<boolean, SessionNotFound>
  readonly cancelMessage: (sessionId: string, messageId: string) => Effect.Effect<void, SessionNotFound>
  readonly replyPermission: (input: {
    readonly sessionId: string
    readonly requestId: string
    readonly decision: "once" | "reject"
    readonly message?: string | undefined
  }) => Effect.Effect<void, AskGone>
  /** The engine's open permission asks of the sessions in `directory`. */
  readonly pendingPermissions: (
    directory: string,
  ) => Effect.Effect<ReadonlyArray<{ readonly sessionId: string; readonly ask: PermissionAsk }>, EngineFailed>
  readonly replyForm: (sessionId: string, formId: string, answer: FormAnswer) => Effect.Effect<void, AskGone>
  readonly dismissForm: (sessionId: string, formId: string, message?: string) => Effect.Effect<void, AskGone>
  readonly vcsStatus: (
    directory: string,
  ) => Effect.Effect<{ readonly branch: string | null; readonly files: ReadonlyArray<VcsFile> }, EngineFailed>
  readonly vcsDiff: (directory: string, file?: string) => Effect.Effect<string, EngineFailed>
  /** Waits until the session's work is done (`smoke`). */
  readonly waitIdle: (sessionId: string) => Effect.Effect<void, EngineFailed>
  /** The session's model context as JSON (`smoke` checks that no key reached it). */
  readonly transcript: (sessionId: string) => Effect.Effect<string, EngineFailed>
  /**
   * What `server/AutoReview.ts` shows its model about a permission ask: the tool call that asked (`callId`) and the
   * session's latest request and answer, each cut short. Parts the engine can't tell are absent. Never logged.
   */
  readonly askContext: (sessionId: string, callId: string | undefined) => Effect.Effect<AskContext>
  /**
   * Text added to every session's instructions from its next turn on (`MachineConfig.appendSystemPrompt`); empty or
   * absent removes it.
   */
  readonly setInstructions: (text: string | undefined) => Effect.Effect<void>
}

/** What the engine tells about a permission ask beside the ask itself (`askContext`). */
export interface AskContext {
  readonly tool?: { readonly name: string; readonly input: string } | undefined
  /** the person's latest message */
  readonly request?: string | undefined
  /** the agent's latest text before the ask */
  readonly answer?: string | undefined
}

/** How many characters of each part of an {@link AskContext} are kept. */
const ASK_CONTEXT_CHARS = { tool: 4000, request: 2000, answer: 1500 } as const

const cut = (text: string, chars: number) => (text.length <= chars ? text : `${text.slice(0, chars)}… (cut)`)

/** An {@link AskContext} from the engine's model context of a session (`sessions.context`). */
export const askContextOf = (context: unknown, callId: string | undefined): AskContext => {
  const messages: ReadonlyArray<any> = Array.isArray(context)
    ? context
    : Predicate.hasProperty(context, "data") && Array.isArray(context.data)
      ? context.data
      : []
  let tool: AskContext["tool"]
  let request: string | undefined
  let answer: string | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.type === "user" && request === undefined && typeof message.text === "string") {
      request = cut(message.text, ASK_CONTEXT_CHARS.request)
    }
    if (message?.type !== "assistant" || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (tool === undefined && callId !== undefined && part?.type === "tool" && part.id === callId) {
        const input = part.state?.input
        tool = {
          name: String(part.name),
          input: cut(typeof input === "string" ? input : JSON.stringify(input ?? {}), ASK_CONTEXT_CHARS.tool),
        }
      }
    }
    if (answer === undefined && request === undefined) {
      const text = message.content
        .filter((part: any) => part?.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("\n")
        .trim()
      if (text !== "") answer = cut(text, ASK_CONTEXT_CHARS.answer)
    }
    if (request !== undefined && (callId === undefined || tool !== undefined)) break
  }
  return {
    ...(tool === undefined ? {} : { tool }),
    ...(request === undefined ? {} : { request }),
    ...(answer === undefined ? {} : { answer }),
  }
}

/** Where the daemon keeps a session's permission mode: the session's own metadata. */
export const MODE_METADATA_KEY = "impactd.permissionMode"

/** The mode a session's metadata names; `ask` when it names none this daemon knows. */
export const modeOf = (metadata: unknown): PermissionMode => {
  const mode = Predicate.isObject(metadata) ? metadata[MODE_METADATA_KEY] : undefined
  return PERMISSION_MODES.find((known) => known === mode) ?? "ask"
}

const millis = (value: unknown): number =>
  DateTime.isDateTime(value)
    ? DateTime.toEpochMillis(value)
    : Predicate.isNumber(value)
      ? value
      : Predicate.isString(value)
        ? Date.parse(value)
        : 0

const engineFailed = (cause: unknown) =>
  new EngineFailed({
    message: (Predicate.hasProperty(cause, "message") ? String(cause.message) : String(cause)).slice(0, 300),
  })

const toSession = (info: any): EngineSession => {
  return {
    id: String(info.id),
    title: String(info.title ?? ""),
    directory: String(info.location?.directory ?? ""),
    parentId: info.parentID === undefined ? undefined : String(info.parentID),
    agent: info.agent === undefined ? undefined : String(info.agent),
    model: info.model?.id === undefined ? undefined : String(info.model.id),
    archived: info.time?.archived !== undefined,
    updatedAt: millis(info.time?.updated),
    cost: Number(info.cost ?? 0),
    tokens: {
      input: info.tokens?.input ?? 0,
      output: info.tokens?.output ?? 0,
      reasoning: info.tokens?.reasoning ?? 0,
      cacheRead: info.tokens?.cache?.read ?? 0,
      cacheWrite: info.tokens?.cache?.write ?? 0,
    },
    permissionMode: modeOf(info?.metadata),
  }
}

/** A file path the browser sends, as a URI opencode attaches to a prompt. */
const fileUri = (file: string) => new URL(`file://${slashes(path.resolve(file))}`).href

/** The engine-neutral face of opencode, over an embedded instance. */
export const makeCodeEngine = (
  oc: OpenCode.Interface,
  options: Pick<EngineOptions, "dataDir" | "catalog">,
): CodeEngineShape => {
  const client = oc as any
  /** A model a client names: when the catalogue does not have it, it is read again first (rate-limited). */
  const ensureModel = (model: string | undefined) =>
    model === undefined || options.catalog === undefined ? Effect.void : options.catalog.ensure(model)
  const sessionId = (id: string) => id as any
  const getInfo = (id: string) =>
    (oc.sessions.get({ sessionID: sessionId(id) }) as Effect.Effect<any, unknown>).pipe(
      Effect.mapError(() => new SessionNotFound({ sessionId: id as any })),
      Effect.flatMap((info) =>
        info === undefined || info === null
          ? Effect.fail(new SessionNotFound({ sessionId: id as any }))
          : Effect.succeed(info),
      ),
    )
  const update = (id: string, input: Record<string, unknown>) =>
    (client.sessions.update({ sessionID: id, ...input }) as Effect.Effect<void, unknown>).pipe(
      Effect.mapError(() => new SessionNotFound({ sessionId: id as any })),
    )
  const notFound = (id: string) => () => new SessionNotFound({ sessionId: id as any })

  return {
    name: ENGINE.name,
    version: ENGINE.version,
    events: (client.events.subscribe() as Stream.Stream<EngineEvent, unknown>).pipe(Stream.mapError(engineFailed)),
    log: (id, after) =>
      (
        client.experimental.session.log({
          sessionID: id,
          ...(after === null ? {} : { after }),
          follow: false,
        }) as Stream.Stream<EngineEvent, unknown>
      ).pipe(
        Stream.filter((item) => item.type !== "log.synced"),
        Stream.mapError(engineFailed),
      ),
    head: (id) =>
      (
        client.experimental.session.log({
          sessionID: id,
          after: Number.MAX_SAFE_INTEGER,
          follow: false,
        }) as Stream.Stream<{ readonly type: string; readonly seq?: number }, unknown>
      ).pipe(
        Stream.runFold(
          () => null as number | null,
          (head, item) => (item.type === "log.synced" && item.seq !== undefined ? item.seq : head),
        ),
        Effect.mapError(engineFailed),
      ),
    sessionsOf,
    mapper: (id) => {
      const mapper = new Mapper(
        id,
        (model) => options.catalog?.current().find((listed) => listed.id === model)?.contextTokens,
      )
      return {
        get head() {
          return mapper.head
        },
        push: (event, now) => mapper.push(event, now),
        pushAll: (event, now) => mapper.pushAll(event, now),
        synced: () => mapper.synced(),
        permissions: () => [...mapper.open.permissions.values()],
        forms: () => [...mapper.open.forms.values()],
        status: () => {
          const asks = mapper.open.permissions.size + mapper.open.forms.size
          return asks > 0 ? { _tag: "WaitingForYou", asks } : (mapper.open.status as Status)
        },
        resetPermissions: (asks) => {
          mapper.open.permissions.clear()
          for (const ask of asks) mapper.open.permissions.set(ask.requestId, ask)
        },
        dropAsks: (now) => mapper.dropAsks(now),
      }
    },
    createSession: (input) =>
      Effect.gen(function* () {
        yield* ensureModel(input.model)
        const directory = absolutePath(input.directory)
        const info = yield* (
          oc.sessions.create({
            location: { directory },
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.agent === undefined ? {} : { agent: input.agent as any }),
            ...(input.model === undefined
              ? {}
              : {
                  model: {
                    id: input.model,
                    providerID: PROVIDER_ID,
                    ...(input.variant === undefined ? {} : { variant: input.variant }),
                  } as any,
                }),
            metadata: { [MODE_METADATA_KEY]: input.mode },
            permissions: impactRules(input.mode, options.dataDir, directory, input.extraRules),
          } as any) as Effect.Effect<any, unknown>
        ).pipe(Effect.mapError(engineFailed))
        return toSession(info)
      }),
    getSession: (id) => getInfo(id).pipe(Effect.map(toSession)),
    listSessions: (input) =>
      (
        client.sessions.list({
          limit: input.limit,
          order: "desc",
          ...(input.directory === undefined ? {} : { directory: absolutePath(input.directory) }),
          ...(input.archived === undefined ? {} : { archived: input.archived }),
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        }) as Effect.Effect<any, unknown>
      ).pipe(
        Effect.map((page) => ({
          items: (page.data ?? []).map(toSession),
          next: page.cursor?.next ?? null,
        })),
        Effect.mapError(engineFailed),
      ),
    deleteSession: (id) =>
      getInfo(id).pipe(
        Effect.andThen(client.sessions.remove({ sessionID: id }) as Effect.Effect<void, unknown>),
        Effect.mapError(notFound(id)),
      ),
    forkSession: (input) =>
      Effect.gen(function* () {
        const info = yield* getInfo(input.sessionId)
        // opencode forks the messages BEFORE a message: "through messageId" is "before the one after it".
        let before: string | undefined
        if (input.messageId !== undefined) {
          const messages = yield* (
            client.sessions.context({ sessionID: input.sessionId }) as Effect.Effect<any, unknown>
          ).pipe(Effect.mapError(engineFailed))
          const ids: Array<string> = (Array.isArray(messages) ? messages : (messages?.data ?? [])).map((m: any) =>
            String(m.id),
          )
          const at = ids.indexOf(input.messageId)
          before = at >= 0 ? ids[at + 1] : undefined
        }
        const forked = yield* (
          client.sessions.fork({
            sessionID: input.sessionId,
            ...(before === undefined ? {} : { before }),
          }) as Effect.Effect<any, unknown>
        ).pipe(Effect.mapError(engineFailed))
        const directory = input.directory ?? info.location?.directory
        if (input.directory !== undefined && input.directory !== info.location?.directory) {
          yield* (
            oc.sessions.move({
              sessionID: forked.id,
              directory: absolutePath(input.directory),
            } as any) as Effect.Effect<void, unknown>
          ).pipe(Effect.mapError(engineFailed))
        }
        // The copy keeps the source's mode, with the rules of the folder it works in.
        const mode = modeOf(info.metadata)
        yield* update(String(forked.id), {
          metadata: { ...forked.metadata, [MODE_METADATA_KEY]: mode },
          permissions: impactRules(mode, options.dataDir, directory),
        })
        return toSession(yield* getInfo(String(forked.id)))
      }),
    revert: (id, messageId) =>
      getInfo(id).pipe(
        Effect.andThen(
          (
            client.sessions.revert.stage({ sessionID: id, messageID: messageId, files: true }) as Effect.Effect<
              any,
              unknown
            >
          ).pipe(Effect.mapError(engineFailed)),
        ),
        Effect.asVoid,
      ),
    unrevert: (id) =>
      getInfo(id).pipe(
        Effect.andThen(
          (client.sessions.revert.clear({ sessionID: id }) as Effect.Effect<void, unknown>).pipe(
            Effect.mapError(engineFailed),
          ),
        ),
      ),
    commands: (directory) =>
      (client.command.list({ location: { directory } }) as Effect.Effect<any, unknown>).pipe(
        Effect.map((answer) =>
          (answer?.data ?? []).map((command: any) => ({
            name: String(command.name),
            ...(command.description === undefined ? {} : { description: String(command.description) }),
          })),
        ),
        Effect.mapError(engineFailed),
      ),
    command: (input) =>
      getInfo(input.sessionId).pipe(
        Effect.andThen(
          (
            client.sessions.command({
              sessionID: input.sessionId,
              name: input.name,
              text: input.args,
            }) as Effect.Effect<void, unknown>
          ).pipe(Effect.mapError(engineFailed)),
        ),
      ),
    cancelJob: (id, jobId) =>
      getInfo(id).pipe(
        Effect.andThen(
          (client.experimental.job.cancel({ id: jobId }) as Effect.Effect<void, unknown>).pipe(
            Effect.mapError(engineFailed),
          ),
        ),
      ),
    renameSession: (id, title) => update(id, { title }),
    archiveSession: (id, archived) => update(id, { archived }),
    setMode: (id, mode) =>
      Effect.gen(function* () {
        const info = yield* getInfo(id)
        yield* update(id, {
          metadata: { ...info.metadata, [MODE_METADATA_KEY]: mode },
          permissions: impactRules(mode, options.dataDir, info.location?.directory),
        })
      }),
    prompt: (input) =>
      Effect.gen(function* () {
        yield* getInfo(input.sessionId)
        yield* ensureModel(input.model)
        if (input.model !== undefined || input.variant !== undefined) {
          const current = input.model ?? (yield* getInfo(input.sessionId)).model?.id
          if (current !== undefined) {
            yield* (
              client.sessions.switchModel({
                sessionID: input.sessionId,
                model: {
                  id: current,
                  providerID: PROVIDER_ID,
                  ...(input.variant === undefined ? {} : { variant: input.variant }),
                },
              }) as Effect.Effect<void, unknown>
            ).pipe(Effect.mapError(engineFailed))
          }
        }
        if (input.agent !== undefined) {
          yield* (
            client.sessions.switchAgent({ sessionID: input.sessionId, agent: input.agent }) as Effect.Effect<
              void,
              unknown
            >
          ).pipe(Effect.mapError(engineFailed))
        }
        const item = yield* (
          client.sessions.prompt({
            sessionID: input.sessionId,
            id: input.messageId,
            text: input.text,
            ...(input.files.length === 0 ? {} : { files: input.files.map((file) => ({ uri: fileUri(file) })) }),
            ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
          }) as Effect.Effect<any, unknown>
        ).pipe(Effect.mapError(engineFailed))
        return { messageId: String(item?.id ?? input.messageId) }
      }),
    interrupt: (id, resume) =>
      (
        client.sessions.interrupt({ sessionID: id, ...(resume ? { resume: true } : {}) }) as Effect.Effect<any, unknown>
      ).pipe(
        Effect.map((answer) => answer?.interrupted === true),
        Effect.mapError(notFound(id)),
      ),
    cancelMessage: (id, messageId) =>
      (client.sessions.inbox.cancel({ sessionID: id, inboxID: messageId }) as Effect.Effect<void, unknown>).pipe(
        Effect.mapError(notFound(id)),
      ),
    replyPermission: (input) =>
      (
        client.permission.reply({
          sessionID: input.sessionId,
          requestID: input.requestId,
          decision: input.decision,
          ...(input.message === undefined ? {} : { message: input.message }),
        }) as Effect.Effect<void, unknown>
      ).pipe(Effect.mapError(() => new AskGone({ id: input.requestId }))),
    pendingPermissions: (directory) =>
      (client.permission.request.list({ location: { directory } }) as Effect.Effect<any, unknown>).pipe(
        Effect.map((answer) =>
          (answer.data ?? []).map((request: any) => ({
            sessionId: String(request.sessionID),
            ask: permissionAsk(request),
          })),
        ),
        Effect.mapError(engineFailed),
      ),
    replyForm: (id, formId, answer) =>
      (client.sessions.form.reply({ sessionID: id, formID: formId, answer }) as Effect.Effect<void, unknown>).pipe(
        Effect.mapError(() => new AskGone({ id: formId })),
      ),
    dismissForm: (id, formId, message) =>
      (
        client.sessions.form.cancel({
          sessionID: id,
          formID: formId,
          ...(message === undefined ? {} : { message }),
        }) as Effect.Effect<void, unknown>
      ).pipe(Effect.mapError(() => new AskGone({ id: formId }))),
    vcsStatus: (directory) =>
      Effect.gen(function* () {
        const location = { directory }
        const info = yield* (client.vcs.get({ location }) as Effect.Effect<any, unknown>).pipe(
          Effect.orElseSucceed(() => undefined),
        )
        const status = yield* (client.vcs.status({ location }) as Effect.Effect<any, unknown>).pipe(
          Effect.mapError(engineFailed),
        )
        return {
          branch: info?.data?.branch?.current ?? null,
          files: (status.data ?? []).map((file: any): VcsFile => ({
            path: String(file.file),
            status: file.status === "added" || file.status === "deleted" ? file.status : "modified",
            additions: file.additions ?? 0,
            deletions: file.deletions ?? 0,
          })),
        }
      }),
    vcsDiff: (directory, file) =>
      (
        client.vcs.diff({ location: { directory }, mode: "working", untracked: "include" }) as Effect.Effect<
          any,
          unknown
        >
      ).pipe(
        Effect.map((answer) =>
          (answer.data ?? [])
            .filter((entry: any) => entry.more !== true && (file === undefined || entry.file === file))
            .map((entry: any) => String(entry.patch))
            .join("\n"),
        ),
        Effect.mapError(engineFailed),
      ),
    waitIdle: (id) =>
      (client.experimental.session.wait({ sessionID: id }) as Effect.Effect<void, unknown>).pipe(
        Effect.mapError(engineFailed),
      ),
    transcript: (id) =>
      (client.sessions.context({ sessionID: id }) as Effect.Effect<unknown, unknown>).pipe(
        Effect.map((context) => JSON.stringify(context)),
        Effect.mapError(engineFailed),
      ),
    askContext: (id, callId) =>
      (client.sessions.context({ sessionID: id }) as Effect.Effect<unknown, unknown>).pipe(
        Effect.map((context) => askContextOf(context, callId)),
        Effect.orElseSucceed((): AskContext => ({})),
      ),
    setInstructions: (text) =>
      Effect.try(() => writeInstructions(options.dataDir, text)).pipe(
        Effect.catch((error) => Effect.logWarning("engine: could not write the machine's instructions", error)),
      ),
  }
}

export class Engine extends Context.Service<Engine, CodeEngineShape>()("impactd/Engine") {
  static readonly layer = (options: EngineOptions) =>
    Layer.effect(
      Engine,
      Effect.gen(function* () {
        mkdirSync(options.dataDir, { recursive: true })
        // opencode watches its global AGENTS.md through this folder (`instructionsFile`): it must exist from the start
        mkdirSync(configDirectory(options.dataDir), { recursive: true, mode: 0o700 })
        const engine = yield* OpenCode.create(
          {
            app: { name: "impactd", version: options.appVersion },
            database: { path: path.join(options.dataDir, "engine.db") },
            // The durable per-session log (seq) is what CodeRpcs.SessionEvents replays after a reconnect.
            events: { persist: true },
            models: { fetch: false },
            fetch: options.egress.injected,
            ...(options.catalog === undefined ? {} : { plugins: [catalogPlugin(options.catalog)] }),
            config: {
              content: JSON.stringify(
                hardenedConfig({
                  ...options,
                  listed: options.catalog?.current().find((model) => model.id === options.model),
                }),
              ),
              project: false,
              claude: false,
              directory: configDirectory(options.dataDir),
            },
            instructions: { claude: false },
            // Warnings and errors only, to the daemon's log (stderr by default); opencode's own log never sees the key
            // (spike, [V]).
            log: {
              level: "warn",
              emit: (entry) =>
                (options.writeLog ?? writeStderr)(
                  JSON.stringify({ level: entry.level, message: entry.message, source: "engine" }),
                ),
            },
          },
          // The embed hook is opencode's only way to replace a service of the host; `stopInterruptedTurns` says why.
          { overrides: [SessionRestart.node.replace(restartNode)] },
        ).pipe(Effect.mapError((cause) => new EngineStartFailed({ message: String(cause) })))
        return Engine.of(makeCodeEngine(engine, options))
      }),
    )
}
