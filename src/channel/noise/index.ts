/**
 * Noise barrel: the conforming Noise_NK_25519_ChaChaPoly_SHA256 handshake,
 * its CipherState, and the protocol error. See `NoiseHandshake.ts`.
 *
 * Derived from Impact Desktop `packages/relay/src/noise/index.ts` (Apache-2.0, see NOTICE).
 */
export { NoiseProtocolError } from "../Errors.ts";
export { CipherState } from "./CipherState.ts";
export {
  createNoiseInitiator,
  createNoiseResponder,
  generateNoiseKeyPair,
  NOISE_NK_PROTOCOL_NAME,
} from "./NoiseHandshake.ts";
