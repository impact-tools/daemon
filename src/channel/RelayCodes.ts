/**
 * The relay's wire constants: the WebSocket subprotocol, how a token rides in it, and the close
 * codes the relay (`packages/code-relay`) sends. The daemon, the browser and the relay compare
 * them byte for byte; the daemon keeps a byte copy of this file.
 *
 * End-to-end closes (sent by the daemon or the browser through the relay, which passes them on)
 * are in `channel/SecureChannelCodes.ts`.
 */

/** WebSocket subprotocol of every relay socket. A new wire shape takes a new version. */
export const RELAY_SUBPROTOCOL = "impact-code.v1";
/** Prefix of the second offered subprotocol, which carries the JWT (never the URL). */
export const BEARER_PROTOCOL_PREFIX = "bearer.";
/** The relay's upgrade path. */
export const RELAY_SOCKET_PATH = "/ws";
/** Query parameter of a host's data socket: the connection it serves (not a secret). */
export const CONNECTION_ID_PARAM = "cid";

/**
 * Close codes of the relay. 4000-4999 reach a browser unchanged; 1009 and 1013 are the standard
 * codes for the same meaning. What each side does with them:
 *
 * | code | meaning | host (daemon) | browser |
 * |---|---|---|---|
 * | 4401 | token refused, or the machine is revoked | stop reconnecting (state `revoked`) once a fresh host token is refused too | state `revoked` |
 * | 4403 | the token's role or machine does not fit this socket | bug: log, back off | bug: log, back off |
 * | 4404 | no daemon is connected for the machine | — | state `unreachable` |
 * | 4409 | replaced by a newer control socket of the same machine | do not fight: stop | — |
 * | 4429 | too many connections or upgrades | back off | back off |
 * | 1009 | a frame over the relay's limit | bug: log, reconnect | bug: log, reconnect |
 * | 1013 | the peer reads too slowly (byte buffer full) | reconnect | reconnect |
 * | 1012 | the relay is restarting (deploy) | reconnect | reconnect |
 *
 * 4401, 4403, 4404, 4409 and 4429 come only from the relay itself, always after its
 * `relay_closing` notice (`RelayControl.ts`). When one end of a connection closes with one of them,
 * the relay passes the close on to the other end as 1001 (going away), so a peer can never make
 * the other end believe it was revoked or replaced; likewise a drop-clients (4401 for the browser)
 * reaches the daemon's data socket as 1001. A browser or data socket that sends a text frame
 * reading as a relay message (a control message or the notice) is closed with 1008 and the frame
 * never reaches the other end, which closes with 1008 too.
 *
 * A deploy resets the object of a machine that has a browser connected (after `max_delay`, see
 * `packages/code-relay/README.md` "Deploys"): its sockets then end with 1006, with no code and no
 * notice (measured on staging, 2026-12-07). Both sides treat 1006 like 1012: reconnect with a fresh
 * ticket. A machine with no browser is never cut by a deploy.
 */
export const RelayCloseCode = {
  unauthorized: 4401,
  forbidden: 4403,
  hostOffline: 4404,
  replaced: 4409,
  rateLimited: 4429,
  frameTooBig: 1009,
  overloaded: 1013,
  restarting: 1012,
} as const;

export type RelayCloseCode = (typeof RelayCloseCode)[keyof typeof RelayCloseCode];

/** The subprotocols a client offers to present `token`: the protocol, then the bearer. */
export function relayProtocols(token: string): [string, string] {
  return [RELAY_SUBPROTOCOL, `${BEARER_PROTOCOL_PREFIX}${token}`];
}

/**
 * The token of an upgrade's `Sec-WebSocket-Protocol` header, or `null` when the header does not
 * offer {@link RELAY_SUBPROTOCOL} and exactly one bearer.
 */
export function tokenFromProtocols(header: string | null): string | null {
  const offered = (header ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol.length > 0);
  if (!offered.includes(RELAY_SUBPROTOCOL)) return null;
  const bearers = offered.filter((protocol) => protocol.startsWith(BEARER_PROTOCOL_PREFIX));
  if (bearers.length !== 1) return null;
  const token = bearers[0]!.slice(BEARER_PROTOCOL_PREFIX.length);
  return token.length > 0 ? token : null;
}
