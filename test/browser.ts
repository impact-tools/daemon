/**
 * The browser's side of a Code connection, for tests: dial the relay with a client ticket, open the Noise NK channel
 * to the daemon's key, send the hello with an admission, then call a small `EchoRpcs` group that the daemon side
 * serves with {@link serveEcho} (the `CodeRpcs` server arrives with task 3.2).
 */
import { Effect, Exit, Layer, Schema, type Scope } from "effect"
import { Rpc, RpcClient, RpcGroup, RpcServer } from "effect/rpc"
import {
  CodeRpcSerialization,
  layerClientProtocol,
  layerServerProtocol,
  makeClientRpcSocket,
  RelayTransport,
  SecureChannelFactory,
} from "../src/channel/effect.ts"
import type { AdmittedConnection } from "../src/relay/Admission.ts"

export const EchoRpcs = RpcGroup.make(Rpc.make("Echo", { payload: { text: Schema.String }, success: Schema.String }))

/** Serves `EchoRpcs` on an admitted connection (the daemon's `serve`). */
export const serveEcho = (connection: AdmittedConnection): Effect.Effect<void, never, Scope.Scope> =>
  Layer.build(
    RpcServer.layer(EchoRpcs).pipe(
      Layer.provide(EchoRpcs.toLayer({ Echo: ({ text }) => Effect.succeed(`${connection.label}: ${text}`) })),
      Layer.provide(layerServerProtocol(connection.socket, connection.connectionId)),
      Layer.provide(CodeRpcSerialization),
    ),
  ).pipe(Effect.andThen(Effect.never))

export interface BrowserOptions {
  /** The relay's `/ws` address. */
  readonly relayUrl: string
  readonly machineId: string
  readonly daemonPublicKey: string
  readonly cid: string
  readonly ticket: string
  readonly admission: string
}

/** Connects and calls `Echo` once; the exit says whether the daemon served it. */
export const echoThroughRelay = (options: BrowserOptions, text: string) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const transport = yield* RelayTransport.dialRelay(options.relayUrl, options.ticket)
      const { openClient } = yield* SecureChannelFactory
      const channel = yield* openClient({
        transport,
        machineId: options.machineId,
        connectionId: options.cid,
        daemonPublicKey: options.daemonPublicKey,
      })
      const socket = yield* makeClientRpcSocket(channel, { admission: options.admission })
      const protocol = yield* Layer.build(layerClientProtocol(socket).pipe(Layer.provide(CodeRpcSerialization)))
      const client = yield* RpcClient.make(EchoRpcs).pipe(Effect.provideContext(protocol))
      return yield* client.Echo({ text })
    }).pipe(Effect.scoped, Effect.provide(SecureChannelFactory.layer), Effect.timeout("15 seconds")),
  )

export const succeeded = <A>(exit: Exit.Exit<A, unknown>) => (Exit.isSuccess(exit) ? exit.value : undefined)
