/**
 * Schema-backed mirrors of the core relay errors for the Effect edge.
 *
 * The sans-IO core (`src/Errors.ts`) raises plain `Error` subclasses so that `effect` never enters
 * the graph of `.`. Everything under `src/effect/` speaks these tagged errors instead;
 * `fromCoreError` is the one place that converts.
 *
 * Derived from Impact Desktop `packages/relay/src/effect/Errors.ts` (Apache-2.0, see NOTICE).
 */
import { Schema } from "effect";

import {
  ChannelClosed as CoreChannelClosed,
  HandshakeTimeout as CoreHandshakeTimeout,
  ProtectedRecordError,
  RecordFailed as CoreRecordFailed,
  SecureChannelRejected as CoreSecureChannelRejected,
  type ProtectedRecordFailureReason,
} from "../Errors.ts";

/** The peer's hello or ready was malformed or failed Noise. */
export class HandshakeFailed extends Schema.TaggedError<HandshakeFailed>()("HandshakeFailed", {
  message: Schema.String,
}) {}

/** The handshake did not finish within the factory's handshake timeout. */
export class HandshakeTimeout extends Schema.TaggedError<HandshakeTimeout>()("HandshakeTimeout", {
  message: Schema.String,
}) {}

/**
 * The daemon refused a hello without a protected handshake; the transport was
 * closed with `closeCode` / `closeReason` (1008 "protected endpoint security required").
 */
export class SecureChannelRejected extends Schema.TaggedError<SecureChannelRejected>()("SecureChannelRejected", {
  message: Schema.String,
  closeCode: Schema.Int,
  closeReason: Schema.String,
}) {}

/** The transport or channel is closed. `code` / `reason` are the WebSocket close, when known. */
export class ChannelClosed extends Schema.TaggedError<ChannelClosed>()("ChannelClosed", {
  message: Schema.String,
  code: Schema.optional(Schema.Int),
  reason: Schema.optional(Schema.String),
}) {}

/**
 * A record failed authentication or framing; the channel was closed. `reason`
 * is the framing failure when there was one; `closeCode` is the close the
 * channel sent, when the core reported it.
 */
export class RecordFailed extends Schema.TaggedError<RecordFailed>()("RecordFailed", {
  message: Schema.String,
  closeCode: Schema.optional(Schema.Int),
  reason: Schema.optional(Schema.Literals(["truncated", "bad_flags", "kind_mismatch", "length_mismatch"])),
}) {}

/** Every error the Effect edge raises. */
export type RelayError = HandshakeFailed | HandshakeTimeout | SecureChannelRejected | ChannelClosed | RecordFailed;

/** Errors a handshake can end with. */
export type HandshakeError = HandshakeFailed | HandshakeTimeout | SecureChannelRejected | ChannelClosed;

/** Errors an open channel's inbound stream can end with. */
export type ChannelError = ChannelClosed | RecordFailed;

/**
 * Converts a thrown core error (or any unknown throw) to its tagged mirror.
 *
 * Close, rejection (a hello without a protected handshake) and timeout map
 * one to one. In the `"handshake"` phase
 * everything else (Noise, key, framing and plain errors) is `HandshakeFailed`;
 * in the `"record"` phase (the default) it is `RecordFailed`, carrying the
 * framing `reason` when the core reported one.
 */
export function fromCoreError(error: unknown, phase: "handshake"): HandshakeError;
export function fromCoreError(error: unknown, phase?: "record"): RelayError;
export function fromCoreError(error: unknown, phase: "handshake" | "record" = "record"): RelayError {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof CoreChannelClosed) {
    return new ChannelClosed({ message, code: error.code, reason: error.reason });
  }
  if (error instanceof CoreSecureChannelRejected) {
    return new SecureChannelRejected({
      message,
      closeCode: error.closeCode,
      closeReason: error.closeReason,
    });
  }
  if (error instanceof CoreHandshakeTimeout) return new HandshakeTimeout({ message });
  if (phase === "handshake") return new HandshakeFailed({ message });
  if (error instanceof CoreRecordFailed) {
    return new RecordFailed({
      message,
      closeCode: error.closeCode,
      ...(error.reason ? { reason: error.reason } : {}),
    });
  }
  if (error instanceof ProtectedRecordError) {
    return new RecordFailed({
      message,
      reason: error.reason satisfies ProtectedRecordFailureReason,
    });
  }
  return new RecordFailed({ message });
}
