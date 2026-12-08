/**
 * Boots what `impactd run` serves to a browser, in this process: the engine (opencode on the daemon's hardened config,
 * against a mock /v1 through the real egress) and the `CodeServer` over it. `code-server.test.ts` drives it through
 * `code-client.ts`; `engine-host.ts` boots it in a child process that the restart test kills.
 */
import { Context, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect"
import pkg from "../package.json" with { type: "json" }
import { makeEgress, userAgent } from "../src/egress.ts"
import { ENGINE, Engine, type CodeEngineShape } from "../src/engine.ts"
import type { CodeEnvelope } from "../src/protocol/contract/CodeEvent.ts"
import { makeModelCatalog, type ModelCatalog } from "../src/models.ts"
import { type CodeServer, type CodeServerOptions, makeCodeServer } from "../src/server/CodeServer.ts"
import type { CodeClient } from "./code-client.ts"

export const MODEL = "mock-coder"

export interface Booted {
  readonly engine: CodeEngineShape
  readonly server: CodeServer
  /** Impact's model catalogue, read before the engine booted, when `boot` was asked for it. */
  readonly catalog: ModelCatalog | undefined
  /** Stops the engine as `impactd stop` does (a graceful shutdown). */
  readonly close: () => Promise<void>
}

export const boot = async (options: {
  readonly dataDir: string
  readonly roots: ReadonlyArray<string>
  readonly inferenceBaseUrl: string
  readonly key: string
  /** Reads the mock's `/v1/models` first and offers its models with tools, as `impactd run` does. */
  readonly catalog?: boolean
  /** The server's hook for a deleted or archived session's closed asks (the replica's writer, in `run.ts`). */
  readonly onAsksDropped?: CodeServerOptions["onAsksDropped"]
}): Promise<Booted> => {
  const scope = Effect.runSync(Scope.make())
  const callTag = crypto.randomUUID()
  const egress = makeEgress({
    inferenceBaseUrl: options.inferenceBaseUrl,
    key: options.key,
    callTag,
    userAgent: userAgent(pkg.version, ENGINE),
  })
  const catalog = options.catalog
    ? makeModelCatalog({ baseUrl: options.inferenceBaseUrl, fetch: egress.injected, callTag })
    : undefined
  const program = Effect.gen(function* () {
    if (catalog !== undefined) yield* catalog.refresh
    const context = yield* Layer.build(
      Engine.layer({
        appVersion: pkg.version,
        inferenceBaseUrl: options.inferenceBaseUrl,
        model: MODEL,
        callTag,
        dataDir: options.dataDir,
        egress,
        catalog,
      }),
    )
    const engine = Context.get(context, Engine)
    const server = yield* makeCodeServer({
      engine,
      daemonVersion: pkg.version,
      roots: options.roots,
      dataDir: options.dataDir,
      onAsksDropped: options.onAsksDropped,
    })
    return { engine, server }
  })
  const { engine, server } = await Effect.runPromise(program.pipe(Scope.provide(scope)))
  return { engine, server, catalog, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) }
}

/** Polls `check` until it holds. */
export const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 30_000) => {
  const started = Date.now()
  while (!(await check())) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(25)
  }
}

export interface Watch {
  readonly got: Array<CodeEnvelope>
  readonly failure: () => unknown
  readonly stop: () => Promise<void>
}

/** Collects a session's `SessionEvents` stream in the background. */
export const watch = (client: CodeClient, sessionId: string, after: number | null): Watch => {
  const got: Array<CodeEnvelope> = []
  let failure: unknown
  const fiber = Effect.runFork(
    client.SessionEvents({ sessionId: sessionId as CodeEnvelope["sessionId"], after }).pipe(
      Stream.runForEach((envelope) => Effect.sync(() => void got.push(envelope))),
      Effect.catchCause((cause) => Effect.sync(() => void (failure = cause))),
    ),
  )
  return { got, failure: () => failure, stop: () => Effect.runPromise(Fiber.interrupt(fiber)).then(() => undefined) }
}

/** The events of `got` with tag `tag`. */
export const events = <T extends CodeEnvelope["event"]["_tag"]>(got: ReadonlyArray<CodeEnvelope>, tag: T) =>
  got
    .map((envelope) => envelope.event)
    .filter((event): event is Extract<CodeEnvelope["event"], { _tag: T }> => event._tag === tag)

/** The durable part of a stream, as the client keeps it: one entry per seq. */
export const durable = (got: ReadonlyArray<CodeEnvelope>) =>
  got.filter((envelope) => envelope.live === 0 && envelope.event._tag !== "Synced" && envelope.event._tag !== "Reset")
