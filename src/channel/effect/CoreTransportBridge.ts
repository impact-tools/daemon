/**
 * Presents a {@link RelayTransportShape} as the core callback {@link Transport}
 * the sans-IO channels run over.
 *
 * Frames that arrive while no `onmessage` handler is installed are queued and
 * delivered, in order, once a handler is set; a close that arrives before
 * `onclose` is set is replayed likewise. This lets the channels install their
 * callbacks whenever they like without dropping the first frame.
 *
 * Derived from Impact Desktop `packages/relay/src/effect/CoreTransportBridge.ts` (Apache-2.0, see
 * NOTICE).
 */
import { Cause, Effect, Exit, Stream, type Scope } from "effect";

import type { Transport, TransportMessage } from "../channel/Transport.ts";
import type { ChannelClosed } from "./Errors.ts";
import type { RelayFrame, RelayTransportShape } from "./RelayTransport.ts";

import { bytesToArrayBuffer } from "../channel/TransportFrames.ts";
import { ChannelClosed as CoreChannelClosed } from "../Errors.ts";

/** Close code reported when inbound ended without a close (RFC 6455 "abnormal closure"). */
const ABNORMAL_CLOSE_CODE = 1006;

/** A bridged transport plus the effect that starts pumping inbound frames into it. */
interface CoreTransportBridge {
  readonly transport: Transport;
  /** Forks the inbound pump into the current scope. Call after the channel exists. */
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}

/**
 * Builds the bridge. Sends and closes run on forked fibers so core code stays
 * synchronous. A failed send rejects with the core `ChannelClosed`, so
 * `fromCoreError` reports it as `ChannelClosed` in either phase.
 */
export const makeCoreTransportBridge = Effect.fnUntraced(function* (relay: RelayTransportShape) {
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);

  let onmessage: Transport["onmessage"] = null;
  let onclose: Transport["onclose"] = null;
  const pendingFrames: TransportMessage[] = [];
  let pendingClose: { code: number; reason: string } | null = null;

  const flush = () => {
    // A handler may replace itself (the daemon swaps in its channel), so re-read it per frame.
    for (let handler = onmessage; handler && pendingFrames.length > 0; handler = onmessage) {
      handler(pendingFrames.shift()!);
    }
    if (onclose && pendingClose && pendingFrames.length === 0) {
      const close = pendingClose;
      pendingClose = null;
      onclose(close.code, close.reason);
    }
  };

  const deliver = (frame: RelayFrame) => {
    pendingFrames.push(
      typeof frame === "string"
        ? { data: frame, isBinary: false }
        : { data: bytesToArrayBuffer(frame), isBinary: true },
    );
    flush();
  };

  const deliverClose = (code: number, reason: string) => {
    pendingClose = { code, reason };
    flush();
  };

  const transport: Transport = {
    get onmessage() {
      return onmessage;
    },
    set onmessage(handler) {
      onmessage = handler;
      if (handler) queueMicrotask(flush);
    },
    get onclose() {
      return onclose;
    },
    set onclose(handler) {
      onclose = handler;
      if (handler) queueMicrotask(flush);
    },
    onerror: null,
    send(data: string | ArrayBuffer): Promise<void> {
      const frame: RelayFrame = typeof data === "string" ? data : new Uint8Array(data);
      return new Promise((resolve, reject) => {
        const fiber = runFork(relay.send(frame));
        fiber.addObserver((exit) => {
          if (Exit.isSuccess(exit)) resolve();
          else reject(closedFromExit(exit));
        });
      });
    },
    close(code?: number, reason?: string): void {
      runFork(relay.close(code ?? 1000, reason ?? ""));
    },
  };

  const start = relay.inbound.pipe(
    Stream.runForEach((frame) => Effect.sync(() => deliver(frame))),
    Effect.matchCause({
      onSuccess: () => deliverClose(ABNORMAL_CLOSE_CODE, ""),
      onFailure: (cause) => {
        const closed = cause.reasons.find(Cause.isFailReason)?.error;
        deliverClose(closed?.code ?? ABNORMAL_CLOSE_CODE, closed?.reason ?? "");
      },
    }),
    Effect.forkScoped,
    Effect.asVoid,
  );

  return { transport, start } satisfies CoreTransportBridge;
});

function closedFromExit(exit: Exit.Exit<unknown, ChannelClosed>): CoreChannelClosed {
  const closed = Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason)?.error : undefined;
  return new CoreChannelClosed(closed?.message ?? "Transport send failed", closed?.code, closed?.reason);
}
