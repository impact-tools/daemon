/**
 * `@impact-llm/code-channel/effect`: the channel's Effect API (the browser's connection manager and
 * the daemon use it; the relay does not). This is the only entry whose import graph reaches
 * `effect`.
 */
export {
  ChannelClosed,
  fromCoreError,
  HandshakeFailed,
  HandshakeTimeout,
  RecordFailed,
  SecureChannelRejected,
} from "./effect/Errors.ts";
export type { ChannelError, HandshakeError, RelayError } from "./effect/Errors.ts";
export { RelaySocketFactory, RelayTransport } from "./effect/RelayTransport.ts";
export type { DialOptions, RelayFrame, RelayTransportShape } from "./effect/RelayTransport.ts";
export {
  DEFAULT_HANDSHAKE_TIMEOUT,
  DEFAULT_HELLO_RETRY_INTERVAL,
  makeSecureChannelFactory,
  SecureChannelFactory,
} from "./effect/SecureChannelFactory.ts";
export type {
  OpenClientOptions,
  OpenDaemonOptions,
  SecureChannel,
  SecureChannelFactorySettings,
  SecureChannelFactoryShape,
} from "./effect/SecureChannelFactory.ts";
export {
  acceptRpcSocket,
  CodeRpcSerialization,
  DEFAULT_HELLO_TIMEOUT,
  HELLO_VERSION,
  HelloFailed,
  layerClientProtocol,
  layerServerProtocol,
  makeClientRpcSocket,
  MAX_RPC_FRAME_BYTES,
  refuseAdmission,
  RPC_FRAME_TAG,
} from "./effect/RpcSocket.ts";
export type { AcceptedRpcSocket, RpcSocketOptions, TaggedFrame } from "./effect/RpcSocket.ts";
