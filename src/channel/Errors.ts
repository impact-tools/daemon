/**
 * Errors raised by the channel's sans-IO core (noise, records, keys, channels).
 *
 * These are plain `Error` subclasses with a literal `_tag`, so `effect` never enters the import
 * graph of `.` (the entry the relay and the browser bundle). The Effect edge
 * (`src/effect/Errors.ts`) mirrors them as `Schema.TaggedError` classes and converts with
 * `fromCoreError`.
 *
 * Every `message` is load-bearing: channels close the socket with `error.message` as the close
 * reason, so the strings are wire-visible and must stay byte-identical.
 *
 * Derived from Impact Desktop `packages/relay/src/Errors.ts` (Apache-2.0, see NOTICE). Changed:
 * the NaCl `DecryptFailed` error is gone with NaCl.
 */

/** Tags a {@link NoiseProtocolError} may carry; subclasses narrow it. */
type NoiseErrorTag = "NoiseProtocolError" | "ProtectedRecordError";

/** Noise handshake or transport failure: bad DH key, failed tag, nonce exhaustion, out-of-turn message. */
export class NoiseProtocolError extends Error {
  readonly _tag: NoiseErrorTag;

  constructor(message: string, tag: NoiseErrorTag = "NoiseProtocolError") {
    super(message);
    this._tag = tag;
    this.name = tag;
  }
}

/** Why a protected record failed framing checks. */
export type ProtectedRecordFailureReason = "truncated" | "bad_flags" | "kind_mismatch" | "length_mismatch";

/**
 * A protected record failed framing after or around authentication. Extends
 * {@link NoiseProtocolError} so callers that catch the Noise error keep working.
 */
export class ProtectedRecordError extends NoiseProtocolError {
  override readonly _tag = "ProtectedRecordError" as const;
  readonly reason: ProtectedRecordFailureReason;

  constructor(reason: ProtectedRecordFailureReason, message: string) {
    super(message, "ProtectedRecordError");
    this.reason = reason;
  }
}

/** A public or secret key had the wrong encoding or length. */
export class InvalidKey extends Error {
  readonly _tag = "InvalidKey";

  constructor(message: string) {
    super(message);
    this.name = "InvalidKey";
  }
}

/** The peer's hello or ready was malformed or carried an invalid protected handshake. */
export class HandshakeFailed extends Error {
  readonly _tag = "HandshakeFailed";

  constructor(message: string) {
    super(message);
    this.name = "HandshakeFailed";
  }
}

/** The handshake did not finish in time. Raised by callers that bound it (the Effect edge). */
export class HandshakeTimeout extends Error {
  readonly _tag = "HandshakeTimeout";

  constructor(message: string) {
    super(message);
    this.name = "HandshakeTimeout";
  }
}

/** The daemon refused a hello without a protected handshake; carries the close the caller must send. */
export class SecureChannelRejected extends Error {
  readonly _tag = "SecureChannelRejected";
  readonly closeCode: number;
  readonly closeReason: string;

  constructor(message: string, closeCode: number, closeReason: string) {
    super(message);
    this.closeCode = closeCode;
    this.closeReason = closeReason;
    this.name = "SecureChannelRejected";
  }
}

/** The channel or its transport is closed (or closed during the handshake). */
export class ChannelClosed extends Error {
  readonly _tag = "ChannelClosed";
  readonly code?: number | undefined;
  readonly reason?: string | undefined;

  constructor(message: string, code?: number, reason?: string) {
    super(message);
    this.code = code;
    this.reason = reason;
    this.name = "ChannelClosed";
  }
}

/**
 * An open protected channel rejected an inbound or outbound record (failed authentication or
 * framing, or a mismatched hello retry) and is closing with `closeCode`. Reported through
 * `events.onerror` before the close, so a consumer learns why the channel ended and not only that
 * it did.
 */
export class RecordFailed extends Error {
  readonly _tag = "RecordFailed";
  readonly closeCode: number;
  readonly reason?: ProtectedRecordFailureReason | undefined;

  constructor(message: string, closeCode: number, reason?: ProtectedRecordFailureReason) {
    super(message);
    this.closeCode = closeCode;
    this.reason = reason;
    this.name = "RecordFailed";
  }
}
