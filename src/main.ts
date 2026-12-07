/**
 * impactd: the Impact Code daemon.
 *
 *   impactd info                         versions, no key needed
 *   impactd serve  [--inference URL]     start the hardened engine and stay up (relay connector: phase 1)
 *   impactd smoke  [--inference URL] --project DIR
 *                                        one agent turn, then a JSON report on stdout (used by test/smoke.test.ts)
 *
 * The inference key is the first line of stdin. Run it with a clean environment (`env -i HOME=… PATH=…`): every agent
 * shell inherits the daemon's environ.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Duration, Effect, Layer, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { homedir } from "node:os"
import path from "node:path"
import pkg from "../package.json" with { type: "json" }
import { type EgressRecord, makeEgress, userAgent } from "./egress.ts"
import { absolutePath, Engine, ENGINE } from "./engine.ts"
import { readKeyFromStdin, refuseKeyInEnvironment } from "./key.ts"

const startedAt = performance.now()

class SmokeTimedOut extends Schema.TaggedError<SmokeTimedOut>()("SmokeTimedOut", { seconds: Schema.Number }) {}

const inference = Flag.String("inference").pipe(
  Flag.withDescription("OpenAI-compatible base URL of Impact's inference API"),
  Flag.withDefault("https://api.impact-relay.com/v1"),
)
const model = Flag.String("model").pipe(Flag.withDescription("Model id as Impact's /v1 knows it"))
const data = Flag.String("data").pipe(
  Flag.withDescription("impactd's state directory"),
  Flag.withDefault(path.join(homedir(), ".impactd")),
)

/** Reads the key, installs the egress guard on `globalThis.fetch`, and builds the engine layer. */
const engineLayer = Effect.fnUntraced(function* (options: {
  readonly inference: string
  readonly model: string
  readonly data: string
  readonly onRecord: (record: EgressRecord) => void
}) {
  yield* refuseKeyInEnvironment
  const key = yield* readKeyFromStdin
  const callTag = crypto.randomUUID()
  const egress = makeEgress({
    inferenceBaseUrl: options.inference,
    key,
    callTag,
    userAgent: userAgent(pkg.version, ENGINE),
    onRecord: options.onRecord,
  })
  globalThis.fetch = Object.assign(egress.global, { preconnect: () => undefined }) as typeof fetch
  return {
    key,
    layer: Engine.layer({
      appVersion: pkg.version,
      inferenceBaseUrl: options.inference,
      model: options.model,
      callTag,
      dataDir: options.data,
      egress,
    }),
  }
})

const info = Command.make("info", {}, () =>
  Console.log(JSON.stringify({ impactd: pkg.version, engine: ENGINE, bun: Bun.version, platform: `${process.platform}-${process.arch}` })),
).pipe(Command.withDescription("Print versions"))

const serve = Command.make(
  "serve",
  { inference, model, data },
  Effect.fn("serve")(function* (flags) {
    const { layer } = yield* engineLayer({
      ...flags,
      onRecord: (record) => {
        if (!record.allowed) console.error(JSON.stringify({ level: "debug", egressDenied: record }))
      },
    })
    yield* Effect.gen(function* () {
      yield* Engine
      yield* Console.log(JSON.stringify({ ready: true, bootMs: Math.round(performance.now() - startedAt) }))
      return yield* Effect.never
    }).pipe(Effect.provide(layer))
  }),
).pipe(Command.withDescription("Start the engine and stay up"))

const smoke = Command.make(
  "smoke",
  {
    inference,
    model,
    data,
    project: Flag.String("project").pipe(Flag.withDescription("Directory the agent works in")),
    prompt: Flag.String("prompt").pipe(
      Flag.withDefault("IMPACTD_SMOKE: read the file named SMOKE.md, then run one shell command, then report what both returned."),
    ),
    timeout: Flag.Int("timeout").pipe(Flag.withDescription("Seconds"), Flag.withDefault(60)),
  },
  Effect.fn("smoke")(function* (flags) {
    const egress: Array<EgressRecord> = []
    const { key, layer } = yield* engineLayer({ ...flags, onRecord: (record) => egress.push(record) })
    yield* Effect.gen(function* () {
      const engine = yield* Engine
      const bootMs = Math.round(performance.now() - startedAt)
      const session = yield* engine.sessions.create({ location: { directory: absolutePath(flags.project) }, title: "smoke" })
      const sessionID = session.id
      const turnStart = performance.now()
      yield* engine.sessions.prompt({ sessionID, text: flags.prompt })
      yield* engine.experimental.session.wait({ sessionID }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(flags.timeout),
          orElse: () => Effect.fail(new SmokeTimedOut({ seconds: flags.timeout })),
        }),
      )
      const turnMs = Math.round(performance.now() - turnStart)
      const transcript = JSON.stringify(yield* engine.sessions.context({ sessionID }))
      yield* Console.log(
        JSON.stringify({
          sessionID,
          bootMs,
          turnMs,
          rssMiB: Math.round(process.memoryUsage().rss / 1048576),
          // The key itself is never printed; only whether it leaked into the transcript.
          keyInTranscript: transcript.includes(key),
          transcript: transcript.slice(0, 20000),
          egress,
        }),
      )
    }).pipe(Effect.provide(layer))
  }),
).pipe(Command.withDescription("Run one agent turn and print a JSON report"))

Command.make("impactd").pipe(
  Command.withDescription("Impact Code daemon"),
  Command.withSubcommands([info, serve, smoke]),
  Command.run({ version: pkg.version }),
  Effect.provide(Layer.mergeAll(NodeServices.layer)),
  NodeRuntime.runMain,
)
