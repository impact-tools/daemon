/**
 * Zero's sockets inside a browser connection (`protocol/contract/ZeroFrames.ts`): each `open` record names a stream
 * and the path Zero dials; the bridge dials the daemon's zero-cache on its Unix socket with that path and protocol,
 * answers `opened`, and carries its messages (text, and zero-cache's binary pokes) both ways in `data` records, until either side sends `close` or the
 * channel ends (every stream's zero-cache socket then closes).
 *
 * Only Zero's sync path (`/sync/v<n>/connect`) is dialed; any other path, or an `open` while Zero is off or not up yet,
 * is answered with `close` {@link ZERO_UNAVAILABLE_CLOSE_CODE} (or 1008 for a path), and the browser falls back to the
 * RPCs. The admission already said who the browser is; zero-cache sees every client as the machine's owner.
 *
 * Ported from Impact Desktop (`packages/server/src/zero/ZeroBridge.ts`, Apache-2.0; see NOTICE), where every Zero
 * socket is a relay connection of its own.
 */
import { Effect, Queue, type Scope } from "effect"
import WebSocket from "ws"
import type { SecureChannel } from "../channel/effect.ts"
import {
  decodeZeroFrame,
  encodeZeroClose,
  encodeZeroMessage,
  encodeZeroOpened,
  isZeroFrameTag,
  ZERO_UNAVAILABLE_CLOSE_CODE,
  ZeroMessageAssembler,
} from "../protocol/contract/ZeroFrames.ts"
import type { AdmittedConnection } from "../relay/Admission.ts"

/** The path a Zero client dials to sync. */
const SYNC_PATH = /^\/sync\/v\d+\/connect(\?|$)/

/** Streams one connection may hold at once (a tab opens one per machine; reconnects overlap briefly). */
const MAX_STREAMS = 16

/** The close code zero-cache's socket gets for a browser's `code`: its own when it is one an app may send. */
const upstreamCloseCode = (code: number) => (code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000)

interface Stream {
  readonly upstream: WebSocket
  readonly assembler: ZeroMessageAssembler
  readonly pending: Array<string | Buffer>
  /** The browser closed it (its zero-cache close is not echoed). */
  closedByBrowser: boolean
}

/**
 * Serves the Zero records of `connection` until its scope closes. `syncSocket` is zero-cache's socket, or null while
 * Zero is off or not up.
 */
export const serveZeroBridge = Effect.fnUntraced(function* (
  connection: AdmittedConnection,
  syncSocket: () => string | null,
): Effect.fn.Return<void, never, Scope.Scope> {
  const frames = connection.frames
  if (frames === undefined) return
  const channel: SecureChannel = connection.channel
  const outbox = yield* Queue.unbounded<Uint8Array<ArrayBuffer>>()
  // One writer keeps the records in order (a message's pieces back to back).
  yield* Queue.take(outbox).pipe(
    Effect.flatMap((record) => channel.send(record.buffer)),
    Effect.forever,
    Effect.ignore,
    Effect.forkScoped,
  )
  const send = (record: Uint8Array<ArrayBuffer>) => void Queue.offerUnsafe(outbox, record)
  const streams = new Map<number, Stream>()

  const refuse = (stream: number, code: number, reason: string) => send(encodeZeroClose(stream, code, reason))

  const open = (stream: number, path: string, protocol: string) => {
    if (streams.has(stream)) return
    const socket = syncSocket()
    if (socket === null) return refuse(stream, ZERO_UNAVAILABLE_CLOSE_CODE, "zero_unavailable")
    if (!SYNC_PATH.test(path)) return refuse(stream, 1008, "not a sync path")
    if (streams.size >= MAX_STREAMS) return refuse(stream, ZERO_UNAVAILABLE_CLOSE_CODE, "too many streams")
    let upstream: WebSocket
    try {
      upstream = new WebSocket(`ws+unix://${socket}:${path}`, protocol === "" ? undefined : protocol, {
        perMessageDeflate: false,
      })
    } catch {
      return refuse(stream, ZERO_UNAVAILABLE_CLOSE_CODE, "zero_unavailable")
    }
    const entry: Stream = { upstream, assembler: new ZeroMessageAssembler(), pending: [], closedByBrowser: false }
    streams.set(stream, entry)
    upstream.on("open", () => {
      send(encodeZeroOpened(stream))
      for (const text of entry.pending.splice(0)) upstream.send(text)
    })
    upstream.on("message", (data, isBinary) => {
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
      // zero-cache sends its pokes' rows as binary messages, everything else as text.
      for (const record of encodeZeroMessage(stream, isBinary ? new Uint8Array(bytes) : bytes.toString("utf8"))) {
        send(record)
      }
    })
    upstream.on("error", () => undefined)
    upstream.on("close", (code, reason) => {
      if (streams.get(stream) === entry) streams.delete(stream)
      if (!entry.closedByBrowser) send(encodeZeroClose(stream, code === 1005 ? 1000 : code, reason.toString("utf8")))
    })
  }

  const closeStream = (stream: number, code: number, reason: string) => {
    const entry = streams.get(stream)
    if (entry === undefined) return
    entry.closedByBrowser = true
    streams.delete(stream)
    if (entry.upstream.readyState === WebSocket.CONNECTING) entry.upstream.terminate()
    else if (entry.upstream.readyState === WebSocket.OPEN) entry.upstream.close(upstreamCloseCode(code), reason)
  }

  const stop = frames.listen(isZeroFrameTag, ({ tag, data }) => {
    const frame = decodeZeroFrame(tag, data)
    if (frame === undefined) return
    switch (frame.type) {
      case "open":
        return open(frame.stream, frame.path, frame.protocol)
      case "data": {
        const entry = streams.get(frame.stream)
        if (entry === undefined) return
        const message = entry.assembler.push(frame.piece, frame.last, frame.binary)
        if (message === undefined) return
        const outgoing = typeof message === "string" ? message : Buffer.from(message)
        if (entry.upstream.readyState === WebSocket.OPEN) entry.upstream.send(outgoing)
        else entry.pending.push(outgoing)
        return
      }
      case "close":
        return closeStream(frame.stream, frame.code, frame.reason)
      case "opened":
        return
    }
  })

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stop()
      for (const stream of [...streams.keys()]) closeStream(stream, 1001, "channel closed")
    }),
  )
})
