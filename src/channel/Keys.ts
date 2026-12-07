/**
 * The daemon's static X25519 key: generation, its text form and its fingerprint.
 *
 * The public key travels as unpadded base64url of its 32 bytes (`code.machine.public_key`, the
 * ticket's `daemonPublicKey`), the secret key in the daemon's `machine.json` the same way. The
 * browser compares the key of a ticket with the one Zero shows as text, so only the canonical
 * spelling of a key is accepted.
 *
 * Replaces Impact Desktop's NaCl `Crypto.ts`: keys come from `@noble/curves` (synchronous, the same
 * in browsers, Bun and workerd), and no box encryption is left.
 */
import { x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { decodeBase64UrlCanonical, encodeBase64Url } from "./Base64.ts";
import { InvalidKey } from "./Errors.ts";

/** X25519 key length, public and secret. */
export const KEY_BYTES = 32;

export interface KeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

/** A fresh X25519 key pair from the platform's CSPRNG. */
export function generateKeyPair(): KeyPair {
  const secretKey = x25519.utils.randomSecretKey();
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

/** The key pair of a stored secret key. Throws {@link InvalidKey} for a wrong length. */
export function keyPairFromSecretKey(secretKey: Uint8Array): KeyPair {
  requireLength(secretKey, "secret");
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

export function exportPublicKey(publicKey: Uint8Array): string {
  requireLength(publicKey, "public");
  return encodeBase64Url(publicKey);
}

/** Throws {@link InvalidKey} for anything but the canonical base64url of 32 bytes. */
export function importPublicKey(text: string): Uint8Array {
  return importKey(text, "public");
}

export function exportSecretKey(secretKey: Uint8Array): string {
  requireLength(secretKey, "secret");
  return encodeBase64Url(secretKey);
}

/** Throws {@link InvalidKey} for anything but the canonical base64url of 32 bytes. */
export function importSecretKey(text: string): Uint8Array {
  return importKey(text, "secret");
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** Bytes of the key's SHA-256 shown: 80 bits, 16 base32 characters. */
const FINGERPRINT_BYTES = 10;

/**
 * What people compare to tell keys apart (Settings → Machines, `impact daemon status`): the first
 * 10 bytes of the SHA-256 of the public key, in RFC 4648 base32, in four groups of four
 * (`ABCD-EFGH-IJKL-MNOP`). Throws {@link InvalidKey} for a malformed key.
 */
export function keyFingerprint(publicKey: Uint8Array | string): string {
  const key = typeof publicKey === "string" ? importPublicKey(publicKey) : publicKey;
  requireLength(key, "public");
  const digest = sha256(key).subarray(0, FINGERPRINT_BYTES);
  let bits = 0;
  let value = 0;
  let text = "";
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      text += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return text.match(/.{4}/g)!.join("-");
}

function importKey(text: string, kind: "public" | "secret"): Uint8Array {
  const bytes = typeof text === "string" ? decodeBase64UrlCanonical(text) : null;
  if (bytes === null) throw new InvalidKey(`Invalid ${kind} key encoding`);
  requireLength(bytes, kind);
  return bytes;
}

function requireLength(key: Uint8Array, kind: "public" | "secret"): void {
  if (!(key instanceof Uint8Array) || key.byteLength !== KEY_BYTES) {
    throw new InvalidKey(`Invalid ${kind} key length (expected ${KEY_BYTES})`);
  }
}
