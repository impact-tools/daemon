/**
 * The sessions' event streams: one reader of the engine's events feeds one mapper per session (`CodeEngine.mapper`),
 * which numbers the envelopes and keeps what is open; every `SessionEvents` subscriber reads from one in-process
 * PubSub of the mapped envelopes.
 *
 * `SessionEvents({ after })` (`CodeEvent.ts`, "Ordering and replay"):
 *   1. under the hub's lock (no engine event is mapped meanwhile): subscribe to the PubSub, note how many envelopes
 *      were published so far (`cut`), the session's head and its `Synced` snapshot;
 *   2. replay the durable log after `after`, up to that head;
 *   3. `Synced`;
 *   4. the live tail: envelopes of this session published after `cut`.
 * A cursor ahead of the head (the store was reset) gets `Reset` and the stream ends; the client rejoins from `null`.
 *
 * A session's mapper is made the first time anything concerns it and is seeded from its whole durable log, so its head,
 * usage and status are right even for a session from before this process. When the engine drops the reader (its bus
 * queue overflowed), the hub subscribes again, catches every mapper up from the durable log and takes the open
 * permission asks from the engine's own list. A deleted or archived session's asks are dropped (`dropAsks`): the engine
 * may forget them without a word, and a stale ask would stay in `AsksPending` and the replica until a restart.
 */
import { Deferred, Effect, Exit, PubSub, type Scope, Semaphore, Stream } from "effect"
import type { CodeEngineShape, SessionMapper } from "../engine.ts"
import type { CodeEnvelope } from "../protocol/contract/CodeEvent.ts"
import { SessionNotFound } from "../protocol/contract/CodeRpcs.ts"

interface Published {
  /** 1-based publication counter of this hub. */
  readonly n: number
  readonly envelope: CodeEnvelope
}

export interface SessionHub {
  /** The transcript stream of `SessionEvents`. */
  readonly events: (sessionId: string, after: number | null) => Stream.Stream<CodeEnvelope, SessionNotFound>
  /** The session's mapper, seeded (made on first use). */
  readonly mapper: (sessionId: string) => Effect.Effect<SessionMapper>
  /** The mapper of a session this process has seen, if any (never seeds). */
  readonly known: (sessionId: string) => SessionMapper | undefined
  /** Every mapper this process holds. */
  readonly all: () => ReadonlyArray<readonly [string, SessionMapper]>
  /**
   * Forgets a session's open asks and publishes the live `PermissionResolved`/`FormResolved` that close them, for its
   * subscribers and the replica (after the session was deleted or archived). A session this process never saw has none.
   */
  readonly dropAsks: (sessionId: string) => Effect.Effect<void>
  /**
   * Every session's envelopes from now on, durable and live, as the hub publishes them (no replay, no `Synced`): the
   * subscription starts when this runs, the stream reads it (the Zero replica's writer, `zero/ZeroWriter.ts`).
   */
  readonly subscribe: Effect.Effect<Stream.Stream<CodeEnvelope>, never, Scope.Scope>
}

/** Builds the hub and starts its reader; the reader stops with the scope. */
export const makeSessionHub = Effect.fnUntraced(function* (engine: CodeEngineShape) {
  const mappers = new Map<string, SessionMapper>()
  const lock = yield* Semaphore.make(1)
  const pubsub = yield* PubSub.unbounded<Published>()
  let produced = 0

  const publish = (envelope: CodeEnvelope) => PubSub.publish(pubsub, { n: ++produced, envelope })

  /** Seeds a new mapper from the whole durable log. Runs under the lock. */
  const ensure = Effect.fnUntraced(function* (sessionId: string) {
    const existing = mappers.get(sessionId)
    if (existing !== undefined) return existing
    const mapper = engine.mapper(sessionId)
    yield* engine.log(sessionId, null).pipe(
      Stream.runForEach((event) => Effect.sync(() => void mapper.push(event, event.created ?? Date.now()))),
      Effect.catchCause((cause) => Effect.logWarning("sessions: could not read a session's log", cause)),
    )
    mappers.set(sessionId, mapper)
    return mapper
  })

  const onEvent = (event: Parameters<SessionMapper["push"]>[0]) =>
    lock.withPermit(
      Effect.gen(function* () {
        for (const sessionId of engine.sessionsOf(event)) {
          const mapper = yield* ensure(sessionId)
          for (const envelope of mapper.pushAll(event, Date.now())) yield* publish(envelope)
        }
      }),
    )

  /** After a resubscription: durable events the reader missed, and the engine's open permission asks. Under the lock. */
  const catchUp = Effect.gen(function* () {
    const directories = new Set<string>()
    for (const [sessionId, mapper] of mappers) {
      yield* engine.log(sessionId, mapper.head >= 0 ? mapper.head : null).pipe(
        Stream.runForEach((event) =>
          Effect.suspend(() => Effect.forEach(mapper.pushAll(event, event.created ?? Date.now()), publish)),
        ),
        Effect.ignore,
      )
      const session = yield* engine.getSession(sessionId).pipe(Effect.option)
      if (session._tag === "Some") directories.add(session.value.directory)
    }
    const pending = (yield* Effect.forEach([...directories], (directory) =>
      engine.pendingPermissions(directory).pipe(Effect.orElseSucceed(() => [])),
    )).flat()
    for (const [sessionId, mapper] of mappers) {
      mapper.resetPermissions(pending.filter((open) => open.sessionId === sessionId).map((open) => open.ask))
    }
  })

  // The reader: runs until the scope closes, subscribing again whenever the engine drops it. A new subscription starts
  // while the lock is held, so the events it receives wait until the catch-up from the log is done; mapping drops the
  // durable events both deliver (by seq).
  yield* Effect.gen(function* () {
    let first = true
    while (true) {
      const ended = yield* Deferred.make<void>()
      yield* lock.withPermit(
        Effect.gen(function* () {
          yield* engine.events.pipe(
            Stream.runForEach(onEvent),
            Effect.catchCause((cause) => Effect.logWarning("sessions: the engine dropped the event reader", cause)),
            Effect.ensuring(Deferred.done(ended, Exit.void)),
            Effect.forkScoped,
          )
          if (!first) {
            // Give the subscription a moment to reach the engine's bus before reading the logs.
            yield* Effect.sleep("100 millis")
            yield* catchUp
          }
        }),
      )
      first = false
      yield* Deferred.await(ended)
      yield* Effect.sleep("200 millis")
    }
  }).pipe(Effect.forkScoped)

  const events = (sessionId: string, after: number | null): Stream.Stream<CodeEnvelope, SessionNotFound> =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* engine.getSession(sessionId)
        const subscription = yield* PubSub.subscribe(pubsub)
        const start = yield* lock.withPermit(
          Effect.gen(function* () {
            const mapper = yield* ensure(sessionId)
            const head = mapper.head
            if (after !== null && after > head) return { _tag: "Reset", head } as const
            return { _tag: "Join", cut: produced, head, synced: mapper.synced() } as const
          }),
        )
        if (start._tag === "Reset") {
          const reset: CodeEnvelope = {
            sessionId: sessionId as CodeEnvelope["sessionId"],
            seq: start.head,
            live: 0,
            at: Date.now(),
            event: { _tag: "Reset", head: start.head >= 0 ? start.head : null },
          }
          return Stream.succeed(reset)
        }
        const replay = engine.mapper(sessionId)
        const durable = engine.log(sessionId, after).pipe(
          Stream.takeWhile((event) => event.durable === undefined || event.durable.seq <= start.head),
          Stream.map((event) => replay.push(event, event.created ?? Date.now())),
          Stream.filter((envelope): envelope is CodeEnvelope => envelope !== undefined),
          // The log read failing mid-replay is the same to a client as a broken connection: it rejoins.
          Stream.orDie,
        )
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.filter((item) => item.n > start.cut && item.envelope.sessionId === sessionId),
          Stream.map((item) => item.envelope),
        )
        return durable.pipe(Stream.concat(Stream.make(start.synced)), Stream.concat(live))
      }),
    )

  return {
    events,
    mapper: (sessionId) => lock.withPermit(ensure(sessionId)),
    known: (sessionId) => mappers.get(sessionId),
    all: () => [...mappers.entries()],
    dropAsks: (sessionId) =>
      lock
        .withPermit(Effect.suspend(() => Effect.forEach(mappers.get(sessionId)?.dropAsks(Date.now()) ?? [], publish)))
        .pipe(Effect.asVoid),
    subscribe: PubSub.subscribe(pubsub).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription).pipe(Stream.map((item) => item.envelope))),
    ),
  } satisfies SessionHub
})
