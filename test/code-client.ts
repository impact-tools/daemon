/**
 * A `CodeRpcs` client talking to a daemon's `CodeServer` over the real end-to-end channel (Noise NK, records, the RPC
 * socket with its hello), but without a relay: the two ends of the channel share an in-memory socket pair. What the
 * relay adds (routing, tickets, admission) has its own tests (`connector.test.ts`, `relay-wrangler.test.ts`).
 */
import { Effect, Exit, Layer, Scope } from "effect"
import { RpcClient, type RpcClientError } from "effect/rpc"
import {
  acceptRpcSocket,
  CodeRpcSerialization,
  layerClientProtocol,
  makeClientRpcSocket,
  makeSecureChannelFactory,
  RelayTransport,
} from "../src/channel/effect.ts"
import { exportPublicKey, type KeyPair } from "../src/channel/index.ts"
import type { Transport } from "../src/channel/channel/Transport.ts"
import { CodeRpcs } from "../src/protocol/contract/CodeRpcs.ts"
import type { AdmittedConnection } from "../src/relay/Admission.ts"
import type { CodeServer } from "../src/server/CodeServer.ts"

const channels = makeSecureChannelFactory({ handshakeTimeout: "10 seconds", helloRetryInterval: "200 millis" })

/** Two connected in-memory transports: what one sends, the other receives; a close ends both. */
export const transportPair = (): [Transport, Transport] => {
  let closed = false
  const make = (): Transport => ({
    onmessage: null,
    onclose: null,
    onerror: null,
    send: () => undefined,
    close: () => undefined,
  })
  const a = make()
  const b = make()
  const wire = (from: Transport, to: Transport) => {
    from.send = (data) => {
      if (closed) throw new Error("closed")
      const copy = typeof data === "string" ? data : data.slice(0)
      queueMicrotask(() => to.onmessage?.({ data: copy, isBinary: typeof copy !== "string" }))
    }
    from.close = (code = 1000, reason = "") => {
      if (closed) return
      closed = true
      queueMicrotask(() => {
        a.onclose?.(code, reason)
        b.onclose?.(code, reason)
      })
    }
  }
  wire(a, b)
  wire(b, a)
  return [a, b]
}

export type CodeClient = RpcClient.FromGroup<typeof CodeRpcs, RpcClientError.RpcClientError>

export interface Connected {
  readonly client: CodeClient
  /** Ends the connection (both ends), as a dropped relay socket would. */
  readonly close: () => Promise<void>
}

let connections = 0

/** Connects a client to `server` through a fresh channel; the daemon side serves it until the pair closes. */
export const connect = async (server: CodeServer, keyPair: KeyPair, machineId = "mch_test"): Promise<Connected> => {
  const scope = Effect.runSync(Scope.make())
  const connectionId = `conn_${++connections}`
  const [browserEnd, daemonEnd] = transportPair()
  const daemon = Effect.gen(function* () {
    const transport = yield* RelayTransport.fromTransport(daemonEnd)
    const channel = yield* channels.openDaemon({ transport, daemonKeyPair: keyPair, machineId, connectionId })
    const accepted = yield* acceptRpcSocket(channel)
    const connection: AdmittedConnection = {
      connectionId,
      userId: "user_test",
      label: "test client",
      socket: accepted.socket,
      channel,
      ended: accepted.ended,
    }
    yield* server.serve(connection).pipe(Effect.raceFirst(accepted.ended))
  }).pipe(Effect.scoped, Effect.ignore)
  const client = Effect.gen(function* () {
    yield* Effect.forkIn(daemon, scope)
    const transport = yield* RelayTransport.fromTransport(browserEnd)
    const channel = yield* channels.openClient({
      transport,
      machineId,
      connectionId,
      daemonPublicKey: exportPublicKey(keyPair.publicKey),
    })
    const socket = yield* makeClientRpcSocket(channel, { admission: "test-admission" })
    const protocol = yield* Layer.build(layerClientProtocol(socket).pipe(Layer.provide(CodeRpcSerialization)))
    return yield* RpcClient.make(CodeRpcs).pipe(Effect.provideContext(protocol))
  })
  const made = await Effect.runPromise(client.pipe(Scope.provide(scope)))
  return {
    client: made,
    close: async () => {
      browserEnd.close(1001, "test break")
      await Effect.runPromise(Scope.close(scope, Exit.void))
    },
  }
}
