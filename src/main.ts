/**
 * impactd: the Impact Code daemon.
 *
 *   impactd info                         versions
 *   impactd login [--token] [--api URL]  register this machine (device flow, or a join token read from the terminal)
 *   impactd logout                       stop the daemon and delete this machine's credentials (revoke it on the web)
 *   impactd run [--model ID] [--keep-awake busy|always|off] [--zero on|off] [--log file|stderr]
 *                                        the daemon: inference key in memory, engine, relay; until `stop`. It logs to
 *                                        <data>/logs/impactd.log (rotated), not to stderr, unless `--log stderr`
 *   impactd status [--json]              what the running daemon reports, through its control socket
 *   impactd stop                         stops the running daemon
 *   impactd smoke --project DIR (--inference URL | --machine)
 *                                        one agent turn, then a JSON report on stdout (test/smoke.test.ts); the key
 *                                        is the first line of stdin, or with --machine the registered machine's
 *
 * Run it with a clean environment (`env -i HOME=… PATH=…`): every agent shell inherits the daemon's environ. Exit code
 * 78 means "this machine needs `impact daemon login`" (no, corrupted, exposed or revoked credentials).
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Context, Duration, Effect, Layer, Logger, Redacted, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { homedir } from "node:os"
import path from "node:path"
import pkg from "../package.json" with { type: "json" }
import { sendControl } from "./control.ts"
import { type EgressRecord, makeEgress, userAgent } from "./egress.ts"
import { absolutePath, Engine, ENGINE } from "./engine.ts"
import { KEEP_AWAKE_MODES } from "./keepawake.ts"
import { fileLogger, openLogFile } from "./logs.ts"
import { type KeyHolder, fixedKey, readKeyFromStdin, readSecretLine, refuseKeyInEnvironment } from "./key.ts"
import { MachineApi } from "./machine/Api.ts"
import { readMachine, removeMachine } from "./machine/Credentials.ts"
import { login as registerMachine } from "./machine/Register.ts"
import { apiUserAgent, machineInference, runDaemon, type StatusReport } from "./run.ts"

const startedAt = performance.now()

/** The exit code of "log in again". */
export const EXIT_LOGIN_REQUIRED = 78

class SmokeTimedOut extends Schema.TaggedError<SmokeTimedOut>()("SmokeTimedOut", { seconds: Schema.Number }) {}
class UsageError extends Schema.TaggedError<UsageError>()("UsageError", { message: Schema.String }) {}

const DEFAULT_API = "https://api.impact-relay.com"
/** The engine's model until the daemon reads Impact's model catalogue; the CLI's default too. */
const DEFAULT_MODEL = "gpt-6.1-sol"

const data = Flag.String("data").pipe(
  Flag.withDescription("impactd's state directory"),
  Flag.withDefault(path.join(homedir(), ".impactd")),
)
const model = Flag.String("model").pipe(Flag.withDescription("Model id as Impact's /v1 knows it"))

/** Logs as JSON lines on stderr: stdout stays for answers (`status`, `smoke`). */
const stderrLogger = Logger.layer([Logger.withConsoleError(Logger.formatJson)])

/** Exits 78 for credential trouble, with the error's own message (never a secret). */
const exitOnLoginRequired = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      ["NotRegistered", "CredentialsCorrupted", "CredentialsExposed"].includes(error._tag)
        ? Console.error((error as unknown as { readonly message: string }).message).pipe(
            Effect.andThen(Effect.sync(() => process.exit(EXIT_LOGIN_REQUIRED))),
          )
        : Effect.void,
    ),
  )

const info = Command.make("info", {}, () =>
  Console.log(
    JSON.stringify({
      impactd: pkg.version,
      engine: ENGINE,
      bun: Bun.version,
      platform: `${process.platform}-${process.arch}`,
    }),
  ),
).pipe(Command.withDescription("Print versions"))

const login = Command.make(
  "login",
  {
    data,
    api: Flag.String("api").pipe(
      Flag.withDescription("Impact's API origin"),
      Flag.withDefault(DEFAULT_API),
      Flag.withHidden,
    ),
    token: Flag.Boolean("token").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Register with a join token from Settings → Machines, typed at the prompt or piped on stdin",
      ),
    ),
  },
  Effect.fn("login")(function* (flags) {
    const running = yield* sendControl(flags.data, "status").pipe(Effect.orElseSucceed(() => "unknown"))
    if (running !== undefined) {
      return yield* new UsageError({ message: "impactd is running: stop it first (`impact daemon stop`)" })
    }
    let joinToken: Redacted.Redacted<string> | undefined
    if (flags.token) {
      const typed = yield* Effect.promise(() => readSecretLine("Join token: ").catch(() => ""))
      if (typed === "") return yield* new UsageError({ message: "no join token given" })
      joinToken = Redacted.make(typed)
    }
    const machine = yield* registerMachine({
      dataDir: flags.data,
      daemonVersion: pkg.version,
      engineVersion: ENGINE.version,
      joinToken,
    }).pipe(
      Effect.provide(
        MachineApi.layer({ api: flags.api, fetch: globalThis.fetch.bind(globalThis), userAgent: apiUserAgent() }),
      ),
    )
    yield* Console.log(`This machine is registered as ${machine.name} (${machine.machineId}).`)
    yield* Console.log(`Key fingerprint: ${machine.fingerprint}`)
    yield* Console.log("Start the daemon with `impact daemon start`.")
  }),
).pipe(Command.withDescription("Register this machine with Impact"))

const logout = Command.make(
  "logout",
  { data },
  Effect.fn("logout")(function* (flags) {
    const answer = yield* sendControl(flags.data, "stop").pipe(Effect.orElseSucceed(() => undefined))
    if (answer !== undefined) yield* waitUntilStopped(flags.data)
    const removed = yield* removeMachine(flags.data)
    yield* Console.log(removed ? "This machine's credentials were deleted." : "This machine was not registered.")
    yield* Console.log("To revoke it in Impact (and its inference key), use Settings → Machines on the web.")
  }),
).pipe(Command.withDescription("Stop impactd and delete this machine's credentials"))

const run = Command.make(
  "run",
  {
    data,
    model: model.pipe(Flag.withDefault(DEFAULT_MODEL)),
    keepAwake: Flag.Literals("keep-awake", KEEP_AWAKE_MODES).pipe(
      Flag.withDefault("busy"),
      Flag.withDescription("Keep the machine from sleeping: while a turn runs (busy), always, or never (off)"),
    ),
    log: Flag.Literals("log", ["file", "stderr"]).pipe(
      Flag.withDefault("file"),
      Flag.withDescription("Log to <data>/logs/impactd.log (rotated) or to stderr"),
    ),
    zero: Flag.Literals("zero", ["on", "off"]).pipe(
      Flag.withDefault("on"),
      Flag.withDescription(
        "Sync the Code replica (sessions, transcripts, asks, git status) into the browser with Zero",
      ),
    ),
  },
  Effect.fn("run")(
    function* (flags) {
      const daemon = (writeLog?: (line: string) => void) =>
        exitOnLoginRequired(
          runDaemon({
            dataDir: flags.data,
            model: flags.model,
            keepAwake: flags.keepAwake,
            zero: flags.zero === "on",
            writeLog,
          }),
        )
      if (flags.log === "stderr") return yield* daemon().pipe(Effect.provide(stderrLogger))
      // The log file only, never stderr as well: the CLI's launcher keeps stderr in impactd.console.log for what is
      // printed when the daemon can't start (exit 78's message goes there through `Console.error`).
      const file = yield* Effect.acquireRelease(
        Effect.sync(() => openLogFile(flags.data)),
        (file) => Effect.sync(() => file.close()),
      )
      return yield* daemon(file.write).pipe(Effect.provide(Logger.layer([fileLogger(file)])))
    },
    Effect.scoped,
    // Every finalizer has run and the log is written; zero-cache leaves a few internal sockets open after it drains,
    // so the process ends here instead of waiting for an event loop that never empties.
    Effect.andThen(Effect.sync(() => process.exit(0))),
  ),
).pipe(Command.withDescription("Run the daemon until `impactd stop`"))

/** Polls the control socket until the daemon is gone (at most 30 s). */
const waitUntilStopped = (dataDir: string) =>
  Effect.gen(function* () {
    for (let waited = 0; waited < 30_000; waited += 200) {
      const answer = yield* sendControl(dataDir, "status", 1000).pipe(Effect.orElseSucceed(() => "busy"))
      if (answer === undefined) return true
      yield* Effect.sleep("200 millis")
    }
    return false
  })

const status = Command.make(
  "status",
  { data, json: Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Print the report as JSON")) },
  Effect.fn("status")(function* (flags) {
    const answer = (yield* sendControl(flags.data, "status")) as StatusReport | undefined
    if (answer === undefined) {
      const machine = yield* readMachine(flags.data).pipe(Effect.option)
      const report = {
        state: "stopped",
        machine:
          machine._tag === "Some"
            ? {
                id: machine.value.machineId,
                name: machine.value.name,
                fingerprint: machine.value.fingerprint,
                api: machine.value.api,
              }
            : null,
      }
      yield* Console.log(
        flags.json
          ? JSON.stringify(report)
          : `impactd is not running${report.machine ? ` (${report.machine.name}, ${report.machine.id})` : "; this machine is not registered"}.`,
      )
      return
    }
    if (flags.json) return yield* Console.log(JSON.stringify(answer))
    yield* Console.log(`impactd ${answer.version} (pid ${answer.pid}): ${answer.state}`)
    yield* Console.log(`machine: ${answer.machine.name} (${answer.machine.id}), key ${answer.machine.fingerprint}`)
    yield* Console.log(`connections: ${answer.connections}`)
    if (answer.outdated) yield* Console.log(`update: Impact needs impactd ${answer.minDaemonVersion} or newer`)
    if (answer.message !== undefined) yield* Console.log(answer.message)
  }),
).pipe(Command.withDescription("Show the running daemon's state"))

const stop = Command.make(
  "stop",
  { data },
  Effect.fn("stop")(function* (flags) {
    const answer = yield* sendControl(flags.data, "stop")
    if (answer === undefined) return yield* Console.log("impactd is not running.")
    const stopped = yield* waitUntilStopped(flags.data)
    yield* Console.log(stopped ? "impactd stopped." : "impactd is still stopping.")
  }),
).pipe(Command.withDescription("Stop the running daemon"))

const smoke = Command.make(
  "smoke",
  {
    data,
    model,
    inference: Flag.String("inference").pipe(
      Flag.withDescription("OpenAI-compatible base URL (with the key on stdin)"),
      Flag.withDefault(""),
    ),
    machine: Flag.Boolean("machine").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Use the registered machine's key and inference URL, as `run` does"),
    ),
    project: Flag.String("project").pipe(Flag.withDescription("Directory the agent works in")),
    prompt: Flag.String("prompt").pipe(
      Flag.withDefault(
        "IMPACTD_SMOKE: read the file named SMOKE.md, then run one shell command, then report what both returned.",
      ),
    ),
    timeout: Flag.Int("timeout").pipe(Flag.withDescription("Seconds"), Flag.withDefault(60)),
  },
  Effect.fn("smoke")(function* (flags) {
    yield* refuseKeyInEnvironment
    const nativeFetch = globalThis.fetch.bind(globalThis)
    let holder: KeyHolder
    let inferenceBaseUrl: string
    if (flags.machine) {
      const machine = yield* readMachine(flags.data)
      // Built in the command's scope: the key holder asks the API again after a 401.
      const services = yield* Layer.build(
        MachineApi.layer({ api: machine.api, fetch: nativeFetch, userAgent: apiUserAgent() }),
      )
      const api = Context.get(services, MachineApi)
      const inference = yield* machineInference(api, machine)
      holder = inference.holder
      inferenceBaseUrl = inference.baseUrl
    } else {
      if (flags.inference === "") return yield* new UsageError({ message: "smoke needs --inference URL or --machine" })
      holder = fixedKey(yield* readKeyFromStdin)
      inferenceBaseUrl = flags.inference
    }
    const egressRecords: Array<EgressRecord> = []
    const callTag = crypto.randomUUID()
    const egress = makeEgress(
      {
        inferenceBaseUrl,
        key: holder,
        callTag,
        userAgent: userAgent(pkg.version, ENGINE),
        onRecord: (record) => egressRecords.push(record),
      },
      nativeFetch,
    )
    globalThis.fetch = Object.assign(egress.global, { preconnect: () => undefined }) as typeof fetch
    const layer = Engine.layer({
      appVersion: pkg.version,
      inferenceBaseUrl,
      model: flags.model,
      callTag,
      dataDir: flags.data,
      egress,
    })
    yield* Effect.gen(function* () {
      const engine = yield* Engine
      const bootMs = Math.round(performance.now() - startedAt)
      const session = yield* engine.createSession({
        directory: absolutePath(flags.project),
        title: "smoke",
        mode: "ask",
        // Nobody is there to answer: the smoke turn's one shell command runs unasked.
        extraRules: [{ action: "shell", resource: "*", effect: "allow" }],
      })
      const sessionID = session.id
      const turnStart = performance.now()
      yield* engine.prompt({ sessionId: sessionID, messageId: `msg_smoke${Date.now()}`, text: flags.prompt, files: [] })
      yield* engine.waitIdle(sessionID).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(flags.timeout),
          orElse: () => Effect.fail(new SmokeTimedOut({ seconds: flags.timeout })),
        }),
      )
      const turnMs = Math.round(performance.now() - turnStart)
      const transcript = yield* engine.transcript(sessionID)
      yield* Console.log(
        JSON.stringify({
          sessionID,
          bootMs,
          turnMs,
          rssMiB: Math.round(process.memoryUsage().rss / 1048576),
          // The key itself is never printed; only whether it leaked into the transcript.
          keyInTranscript: transcript.includes(holder.current()),
          transcript: transcript.slice(0, 20000),
          egress: egressRecords,
        }),
      )
    }).pipe(Effect.provide(layer))
  }, Effect.scoped),
).pipe(Command.withDescription("Run one agent turn and print a JSON report"))

Command.make("impactd").pipe(
  Command.withDescription("Impact Code daemon"),
  Command.withSubcommands([info, login, logout, run, status, stop, smoke]),
  Command.run({ version: pkg.version }),
  Effect.provide(Layer.mergeAll(NodeServices.layer)),
  NodeRuntime.runMain,
)
