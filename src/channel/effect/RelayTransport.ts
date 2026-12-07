/**
 * The physical relay socket as an Effect service.
 *
 * `inbound` is single-consumer and fails with {@link ChannelClosed} (carrying the WebSocket close
 * code and reason) when the socket closes; it never ends cleanly. Text frames arrive as `string`,
 * binary frames as `Uint8Array`, so the opcode survives. `send` fails with `ChannelClosed` once
 * the socket is gone; `close` never fails.
 *
 * WebSocket dials construct their socket through {@link RelaySocketFactory}, a
 * `Context.Reference` that defaults to the global `WebSocket` (browsers, Bun); a test overrides it
 * with `Effect.provideService`. A relay dial offers the token as a subprotocol
 * (`RelayCodes.relayProtocols`), never in the URL.
 *
 * Derived from Impact Desktop `packages/relay/src/effect/RelayTransport.ts` (Apache-2.0, see
 * NOTICE). Changed: dials take subprotocols, and the relay's dial helper presents a token.
 */
import { Cause, Context, Effect, Layer, Queue, Stream, type Scope } from "effect";
import { Socket } from "effect/socket";

import type { Transport, TransportMessage } from "../channel/Transport.ts";

import { bytesToArrayBuffer } from "../channel/TransportFrames.ts";
import { relayProtocols } from "../RelayCodes.ts";
import { ChannelClosed } from "./Errors.ts";

/**
 * Constructs the socket a WebSocket dial uses. Overridable seam: the default is
 * `globalThis.WebSocket`; tests provide another factory (for example one that records URLs).
 */
export const RelaySocketFactory = Context.Reference<Socket.WebSocketConstructor["Service"]>(
  "@impact-llm/code-channel/effect/RelaySocketFactory",
  {
    defaultValue: () => (url, options) => {
      if (options !== undefined && typeof options !== "string" && !Array.isArray(options)) {
        throw new TypeError("The global WebSocket constructor takes only protocols as options");
      }
      return new globalThis.WebSocket(url, options);
    },
  },
);

/** One frame on the wire. `string` is a text frame, `Uint8Array` a binary one. */
export type RelayFrame = string | Uint8Array;

/** What a relay socket offers the Effect edge. */
export interface RelayTransportShape {
  readonly inbound: Stream.Stream<RelayFrame, ChannelClosed>;
  readonly send: (message: RelayFrame) => Effect.Effect<void, ChannelClosed>;
  readonly close: (code: number, reason: string) => Effect.Effect<void>;
}

/** How a WebSocket dial presents itself. */
export interface DialOptions {
  /** Subprotocols to offer; {@link RelayTransport.dialRelay} offers the relay's and the bearer. */
  readonly protocols?: string | Array<string> | undefined;
}

/**
 * Adapts a core callback {@link Transport} (a `ws` socket, a browser socket, a test pair) into a
 * {@link RelayTransportShape}. Takes over its callback slots; the scope finalizer closes it with
 * 1000.
 */
const fromTransport = (transport: Transport): Effect.Effect<RelayTransportShape, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<RelayFrame, ChannelClosed>();
      let closed: ChannelClosed | null = null;
      const markClosed = (error: ChannelClosed) => {
        if (closed) return;
        closed = error;
        Queue.failCauseUnsafe(queue, Cause.fail(error));
      };
      Object.assign(transport, {
        onmessage: (message: TransportMessage) => {
          Queue.offerUnsafe(queue, typeof message.data === "string" ? message.data : new Uint8Array(message.data));
        },
        onclose: (code: number, reason: string) =>
          markClosed(new ChannelClosed({ message: `Transport closed: ${code} ${reason}`, code, reason })),
        onerror: () => {},
      });
      const shape: RelayTransportShape = {
        inbound: Stream.fromQueue(queue),
        send: (message) =>
          Effect.suspend(() => {
            if (closed) return Effect.fail(closed);
            return Effect.tryPromise({
              try: async () => {
                await transport.send(typeof message === "string" ? message : bytesToArrayBuffer(message));
              },
              catch: (error) => new ChannelClosed({ message: error instanceof Error ? error.message : String(error) }),
            });
          }),
        close: (code, reason) =>
          Effect.sync(() => {
            try {
              transport.close(code, reason);
            } catch {
              // An already-closed transport may throw; closing is best effort.
            }
          }),
      };
      return shape;
    }),
    (shape) => shape.close(1000, "Normal closure"),
  );

/** Converts a socket failure into the close the consumer sees. */
function socketErrorToClosed(error: Socket.SocketError): ChannelClosed {
  const reason = error.reason;
  if (reason._tag === "SocketCloseError") {
    return new ChannelClosed({
      message: `Transport closed: ${reason.code} ${reason.closeReason ?? ""}`.trimEnd(),
      code: reason.code,
      reason: reason.closeReason ?? "",
    });
  }
  return new ChannelClosed({ message: reason.message });
}

/**
 * Dials `url` with `effect/socket` and exposes it as a {@link RelayTransportShape}. The socket
 * comes from {@link RelaySocketFactory}. The connection lives as long as the surrounding scope;
 * the finalizer closes it. Acquisition waits for the socket to open and fails with
 * {@link ChannelClosed} when it cannot (unreachable URL, refused upgrade, open timeout). Once
 * open, a peer close surfaces on `inbound`; after `inbound` has seen it, `send` fails with the
 * same `ChannelClosed` instead of writing to a dead socket.
 */
const makeWebSocket = (
  url: string,
  options?: DialOptions,
): Effect.Effect<RelayTransportShape, ChannelClosed, Scope.Scope> =>
  Effect.gen(function* () {
    const makeSocket = yield* RelaySocketFactory;
    const socket = yield* Socket.makeWebSocket(url, { protocols: options?.protocols }).pipe(
      Effect.provideService(Socket.WebSocketConstructor, makeSocket),
    );
    const reader = yield* socket.reader.pipe(Effect.mapError(socketErrorToClosed));
    const writer = yield* socket.writer;
    let closed: ChannelClosed | null = null;
    const markClosed = (error: Socket.SocketError): ChannelClosed => {
      closed ??= socketErrorToClosed(error);
      return closed;
    };
    const shape: RelayTransportShape = {
      inbound: Stream.fromEffectRepeat(reader.pull).pipe(Stream.flattenIterable, Stream.mapError(markClosed)),
      send: (message) =>
        Effect.suspend(() => (closed ? Effect.fail(closed) : writer.write(message).pipe(Effect.mapError(markClosed)))),
      close: (code, reason) => writer.write(new Socket.CloseEvent(code, reason)).pipe(Effect.ignore),
    };
    return shape;
  });

/** Dials the relay at `url` (its `/ws` address) presenting `token` (a host or client ticket). */
const dialRelay = (url: string, token: string): Effect.Effect<RelayTransportShape, ChannelClosed, Scope.Scope> =>
  makeWebSocket(url, { protocols: relayProtocols(token) });

/** The relay socket this fiber talks over. */
export class RelayTransport extends Context.Service<RelayTransport, RelayTransportShape>()(
  "@impact-llm/code-channel/effect/RelayTransport",
) {
  /** Scoped adapter over a core callback transport. */
  static readonly fromTransport = fromTransport;

  /** Scoped WebSocket dial through `effect/socket`. */
  static readonly makeWebSocket = makeWebSocket;

  /** Scoped dial of the relay with a ticket in the subprotocols. */
  static readonly dialRelay = dialRelay;

  /** A layer over an existing core transport. */
  static readonly layerFromTransport = (transport: Transport): Layer.Layer<RelayTransport> =>
    Layer.effect(RelayTransport, fromTransport(transport));

  /** A layer that dials `url` through {@link RelaySocketFactory}. */
  static readonly layerWebSocket = (url: string, options?: DialOptions): Layer.Layer<RelayTransport, ChannelClosed> =>
    Layer.effect(RelayTransport, makeWebSocket(url, options));
}
