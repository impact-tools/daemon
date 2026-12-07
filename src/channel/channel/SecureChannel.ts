import type { SecureChannelEvents, Transport, TransportMessage } from "./Transport.ts";

/**
 * End-to-end security for relay-carried connections between a browser and a daemon.
 *
 * This is the one entrypoint both endpoints use to secure a transport. It owns the handshake,
 * retries and termination; record protection lives in `ProtectedChannel.ts`. The relay owns
 * routing and physical I/O; the daemon's admission (the signed hello that follows) owns
 * authorization.
 *
 * There is one mode: conforming Noise_NK_25519_ChaChaPoly_SHA256 bound to the daemon's static key
 * and, through the prologue, to the machine and connection ids ({@link channelPrologue}), with
 * authenticated record framing. Handshake messages travel byte-exact (base64) inside the
 * `e2ee_hello` / `e2ee_ready` JSON envelopes under `protected`. A hello without `protected` is
 * refused with the incompatible-peer close (`PROTECTED_MODE_REQUIRED_CLOSE_CODE`); a ready without
 * a valid `protected` fails the client handshake.
 *
 * Byte-level mapping:
 * - Handshake: Noise NK (25519, ChaChaPoly, SHA-256). The client's hello carries
 *   `protected: { v, message }` with Noise msg1 (base64) whose payload offers parameters
 *   (`binaryCiphertext`); the daemon's ready answers with msg2 selecting them. Unknown outer
 *   envelope fields are ignored, and a ready selecting an unoffered parameter fails the handshake.
 * - Records: each application frame is one wire record of one or more Noise transport chunks from
 *   the split cipher states (`ProtectedRecords.ts`); every chunk authenticates the frame kind,
 *   FIRST/FINAL flags and total length, so a relay cannot merge, split or truncate. Binary frames
 *   go out as raw bytes when `binaryCiphertext` was negotiated; everything else is base64 text.
 *   Nonces are reserved synchronously before any await.
 * - Failures: a failed record closes with the side's record-failure code; an identical hello retry
 *   gets the identical ready, any other hello after open closes with the re-handshake rejection
 *   code (`SecureChannelCodes.ts`). The relay's `relay_closing` notice ends the channel with the
 *   relay's code (`RelayControl.ts`).
 *
 * Derived from Impact Desktop `packages/relay/src/channel/SecureChannel.ts` (Apache-2.0, see
 * NOTICE). Changed: the prologue binds the machine and connection ids, keys are base64url, and the
 * relay's closing notice is honoured during the handshake too.
 */
import { decodeBase64, encodeBase64 } from "../Base64.ts";
import { ChannelClosed, HandshakeFailed, NoiseProtocolError, SecureChannelRejected } from "../Errors.ts";
import { isRecord } from "../Json.ts";
import { importPublicKey, type KeyPair } from "../Keys.ts";
import { createNoiseInitiator, createNoiseResponder, type NoiseHandshake } from "../noise/NoiseHandshake.ts";
import { parseRelayNotice } from "../RelayControl.ts";
import {
  channelPrologue,
  decodeParams,
  encodeParams,
  isHelloEnvelope,
  isReadyEnvelope,
  preview,
  PROTECTED_ENVELOPE_VERSION,
  type HelloEnvelope,
  type NegotiatedParams,
  type ProtectedEnvelope,
  type ReadyEnvelope,
} from "./HandshakeEnvelopes.ts";
import { ProtectedChannel } from "./ProtectedChannel.ts";
import {
  DAEMON_RECORD_FAILURE_CLOSE_CODE,
  PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE,
  PROTECTED_MODE_REQUIRED_CLOSE_CODE,
  PROTECTED_MODE_REQUIRED_CLOSE_REASON,
  PROTECTED_RECORD_FAILED_CLOSE_CODE,
  securedTextWireByteLength,
} from "./SecureChannelCodes.ts";
import { closeQuietly, decodeTransportText, plaintextByteLength } from "./TransportFrames.ts";

export type { SecureChannelEvents } from "./Transport.ts";

/** Interval between client hello retries until the daemon's ready arrives. */
const HANDSHAKE_RETRY_MS = 1000;
/** Sends queued before open; the oldest is dropped beyond this. */
const MAX_PENDING_SENDS = 200;

export interface SecureChannel {
  send(data: string | ArrayBuffer): Promise<void>;
  close(code?: number, reason?: string): void;
  isOpen(): boolean;
  /** Bytes the transport will carry for `data`, including protection overhead. */
  outboundWireByteLength(data: string | ArrayBuffer): number;
  onTransitionToOpen(cb: () => void): void;
  onClose(cb: () => void): void;
}

/** The connection a channel is bound to; both ends must name the same ids. */
export interface ChannelBinding {
  /** The machine (`mch_…`) the relay routes to. */
  readonly machineId: string;
  /** The browser connection (`conn_…`) the API minted with the ticket. */
  readonly connectionId: string;
}

export interface ClientSecureChannelOptions extends ChannelBinding {
  /** The daemon's static X25519 public key, base64url (`Keys.ts`). */
  readonly daemonPublicKey: string;
  readonly events?: SecureChannelEvents;
}

export interface DaemonSecureChannelOptions extends ChannelBinding {
  readonly daemonKeyPair: KeyPair;
  readonly events?: SecureChannelEvents;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/** A client channel whose hello has been built but whose retries the caller drives. */
export interface ClientSecureChannelHandle {
  readonly channel: SecureChannel;
  /** Sends the (identical) hello once. Send failures go to `events.onerror`, never thrown. */
  readonly sendHello: () => void;
}

/**
 * Builds the client side and its hello without sending anything or starting timers.
 * {@link openClientSecureChannel} drives it with an interval; the Effect edge drives it with a
 * `Schedule`. Throws {@link InvalidKey} for a malformed daemon key and {@link NoiseProtocolError}
 * for an unusable binding.
 */
export function beginClientSecureChannel(
  transport: Transport,
  options: ClientSecureChannelOptions,
): ClientSecureChannelHandle {
  const events = options.events ?? {};
  const daemonPublicKey = importPublicKey(options.daemonPublicKey);
  const noise = createNoiseInitiator({
    remoteStatic: daemonPublicKey,
    prologue: channelPrologue(options.machineId, options.connectionId),
  });
  const offered: NegotiatedParams = { binaryCiphertext: true };
  const msg1 = noise.writeMessage(encodeParams(offered));
  const hello: HelloEnvelope = {
    type: "e2ee_hello",
    protected: { v: PROTECTED_ENVELOPE_VERSION, message: encodeBase64(msg1) },
  };
  const helloText = JSON.stringify(hello);

  const channel = new ClientSecureChannel(transport, events, { noise, offered });

  const emitSendError = (error: unknown) => {
    events.onerror?.(error instanceof Error ? error : new Error(String(error)));
  };
  const sendHello = () => {
    try {
      const result = transport.send(helloText);
      if (result) void result.catch(emitSendError);
    } catch (error) {
      // Daemon restarts move the socket through CLOSING/CLOSED; report, never throw from timers.
      emitSendError(error);
    }
  };
  return { channel, sendHello };
}

/**
 * Secures a transport as the initiator. Resolves once the hello has been sent; `events.onopen`
 * fires when the channel is usable. Sends queued before open are flushed in order after the
 * handshake, capped at {@link MAX_PENDING_SENDS}. The hello is retried every
 * {@link HANDSHAKE_RETRY_MS} until open or closed.
 */
export async function openClientSecureChannel(
  transport: Transport,
  options: ClientSecureChannelOptions,
): Promise<SecureChannel> {
  const { channel, sendHello } = beginClientSecureChannel(transport, options);

  let retry: ReturnType<typeof setInterval> | null = null;
  const clearRetry = () => {
    if (retry) {
      clearInterval(retry);
      retry = null;
    }
  };
  channel.onTransitionToOpen(clearRetry);
  channel.onClose(clearRetry);

  sendHello();
  retry = setInterval(() => {
    if (channel.isOpen()) {
      clearRetry();
      return;
    }
    sendHello();
  }, HANDSHAKE_RETRY_MS);
  unref(retry);

  return channel;
}

interface ClientHandshakeState {
  noise: NoiseHandshake;
  offered: NegotiatedParams;
}

/**
 * Client channel: waits for the daemon's ready, completes the Noise handshake, then delegates
 * records to a {@link ProtectedChannel}.
 */
class ClientSecureChannel implements SecureChannel {
  private state: "handshaking" | "open" | "closed" = "handshaking";
  private closeNotified = false;
  private inner: ProtectedChannel | null = null;
  private pendingSends: Array<string | ArrayBuffer> = [];
  private readonly onOpenCallbacks: Array<() => void> = [];
  private readonly onCloseCallbacks: Array<() => void> = [];
  private handshake: ClientHandshakeState | null;
  private readonly transport: Transport;
  private readonly events: SecureChannelEvents;

  // Plain fields, not parameter properties: Node's type stripping loads this file as is.
  constructor(transport: Transport, events: SecureChannelEvents, handshake: ClientHandshakeState) {
    this.transport = transport;
    this.events = events;
    this.handshake = handshake;
    Object.assign(transport, {
      onmessage: (message: TransportMessage) => this.handleHandshakeMessage(message),
      onclose: (code: number, reason: string) => this.handleTransportClose(code, reason),
      onerror: (error: Error) => this.events.onerror?.(error),
    });
  }

  private handleHandshakeMessage(message: TransportMessage): void {
    if (this.state !== "handshaking" || !this.handshake) return;
    let parsed: unknown;
    try {
      if (message.isBinary) return;
      parsed = JSON.parse(decodeTransportText(message.data));
    } catch {
      return; // not handshake traffic; ignore while handshaking
    }
    const notice = parseRelayNotice(parsed);
    if (notice) {
      this.closeForRelay(notice.code, notice.reason);
      return;
    }
    if (!isRecord(parsed) || parsed.type !== "e2ee_ready") return;

    try {
      // A ready the daemon recognizably sent but that fails validation is a
      // broken or tampered handshake, never unrelated traffic to wait past.
      if (!isReadyEnvelope(parsed)) throw new NoiseProtocolError("malformed ready envelope");
      const ready: ReadyEnvelope = parsed;
      this.openProtected(ready.protected);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.events.onerror?.(err);
      this.fail(PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE, err.message);
    }
  }

  private openProtected(envelope: ProtectedEnvelope): void {
    const handshake = this.handshake!;
    if (envelope.v !== PROTECTED_ENVELOPE_VERSION) {
      throw new NoiseProtocolError("unsupported protected envelope version");
    }
    const msg2 = decodeBase64(envelope.message);
    const selected = decodeParams(handshake.noise.readMessage(msg2));
    if (selected.binaryCiphertext && !handshake.offered.binaryCiphertext) {
      throw new NoiseProtocolError("daemon selected an unoffered parameter");
    }
    const keys = handshake.noise.split();
    this.becomeOpen(
      new ProtectedChannel(this.transport, this.events, keys.send, keys.receive, selected, {
        retry: null,
        failureCloseCode: PROTECTED_RECORD_FAILED_CLOSE_CODE,
      }),
    );
  }

  private becomeOpen(inner: ProtectedChannel): void {
    this.handshake = null;
    this.inner = inner;
    this.state = "open";
    // The protected channel now owns the transport callbacks; mirror its close.
    inner.onClose(() => this.notifyClosed());
    this.events.onopen?.();
    for (const cb of this.onOpenCallbacks) cb();
    const pending = this.pendingSends;
    this.pendingSends = [];
    void (async () => {
      try {
        for (const item of pending) await inner.send(item);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        this.events.onerror?.(err);
        this.fail(PROTECTED_RECORD_FAILED_CLOSE_CODE, err.message);
      }
    })();
  }

  /** Transport closed while this wrapper still owned its callbacks (handshaking). */
  private handleTransportClose(code: number, reason: string): void {
    if (!this.closeNotified) this.events.onclose?.(code, reason);
    this.notifyClosed();
  }

  /** The relay announced its close during the handshake: report its code, close at once. */
  private closeForRelay(code: number, reason: string): void {
    this.events.onclose?.(code, reason);
    this.notifyClosed();
    closeQuietly(this.transport, 1000, reason);
  }

  private notifyClosed(): void {
    this.state = "closed";
    this.handshake = null;
    if (this.closeNotified) return;
    this.closeNotified = true;
    for (const cb of this.onCloseCallbacks) cb();
  }

  private fail(code: number, reason: string): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.handshake = null;
    closeQuietly(this.transport, code, reason);
  }

  async send(data: string | ArrayBuffer): Promise<void> {
    if (this.state === "handshaking") {
      if (this.pendingSends.length >= MAX_PENDING_SENDS) this.pendingSends.shift();
      this.pendingSends.push(data);
      return;
    }
    if (this.state !== "open" || !this.inner) throw new ChannelClosed("Channel not open");
    await this.inner.send(data);
  }

  close(code = 1000, reason = "Normal closure"): void {
    if (this.inner) {
      this.inner.close(code, reason);
    } else {
      this.transport.close(code, reason);
    }
    this.state = "closed";
    this.handshake = null;
  }

  isOpen(): boolean {
    return this.state === "open" && this.inner?.isOpen() === true;
  }

  outboundWireByteLength(data: string | ArrayBuffer): number {
    if (this.inner) return this.inner.outboundWireByteLength(data);
    // Binary ciphertext is not negotiated yet: report the base64 text size, the larger one.
    return securedTextWireByteLength(plaintextByteLength(data));
  }

  onTransitionToOpen(cb: () => void): void {
    this.onOpenCallbacks.push(cb);
  }

  onClose(cb: () => void): void {
    this.onCloseCallbacks.push(cb);
  }
}

// ---------------------------------------------------------------------------
// Daemon
// ---------------------------------------------------------------------------

/**
 * Secures a transport as the responder. Resolves once the peer's hello has been accepted and the
 * ready sent. Rejects with {@link SecureChannelRejected} when the peer's hello carries no
 * protected handshake, with {@link HandshakeFailed} or a Noise error for malformed or failed
 * handshakes (a hello for another machine or connection fails here, as its prologue differs), and
 * with {@link ChannelClosed} when the transport closes first or the relay announces its close;
 * the caller closes the socket.
 */
export async function openDaemonSecureChannel(
  transport: Transport,
  options: DaemonSecureChannelOptions,
): Promise<SecureChannel> {
  const events = options.events ?? {};
  const prologue = channelPrologue(options.machineId, options.connectionId);
  return new Promise((resolve, reject) => {
    const buffered: TransportMessage[] = [];

    const handleHello = async (message: TransportMessage): Promise<void> => {
      try {
        if (message.isBinary) throw new HandshakeFailed("Invalid hello message (binary frame)");
        const helloText = decodeTransportText(message.data);
        let parsed: unknown;
        try {
          parsed = JSON.parse(helloText);
        } catch {
          throw new HandshakeFailed(`Invalid hello message: ${preview(helloText)}`);
        }
        const notice = parseRelayNotice(parsed);
        if (notice) {
          throw new ChannelClosed(
            `Relay closed during handshake: ${notice.code} ${notice.reason}`,
            notice.code,
            notice.reason,
          );
        }
        if (isRecord(parsed) && parsed.type === "e2ee_hello" && parsed.protected === undefined) {
          throw new SecureChannelRejected(
            "client offered no protected endpoint security",
            PROTECTED_MODE_REQUIRED_CLOSE_CODE,
            PROTECTED_MODE_REQUIRED_CLOSE_REASON,
          );
        }
        if (!isHelloEnvelope(parsed)) {
          throw new HandshakeFailed(`Invalid hello message: ${preview(helloText)}`);
        }

        // Buffer traffic that arrives while the ready is in flight so an early
        // record is not mistaken for a second hello.
        Object.assign(transport, { onmessage: (next: TransportMessage) => buffered.push(next) });

        const channel = await acceptProtectedHello(transport, events, {
          daemonKeyPair: options.daemonKeyPair,
          prologue,
          hello: parsed,
          helloText,
        });

        events.onopen?.();
        // The channel now owns the transport: buffered records are decoded and a
        // buffered hello retry gets the same exact-transcript answer as a live one.
        for (const next of buffered) transport.onmessage?.(next);
        resolve(channel);
      } catch (error) {
        reject(error);
      }
    };

    Object.assign(transport, {
      onmessage: handleHello,
      onerror: (error: Error) => reject(error),
      onclose: (code: number, reason: string) =>
        reject(new ChannelClosed(`Connection closed during handshake: ${code} ${reason}`, code, reason)),
    });
  });
}

async function acceptProtectedHello(
  transport: Transport,
  events: SecureChannelEvents,
  accept: {
    daemonKeyPair: KeyPair;
    prologue: Uint8Array;
    hello: HelloEnvelope;
    helloText: string;
  },
): Promise<SecureChannel> {
  const envelope = accept.hello.protected;
  if (envelope.v !== PROTECTED_ENVELOPE_VERSION) {
    throw new NoiseProtocolError("unsupported protected envelope version");
  }
  const noise = createNoiseResponder({
    localStatic: accept.daemonKeyPair,
    prologue: accept.prologue,
  });
  const offered = decodeParams(noise.readMessage(decodeBase64(envelope.message)));
  const selected: NegotiatedParams = { binaryCiphertext: offered.binaryCiphertext };
  const msg2 = noise.writeMessage(encodeParams(selected));
  const ready: ReadyEnvelope = {
    type: "e2ee_ready",
    protected: { v: PROTECTED_ENVELOPE_VERSION, message: encodeBase64(msg2) },
  };
  const readyText = JSON.stringify(ready);
  await transport.send(readyText);
  const keys = noise.split();
  return new ProtectedChannel(transport, events, keys.send, keys.receive, selected, {
    retry: { helloText: accept.helloText, readyText },
    failureCloseCode: DAEMON_RECORD_FAILURE_CLOSE_CODE,
  });
}

function unref(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}
