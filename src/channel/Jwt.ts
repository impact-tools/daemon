/**
 * Compact JWTs signed with EdDSA (Ed25519) through WebCrypto, which Bun (the API, the daemon) and
 * workerd (the relay) both provide; nothing here touches `node:*`.
 *
 * The header is `{"alg":"EdDSA","typ":"JWT","kid":…}`. Verification picks the public key by `kid`
 * from a JWK set, so a rotation lists two keys for a while (the API signs with the first). The
 * signature is checked before the payload is read; what the payload must say is `Claims.ts`'s job.
 */
import { decodeBase64UrlCanonical, encodeBase64Url } from "./Base64.ts";
import { isRecord, parseJson } from "./Json.ts";

/** A public Ed25519 key of the set the relay and the daemon trust. */
export interface PublicJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly kid: string;
  readonly x: string;
  readonly alg?: "EdDSA";
  readonly use?: "sig";
}

/** A signing key, as the API keeps it (`CODE_SIGNING_KEYS`). Secret: `d` is the private key. */
export interface SigningJwk extends PublicJwk {
  readonly d: string;
}

export interface Jwks {
  readonly keys: ReadonlyArray<PublicJwk>;
}

/** Why a token was refused before its claims were read. */
export type JwtFailure = "malformed" | "bad_header" | "unknown_kid" | "bad_signature";

export type JwtVerification =
  | { readonly ok: true; readonly kid: string; readonly payload: Record<string, unknown> }
  | { readonly ok: false; readonly reason: JwtFailure };

/** Longest token read at all; tickets are a few hundred bytes. */
const MAX_TOKEN_LENGTH = 4096;
/** Key ids are short and safe to log. */
const KID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const ED25519 = { name: "Ed25519" } as const;
const encoder = new TextEncoder();

/** A new signing key with id `kid` (for `scripts/generate-keys.ts` and tests). */
export async function generateSigningKey(kid: string): Promise<SigningJwk> {
  if (!KID_PATTERN.test(kid)) throw new Error(`Invalid key id: ${kid}`);
  const pair = (await crypto.subtle.generateKey(ED25519, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (typeof jwk.x !== "string" || typeof jwk.d !== "string") {
    throw new Error("WebCrypto exported an Ed25519 key without x or d");
  }
  return { kty: "OKP", crv: "Ed25519", kid, x: jwk.x, d: jwk.d, alg: "EdDSA", use: "sig" };
}

/** The public half of a signing key, as it goes into a JWK set. */
export function publicJwk(key: SigningJwk): PublicJwk {
  return { kty: "OKP", crv: "Ed25519", kid: key.kid, x: key.x, alg: "EdDSA", use: "sig" };
}

/**
 * A JWK set from untrusted JSON (an environment variable, an API answer): only well-formed public
 * Ed25519 keys with distinct ids are kept, and private parts are dropped. `null` when no key is
 * usable.
 */
export function parseJwks(value: unknown): Jwks | null {
  const parsed = typeof value === "string" ? parseJson(value) : value;
  if (!isRecord(parsed) || !Array.isArray(parsed.keys)) return null;
  const keys: PublicJwk[] = [];
  for (const key of parsed.keys) {
    if (!isRecord(key) || key.kty !== "OKP" || key.crv !== "Ed25519") continue;
    if (typeof key.kid !== "string" || !KID_PATTERN.test(key.kid)) continue;
    if (typeof key.x !== "string" || decodeBase64UrlCanonical(key.x)?.byteLength !== 32) continue;
    if (key.alg !== undefined && key.alg !== "EdDSA") continue;
    if (keys.some((known) => known.kid === key.kid)) continue;
    keys.push({ kty: "OKP", crv: "Ed25519", kid: key.kid, x: key.x, alg: "EdDSA", use: "sig" });
  }
  return keys.length > 0 ? { keys } : null;
}

/** Signs `payload` as a compact JWT under `key`. */
export async function signJwt(payload: Record<string, unknown>, key: SigningJwk): Promise<string> {
  const header = { alg: "EdDSA", typ: "JWT", kid: key.kid };
  const signingInput = `${segment(header)}.${segment(payload)}`;
  const cryptoKey = await crypto.subtle.importKey("jwk", toWebCryptoJwk(key), ED25519, false, ["sign"]);
  const signature = await crypto.subtle.sign(ED25519, cryptoKey, encoder.encode(signingInput));
  return `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`;
}

/**
 * Checks a compact JWT's header and signature against `jwks`. Returns the payload object; it
 * says nothing about the claims in it.
 */
export async function verifyJwt(token: string, jwks: Jwks): Promise<JwtVerification> {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return failure("malformed");
  const parts = token.split(".");
  if (parts.length !== 3) return failure("malformed");
  const [headerPart = "", payloadPart = "", signaturePart = ""] = parts;
  const header = decodeSegment(headerPart);
  if (header === null) return failure("malformed");
  if (header.alg !== "EdDSA" || (header.typ !== undefined && header.typ !== "JWT")) {
    return failure("bad_header");
  }
  if (header.crit !== undefined) return failure("bad_header");
  const kid = typeof header.kid === "string" ? header.kid : "";
  const jwk = jwks.keys.find((key) => key.kid === kid);
  if (!jwk) return failure("unknown_kid");
  const signature = decodeBase64UrlCanonical(signaturePart);
  if (signature === null || signature.byteLength !== 64) return failure("bad_signature");
  const valid = await crypto.subtle.verify(
    ED25519,
    await verifyingKey(jwk),
    signature,
    encoder.encode(`${headerPart}.${payloadPart}`),
  );
  if (!valid) return failure("bad_signature");
  const payload = decodeSegment(payloadPart);
  if (payload === null) return failure("malformed");
  return { ok: true, kid, payload };
}

/** Imported verifying keys by `kid` and `x`; a set holds a handful, so the map stays small. */
const verifyingKeys = new Map<string, Promise<CryptoKey>>();

function verifyingKey(jwk: PublicJwk): Promise<CryptoKey> {
  const cacheKey = `${jwk.kid}:${jwk.x}`;
  let key = verifyingKeys.get(cacheKey);
  if (!key) {
    key = crypto.subtle.importKey("jwk", toWebCryptoJwk(jwk), ED25519, false, ["verify"]);
    // A key that fails to import is not cached: the next token tries again.
    key.catch(() => verifyingKeys.delete(cacheKey));
    verifyingKeys.set(cacheKey, key);
  }
  return key;
}

/** Only the members WebCrypto reads; `kid`/`use` are ours and `alg` is implied by the algorithm. */
function toWebCryptoJwk(key: PublicJwk | SigningJwk): {
  kty: string;
  crv: string;
  x: string;
  d?: string;
} {
  return "d" in key ? { kty: "OKP", crv: "Ed25519", x: key.x, d: key.d } : { kty: "OKP", crv: "Ed25519", x: key.x };
}

function segment(value: Record<string, unknown>): string {
  return encodeBase64Url(encoder.encode(JSON.stringify(value)));
}

function decodeSegment(text: string): Record<string, unknown> | null {
  const bytes = decodeBase64UrlCanonical(text);
  if (bytes === null) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const value = parseJson(decoded);
  return isRecord(value) ? value : null;
}

function failure(reason: JwtFailure): JwtVerification {
  return { ok: false, reason };
}
