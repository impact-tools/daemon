/**
 * The JSON envelopes of the secure-channel handshake, the negotiated parameter payload carried
 * inside the Noise messages, and the prologue that binds a handshake to its connection.
 *
 * Noise handshake messages travel byte-exact (base64) inside the `e2ee_hello` / `e2ee_ready`
 * envelopes under `protected`. Unknown envelope fields are ignored. Property order of the built
 * envelopes is part of the wire format.
 *
 * Derived from Impact Desktop `packages/relay/src/channel/HandshakeEnvelopes.ts` (Apache-2.0, see
 * NOTICE). Changed: the constant prologue became {@link channelPrologue} (machine and connection
 * bound), and the relay's closing notice is recognized on an open channel.
 */
import { NoiseProtocolError } from "../Errors.ts";
import { isRecord } from "../Json.ts";
import { parseRelayNotice } from "../RelayControl.ts";
import { decodeTransportText } from "./TransportFrames.ts";

/** Label that starts every prologue; a new handshake binding takes a new label. */
export const PROLOGUE_LABEL = "impact-code-e2ee/1";
/** Version of the `protected` envelope. */
export const PROTECTED_ENVELOPE_VERSION = 1;
const PARAMS_VERSION = 0x01;
const PARAM_FLAG_BINARY_CIPHERTEXT = 0x01;
const PARAM_FLAGS_KNOWN = PARAM_FLAG_BINARY_CIPHERTEXT;
/** Longest id a prologue takes; its length is one byte. */
const MAX_PROLOGUE_ID_BYTES = 255;

const encoder = new TextEncoder();

/**
 * The Noise prologue of one connection: `"impact-code-e2ee/1" || u8 len || machineId || u8 len ||
 * connectionId` (UTF-8). Both ends must agree on both ids, so a handshake recorded on one
 * connection or machine fails on any other; the length bytes keep two id pairs from ever
 * spelling the same prologue. Throws {@link NoiseProtocolError} for an empty or overlong id.
 */
export function channelPrologue(machineId: string, connectionId: string): Uint8Array {
  const label = encoder.encode(PROLOGUE_LABEL);
  const mid = encodeId(machineId, "machine id");
  const cid = encodeId(connectionId, "connection id");
  const out = new Uint8Array(label.byteLength + 2 + mid.byteLength + cid.byteLength);
  out.set(label, 0);
  out[label.byteLength] = mid.byteLength;
  out.set(mid, label.byteLength + 1);
  out[label.byteLength + 1 + mid.byteLength] = cid.byteLength;
  out.set(cid, label.byteLength + 2 + mid.byteLength);
  return out;
}

function encodeId(id: string, label: string): Uint8Array {
  const bytes = encoder.encode(id);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PROLOGUE_ID_BYTES) {
    throw new NoiseProtocolError(`invalid ${label} for the prologue`);
  }
  return bytes;
}

export interface ProtectedEnvelope {
  v: number;
  message: string;
}

export interface HelloEnvelope {
  type: "e2ee_hello";
  protected: ProtectedEnvelope;
}

export interface ReadyEnvelope {
  type: "e2ee_ready";
  protected: ProtectedEnvelope;
}

/** Parameters negotiated inside the Noise payloads. */
export interface NegotiatedParams {
  binaryCiphertext: boolean;
}

/** Plaintext traffic an open channel accepts besides records. */
export type HandshakeTraffic =
  | { kind: "hello"; text: string }
  | { kind: "ready" }
  | { kind: "relay_closing"; code: number; reason: string };

function isProtectedEnvelope(value: unknown): value is ProtectedEnvelope {
  return (
    isRecord(value) && typeof value.v === "number" && typeof value.message === "string" && value.message.length > 0
  );
}

export function isHelloEnvelope(value: unknown): value is HelloEnvelope {
  return isRecord(value) && value.type === "e2ee_hello" && isProtectedEnvelope(value.protected);
}

export function isReadyEnvelope(value: unknown): value is ReadyEnvelope {
  return isRecord(value) && value.type === "e2ee_ready" && isProtectedEnvelope(value.protected);
}

/**
 * Classifies plaintext traffic seen on an open channel; null for anything that is not
 * JSON-looking. Throws for any other JSON, because that is plaintext app traffic and means the
 * peer is not encrypting.
 */
export function parseHandshakeEnvelope(data: string | ArrayBuffer): HandshakeTraffic | null {
  let text: string;
  try {
    text = decodeTransportText(data);
  } catch {
    return null;
  }
  if (!text.trim().startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Received plaintext frame on encrypted channel");
  }
  if (isRecord(parsed) && parsed.type === "e2ee_hello") return { kind: "hello", text };
  if (isRecord(parsed) && parsed.type === "e2ee_ready") return { kind: "ready" };
  const notice = parseRelayNotice(parsed);
  if (notice !== null) return { kind: "relay_closing", code: notice.code, reason: notice.reason };
  throw new Error("Received plaintext frame on encrypted channel");
}

export function encodeParams(params: NegotiatedParams): Uint8Array {
  return new Uint8Array([PARAMS_VERSION, params.binaryCiphertext ? PARAM_FLAG_BINARY_CIPHERTEXT : 0]);
}

/** Throws {@link NoiseProtocolError} for a payload of the wrong size, version or flags. */
export function decodeParams(payload: Uint8Array): NegotiatedParams {
  if (payload.byteLength !== 2) throw new NoiseProtocolError("invalid parameter payload");
  const [version = 0, flags = 0] = payload;
  if (version !== PARAMS_VERSION) throw new NoiseProtocolError("unsupported parameter version");
  if ((flags & ~PARAM_FLAGS_KNOWN) !== 0) throw new NoiseProtocolError("reserved parameter flag set");
  return { binaryCiphertext: (flags & PARAM_FLAG_BINARY_CIPHERTEXT) !== 0 };
}

/** A short, JSON-quoted preview of an invalid hello for error messages. */
export function preview(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return JSON.stringify(compact.length > 160 ? `${compact.slice(0, 157)}...` : compact);
}
