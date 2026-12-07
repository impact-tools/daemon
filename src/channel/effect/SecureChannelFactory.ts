/**
 * Opens secure channels over a {@link RelayTransportShape} as scoped effects.
 *
 * This wraps the core channels (`src/channel/SecureChannel.ts`); it never
 * reimplements the handshake. The Effect edge adds: hello retries on a
 * `Schedule`, a handshake timeout, typed errors, an inbound `Stream`, and
 * close-on-scope-exit. Per-frame encrypt and decrypt stay synchronous core
 * calls, so this layer adds no per-record fiber work beyond the inbound pump.
 *
 * An open channel's `messages` fail with `RecordFailed` (framing `reason` and
 * the `closeCode` the core sent) when a record is rejected, and with
 * `ChannelClosed` when the transport closes.
 *
 * On a failed handshake the transport is closed before the error surfaces:
 * the client with 4002 and the failure message, the daemon with the
 * rejection's close (1008 for a hello without a protected handshake) or 1011
 * "E2EE handshake failed".
 *
 * Derived from Impact Desktop `packages/relay/src/effect/SecureChannelFactory.ts` (Apache-2.0, see
 * NOTICE). Changed: both sides name the machine and connection the channel is bound to.
 */
import { Cause, Context, Deferred, Duration, Effect, Layer, Queue, Schedule, Stream, type Scope } from "effect";

import type { KeyPair } from "../Keys.ts";
import type { RelayTransportShape } from "./RelayTransport.ts";

import {
  beginClientSecureChannel,
  openDaemonSecureChannel,
  type ChannelBinding,
  type SecureChannel as CoreSecureChannel,
  type SecureChannelEvents,
} from "../channel/SecureChannel.ts";
import { PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE } from "../channel/SecureChannelCodes.ts";
import { makeCoreTransportBridge } from "./CoreTransportBridge.ts";
import { ChannelClosed, fromCoreError, HandshakeTimeout, type ChannelError, type HandshakeError } from "./Errors.ts";

/** Handshake deadline for both sides when the layer is not configured otherwise. */
export const DEFAULT_HANDSHAKE_TIMEOUT: Duration.Input = "15 seconds";
/** Interval between identical client hellos until the daemon's ready arrives (matches the core). */
export const DEFAULT_HELLO_RETRY_INTERVAL: Duration.Input = "1 second";
/** Daemon close for a handshake that failed for any reason but rejection (as daemon ingress sends). */
const DAEMON_HANDSHAKE_FAILED_CLOSE_CODE = 1011;
const DAEMON_HANDSHAKE_FAILED_CLOSE_REASON = "E2EE handshake failed";

/** An open secure channel. Closed by the scope it was opened in. */
export interface SecureChannel {
  /** Decrypted inbound frames. Single consumer. Fails when the channel closes or a record fails. */
  readonly messages: Stream.Stream<string | ArrayBuffer, ChannelError>;
  readonly send: (data: string | ArrayBuffer) => Effect.Effect<void, ChannelClosed>;
  /** Bytes the transport will carry for `data`, including protection overhead. */
  readonly outboundWireByteLength: (data: string | ArrayBuffer) => number;
  readonly close: (code?: number, reason?: string) => Effect.Effect<void>;
  /** The wrapped core channel, for callers that bridge to callback code. */
  readonly core: CoreSecureChannel;
}

export interface OpenClientOptions extends ChannelBinding {
  readonly transport: RelayTransportShape;
  /** The daemon's static X25519 public key, base64url (`Keys.ts`). */
  readonly daemonPublicKey: string;
}

export interface OpenDaemonOptions extends ChannelBinding {
  readonly transport: RelayTransportShape;
  readonly daemonKeyPair: KeyPair;
}

export interface SecureChannelFactorySettings {
  readonly handshakeTimeout: Duration.Input;
  readonly helloRetryInterval: Duration.Input;
}

export interface SecureChannelFactoryShape {
  readonly openClient: (options: OpenClientOptions) => Effect.Effect<SecureChannel, HandshakeError, Scope.Scope>;
  readonly openDaemon: (options: OpenDaemonOptions) => Effect.Effect<SecureChannel, HandshakeError, Scope.Scope>;
}

/** Collects core channel events into a handshake signal and an inbound queue. */
const makeChannelEvents = Effect.fnUntraced(function* () {
  const opened = yield* Deferred.make<void, HandshakeError>();
  const inbound = yield* Queue.unbounded<string | ArrayBuffer, ChannelError>();
  const events: SecureChannelEvents = {
    onopen: () => {
      Deferred.doneUnsafe(opened, Effect.void);
    },
    onmessage: (data) => {
      Queue.offerUnsafe(inbound, data);
    },
    onerror: (error) => {
      if (!Deferred.isDoneUnsafe(opened)) {
        Deferred.doneUnsafe(opened, Effect.fail(fromCoreError(error, "handshake")));
        return;
      }
      const failure = fromCoreError(error);
      if (failure._tag === "ChannelClosed" || failure._tag === "RecordFailed") {
        Queue.failCauseUnsafe(inbound, Cause.fail(failure));
      }
    },
    onclose: (code, reason) => {
      const closed = new ChannelClosed({
        message: `Channel closed: ${code} ${reason}`,
        code,
        reason,
      });
      Deferred.doneUnsafe(opened, Effect.fail(closed));
      Queue.failCauseUnsafe(inbound, Cause.fail(closed));
    },
  };
  return { opened, inbound, events };
});

/** Presents an open core channel as an Effect {@link SecureChannel}; the scope closes it. */
const wrapOpenChannel = Effect.fnUntraced(function* (
  core: CoreSecureChannel,
  inbound: Queue.Queue<string | ArrayBuffer, ChannelError>,
) {
  let closed = false;
  const close = (code?: number, reason?: string) =>
    Effect.sync(() => {
      if (closed) return;
      closed = true;
      core.close(code, reason);
    });
  yield* Effect.addFinalizer(() => close());
  const channel: SecureChannel = {
    messages: Stream.fromQueue(inbound),
    send: (data) =>
      Effect.tryPromise({
        try: () => core.send(data),
        catch: (error) => {
          const failure = fromCoreError(error);
          return failure._tag === "ChannelClosed" ? failure : new ChannelClosed({ message: failure.message });
        },
      }),
    outboundWireByteLength: (data) => core.outboundWireByteLength(data),
    close,
    core,
  };
  return channel;
});

/** Builds the factory with explicit settings; `SecureChannelFactory.layer` uses the defaults. */
export const makeSecureChannelFactory = (settings: SecureChannelFactorySettings): SecureChannelFactoryShape => {
  const timeoutError = (side: string) =>
    Effect.fail(
      new HandshakeTimeout({
        message: `${side} handshake timed out after ${Duration.format(Duration.fromInputUnsafe(settings.handshakeTimeout))}`,
      }),
    );

  const openClient = Effect.fn("SecureChannelFactory.openClient")(function* (options: OpenClientOptions) {
    const bridge = yield* makeCoreTransportBridge(options.transport);
    const { opened, inbound, events } = yield* makeChannelEvents();
    const handle = yield* Effect.try({
      try: () =>
        beginClientSecureChannel(bridge.transport, {
          daemonPublicKey: options.daemonPublicKey,
          machineId: options.machineId,
          connectionId: options.connectionId,
          events,
        }),
      catch: (error) => fromCoreError(error, "handshake"),
    });
    yield* bridge.start;

    const helloLoop = Effect.sync(handle.sendHello).pipe(
      Effect.repeat(Schedule.spaced(settings.helloRetryInterval)),
      Effect.andThen(Effect.never),
    );
    yield* Deferred.await(opened).pipe(
      Effect.raceFirst(helloLoop),
      Effect.timeoutOrElse({
        duration: settings.handshakeTimeout,
        orElse: () => timeoutError("Client"),
      }),
      Effect.tapError((error) => options.transport.close(PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE, error.message)),
    );
    return yield* wrapOpenChannel(handle.channel, inbound);
  });

  const openDaemon = Effect.fn("SecureChannelFactory.openDaemon")(function* (options: OpenDaemonOptions) {
    const bridge = yield* makeCoreTransportBridge(options.transport);
    const { inbound, events } = yield* makeChannelEvents();
    // The bridge holds frames until the core installs its callbacks, so the pump may start first.
    yield* bridge.start;
    const core = yield* Effect.tryPromise({
      try: () =>
        openDaemonSecureChannel(bridge.transport, {
          daemonKeyPair: options.daemonKeyPair,
          machineId: options.machineId,
          connectionId: options.connectionId,
          events,
        }),
      catch: (error) => fromCoreError(error, "handshake"),
    }).pipe(
      Effect.timeoutOrElse({
        duration: settings.handshakeTimeout,
        orElse: () => timeoutError("Daemon"),
      }),
      Effect.tapError((error) =>
        error._tag === "SecureChannelRejected"
          ? options.transport.close(error.closeCode, error.closeReason)
          : options.transport.close(DAEMON_HANDSHAKE_FAILED_CLOSE_CODE, DAEMON_HANDSHAKE_FAILED_CLOSE_REASON),
      ),
    );
    return yield* wrapOpenChannel(core, inbound);
  });

  return { openClient, openDaemon };
};

/** Opens client and daemon secure channels. */
export class SecureChannelFactory extends Context.Service<SecureChannelFactory, SecureChannelFactoryShape>()(
  "@impact-llm/code-channel/effect/SecureChannelFactory",
) {
  /** Default settings: 15 second handshake timeout, 1 second hello retry. */
  static readonly layer = Layer.succeed(
    SecureChannelFactory,
    SecureChannelFactory.of({
      ...makeSecureChannelFactory({
        handshakeTimeout: DEFAULT_HANDSHAKE_TIMEOUT,
        helloRetryInterval: DEFAULT_HELLO_RETRY_INTERVAL,
      }),
    }),
  );

  /** Custom timeout or retry interval. */
  static readonly layerWith = (settings: SecureChannelFactorySettings) =>
    Layer.succeed(SecureChannelFactory, SecureChannelFactory.of({ ...makeSecureChannelFactory(settings) }));
}
