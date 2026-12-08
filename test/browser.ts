/**
 * The browser's side of a Code connection, for tests: dial the relay with a client ticket, open the Noise NK channel
 * to the daemon's key, send the hello with an admission, then call RPCs: a small `EchoRpcs` group that the daemon side
 * serves with {@link serveEcho} (the connector's own tests), or the daemon's `CodeRpcs` ({@link codeThroughRelay}).
 */
import { Zero } from "@rocicorp/zero"
import { type Duration, Effect, Exit, Fiber, Layer, Schema, type Scope } from "effect"
import { Rpc, RpcClient, type RpcClientError, RpcGroup, RpcServer } from "effect/rpc"
import { CodeRpcs } from "../src/protocol/contract/CodeRpcs.ts"
import { ZeroSocketMux } from "../src/protocol/contract/ZeroFrames.ts"
import { codeZeroSchema } from "../src/protocol/contract/zero/schema.ts"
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

/** The RPC socket of a browser connection through the relay (channel open, hello sent). */
const browserSocket = (options: BrowserOptions) =>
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
    return yield* Layer.build(layerClientProtocol(socket).pipe(Layer.provide(CodeRpcSerialization)))
  })

/** Connects and runs `use` with a `CodeRpcs` client (for at most `timeout`); the exit says whether the daemon served it. */
export const codeThroughRelay = <A, E>(
  options: BrowserOptions,
  use: (client: RpcClient.FromGroup<typeof CodeRpcs, RpcClientError.RpcClientError>) => Effect.Effect<A, E>,
  timeout: Duration.Input = "15 seconds",
) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const protocol = yield* browserSocket(options)
      const client = yield* RpcClient.make(CodeRpcs).pipe(Effect.provideContext(protocol))
      return yield* use(client)
    }).pipe(Effect.scoped, Effect.provide(SecureChannelFactory.layer), Effect.timeout(timeout)),
  )

/** Connects and calls `Echo` once; the exit says whether the daemon served it. */
export const echoThroughRelay = (options: BrowserOptions, text: string) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const protocol = yield* browserSocket(options)
      const client = yield* RpcClient.make(EchoRpcs).pipe(Effect.provideContext(protocol))
      return yield* client.Echo({ text })
    }).pipe(Effect.scoped, Effect.provide(SecureChannelFactory.layer), Effect.timeout("15 seconds")),
  )

export const succeeded = <A>(exit: Exit.Exit<A, unknown>) => (Exit.isSuccess(exit) ? exit.value : undefined)

export type CodeZero = Zero<typeof codeZeroSchema>

/**
 * A browser's Zero client for the machine's Code replica (`zero.v1`), its socket on the channel's Zero streams (the
 * web's `CodeZeroProvider`, in memory). `close` ends the client and the connection.
 */
export const zeroThroughRelay = async (options: BrowserOptions, userId: string) => {
  const ready = Promise.withResolvers<CodeZero>()
  const connection = Effect.runFork(
    Effect.gen(function* () {
      const transport = yield* RelayTransport.dialRelay(options.relayUrl, options.ticket)
      const { openClient } = yield* SecureChannelFactory
      const channel = yield* openClient({
        transport,
        machineId: options.machineId,
        connectionId: options.cid,
        daemonPublicKey: options.daemonPublicKey,
      })
      let sending = Promise.resolve()
      const mux = new ZeroSocketMux((record) => {
        sending = sending.then(() => Effect.runPromise(channel.send(record.buffer).pipe(Effect.ignore)))
        return true
      })
      yield* makeClientRpcSocket(channel, {
        admission: options.admission,
        onFrame: (frame) => mux.receive(frame.tag, frame.data),
      })
      ready.resolve(
        new Zero({
          userID: `code-${userId}`,
          cacheURL: "https://code.zero.invalid",
          schema: codeZeroSchema,
          kvStore: "mem",
          createWebSocket: (url: string, protocol: string) => mux.open(url, protocol) as unknown as WebSocket,
        } as never) as unknown as CodeZero,
      )
      return yield* Effect.never
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureChannelFactory.layer),
      Effect.onExit((exit) => Effect.sync(() => ready.reject(new Error(`the Zero connection ended: ${exit._tag}`)))),
    ),
  )
  const zero = await ready.promise
  return {
    zero,
    close: async () => {
      await zero.close()
      await Effect.runPromise(Fiber.interrupt(connection))
    },
  }
}
