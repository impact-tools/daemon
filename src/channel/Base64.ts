/**
 * Base64 without dependencies, for browsers, Bun and workerd alike (`btoa`/`atob` exist in all
 * three; `node:buffer` is never imported).
 *
 * Two alphabets are in use: standard base64 with padding for text-frame records and handshake
 * messages (the wire format of the channel), and unpadded base64url for keys and JWT segments.
 */

/** `String.fromCharCode` takes its bytes as arguments; this many stay far below engine limits. */
const CHUNK = 0x8000;

/** Standard base64 (with padding) of `bytes`. */
export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK));
  }
  return btoa(binary);
}

/**
 * Bytes of base64 text in either alphabet, padded or not. Throws on characters outside the
 * alphabet; it does not check that the text is canonical (see {@link decodeBase64UrlCanonical}).
 */
export function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  const standard = text.trim().replace(/-/g, "+").replace(/_/g, "/");
  const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

/** Unpadded base64url of `bytes` (RFC 4648 §5), as JWTs and JWKs use it. */
export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const BASE64URL = /^[A-Za-z0-9_-]*$/;

/**
 * Bytes of unpadded base64url text, or `null` when the text is not the one canonical encoding of
 * its bytes (wrong alphabet, padding, a stray bit in the last character). Keys and signatures are
 * compared as text elsewhere, so two spellings of one value must not both pass.
 */
export function decodeBase64UrlCanonical(text: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return null;
  const bytes = decodeBase64(text);
  return encodeBase64Url(bytes) === text ? bytes : null;
}
