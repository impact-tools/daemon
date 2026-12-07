/**
 * Close codes, close reasons and size bounds of the secure channel.
 *
 * These are wire-visible: daemons, browsers and the relay compare them byte for byte. The relay
 * passes a close one end sends on to the other end; its own codes are in `RelayCodes.ts`.
 *
 * Derived from Impact Desktop `packages/relay/src/channel/SecureChannelCodes.ts` (Apache-2.0, see
 * NOTICE). Changed: the admission close was added.
 */
import { protectedRecordByteLength } from "../ProtectedRecords.ts";

/** Daemon close when the client's hello carries no protected (Noise) handshake. */
export const PROTECTED_MODE_REQUIRED_CLOSE_CODE = 1008;
export const PROTECTED_MODE_REQUIRED_CLOSE_REASON = "protected endpoint security required";
/** Client-side close when a protected handshake fails. Browser-safe (4000-4999). */
export const PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE = 4002;
/**
 * Client-side close when an inbound record fails authentication or framing.
 * Browser WebSocket.close accepts only 1000 or 3000-4999, so a client must
 * never try to send a 1011.
 */
export const PROTECTED_RECORD_FAILED_CLOSE_CODE = 4003;
/** Daemon-side close for the same failures; the daemon's socket accepts 1011. */
export const DAEMON_RECORD_FAILURE_CLOSE_CODE = 1011;
/** Daemon close when a retried hello does not match the transcript the channel was opened with. */
export const REHANDSHAKE_REJECTION_CODE = 1008;
export const REHANDSHAKE_MISMATCH_CLOSE_REASON = "E2EE re-handshake transcript mismatch";
/**
 * Daemon close when the first record of a channel is not a hello with an admission the daemon
 * accepts (missing, malformed, expired, signed by an unknown key, or for another owner, machine
 * or connection). The browser gets a new ticket before it tries again.
 */
export const ADMISSION_REFUSED_CLOSE_CODE = 4010;

/** Bytes a frame of `plaintextBytes` occupies as a base64 text protected record. */
export function securedTextWireByteLength(plaintextBytes: number): number {
  return 4 * Math.ceil(protectedRecordByteLength(plaintextBytes) / 3);
}

/**
 * Largest plaintext that fits in `wireBytes` as a base64 text protected record.
 * Binary records without base64 are smaller, so this bound holds for both kinds.
 */
export function maxSecuredPlaintextByteLength(wireBytes: number): number {
  const base64Capacity = Math.floor(wireBytes / 4) * 3;
  let bound = base64Capacity;
  while (bound > 0 && protectedRecordByteLength(bound) > base64Capacity) {
    bound = base64Capacity - (protectedRecordByteLength(bound) - bound);
  }
  return Math.max(0, bound);
}
