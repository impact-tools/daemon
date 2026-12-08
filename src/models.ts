/**
 * Impact's model catalogue, as the agent may use it: every model of `GET /v1/models` (the machine key's own list) that
 * has tools. The engine configures its Impact provider with them (`engine.ts`), so a client may name any of them in
 * `SessionsCreate` / `SessionPrompt` (the web's model picker), not only the model the daemon started with.
 *
 * The list is read through the egress's injected fetch with the call tag, as inference is (the key and the
 * `user-agent` are added there; a 401 renews the key), at start, every {@link REFRESH_EVERY}, and when a client names
 * a model the list does not have (at most once per {@link UNKNOWN_REFRESH_GAP}). A failed read keeps the last list.
 * Each engine instance subscribes a reload ({@link ModelCatalog.subscribe}); a refresh that changed the list returns
 * only after every instance took the new one, so a prompt that waited for {@link ModelCatalog.ensure} finds its model.
 */
import { Duration, Effect, Schema, type Scope } from "effect"
import { CALL_TAG_HEADER } from "./egress.ts"

/** How often the catalogue is read again while the daemon runs. */
export const REFRESH_EVERY = Duration.hours(6)
/** A model the list does not know asks for a new read at most this often. */
export const UNKNOWN_REFRESH_GAP = Duration.minutes(1)

/** Used when a row leaves its limits out (Impact's rows always carry them). */
const DEFAULT_CONTEXT = 200_000
const DEFAULT_OUTPUT = 32_000

/** A model the agent may use. */
export interface CatalogModel {
  readonly id: string
  readonly name: string
  readonly contextTokens: number
  readonly outputTokens: number
  /** Takes images as input (`vision`). */
  readonly vision: boolean
  /** USD per million input and output tokens, when the row says (`GitCommitMessage` picks a cheap model by them). */
  readonly price?: { readonly input: number; readonly output: number } | undefined
  /** The reasoning efforts the model takes (`reasoning_efforts`); empty when it has none or the row doesn't say. */
  readonly efforts?: ReadonlyArray<string> | undefined
}

/** What the daemon reads of a row of the OpenAI-shaped list; every other field is ignored. */
const ModelRow = Schema.Struct({
  id: Schema.String,
  display_name: Schema.optional(Schema.String),
  context_length: Schema.optional(Schema.Number),
  max_output_tokens: Schema.optional(Schema.Number),
  capabilities: Schema.optional(Schema.Array(Schema.String)),
  reasoning_efforts: Schema.optional(Schema.Array(Schema.String)),
  pricing: Schema.optional(
    Schema.Struct({ input: Schema.optional(Schema.Number), output: Schema.optional(Schema.Number) }),
  ),
})
const ModelList = Schema.Struct({ data: Schema.Array(Schema.Unknown) })
const decodeList = Schema.decodeUnknownEffect(ModelList)
const decodeRow = Schema.decodeUnknownOption(ModelRow)

const positive = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback

/**
 * The models of a `/v1/models` body that have tools, in the list's order. A row this daemon can't read is skipped,
 * never the whole list (a newer server may add shapes).
 */
export const toolModels = (body: unknown): Effect.Effect<ReadonlyArray<CatalogModel>, Schema.SchemaError> =>
  decodeList(body).pipe(
    Effect.map((list) => {
      const seen = new Set<string>()
      const models: Array<CatalogModel> = []
      for (const item of list.data) {
        const row = decodeRow(item)
        if (row._tag === "None") continue
        const { id, capabilities = [] } = row.value
        if (id === "" || seen.has(id) || !capabilities.includes("tools")) continue
        seen.add(id)
        const { pricing, reasoning_efforts: efforts = [] } = row.value
        models.push({
          id,
          name: row.value.display_name || id,
          contextTokens: positive(row.value.context_length, DEFAULT_CONTEXT),
          outputTokens: positive(row.value.max_output_tokens, DEFAULT_OUTPUT),
          vision: capabilities.includes("vision"),
          ...(pricing?.input === undefined || pricing.output === undefined
            ? {}
            : { price: { input: pricing.input, output: pricing.output } }),
          ...(efforts.length === 0 ? {} : { efforts }),
        })
      }
      return models
    }),
  )

export class CatalogUnavailable extends Schema.TaggedError<CatalogUnavailable>()("CatalogUnavailable", {
  message: Schema.String,
}) {}

export interface ModelCatalog {
  /** The models read last (empty before the first successful read). */
  readonly current: () => ReadonlyArray<CatalogModel>
  readonly has: (id: string) => boolean
  /** Reads the list again; when it changed, waits until every subscribed engine instance took it. Never fails. */
  readonly refresh: Effect.Effect<void>
  /** Before a client's model is used: reads the list again when it does not have `id` (rate-limited). */
  readonly ensure: (id: string) => Effect.Effect<void>
  /** Runs `reload` after every change of the list, until the scope closes (an engine instance's plugin). */
  readonly subscribe: (reload: Effect.Effect<void>) => Effect.Effect<void, never, Scope.Scope>
}

export interface ModelCatalogOptions {
  /** The OpenAI-compatible base URL (`https://api.impact-relay.com/v1`). */
  readonly baseUrl: string
  /** The egress's injected fetch, which adds the key to requests carrying `callTag`. */
  readonly fetch: typeof fetch
  readonly callTag: string
  /** The models known before the first read (tests). */
  readonly initial?: ReadonlyArray<CatalogModel> | undefined
}

const sameList = (a: ReadonlyArray<CatalogModel>, b: ReadonlyArray<CatalogModel>) =>
  a.length === b.length &&
  a.every((model, index) => {
    const other = b[index]!
    return (
      model.id === other.id &&
      model.name === other.name &&
      model.contextTokens === other.contextTokens &&
      model.outputTokens === other.outputTokens &&
      model.vision === other.vision &&
      model.price?.input === other.price?.input &&
      model.price?.output === other.price?.output &&
      (model.efforts ?? []).join() === (other.efforts ?? []).join()
    )
  })

/** Builds the catalogue; nothing is read until {@link ModelCatalog.refresh}. */
export const makeModelCatalog = (options: ModelCatalogOptions): ModelCatalog => {
  let models: ReadonlyArray<CatalogModel> = options.initial ?? []
  let lastUnknownRefresh = Number.NEGATIVE_INFINITY
  const reloads = new Set<Effect.Effect<void>>()
  const url = `${options.baseUrl.replace(/\/+$/, "")}/models`

  const read = Effect.tryPromise({
    try: async (signal) => {
      const response = await options.fetch(url, {
        headers: { [CALL_TAG_HEADER]: options.callTag, accept: "application/json" },
        signal,
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`HTTP ${response.status}`)
      }
      return (await response.json()) as unknown
    },
    catch: (cause) =>
      new CatalogUnavailable({ message: cause instanceof Error ? cause.message.slice(0, 200) : "unreadable" }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(30),
      orElse: () => Effect.fail(new CatalogUnavailable({ message: "no answer in 30 s" })),
    }),
    Effect.flatMap((body) =>
      toolModels(body).pipe(Effect.mapError(() => new CatalogUnavailable({ message: "not a model list" }))),
    ),
  )

  const refresh = Effect.gen(function* () {
    const next = yield* read
    if (next.length === 0) return yield* Effect.logWarning("models: Impact listed no model with tools")
    if (sameList(models, next)) return
    models = next
    yield* Effect.logInfo("models: catalogue read").pipe(Effect.annotateLogs({ models: next.length }))
    for (const reload of [...reloads]) yield* reload.pipe(Effect.catchCause(() => Effect.void))
  }).pipe(
    Effect.catchTag("CatalogUnavailable", (error) =>
      Effect.logWarning("models: could not read Impact's catalogue").pipe(Effect.annotateLogs({ why: error.message })),
    ),
  )

  return {
    current: () => models,
    has: (id) => models.some((model) => model.id === id),
    refresh,
    ensure: (id) =>
      Effect.suspend(() => {
        const now = Date.now()
        if (
          models.some((model) => model.id === id) ||
          now - lastUnknownRefresh < Duration.toMillis(UNKNOWN_REFRESH_GAP)
        )
          return Effect.void
        lastUnknownRefresh = now
        return refresh
      }),
    subscribe: (reload) =>
      Effect.acquireRelease(
        Effect.sync(() => void reloads.add(reload)),
        () => Effect.sync(() => void reloads.delete(reload)),
      ),
  }
}
