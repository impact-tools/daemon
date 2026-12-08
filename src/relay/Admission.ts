/**
 * Who may use this machine through a channel: the browser's first record inside the channel is a hello carrying an
 * admission the API signed (`Claims.ts`: audience `impact-code-daemon`, at most 5 minutes). The daemon checks its
 * signature against the API's keys (from the last host token) and that it names this machine's owner, this machine
 * and this connection. A channel without a valid admission is closed with `ADMISSION_REFUSED_CLOSE_CODE`; nothing is
 * served on it.
 */
import { Effect, Schema, type Scope } from "effect"
import type { Socket } from "effect/socket"
import { type Jwks, verifyAdmission } from "../channel/index.ts"
import { acceptRpcSocket, type ChannelError, type SecureChannel, refuseAdmission } from "../channel/effect.ts"
import { type FrameRouter, makeFrameRouter } from "./Frames.ts"

/** A browser connection that passed admission: what a server of `CodeRpcs` runs on. */
export interface AdmittedConnection {
  readonly connectionId: string
  /** The signed-in user (always the machine's owner). */
  readonly userId: string
  /** What the admission calls the browser ("Chrome on macOS"). */
  readonly label: string
  /** The RPC byte stream inside the channel. */
  readonly socket: Socket.Socket
  readonly channel: SecureChannel
  /** Succeeds once the channel closes or fails a record. */
  readonly ended: Effect.Effect<ChannelError>
  /** The channel's tagged records that are not RPC (Zero's, `Frames.ts`); absent on connections tests make by hand. */
  readonly frames?: FrameRouter | undefined
}

export class AdmissionRefused extends Schema.TaggedError<AdmissionRefused>()("AdmissionRefused", {
  connectionId: Schema.String,
  reason: Schema.String,
}) {}

export interface AdmissionContext {
  readonly ownerId: string
  readonly machineId: string
  readonly connectionId: string
  /** The API's current keys (they rotate: read at the moment of the check). */
  readonly jwks: () => Jwks
}

/**
 * Waits for the hello on an open channel and checks its admission. Fails with {@link AdmissionRefused} after closing
 * the channel when there is no hello or the admission does not hold. The reason is a short code, never the token.
 */
export const admit = Effect.fnUntraced(function* (
  channel: SecureChannel,
  context: AdmissionContext,
): Effect.fn.Return<AdmittedConnection, AdmissionRefused, Scope.Scope> {
  const frames = makeFrameRouter()
  const accepted = yield* acceptRpcSocket(channel, { onFrame: frames.dispatch }).pipe(
    Effect.mapError(() => new AdmissionRefused({ connectionId: context.connectionId, reason: "no_hello" })),
  )
  const check = yield* Effect.promise(() =>
    verifyAdmission(accepted.admission, context.jwks(), {
      ownerId: context.ownerId,
      machineId: context.machineId,
      connectionId: context.connectionId,
    }),
  )
  if (!check.ok) {
    yield* refuseAdmission(channel, `admission refused: ${check.reason}`)
    return yield* new AdmissionRefused({ connectionId: context.connectionId, reason: check.reason })
  }
  return {
    connectionId: context.connectionId,
    userId: check.claims.sub,
    label: check.claims.label,
    socket: accepted.socket,
    channel,
    ended: accepted.ended,
    frames,
  }
})
