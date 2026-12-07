/**
 * The three tokens the API signs for Code (`Jwt.ts`, EdDSA by `kid`), what each must say, and the
 * checks the relay and the daemon run on them. Every identifier the relay routes on, and every one
 * the daemon admits on, comes from a verified token, never from the request.
 *
 * | token | audience | role | lifetime | read by | for |
 * |---|---|---|---|---|---|
 * | host ticket | `impact-code-relay` | `host` | ≤ 15 min, reusable | relay | the daemon's control and data sockets |
 * | client ticket | `impact-code-relay` | `client` | ≤ 60 s, one use (`jti`) | relay | one browser connection (`cid`) |
 * | admission | `impact-code-daemon` | — | ≤ 5 min | daemon | the first record inside the channel: who connects |
 *
 * `sub` is always the user id: the machine's owner for a host ticket, the signed-in user for a
 * client ticket and an admission (the daemon admits only its owner). Times are whole seconds since
 * the epoch, checked with {@link CLOCK_SKEW_SECONDS} of slack. The relay keeps a client ticket's
 * `jti` until it expires to refuse a second use; the checks here are stateless.
 */
import { encodeBase64Url } from "./Base64.ts";
import { verifyJwt, type Jwks, type JwtFailure, type SigningJwk, signJwt } from "./Jwt.ts";

/** Who signs every Code token. */
export const CODE_ISSUER = "impact-api";
/** Audience of relay tickets. */
export const RELAY_AUDIENCE = "impact-code-relay";
/** Audience of admissions. */
export const DAEMON_AUDIENCE = "impact-code-daemon";
/** Clock difference tolerated between the API and a checker. */
export const CLOCK_SKEW_SECONDS = 30;
export const HOST_TICKET_LIFETIME_SECONDS = 15 * 60;
export const CLIENT_TICKET_LIFETIME_SECONDS = 60;
export const ADMISSION_LIFETIME_SECONDS = 5 * 60;

/** `mch_` and 24 lowercase base32 characters when the API mints it; the check takes 8-48 alphanumerics. */
export const MACHINE_ID_PATTERN = /^mch_[A-Za-z0-9]{8,48}$/;
/** `conn_` and 24 lowercase base32 characters when the API mints it; the check takes 8-48 alphanumerics. */
export const CONNECTION_ID_PATTERN = /^conn_[A-Za-z0-9]{8,48}$/;
/** better-auth user ids. */
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
/** Longest device label an admission carries ("Chrome on macOS"). */
const MAX_LABEL_LENGTH = 128;

export type RelayRole = "host" | "client";

interface CommonClaims {
  readonly iss: typeof CODE_ISSUER;
  /** The user id: the owner (host ticket) or the signed-in user (client ticket, admission). */
  readonly sub: string;
  readonly mid: string;
  readonly jti: string;
  readonly iat: number;
  readonly exp: number;
}

export interface HostTicketClaims extends CommonClaims {
  readonly aud: typeof RELAY_AUDIENCE;
  readonly role: "host";
}

export interface ClientTicketClaims extends CommonClaims {
  readonly aud: typeof RELAY_AUDIENCE;
  readonly role: "client";
  readonly cid: string;
}

export type RelayTicketClaims = HostTicketClaims | ClientTicketClaims;

export interface AdmissionClaims extends CommonClaims {
  readonly aud: typeof DAEMON_AUDIENCE;
  readonly cid: string;
  /** What the daemon shows and logs for this connection ("Chrome on macOS"). */
  readonly label: string;
}

/** Why a token's claims were refused. */
export type ClaimsFailure =
  | "bad_issuer"
  | "bad_audience"
  | "bad_role"
  | "bad_sub"
  | "bad_mid"
  | "bad_cid"
  | "bad_jti"
  | "bad_label"
  | "bad_times"
  | "expired"
  | "not_yet_valid"
  | "lifetime_too_long"
  | "wrong_owner"
  | "wrong_machine"
  | "wrong_connection";

export type TokenCheck<A> =
  | { readonly ok: true; readonly claims: A }
  | { readonly ok: false; readonly reason: ClaimsFailure | JwtFailure };

const LIFETIME: Record<RelayRole | "admission", number> = {
  host: HOST_TICKET_LIFETIME_SECONDS,
  client: CLIENT_TICKET_LIFETIME_SECONDS,
  admission: ADMISSION_LIFETIME_SECONDS,
};

/** The current time in whole seconds, as the claims count it. */
export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** A random `jti`: 16 bytes of base64url. */
export function newTokenId(): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** A new machine id: `mch_` and 24 base32 characters (120 random bits). */
export function newMachineId(): string {
  return `mch_${randomBase32(24)}`;
}

/** A new connection id: `conn_` and 24 base32 characters (120 random bits). */
export function newConnectionId(): string {
  return `conn_${randomBase32(24)}`;
}

function randomBase32(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => ID_ALPHABET[byte & 31]).join("");
}

// ---------------------------------------------------------------------------
// Signing (the API)
// ---------------------------------------------------------------------------

interface IssueCommon {
  readonly sub: string;
  readonly mid: string;
  /** Defaults to the current time. */
  readonly now?: number;
  /** Defaults to the role's longest lifetime; longer is refused. */
  readonly lifetimeSeconds?: number;
  /** Defaults to {@link newTokenId}. */
  readonly jti?: string;
}

/** Signs a host ticket for the owner `sub` of machine `mid`. */
export function signHostTicket(key: SigningJwk, input: IssueCommon): Promise<string> {
  const claims: HostTicketClaims = {
    ...common(input, "host"),
    aud: RELAY_AUDIENCE,
    role: "host",
  };
  return signJwt({ ...claims }, key);
}

/** Signs a one-time client ticket for connection `cid` of machine `mid`. */
export function signClientTicket(key: SigningJwk, input: IssueCommon & { readonly cid: string }): Promise<string> {
  const claims: ClientTicketClaims = {
    ...common(input, "client"),
    aud: RELAY_AUDIENCE,
    role: "client",
    cid: input.cid,
  };
  return signJwt({ ...claims }, key);
}

/** Signs the admission the browser hands the daemon inside the channel. */
export function signAdmission(
  key: SigningJwk,
  input: IssueCommon & { readonly cid: string; readonly label: string },
): Promise<string> {
  const claims: AdmissionClaims = {
    ...common(input, "admission"),
    aud: DAEMON_AUDIENCE,
    cid: input.cid,
    label: input.label,
  };
  return signJwt({ ...claims }, key);
}

function common(input: IssueCommon, kind: RelayRole | "admission"): CommonClaims {
  const lifetime = input.lifetimeSeconds ?? LIFETIME[kind];
  if (!(lifetime > 0 && lifetime <= LIFETIME[kind])) {
    throw new Error(`A ${kind} token lives at most ${LIFETIME[kind]} s`);
  }
  const iat = input.now ?? nowSeconds();
  return {
    iss: CODE_ISSUER,
    sub: input.sub,
    mid: input.mid,
    jti: input.jti ?? newTokenId(),
    iat,
    exp: iat + lifetime,
  };
}

// ---------------------------------------------------------------------------
// Checking (the relay and the daemon)
// ---------------------------------------------------------------------------

/** Verifies a relay ticket (host or client) and checks its claims. */
export async function verifyRelayTicket(
  token: string,
  jwks: Jwks,
  now: number = nowSeconds(),
): Promise<TokenCheck<RelayTicketClaims>> {
  const verified = await verifyJwt(token, jwks);
  return verified.ok ? checkRelayTicketClaims(verified.payload, now) : verified;
}

/** The claims of a relay ticket whose signature was already checked. */
export function checkRelayTicketClaims(
  payload: Record<string, unknown>,
  now: number = nowSeconds(),
): TokenCheck<RelayTicketClaims> {
  if (payload.aud !== RELAY_AUDIENCE) return refuse("bad_audience");
  const role = payload.role;
  if (role !== "host" && role !== "client") return refuse("bad_role");
  const base = checkCommon(payload, now, role);
  if (!base.ok) return base;
  if (role === "host") {
    return { ok: true, claims: { ...base.claims, aud: RELAY_AUDIENCE, role } };
  }
  if (typeof payload.cid !== "string" || !CONNECTION_ID_PATTERN.test(payload.cid)) {
    return refuse("bad_cid");
  }
  return { ok: true, claims: { ...base.claims, aud: RELAY_AUDIENCE, role, cid: payload.cid } };
}

/** Whom the daemon expects an admission for. */
export interface AdmissionExpectation {
  /** The machine's owner (the `sub` of the daemon's own host ticket). */
  readonly ownerId: string;
  readonly machineId: string;
  /** The connection the channel was opened for. */
  readonly connectionId: string;
}

/** Verifies an admission and checks it names this owner, machine and connection. */
export async function verifyAdmission(
  token: string,
  jwks: Jwks,
  expected: AdmissionExpectation,
  now: number = nowSeconds(),
): Promise<TokenCheck<AdmissionClaims>> {
  const verified = await verifyJwt(token, jwks);
  return verified.ok ? checkAdmissionClaims(verified.payload, expected, now) : verified;
}

/** The claims of an admission whose signature was already checked. */
export function checkAdmissionClaims(
  payload: Record<string, unknown>,
  expected: AdmissionExpectation,
  now: number = nowSeconds(),
): TokenCheck<AdmissionClaims> {
  if (payload.aud !== DAEMON_AUDIENCE) return refuse("bad_audience");
  if (payload.role !== undefined) return refuse("bad_role");
  const base = checkCommon(payload, now, "admission");
  if (!base.ok) return base;
  const { cid, label } = payload;
  if (typeof cid !== "string" || !CONNECTION_ID_PATTERN.test(cid)) return refuse("bad_cid");
  if (typeof label !== "string" || label.length === 0 || label.length > MAX_LABEL_LENGTH) {
    return refuse("bad_label");
  }
  if (base.claims.sub !== expected.ownerId) return refuse("wrong_owner");
  if (base.claims.mid !== expected.machineId) return refuse("wrong_machine");
  if (cid !== expected.connectionId) return refuse("wrong_connection");
  return { ok: true, claims: { ...base.claims, aud: DAEMON_AUDIENCE, cid, label } };
}

function checkCommon(
  payload: Record<string, unknown>,
  now: number,
  kind: RelayRole | "admission",
): TokenCheck<CommonClaims> {
  const { iss, sub, mid, jti, iat, exp, nbf } = payload;
  if (iss !== CODE_ISSUER) return refuse("bad_issuer");
  if (typeof sub !== "string" || !USER_ID_PATTERN.test(sub)) return refuse("bad_sub");
  if (typeof mid !== "string" || !MACHINE_ID_PATTERN.test(mid)) return refuse("bad_mid");
  if (typeof jti !== "string" || !TOKEN_ID_PATTERN.test(jti)) return refuse("bad_jti");
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) return refuse("bad_times");
  if (nbf !== undefined && !Number.isSafeInteger(nbf)) return refuse("bad_times");
  const issuedAt = iat as number;
  const expiresAt = exp as number;
  const notBefore = (nbf as number | undefined) ?? issuedAt;
  if (expiresAt <= issuedAt) return refuse("bad_times");
  if (expiresAt <= now - CLOCK_SKEW_SECONDS) return refuse("expired");
  if (Math.max(issuedAt, notBefore) > now + CLOCK_SKEW_SECONDS) return refuse("not_yet_valid");
  if (expiresAt - issuedAt > LIFETIME[kind]) return refuse("lifetime_too_long");
  return {
    ok: true,
    claims: { iss: CODE_ISSUER, sub, mid, jti, iat: issuedAt, exp: expiresAt },
  };
}

function refuse(reason: ClaimsFailure): { readonly ok: false; readonly reason: ClaimsFailure } {
  return { ok: false, reason };
}
