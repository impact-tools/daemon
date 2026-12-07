/**
 * The physical I/O seam every channel runs over.
 *
 * A transport is a WebSocket-like object owned by the caller. A channel takes
 * over its `onmessage` / `onclose` / `onerror` slots when it is created, so a
 * transport carries at most one channel at a time.
 *
 * Derived from Impact Desktop `packages/relay/src/channel/Transport.ts` (Apache-2.0, see NOTICE).
 */

/** A WebSocket-like duplex. `send` may return a Promise that settles when the frame is written. */
export interface Transport {
  send(data: string | ArrayBuffer): void | Promise<void>;
  close(code?: number, reason?: string): void;
  onmessage: ((message: TransportMessage) => void) | null;
  onclose: ((code: number, reason: string) => void) | null;
  onerror: ((error: Error) => void) | null;
}

/** One inbound frame. `isBinary` is the WebSocket opcode, never inferred from the bytes. */
export interface TransportMessage {
  data: string | ArrayBuffer;
  isBinary: boolean;
}

/** Callbacks a channel reports to its owner. `onmessage` receives decrypted plaintext. */
export interface SecureChannelEvents {
  onopen?: () => void;
  onmessage?: (data: string | ArrayBuffer) => void;
  onclose?: (code: number, reason: string) => void;
  onerror?: (error: Error) => void;
}
