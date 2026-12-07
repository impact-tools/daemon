import type { CipherState } from "../noise/CipherState.ts";
import type { SecureChannel } from "./SecureChannel.ts";
import type { SecureChannelEvents, Transport, TransportMessage } from "./Transport.ts";

/**
 * Protected records over an open transport, after the Noise handshake.
 *
 * Every inbound record is authenticated and framing-checked before delivery; any failure is
 * reported to `events.onerror` as a core `RecordFailed` (carrying the framing reason and the close
 * code), then closes the channel and clears the keys. The per-frame encrypt and decrypt are
 * synchronous so nonces are reserved before any await.
 *
 * Derived from Impact Desktop `packages/relay/src/channel/ProtectedChannel.ts` (Apache-2.0, see
 * NOTICE). Changed: dependency-free base64, and the relay's closing notice ends the channel with
 * the relay's code instead of failing it.
 */
import { decodeBase64, encodeBase64 } from "../Base64.ts";
import { ChannelClosed, ProtectedRecordError, RecordFailed } from "../Errors.ts";
import { decodeProtectedRecord, encodeProtectedRecord, protectedRecordByteLength } from "../ProtectedRecords.ts";
import { parseHandshakeEnvelope, type HandshakeTraffic, type NegotiatedParams } from "./HandshakeEnvelopes.ts";
import {
  REHANDSHAKE_MISMATCH_CLOSE_REASON,
  REHANDSHAKE_REJECTION_CODE,
  securedTextWireByteLength,
} from "./SecureChannelCodes.ts";
import {
  bytesToArrayBuffer,
  closeQuietly,
  decodeTransportText,
  plaintextByteLength,
  requireArrayBuffer,
} from "./TransportFrames.ts";

/** Daemon side only: the exact transcript used to answer identical hello retries. */
interface DaemonRetryTranscript {
  helloText: string;
  readyText: string;
}

/** How this side of the channel behaves on retries and failures. */
interface ProtectedChannelRole {
  /** Daemon side only: exact transcript used to answer identical retries. */
  retry: DaemonRetryTranscript | null;
  failureCloseCode: number;
}

/** An open protected channel. Takes over the transport's callbacks on construction. */
export class ProtectedChannel implements SecureChannel {
  private state: "open" | "closed" = "open";
  private closeNotified = false;
  private readonly onCloseCallbacks: Array<() => void> = [];
  private readonly transport: Transport;
  private readonly events: SecureChannelEvents;
  private readonly sender: CipherState;
  private readonly receiver: CipherState;
  private readonly params: NegotiatedParams;
  private readonly role: ProtectedChannelRole;

  // Plain fields, not parameter properties: Node's type stripping loads this file as is.
  constructor(
    transport: Transport,
    events: SecureChannelEvents,
    sender: CipherState,
    receiver: CipherState,
    params: NegotiatedParams,
    role: ProtectedChannelRole,
  ) {
    this.transport = transport;
    this.events = events;
    this.sender = sender;
    this.receiver = receiver;
    this.params = params;
    this.role = role;
    Object.assign(transport, {
      onmessage: (message: TransportMessage) => this.handleMessage(message),
      onclose: (code: number, reason: string) => {
        this.markClosed();
        this.notifyClose(code, reason);
      },
      onerror: (error: Error) => this.events.onerror?.(error),
    });
  }

  private async handleMessage(message: TransportMessage): Promise<void> {
    if (this.state !== "open") return;
    try {
      const handshake = !message.isBinary ? parseHandshakeEnvelope(message.data) : null;
      if (handshake) {
        await this.handleHandshakeTraffic(handshake);
        return;
      }
      const record = message.isBinary
        ? new Uint8Array(requireArrayBuffer(message.data))
        : decodeBase64(decodeTransportText(message.data));
      const frame = decodeProtectedRecord(record, this.receiver);
      const plaintext =
        frame.kind === "text"
          ? new TextDecoder("utf-8", { fatal: true }).decode(frame.data)
          : bytesToArrayBuffer(frame.data);
      this.events.onmessage?.(plaintext);
    } catch (error) {
      this.fail(this.role.failureCloseCode, error);
    }
  }

  private async handleHandshakeTraffic(handshake: HandshakeTraffic): Promise<void> {
    if (handshake.kind === "relay_closing") {
      this.closeForRelay(handshake.code, handshake.reason);
      return;
    }
    if (handshake.kind === "ready") return; // client ignores duplicate ready after open
    if (!this.role.retry) return; // a client never answers hellos
    if (handshake.text === this.role.retry.helloText) {
      await this.transport.send(this.role.retry.readyText);
      return;
    }
    this.fail(REHANDSHAKE_REJECTION_CODE, new Error(REHANDSHAKE_MISMATCH_CLOSE_REASON));
  }

  async send(data: string | ArrayBuffer): Promise<void> {
    if (this.state !== "open") throw new ChannelClosed("Channel not open");
    const kind = typeof data === "string" ? "text" : "binary";
    const frame = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
    let wire: Uint8Array;
    try {
      // Synchronous up to here: the nonce is reserved before any await.
      wire = encodeProtectedRecord(kind, frame, this.sender);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.fail(this.role.failureCloseCode, err);
      throw err;
    }
    if (this.params.binaryCiphertext && kind === "binary") {
      await this.transport.send(bytesToArrayBuffer(wire));
      return;
    }
    await this.transport.send(encodeBase64(wire));
  }

  outboundWireByteLength(data: string | ArrayBuffer): number {
    const plaintextBytes = plaintextByteLength(data);
    if (this.params.binaryCiphertext && typeof data !== "string") {
      return protectedRecordByteLength(plaintextBytes);
    }
    return securedTextWireByteLength(plaintextBytes);
  }

  close(code = 1000, reason = "Normal closure"): void {
    this.markClosed();
    this.transport.close(code, reason);
  }

  /**
   * Reports `cause` as a {@link RecordFailed} with `code`, then closes the transport with `code`
   * and the cause's message (wire-visible, unchanged).
   */
  private fail(code: number, cause: unknown): void {
    if (this.state !== "open") return;
    const message = cause instanceof Error ? cause.message : String(cause);
    const reason = cause instanceof ProtectedRecordError ? cause.reason : undefined;
    this.markClosed();
    try {
      this.events.onerror?.(new RecordFailed(message, code, reason));
    } catch {
      // A throwing consumer callback must not keep the channel open.
    }
    closeQuietly(this.transport, code, message);
  }

  /**
   * The relay announced it is closing the socket: report its code now and close our end at once,
   * with 1000 (the one code a browser may send besides 3000-4999).
   */
  private closeForRelay(code: number, reason: string): void {
    this.markClosed();
    this.notifyClose(code, reason);
    closeQuietly(this.transport, 1000, reason);
  }

  private notifyClose(code: number, reason: string): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.events.onclose?.(code, reason);
  }

  private markClosed(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.sender.clear();
    this.receiver.clear();
    for (const cb of this.onCloseCallbacks) cb();
  }

  isOpen(): boolean {
    return this.state === "open";
  }

  onTransitionToOpen(cb: () => void): void {
    cb();
  }

  onClose(cb: () => void): void {
    this.onCloseCallbacks.push(cb);
  }
}
