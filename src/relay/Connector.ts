/**
 * The daemon's side of the relay: one control socket (`<relay>/ws` with the host token), kept up with reconnects, and
 * a data socket per browser connection it announces (`HostSockets.ts`). Only outbound WSS: nothing listens.
 *
 * - The host token comes from the API (`MachinesHostToken`) and is renewed at half its life; the relay checks it at
 *   each upgrade, so open sockets keep working while it is renewed.
 * - Liveness: a `ping` text frame every 10 s (the relay answers `pong` without waking its object); 30 s without any
 *   frame and the socket is dropped and redialed.
 * - Reconnects back off from 1 s to 30 s (doubling, ±30 % jitter); a socket that reached `sync` starts over at 1 s.
 * - Close codes of the CONTROL socket (`RelayCodes.ts`), the only ones that speak for the machine (on a data socket a
 *   code may come from the browser, and ends that connection only):
 *   - 4401: the token was refused or the machine revoked. The daemon asks the API for a fresh token; when the API
 *     refuses (revoked, unknown token) or the relay refuses the fresh token too, it stops for good: `revoked`.
 *   - 4409: another daemon with this machine's credentials took over. Not fought: `replaced`, stopped.
 *   - 1012 (the relay restarts for a deploy) and 1006 (a deploy reset the machine's object: no code, no notice):
 *     reconnect at once (the shortest backoff, as after a socket that was online), with the held host token, or a
 *     fresh one when it is due.
 *   - anything else (1013, 4429, 4403, 1001, a network error, silence): reconnect with backoff.
 *   The relay's own codes (4401, 4403, 4404, 4409, 4429) only ever come from the relay, after its `relay_closing`
 *   notice: a browser's close with one of them reaches a data socket as 1001 (`RelayCodes.ts`).
 *
 * Derived in spirit from Impact Desktop's `RelayConnector.ts` (Apache-2.0, see NOTICE) and the relay harness's
 * daemon simulator; written for effect 4.1.7.
 */
import { Deferred, Duration, Effect, Predicate, Redacted, Ref, Schema, Semaphore, Stream, type Scope } from "effect"
import { parseJwks, parseRelayControl, RelayCloseCode, verifyJwt, type Jwks, type KeyPair } from "../channel/index.ts"
import { RelayTransport, type RelayTransportShape } from "../channel/effect.ts"
import type { HostToken } from "../machine/Api.ts"
import type { AdmittedConnection } from "./Admission.ts"
import { makeHostSockets } from "./HostSockets.ts"

/** A deploy of the relay ended the socket: 1012 (announced restart) or 1006 (the object was reset, no close frame). */
export const isDeployClose = (code: number | null) => code === RelayCloseCode.restarting || code === 1006

/** What the API granted for the relay, checked and ready to use. */
export interface HostGrant {
  readonly hostJwt: Redacted.Redacted<string>
  /** The relay's `/ws` address (`wss:`; `ws:` only on loopback, for tests). */
  readonly relayUrl: string
  readonly jwks: Jwks
  /** The machine's owner (`sub` of the host token): the only user admitted. */
  readonly ownerId: string
  /** When to renew (local clock, ms): half the token's life after it arrived. */
  readonly renewAt: number
  readonly minDaemonVersion: string
}

/** The API's grant was unusable (no key, a token that does not verify, a relay URL that is not WSS). */
export class GrantInvalid extends Schema.TaggedError<GrantInvalid>()("GrantInvalid", { message: Schema.String }) {}

/** Fetching a grant failed for good: the machine's credentials are dead (revoked, unknown). */
export class LoginRequired extends Schema.TaggedError<LoginRequired>()("LoginRequired", { message: Schema.String }) {}

/** Fetching a grant failed for now (network, API trouble); the connector retries. */
export class GrantUnavailable extends Schema.TaggedError<GrantUnavailable>()("GrantUnavailable", {
  message: Schema.String,
}) {}

const isLoopback = (hostname: string) => hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]"

/** Checks the API's answer: the token verifies under the keys it came with, and the relay URL is WSS. */
export const toGrant = Effect.fnUntraced(function* (token: HostToken, receivedAt: number = Date.now()) {
  const jwks = parseJwks(token.jwks)
  if (jwks === null) return yield* new GrantInvalid({ message: "the API sent no usable signing key" })
  const verified = yield* Effect.promise(() => verifyJwt(Redacted.value(token.hostJwt), jwks))
  if (!verified.ok) return yield* new GrantInvalid({ message: `the host token does not verify (${verified.reason})` })
  const { sub, iat, exp } = verified.payload
  if (!Predicate.isString(sub) || !Predicate.isNumber(iat) || !Predicate.isNumber(exp) || exp <= iat) {
    return yield* new GrantInvalid({ message: "the host token has no owner or lifetime" })
  }
  const url = yield* Effect.try({
    try: () => new URL(token.relayUrl),
    catch: () => new GrantInvalid({ message: "the relay URL is malformed" }),
  })
  if (!(url.protocol === "wss:" || (url.protocol === "ws:" && isLoopback(url.hostname)))) {
    return yield* new GrantInvalid({ message: `the relay URL is not wss: (${url.protocol})` })
  }
  return {
    hostJwt: token.hostJwt,
    relayUrl: url.href,
    jwks,
    ownerId: sub,
    renewAt: receivedAt + ((exp - iat) * 1000) / 2,
    minDaemonVersion: token.minDaemonVersion,
  } satisfies HostGrant
})

export interface ConnectorSettings {
  readonly backoffMin: Duration.Input
  readonly backoffMax: Duration.Input
  /** ± fraction of each delay. */
  readonly jitter: number
  readonly pingInterval: Duration.Input
  /** No frame for this long and the control socket is dropped. */
  readonly silenceTimeout: Duration.Input
}

export const DEFAULT_SETTINGS: ConnectorSettings = {
  backoffMin: "1 second",
  backoffMax: "30 seconds",
  jitter: 0.3,
  pingInterval: "10 seconds",
  silenceTimeout: "30 seconds",
}

/** The delay before reconnect attempt `attempt` (1-based): doubling from the minimum to the maximum, with jitter. */
export const backoffDelay = (attempt: number, settings: ConnectorSettings, random: () => number = Math.random) => {
  const min = Duration.toMillis(Duration.fromInputUnsafe(settings.backoffMin))
  const max = Duration.toMillis(Duration.fromInputUnsafe(settings.backoffMax))
  const base = Math.min(max, min * 2 ** Math.max(0, attempt - 1))
  return Math.max(0, Math.round(base * (1 + (random() * 2 - 1) * settings.jitter)))
}

/** Where the connector is; `status` shows it. */
export type RelayState =
  | { readonly state: "connecting"; readonly attempt: number }
  | { readonly state: "online"; readonly since: number }
  | {
      readonly state: "waiting"
      readonly attempt: number
      readonly retryAt: number
      readonly lastClose: { readonly code: number | null; readonly reason: string }
    }
  | { readonly state: "revoked"; readonly reason: string }
  | { readonly state: "replaced" }

/** How the connector stopped for good. */
export type RelayEnd = Extract<RelayState, { readonly state: "revoked" | "replaced" }>

export interface ConnectorOptions {
  readonly machineId: string
  readonly keyPair: KeyPair
  /** A fresh grant from the API. */
  readonly fetchGrant: Effect.Effect<HostGrant, LoginRequired | GrantUnavailable | GrantInvalid>
  /** Serves an admitted browser connection until its channel ends. */
  readonly serve: (connection: AdmittedConnection) => Effect.Effect<void, never, Scope.Scope>
  readonly onState?: (state: RelayState) => void
  /** Called with each new grant (e.g. to compare `minDaemonVersion`). */
  readonly onGrant?: (grant: HostGrant) => void
  readonly settings?: Partial<ConnectorSettings>
}

/** How one control socket ended. */
interface ControlEnd {
  readonly synced: boolean
  readonly code: number | null
  readonly reason: string
}

/** The live connector: its state and how many browser connections it serves. */
export interface Connector {
  readonly state: Effect.Effect<RelayState>
  readonly connections: Effect.Effect<number>
  /** Runs until the machine is revoked or replaced (or the fiber is interrupted). */
  readonly run: Effect.Effect<RelayEnd>
}

/** Builds a connector; its sockets close with the scope. */
export const makeConnector = Effect.fnUntraced(function* (options: ConnectorOptions) {
  const settings = { ...DEFAULT_SETTINGS, ...options.settings }
  const stateRef = yield* Ref.make<RelayState>({ state: "connecting", attempt: 1 })
  const setState = (state: RelayState) =>
    Ref.set(stateRef, state).pipe(Effect.andThen(Effect.sync(() => options.onState?.(state))))

  // --- the host grant: renewed at half life, by whoever needs it first (one fetch at a time)
  let held: HostGrant | undefined
  const renewing = yield* Semaphore.make(1)
  const ended = yield* Deferred.make<RelayEnd>()

  const renewGrant = (force: boolean) =>
    renewing.withPermit(
      Effect.gen(function* () {
        if (!force && held !== undefined && Date.now() < held.renewAt) return held
        const grant = yield* options.fetchGrant
        held = grant
        options.onGrant?.(grant)
        return grant
      }),
    )
  /** A grant valid now: the held one, or a fresh one when it is due. */
  const currentGrant = renewGrant(false)

  const loginRequired = (error: LoginRequired) =>
    Deferred.succeed(ended, { state: "revoked", reason: error.message }).pipe(Effect.asVoid)

  // Renews ahead of time, so data sockets dial with a valid token without waiting for the API.
  const renewer = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(Duration.millis(Math.max(1000, (held?.renewAt ?? Date.now() + 5000) - Date.now())))
      yield* currentGrant.pipe(
        Effect.catchTag("LoginRequired", loginRequired),
        Effect.catch(() => Effect.sleep("30 seconds")),
      )
    }
  })

  const sockets = yield* makeHostSockets({
    machineId: options.machineId,
    keyPair: options.keyPair,
    grant: currentGrant.pipe(
      Effect.map((grant) => ({
        relayUrl: grant.relayUrl,
        hostJwt: Redacted.value(grant.hostJwt),
        ownerId: grant.ownerId,
      })),
    ),
    // A grant is always held before the first data socket opens (they are announced on the control socket).
    jwks: () => held?.jwks ?? { keys: [] },
    serve: options.serve,
  })

  // --- one control socket, from dial to close
  const silence = Duration.toMillis(Duration.fromInputUnsafe(settings.silenceTimeout))

  const controlSession = (grant: HostGrant) =>
    Effect.gen(function* () {
      const transport = yield* RelayTransport.dialRelay(grant.relayUrl, Redacted.value(grant.hostJwt)).pipe(
        Effect.result,
      )
      if (transport._tag === "Failure") {
        return {
          synced: false,
          code: transport.failure.code ?? null,
          reason: transport.failure.reason ?? "dial failed",
        } satisfies ControlEnd
      }
      const socket: RelayTransportShape = transport.success
      const end = yield* Deferred.make<ControlEnd>()
      let synced = false
      let lastFrame = Date.now()
      const finish = (code: number | null, reason: string) => Deferred.succeed(end, { synced, code, reason })

      const onFrame = (frame: string | Uint8Array) =>
        Effect.gen(function* () {
          lastFrame = Date.now()
          if (!Predicate.isString(frame) || frame === "pong") return
          const message = parseRelayControl(frame)
          if (message === null) return
          switch (message.type) {
            case "sync":
              synced = true
              yield* setState({ state: "online", since: Date.now() })
              yield* sockets.sync(message.cids)
              return
            case "connected":
              return yield* sockets.open(message.cid)
            case "disconnected":
              return yield* sockets.close(message.cid)
            case "relay_closing":
              // The relay is about to close with this code: close now (its close event can lag many seconds).
              yield* socket.close(1000, message.reason)
              yield* finish(message.code, message.reason)
              return
          }
        })

      yield* socket.inbound.pipe(
        Stream.runForEach(onFrame),
        Effect.catch((closed) => finish(closed.code ?? null, closed.reason ?? closed.message)),
        Effect.forkScoped,
      )
      yield* Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(settings.pingInterval)
          if (Date.now() - lastFrame > silence) {
            yield* socket.close(4000, "relay silent")
            return yield* finish(null, "relay silent")
          }
          yield* socket.send("ping").pipe(Effect.ignore)
        }
      }).pipe(Effect.forkScoped)
      return yield* Deferred.await(end)
    }).pipe(Effect.scoped)

  // --- the loop: dial, wait for the end, decide
  const loop = Effect.gen(function* () {
    let attempt = 1
    let refusedInARow = 0
    while (true) {
      yield* setState({ state: "connecting", attempt })
      const grant = yield* currentGrant.pipe(Effect.result)
      let close: ControlEnd
      if (grant._tag === "Failure") {
        if (grant.failure._tag === "LoginRequired")
          return { state: "revoked", reason: grant.failure.message } satisfies RelayEnd
        yield* Effect.logWarning("relay: no host token").pipe(Effect.annotateLogs({ why: grant.failure.message }))
        close = { synced: false, code: null, reason: grant.failure.message }
      } else {
        close = yield* controlSession(grant.success)
        yield* Effect.logInfo("relay: control socket closed").pipe(
          Effect.annotateLogs({ code: close.code, reason: close.reason, wasOnline: close.synced }),
        )
        if (close.code === RelayCloseCode.replaced) return { state: "replaced" } satisfies RelayEnd
        if (close.code === RelayCloseCode.unauthorized) {
          refusedInARow += 1
          if (refusedInARow >= 2)
            return { state: "revoked", reason: "the relay refused this machine" } satisfies RelayEnd
          const fresh = yield* renewGrant(true).pipe(Effect.result)
          if (fresh._tag === "Success") {
            attempt = 1
            continue
          }
          if (fresh.failure._tag === "LoginRequired")
            return { state: "revoked", reason: fresh.failure.message } satisfies RelayEnd
        } else if (close.synced) {
          refusedInARow = 0
        }
      }
      if (close.synced || isDeployClose(close.code)) attempt = 1
      const delay = backoffDelay(attempt, settings)
      yield* setState({
        state: "waiting",
        attempt,
        retryAt: Date.now() + delay,
        lastClose: { code: close.code, reason: close.reason },
      })
      yield* Effect.sleep(Duration.millis(delay))
      attempt += 1
    }
  })

  const run = Effect.gen(function* () {
    yield* Effect.forkScoped(renewer)
    const end = yield* loop.pipe(Effect.raceFirst(Deferred.await(ended)))
    yield* sockets.closeAll
    yield* setState(end)
    yield* Effect.logWarning(
      end.state === "revoked"
        ? "relay: this machine was revoked: run `impact daemon login` to register it again"
        : "relay: another impactd with this machine's credentials took over; this one stopped",
    )
    return end
  }).pipe(Effect.scoped)

  return { state: Ref.get(stateRef), connections: sockets.size, run } satisfies Connector
})
