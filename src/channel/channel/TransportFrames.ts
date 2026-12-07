/**
 * Pure helpers shared by the channel implementations for reading and sizing transport frames.
 *
 * Derived from Impact Desktop `packages/relay/src/channel/TransportFrames.ts` (Apache-2.0, see NOTICE).
 */
import type { Transport } from "./Transport.ts";

/** Text of a frame; binary frames are decoded as UTF-8 (non-fatal). */
export function decodeTransportText(data: string | ArrayBuffer): string {
  return typeof data === "string" ? data : new TextDecoder().decode(data);
}

/** The bytes of a binary frame. Throws when the adapter delivered text under a binary opcode. */
export function requireArrayBuffer(data: string | ArrayBuffer): ArrayBuffer {
  if (data instanceof ArrayBuffer) return data;
  throw new Error("Binary WebSocket frame did not contain bytes");
}

/** A standalone ArrayBuffer holding exactly `bytes` (never the larger backing buffer). */
export function bytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** UTF-8 length of a text frame, or the byte length of a binary one. */
export function plaintextByteLength(data: string | ArrayBuffer): number {
  return typeof data === "string" ? new TextEncoder().encode(data).byteLength : data.byteLength;
}

/** Closes `transport`, ignoring a throw: an already closed socket may refuse, and closing is best effort. */
export function closeQuietly(transport: Transport, code: number, reason: string): void {
  try {
    transport.close(code, reason);
  } catch {
    // ignore
  }
}
