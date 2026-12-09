/**
 * `GitCommitMessage` (`git.message.v1`): a commit message written by a model from what `GitCommit` would commit, as
 * Impact Desktop writes one (`GitMetadataGenerator`). The daemon reads the working tree's diff (new files included,
 * cut to {@link MAX_PATCH_CHARS}) and the branch's last subjects (so the message follows the repository's style), and
 * asks Impact's `/v1/chat/completions` once, through the egress's injected fetch with the call tag, exactly as the
 * agent's inference goes: the machine's key, Impact's origin only, billed to the account like any request.
 *
 * The model is a cheap one of the machine's catalogue ({@link candidates}): the cheapest paid model first, then the
 * cheapest free one, then the daemon's own model, each tried once until one answers. The diff and the message are
 * never logged: a log line names the model and why it failed, nothing else.
 */
import { Duration, Effect, Schema } from "effect"
import { CALL_TAG_HEADER } from "../egress.ts"
import type { CatalogModel } from "../models.ts"
import { EngineFailed, GitFailed } from "../protocol/contract/CodeRpcs.ts"
import * as Git from "./Git.ts"

/** Patch characters a prompt carries at most (Desktop: 120 000); a longer diff is cut with a note. */
export const MAX_PATCH_CHARS = 60_000
/** How long one model may take to answer. */
const ANSWER_TIMEOUT = Duration.seconds(60)
/** Models tried at most for one message. */
const MAX_TRIES = 3
/** Recent subjects shown to the model for the repository's style. */
const STYLE_SUBJECTS = 10
/** Output tokens a model may spend, its reasoning included. */
const MAX_TOKENS = 2000
/** The efforts asked of a reasoning model, the first it takes. */
const LIGHT_EFFORTS = ["none", "minimal", "low"]

const SYSTEM = [
  "You write git commit messages.",
  "Reply with the commit message only: no preamble, no quotes, no code fence.",
  "Write one subject line of at most 72 characters in the imperative mood, without a trailing period.",
  "Add a body after a blank line only when the change needs explaining; wrap it at 72 characters.",
  "When the recent subjects follow a convention (a `type(scope):` prefix, a ticket id, a language), follow it too.",
].join("\n")

export interface CommitMessageOptions {
  /** The OpenAI-compatible base URL (`https://api.impact-relay.com/v1`). */
  readonly baseUrl: string
  /** The egress's injected fetch, which adds the key to requests carrying `callTag`. */
  readonly fetch: typeof fetch
  readonly callTag: string
  /** Impact's models with tools, as the catalogue read them last. */
  readonly models: () => ReadonlyArray<CatalogModel>
  /** The daemon's own model: tried last when the machine names no default model. */
  readonly fallbackModel: () => string
}

export interface CommitMessageWriter {
  /**
   * A message for the changes of `files` in `cwd` (every change when absent); `defaultModel`, the machine's model for
   * new sessions, is tried last.
   */
  readonly write: (
    cwd: string,
    files: ReadonlyArray<string> | undefined,
    defaultModel?: string | undefined,
  ) => Effect.Effect<string, GitFailed | EngineFailed>
}

/** `auto` and `preset/<slug>`: Impact picks the model behind them, so their row's price says little. */
const isVirtual = (id: string) => id === "auto" || id.startsWith("preset/")

/** What a model costs for a short answer to a long prompt: input weighs most. */
const costOf = (model: CatalogModel) =>
  model.price === undefined ? Infinity : model.price.input + model.price.output / 10

/**
 * The models to ask, in order: the cheapest paid one (a lane every funded account has), the next paid one, the
 * cheapest free one (an account without credit still gets a message), then `fallback`. Models without a price, `auto`
 * and presets are left out but for `fallback`.
 */
export const candidates = (models: ReadonlyArray<CatalogModel>, fallback: string): ReadonlyArray<string> => {
  const priced = models
    .filter((model) => model.price !== undefined && !isVirtual(model.id))
    .sort((a, b) => costOf(a) - costOf(b))
  const paid = priced.filter((model) => costOf(model) > 0).slice(0, 2)
  const free = priced.filter((model) => costOf(model) === 0).slice(0, 1)
  return [...new Set([...paid, ...free].map((model) => model.id).concat(fallback))].slice(0, MAX_TRIES)
}

/** The lightest effort a reasoning model takes, if it takes any. */
const lightEffort = (model: CatalogModel | undefined) =>
  LIGHT_EFFORTS.find((effort) => model?.efforts?.includes(effort) === true)

/** A model's answer cleaned to a message: no fence, no quotes around it, no blank edges, at most one blank line. */
export const cleanMessage = (text: string) =>
  text
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .trim()
    .replace(/^```[a-z]*\n([\s\S]*?)\n```$/, "$1")
    .replace(/^(["'`])([\s\S]*)\1$/, "$2")
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim()

const Answer = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({ message: Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }) }),
  ),
})
const decodeAnswer = Schema.decodeUnknownEffect(Answer)

/** The changes the message is for: the uncommitted diff of `files`, or of every change; none is `nothing-to-commit`. */
const changesOf = Effect.fnUntraced(function* (cwd: string, files: ReadonlyArray<string> | undefined) {
  const parts =
    files === undefined
      ? [yield* Git.diff(cwd, "uncommitted", null, undefined)]
      : yield* Effect.forEach(files, (file) => Git.diff(cwd, "uncommitted", null, file))
  const changed = parts.flatMap((part) => part.files)
  const patch = parts.map((part) => part.patch).join("")
  if (changed.length === 0 && patch.trim() === "")
    return yield* new GitFailed({ message: "nothing to commit", reason: "nothing-to-commit" })
  const list = changed.map((file) => `${file.status} ${file.path}`).join("\n")
  const cut =
    patch.length <= MAX_PATCH_CHARS
      ? patch
      : `${patch.slice(0, MAX_PATCH_CHARS)}\n… (diff cut at ${MAX_PATCH_CHARS} characters)\n`
  return { list, patch: cut }
})

/** One question to a model: its instructions, the prompt, how long it may take and how many tokens it may spend. */
export interface ChatRequest {
  readonly system: string
  readonly prompt: string
  readonly timeout: Duration.Duration
  readonly maxTokens: number
}

/**
 * Asks `model` once through Impact's `/v1/chat/completions` (the injected fetch, with the call tag) and answers its text,
 * cleaned ({@link cleanMessage}); an empty answer or no answer in time fails. Reasoning models are asked for
 * their lightest effort. Neither the prompt nor the answer is ever logged.
 */
export const makeChat =
  (options: CommitMessageOptions) =>
  (model: string, request: ChatRequest): Effect.Effect<string, EngineFailed> =>
    Effect.tryPromise({
      try: async (signal) => {
        const effort = lightEffort(options.models().find((each) => each.id === model))
        const response = await options.fetch(`${options.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            [CALL_TAG_HEADER]: options.callTag,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            model,
            stream: false,
            max_tokens: request.maxTokens,
            ...(effort === undefined ? {} : { reasoning_effort: effort }),
            messages: [
              { role: "system", content: request.system },
              { role: "user", content: request.prompt },
            ],
          }),
          signal,
        })
        if (!response.ok) {
          await response.body?.cancel()
          throw new Error(`HTTP ${response.status}`)
        }
        return (await response.json()) as unknown
      },
      catch: (cause) =>
        new EngineFailed({ message: cause instanceof Error ? cause.message.slice(0, 200) : "unreadable" }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: request.timeout,
        orElse: () => Effect.fail(new EngineFailed({ message: `no answer in ${Duration.format(request.timeout)}` })),
      }),
      Effect.flatMap((body) =>
        decodeAnswer(body).pipe(Effect.mapError(() => new EngineFailed({ message: "not a chat completion" }))),
      ),
      Effect.flatMap((answer) => {
        const message = cleanMessage(answer.choices[0]?.message.content ?? "")
        return message === "" ? Effect.fail(new EngineFailed({ message: "an empty answer" })) : Effect.succeed(message)
      }),
    )

/** Builds the writer; nothing is asked until {@link CommitMessageWriter.write}. */
export const makeCommitMessageWriter = (options: CommitMessageOptions): CommitMessageWriter => {
  const chat = makeChat(options)
  const ask = (model: string, prompt: string) =>
    chat(model, { system: SYSTEM, prompt, timeout: ANSWER_TIMEOUT, maxTokens: MAX_TOKENS })

  const write = Effect.fnUntraced(function* (
    cwd: string,
    files: ReadonlyArray<string> | undefined,
    defaultModel?: string | undefined,
  ) {
    const changes = yield* changesOf(cwd, files)
    const recent = yield* Git.commits(cwd, undefined, STYLE_SUBJECTS).pipe(Effect.orElseSucceed(() => []))
    const prompt = [
      "Write the commit message for the changes below.",
      recent.length === 0
        ? ""
        : `Recent commit subjects in this repository:\n${recent.map((c) => c.subject).join("\n")}`,
      `Changed files:\n${changes.list}`,
      `Diff:\n${changes.patch === "" ? "(no diff available)" : changes.patch}`,
    ]
      .filter((part) => part !== "")
      .join("\n\n")
    let last = new EngineFailed({ message: "no model to ask" })
    for (const model of candidates(options.models(), defaultModel ?? options.fallbackModel())) {
      const answer = yield* Effect.result(ask(model, prompt))
      if (answer._tag === "Success") return answer.success
      last = answer.failure
      yield* Effect.logWarning("commit message: the model did not answer").pipe(
        Effect.annotateLogs({ model, why: answer.failure.message }),
      )
    }
    return yield* new EngineFailed({ message: `Couldn't write a commit message (${last.message})` })
  })

  return { write }
}
