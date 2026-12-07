/**
 * Plaintext JSON the relay itself sends, as opposed to the end-to-end records it carries.
 *
 * - On a host's control socket: `connected` / `disconnected` for each browser connection of the
 *   machine and a `sync` of the live ones after (re)connecting, so the daemon opens or closes one
 *   data socket per connection id.
 * - On any socket: `relay_closing`, sent just before the relay closes it. A socket the relay closes
 *   outside its own event handler can take 10-20 s to drop at the peer, so the peer closes at
 *   once instead, and learns the code (a browser cannot read a close code it initiated itself).
 *   A secure channel accepts this one notice in plaintext: it carries nothing the relay could not
 *   already do by closing the socket.
 *
 * The relay builds these with the encoders; the daemon and the channel read them with the
 * parsers, which answer `null` for anything else.
 */
import { isRecord, parseJson } from "./Json.ts";

/** A message on a host's control socket. */
export type RelayControlMessage =
  | { readonly type: "connected"; readonly cid: string }
  | { readonly type: "disconnected"; readonly cid: string }
  | { readonly type: "sync"; readonly cids: ReadonlyArray<string> }
  | RelayClosingNotice;

/** The relay is about to close this socket with `code` and `reason`. */
export interface RelayClosingNotice {
  readonly type: "relay_closing";
  readonly code: number;
  readonly reason: string;
}

/** Longest close reason a WebSocket close frame carries (123 bytes); longer ones are refused. */
const MAX_REASON_LENGTH = 123;

export function encodeRelayControl(message: RelayControlMessage): string {
  return JSON.stringify(message);
}

/** The control message of a text frame, or `null` for anything else. */
export function parseRelayControl(text: string): RelayControlMessage | null {
  const value = parseJson(text);
  if (!isRecord(value)) return null;
  if ((value.type === "connected" || value.type === "disconnected") && isId(value.cid)) {
    return { type: value.type, cid: value.cid };
  }
  if (value.type === "sync" && Array.isArray(value.cids) && value.cids.every(isId)) {
    return { type: "sync", cids: value.cids };
  }
  return parseRelayNotice(value);
}

/** The closing notice in a parsed JSON value, or `null`. */
export function parseRelayNotice(value: unknown): RelayClosingNotice | null {
  if (!isRecord(value) || value.type !== "relay_closing") return null;
  const { code, reason } = value;
  if (typeof code !== "number" || !Number.isInteger(code) || code < 1000 || code > 4999) return null;
  if (typeof reason !== "string" || reason.length > MAX_REASON_LENGTH) return null;
  return { type: "relay_closing", code, reason };
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}
