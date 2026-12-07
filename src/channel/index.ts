/**
 * `@impact-llm/code-channel`: the end-to-end channel between a browser and an Impact daemon over
 * the Code relay, and the tokens around it.
 *
 * The browser, the relay (workerd) and the daemon (Bun) bundle this entry, so its import graph
 * reaches neither `effect` nor `node:*` (`test/bundle-guard.test.ts`). The Effect API lives behind
 * `@impact-llm/code-channel/effect`. The daemon keeps a byte copy of `src/` (its
 * `scripts/sync-contract.ts`).
 */
export { beginClientSecureChannel, openClientSecureChannel, openDaemonSecureChannel } from "./channel/SecureChannel.ts";
export type {
  ChannelBinding,
  ClientSecureChannelHandle,
  ClientSecureChannelOptions,
  DaemonSecureChannelOptions,
  SecureChannel,
  SecureChannelEvents,
} from "./channel/SecureChannel.ts";
export type { Transport, TransportMessage } from "./channel/Transport.ts";
export { channelPrologue, PROLOGUE_LABEL } from "./channel/HandshakeEnvelopes.ts";
export {
  ADMISSION_REFUSED_CLOSE_CODE,
  DAEMON_RECORD_FAILURE_CLOSE_CODE,
  maxSecuredPlaintextByteLength,
  PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE,
  PROTECTED_MODE_REQUIRED_CLOSE_CODE,
  PROTECTED_MODE_REQUIRED_CLOSE_REASON,
  PROTECTED_RECORD_FAILED_CLOSE_CODE,
  REHANDSHAKE_MISMATCH_CLOSE_REASON,
  REHANDSHAKE_REJECTION_CODE,
  securedTextWireByteLength,
} from "./channel/SecureChannelCodes.ts";
export {
  ChannelClosed,
  HandshakeFailed,
  HandshakeTimeout,
  InvalidKey,
  NoiseProtocolError,
  ProtectedRecordError,
  RecordFailed,
  SecureChannelRejected,
} from "./Errors.ts";
export type { ProtectedRecordFailureReason } from "./Errors.ts";
export {
  exportPublicKey,
  exportSecretKey,
  generateKeyPair,
  importPublicKey,
  importSecretKey,
  KEY_BYTES,
  keyFingerprint,
  keyPairFromSecretKey,
} from "./Keys.ts";
export type { KeyPair } from "./Keys.ts";
export { generateSigningKey, parseJwks, publicJwk, signJwt, verifyJwt } from "./Jwt.ts";
export type { Jwks, JwtFailure, JwtVerification, PublicJwk, SigningJwk } from "./Jwt.ts";
export {
  ADMISSION_LIFETIME_SECONDS,
  checkAdmissionClaims,
  checkRelayTicketClaims,
  CLIENT_TICKET_LIFETIME_SECONDS,
  CLOCK_SKEW_SECONDS,
  CODE_ISSUER,
  CONNECTION_ID_PATTERN,
  DAEMON_AUDIENCE,
  HOST_TICKET_LIFETIME_SECONDS,
  MACHINE_ID_PATTERN,
  newConnectionId,
  newMachineId,
  newTokenId,
  nowSeconds,
  RELAY_AUDIENCE,
  signAdmission,
  signClientTicket,
  signHostTicket,
  verifyAdmission,
  verifyRelayTicket,
} from "./Claims.ts";
export type {
  AdmissionClaims,
  AdmissionExpectation,
  ClaimsFailure,
  ClientTicketClaims,
  HostTicketClaims,
  RelayRole,
  RelayTicketClaims,
  TokenCheck,
} from "./Claims.ts";
export {
  BEARER_PROTOCOL_PREFIX,
  CONNECTION_ID_PARAM,
  RELAY_SOCKET_PATH,
  RELAY_SUBPROTOCOL,
  RelayCloseCode,
  relayProtocols,
  tokenFromProtocols,
} from "./RelayCodes.ts";
export { encodeRelayControl, parseRelayControl, parseRelayNotice } from "./RelayControl.ts";
export type { RelayClosingNotice, RelayControlMessage } from "./RelayControl.ts";
