/**
 * The daemon's data sockets: one per browser connection (`cid`) the relay announces on the control socket. Each is a
 * WSS to `<relay>/ws?cid=<cid>` with the host token, then the daemon's side of the Noise NK handshake (bound to the
 * machine and the connection), then the admission (`Admission.ts`), then whatever serves the connection.
 *
 * A data socket's close code is the relay's or the browser's: it ends that one connection and never says anything
 * about the machine (only the control socket's codes do, `Connector.ts`). The relay passes a browser's close with one
 * of its own codes on as 1001, and a drop-clients (revoke) reaches the data socket as 1001 too; 1006 after a deploy
 * ends the connection the same way. The browser reconnects with a fresh ticket, and the relay announces it again.
 */
import { Cause, Effect, Exit, FiberMap, type Scope } from "effect"
import { CONNECTION_ID_PARAM, type Jwks, type KeyPair } from "../channel/index.ts"
import {
  DEFAULT_HANDSHAKE_TIMEOUT,
  DEFAULT_HELLO_RETRY_INTERVAL,
  makeSecureChannelFactory,
  RelayTransport,
} from "../channel/effect.ts"
import { type AdmittedConnection, admit } from "./Admission.ts"

const channels = makeSecureChannelFactory({
  handshakeTimeout: DEFAULT_HANDSHAKE_TIMEOUT,
  helloRetryInterval: DEFAULT_HELLO_RETRY_INTERVAL,
})

/** What a data socket needs from the connector at the moment it opens. */
export interface DataSocketContext {
  readonly machineId: string
  readonly keyPair: KeyPair
  /** The relay's `/ws` address and a host token valid now (renewed by the connector when due). */
  readonly grant: Effect.Effect<
    { readonly relayUrl: string; readonly hostJwt: string; readonly ownerId: string },
    unknown
  >
  readonly jwks: () => Jwks
  /** Serves an admitted connection; it is interrupted when the channel ends. */
  readonly serve: (connection: AdmittedConnection) => Effect.Effect<void, never, Scope.Scope>
}

/** `<relay>/ws?cid=<cid>`. */
export const dataSocketUrl = (relayUrl: string, cid: string) => {
  const url = new URL(relayUrl)
  url.searchParams.set(CONNECTION_ID_PARAM, cid)
  return url.href
}

/**
 * Opens, admits and serves connection `cid` until its channel ends. Never fails: what went wrong is logged (codes and
 * reasons only, never a token or a record).
 */
export const runDataSocket = (context: DataSocketContext, cid: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const grant = yield* context.grant
    const transport = yield* RelayTransport.dialRelay(dataSocketUrl(grant.relayUrl, cid), grant.hostJwt)
    const channel = yield* channels.openDaemon({
      transport,
      daemonKeyPair: context.keyPair,
      machineId: context.machineId,
      connectionId: cid,
    })
    const connection = yield* admit(channel, {
      ownerId: grant.ownerId,
      machineId: context.machineId,
      connectionId: cid,
      jwks: context.jwks,
    })
    yield* Effect.logInfo("relay: connection admitted").pipe(Effect.annotateLogs({ cid, client: connection.label }))
    const end = yield* context.serve(connection).pipe(Effect.andThen(Effect.never), Effect.raceFirst(connection.ended))
    yield* Effect.logInfo("relay: connection ended").pipe(
      Effect.annotateLogs({ cid, code: end._tag === "ChannelClosed" ? (end.code ?? null) : (end.closeCode ?? null) }),
    )
  }).pipe(
    Effect.scoped,
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
        ? Effect.logInfo("relay: connection not served").pipe(
            Effect.annotateLogs({ cid, why: describeFailure(exit.cause) }),
          )
        : Effect.void,
    ),
    Effect.ignore,
  )

/** A failure's tag and close code or reason, nothing more. */
const describeFailure = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause) as { readonly _tag?: unknown; readonly code?: unknown; readonly reason?: unknown }
  const tag = typeof error?._tag === "string" ? error._tag : "Defect"
  const detail =
    typeof error?.code === "number" ? ` ${error.code}` : typeof error?.reason === "string" ? ` ${error.reason}` : ""
  return `${tag}${detail}`
}

/** The live data sockets by connection id. */
export interface HostSockets {
  /** Opens `cid`, replacing a socket of the same id. */
  readonly open: (cid: string) => Effect.Effect<void>
  readonly close: (cid: string) => Effect.Effect<void>
  /** Keeps exactly `cids` (after a control socket's `sync`): closes the others, opens the missing ones. */
  readonly sync: (cids: ReadonlyArray<string>) => Effect.Effect<void>
  readonly closeAll: Effect.Effect<void>
  readonly size: Effect.Effect<number>
}

/** The data sockets of one daemon, closed with the scope. */
export const makeHostSockets = Effect.fnUntraced(function* (context: DataSocketContext) {
  const map = yield* FiberMap.make<string>()
  const open = (cid: string) => FiberMap.run(map, cid, runDataSocket(context, cid)).pipe(Effect.asVoid)
  const close = (cid: string) => FiberMap.remove(map, cid)
  const sync = (cids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const live = new Set<string>()
      for (const [cid] of map) live.add(cid)
      for (const cid of live) if (!cids.includes(cid)) yield* close(cid)
      for (const cid of cids) if (!live.has(cid)) yield* open(cid)
    })
  return { open, close, sync, closeAll: FiberMap.clear(map), size: FiberMap.size(map) } satisfies HostSockets
})
