/**
 * Effect RPC over an open {@link SecureChannel}: SecureChannel → `Socket` → `RpcClient` /
 * `RpcServer`.
 *
 * What travels inside the channel, record by record:
 *
 * 1. The browser's first record is the hello, a text frame `{"type":"hello","v":1,"admission":…}`
 *    carrying the admission the API signed (`Claims.ts`). The daemon reads it with
 *    {@link acceptRpcSocket}, checks it (`verifyAdmission`) and either serves RPC or closes with
 *    `ADMISSION_REFUSED_CLOSE_CODE` ({@link refuseAdmission}). No welcome comes back: the first
 *    RPC answer is the welcome, the close is the refusal.
 * 2. Everything after is binary frames whose first byte says what they carry. `0x40` frames carry
 *    the RPC byte stream (`RpcSerialization.layerSchemaBinary`, {@link CodeRpcSerialization}),
 *    cut into pieces of at most {@link MAX_RPC_FRAME_BYTES}: SchemaBinary frames its own
 *    messages, so a piece boundary means nothing and one large answer never meets the relay's
 *    frame limit. A message's pieces go out back to back, never between another's. Other tags (terminal `0x01`-`0x05`, files `0x10`-`0x12`, later) go to
 *    `onFrame`; nothing in the MVP sends them.
 *
 * The socket ends when the channel does: its reader fails with `SocketCloseError` carrying the
 * channel's close code (the relay's or the peer's), so `RpcClient` fails its calls and `RpcServer`
 * drops the client. The client protocol never redials (a dead channel needs a new ticket and a new
 * handshake, which is the connection manager's job).
 */
import {
  Cause,
  Deferred,
  Effect,
  Layer,
  Queue,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  type Duration,
  type Scope,
} from "effect";
import { unixPathAddress } from "effect/net/NetAddress";
import { RpcClient, RpcSerialization, RpcServer } from "effect/rpc";
import { Socket, SocketServer } from "effect/socket";

import type { ChannelClosed, ChannelError } from "./Errors.ts";
import type { SecureChannel } from "./SecureChannelFactory.ts";

import { ADMISSION_REFUSED_CLOSE_CODE } from "../channel/SecureChannelCodes.ts";

/** First byte of a binary frame that carries a piece of the RPC byte stream. */
export const RPC_FRAME_TAG = 0x40;
/** Largest RPC piece per frame (the relay closes frames over 4 MiB with 1009). */
export const MAX_RPC_FRAME_BYTES = 256 * 1024;
/** How long the daemon waits for the hello after the handshake. */
export const DEFAULT_HELLO_TIMEOUT: Duration.Input = "10 seconds";
/** Version of the hello frame. */
export const HELLO_VERSION = 1;

/** The serialization both ends of `CodeRpcs` use. */
export const CodeRpcSerialization: Layer.Layer<RpcSerialization.RpcSerialization> =
  RpcSerialization.layerSchemaBinary();

const HelloFrame = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("hello"),
    v: Schema.Literal(HELLO_VERSION),
    admission: Schema.String,
  }),
);
const decodeHello = Schema.decodeUnknownEffect(HelloFrame);
const encodeHello = Schema.encodeSync(HelloFrame);

/** The daemon got no usable hello; the channel was closed with `ADMISSION_REFUSED_CLOSE_CODE`. */
export class HelloFailed extends Schema.TaggedError<HelloFailed>()("HelloFailed", {
  message: Schema.String,
}) {}

/** A binary frame with a tag other than {@link RPC_FRAME_TAG}: its tag and the bytes after it. */
export interface TaggedFrame {
  readonly tag: number;
  readonly data: Uint8Array;
}

export interface RpcSocketOptions {
  /** Receives binary frames of other tags. Without it they are dropped. */
  readonly onFrame?: ((frame: TaggedFrame) => void) | undefined;
}

/** A demultiplexed channel: the RPC socket, the first text frame (the hello), and its end. */
interface ChannelFrames {
  readonly socket: Socket.Socket;
  readonly firstText: Deferred.Deferred<string, ChannelError>;
  readonly ended: Effect.Effect<ChannelError>;
}

/** Converts the end of a channel into the close the RPC protocols understand. */
function closedSocket(error: ChannelError): Socket.SocketError {
  const code = error._tag === "ChannelClosed" ? error.code : error.closeCode;
  const closeReason = error._tag === "ChannelClosed" ? error.reason : error.message;
  return new Socket.SocketError({
    reason: new Socket.SocketCloseError({ code: code ?? 1006, closeReason: closeReason ?? "" }),
  });
}

function writeFailed(error: ChannelClosed): Socket.SocketError {
  return new Socket.SocketError({
    reason:
      error.code === undefined
        ? new Socket.SocketWriteError({ cause: error })
        : new Socket.SocketCloseError({ code: error.code, closeReason: error.reason ?? "" }),
  });
}

/** One binary frame per RPC piece: the tag, then up to {@link MAX_RPC_FRAME_BYTES} of the stream. */
function rpcFrames(bytes: Uint8Array): Array<ArrayBuffer> {
  const frames: Array<ArrayBuffer> = [];
  for (let offset = 0; offset < bytes.byteLength; offset += MAX_RPC_FRAME_BYTES) {
    const piece = bytes.subarray(offset, offset + MAX_RPC_FRAME_BYTES);
    const frame = new Uint8Array(piece.byteLength + 1);
    frame[0] = RPC_FRAME_TAG;
    frame.set(piece, 1);
    frames.push(frame.buffer);
  }
  return frames;
}

const textEncoder = new TextEncoder();

/**
 * Starts the one consumer of `channel.messages` in the current scope and routes its frames: RPC
 * pieces to the socket's reader, other tags to `onFrame`, the first text frame to `firstText`
 * (later text frames are dropped).
 */
const demultiplex = Effect.fnUntraced(function* (channel: SecureChannel, options: RpcSocketOptions) {
  const rpc = yield* Queue.unbounded<Uint8Array, Socket.SocketError>();
  const firstText = yield* Deferred.make<string, ChannelError>();
  const ended = yield* Deferred.make<ChannelError>();

  const route = (message: string | ArrayBuffer) => {
    if (typeof message === "string") {
      Deferred.doneUnsafe(firstText, Effect.succeed(message));
      return;
    }
    const bytes = new Uint8Array(message);
    if (bytes.byteLength === 0) return;
    const tag = bytes[0]!;
    if (tag === RPC_FRAME_TAG) {
      if (bytes.byteLength > 1) Queue.offerUnsafe(rpc, bytes.subarray(1));
      return;
    }
    options.onFrame?.({ tag, data: bytes.subarray(1) });
  };

  yield* channel.messages.pipe(
    Stream.runForEach((message) => Effect.sync(() => route(message))),
    Effect.catch((error) =>
      Effect.sync(() => {
        Deferred.doneUnsafe(firstText, Effect.fail(error));
        Deferred.doneUnsafe(ended, Effect.succeed(error));
        Queue.failCauseUnsafe(rpc, Cause.fail(closedSocket(error)));
      }),
    ),
    Effect.forkScoped,
  );

  const send = (frame: ArrayBuffer) => channel.send(frame).pipe(Effect.mapError(writeFailed));
  // The RPC byte stream depends on order, and `RpcClient` (every caller, the pinger) and
  // `RpcServer` (every handler) write from many fibers at once: one message's pieces go out
  // together, or a second message's pieces would land between them.
  const writeLock = yield* Semaphore.make(1);
  const writer: Socket.Writer = {
    write: (chunk) => {
      if (Socket.isCloseEvent(chunk)) return channel.close(chunk.code, chunk.reason);
      const bytes = typeof chunk === "string" ? textEncoder.encode(chunk) : chunk;
      return writeLock.withPermit(Effect.forEach(rpcFrames(bytes), send, { discard: true }));
    },
    writeAll: (chunks) => Effect.forEach(chunks, (chunk) => writer.write(chunk), { discard: true }),
  };

  const socket = Socket.make({
    // One connection only: closing the reader's scope ends it, which also fails a pull that is
    // waiting (the `Socket` contract), instead of leaving it suspended.
    reader: Effect.acquireRelease(
      Effect.succeed<Socket.Reader>({
        pull: Queue.takeAll(rpc),
        upgrade: Socket.SocketUpgradeError.unsupported,
      }),
      () =>
        Effect.sync(() => {
          Queue.failCauseUnsafe(
            rpc,
            Cause.fail(
              new Socket.SocketError({
                reason: new Socket.SocketCloseError({ code: 1000, closeReason: "reader closed" }),
              }),
            ),
          );
        }),
    ),
    writer: Effect.succeed(writer),
  });

  return { socket, firstText, ended: Deferred.await(ended) } satisfies ChannelFrames;
});

/**
 * Browser side: sends the hello with `admission` as the channel's first record, then returns the
 * socket the RPC client runs over ({@link layerClientProtocol}). Its scope owns the frame pump.
 */
export const makeClientRpcSocket = Effect.fnUntraced(function* (
  channel: SecureChannel,
  options: RpcSocketOptions & { readonly admission: string },
): Effect.fn.Return<Socket.Socket, ChannelClosed, Scope.Scope> {
  yield* channel.send(encodeHello({ type: "hello", v: HELLO_VERSION, admission: options.admission }));
  const { socket } = yield* demultiplex(channel, options);
  return socket;
});

/** What the daemon learns from a hello, and the socket to serve RPC over once it accepts it. */
export interface AcceptedRpcSocket {
  /** The admission token, not yet verified: the caller runs `verifyAdmission` on it. */
  readonly admission: string;
  readonly socket: Socket.Socket;
  /**
   * Succeeds with the channel's end once it closes or fails a record. A per-connection
   * `RpcServer` lives until then: race its layer against this.
   */
  readonly ended: Effect.Effect<ChannelError>;
}

/**
 * Daemon side: waits for the hello (the channel's first record) and returns its admission and the
 * RPC socket. RPC frames that arrive meanwhile wait in the socket. Fails with
 * {@link HelloFailed}, after closing the channel with `ADMISSION_REFUSED_CLOSE_CODE`, when the
 * first record is not a hello or none arrives within `helloTimeout`; a channel that ends first
 * fails the same way.
 */
export const acceptRpcSocket = Effect.fnUntraced(function* (
  channel: SecureChannel,
  options: RpcSocketOptions & { readonly helloTimeout?: Duration.Input | undefined } = {},
): Effect.fn.Return<AcceptedRpcSocket, HelloFailed, Scope.Scope> {
  const { socket, firstText, ended } = yield* demultiplex(channel, options);
  const admission = yield* Deferred.await(firstText).pipe(
    Effect.mapError((error) => new HelloFailed({ message: `Channel ended before the hello: ${error.message}` })),
    Effect.flatMap((text) =>
      decodeHello(text).pipe(
        Effect.map((hello) => hello.admission),
        Effect.mapError(() => new HelloFailed({ message: "The first record was not a hello" })),
      ),
    ),
    Effect.timeoutOrElse({
      duration: options.helloTimeout ?? DEFAULT_HELLO_TIMEOUT,
      orElse: () => Effect.fail(new HelloFailed({ message: "No hello arrived in time" })),
    }),
    Effect.tapError((error) => refuseAdmission(channel, error.message)),
  );
  return { admission, socket, ended };
});

/** Closes the channel with `ADMISSION_REFUSED_CLOSE_CODE`: the browser needs a new ticket. */
export const refuseAdmission = (channel: SecureChannel, reason: string): Effect.Effect<void> =>
  channel.close(ADMISSION_REFUSED_CLOSE_CODE, reason.slice(0, 120));

/**
 * The `RpcClient.Protocol` over a client RPC socket. It never redials: a closed channel fails
 * every call, and the caller opens a new channel. Needs {@link CodeRpcSerialization}.
 */
export const layerClientProtocol = (
  socket: Socket.Socket,
  options?: {
    readonly pingInterval?: Duration.Input | undefined;
    readonly pingTimeout?: Duration.Input | undefined;
  },
): Layer.Layer<RpcClient.Protocol, never, RpcSerialization.RpcSerialization> =>
  RpcClient.layerProtocolSocket({ ...options, retryPolicy: Schedule.recurs(0) }).pipe(
    Layer.provide(Layer.succeed(Socket.Socket, socket)),
  );

/**
 * The `RpcServer.Protocol` serving one accepted RPC socket: a `SocketServer` that runs its handler
 * on this one socket. A daemon builds one server per connection, so handlers can be given the
 * connection's admission. Needs {@link CodeRpcSerialization}.
 */
export const layerServerProtocol = (
  socket: Socket.Socket,
  connectionId: string,
): Layer.Layer<RpcServer.Protocol, never, RpcSerialization.RpcSerialization> =>
  RpcServer.layerProtocolSocketServer.pipe(
    Layer.provide(
      Layer.succeed(SocketServer.SocketServer, {
        address: unixPathAddress(`code-channel/${connectionId}`),
        // The server outlives its one client; the daemon ends it with the channel (`ended`).
        run: (handler) => handler(socket).pipe(Effect.orDie, Effect.andThen(Effect.never)),
      }),
    ),
  );
