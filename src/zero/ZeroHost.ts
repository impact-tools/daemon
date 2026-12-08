/**
 * The Zero host: the Code replica of this machine, synced into every browser that reaches it (`zero.v1`).
 *
 *   store (`storage/CodeStore.ts`) ← writer (`ZeroWriter.ts`, the sessions' events) → change source → zero-cache
 *   (`ZeroCache.ts`, PGlite inside) ← bridge (`ZeroBridge.ts`, Zero's sockets in the channel) ← the browser's Zero
 *
 * On by default (`impactd run --zero off` turns it off); off on Windows, which has no build of the SQLite zero-cache
 * needs. zero-cache starts in the background, so the daemon serves `CodeRpcs` at once; until it is up (or when it
 * failed) the bridge answers `zero_unavailable` and the web reads the RPCs. A zero-cache that stops by itself is started
 * again, at most {@link MAX_RESTARTS} times.
 *
 * zero-cache and its PGlite are loaded only here, with a dynamic import: a daemon with Zero off never loads them.
 */
import { Effect, type Scope } from "effect"
import type { CodeEngineShape } from "../engine.ts"
import { Capability } from "../protocol/contract/Capabilities.ts"
import type { AdmittedConnection } from "../relay/Admission.ts"
import type { SessionHub } from "../server/Sessions.ts"
import type { CodeState } from "../server/State.ts"
import { type CodeStore, openCodeStore } from "../storage/CodeStore.ts"
import { serveZeroBridge } from "./ZeroBridge.ts"
import { startZeroWriter, type WorkspaceResolver } from "./ZeroWriter.ts"

const MAX_RESTARTS = 3
const RESTART_DELAY_MS = 10_000

export type ZeroState = "off" | "starting" | "ready" | "failed"

export interface ZeroHostOptions {
  readonly enabled: boolean
  readonly dataDir: string
  readonly engine: CodeEngineShape
  readonly hub: SessionHub
  /** Folders a client may reach. */
  readonly allows: (directory: string) => boolean
  /** The machine's registry (projects, workspaces, terminals), mirrored into the replica. */
  readonly state?: CodeState | undefined
  readonly resolve?: WorkspaceResolver | undefined
}

export interface ZeroHost {
  readonly state: () => ZeroState
  /** What `Info` announces: `zero.v1` unless Zero is off. */
  readonly capabilities: ReadonlyArray<string>
  /** Serves the connection's Zero streams until its scope closes. */
  readonly serve: (connection: AdmittedConnection) => Effect.Effect<void, never, Scope.Scope>
  /** Reads a session's title, mode and archived flag again (after an RPC changed one). */
  readonly touch: (sessionId: string) => Effect.Effect<void>
  /** Deletes a session's ask rows (after it was deleted or archived). */
  readonly dropAsks: (sessionId: string) => Effect.Effect<void>
  /** The replica's store, for the machine's registries (projects, worktrees, terminals); null while off. */
  readonly store: CodeStore | null
}

const OFF: ZeroHost = {
  state: () => "off",
  capabilities: [],
  serve: (connection) => serveZeroBridge(connection, () => null),
  touch: () => Effect.void,
  dropAsks: () => Effect.void,
  store: null,
}

/** Whether this platform can run the Zero host. */
export const zeroSupported = () => process.platform !== "win32"

/**
 * Imports `ZeroCache.ts` (and zero-cache with it) with the assets. The zero-sqlite3 shim opens its library from
 * `BEDROCK_SQLITE_LIB` as zero-cache's modules load, here and in zero-cache's write worker (a thread that copies
 * `process.env` when it starts), so the variable stays set; it is a file path, like zero-cache's own two.
 */
export const importZeroCache = async () => {
  const assets = await import("./ZeroAssets.ts")
  process.env["BEDROCK_SQLITE_LIB"] ??= assets.bedrockLibrary
  const { startZeroCache } = await import("./ZeroCache.ts")
  return { startZeroCache, assets }
}

/** Starts the Zero host in the current scope; see the module comment. Never fails: a failure leaves it off. */
export const startZeroHost = Effect.fnUntraced(function* (
  options: ZeroHostOptions,
): Effect.fn.Return<ZeroHost, never, Scope.Scope> {
  if (!options.enabled || !zeroSupported()) return OFF
  const opened = yield* Effect.acquireRelease(
    Effect.try(() => openCodeStore(options.dataDir)),
    (store) => Effect.sync(() => store.close()),
  ).pipe(Effect.result)
  if (opened._tag === "Failure") {
    yield* Effect.logError("zero: could not open the replica's store", opened.failure)
    return OFF
  }
  const store = opened.success
  const writer = yield* startZeroWriter({
    engine: options.engine,
    hub: options.hub,
    store,
    allows: options.allows,
    state: options.state,
    resolve: options.resolve,
  })

  let state: ZeroState = "starting"
  let syncSocket: string | null = null
  let stopCache: (() => Promise<void>) | null = null
  const runFork = Effect.runForkWith(yield* Effect.context<never>())
  const log = (message: string, fields?: Record<string, unknown>) =>
    void runFork(Effect.logInfo(message).pipe(Effect.annotateLogs(fields ?? {})))
  const warn = (message: string, fields?: Record<string, unknown>) =>
    void runFork(Effect.logWarning(message).pipe(Effect.annotateLogs(fields ?? {})))

  const start = async (attempt: number): Promise<void> => {
    const started = performance.now()
    try {
      const { startZeroCache, assets } = await importZeroCache()
      const cache = await startZeroCache({
        store,
        pgdataArchive: assets.pgdataArchive,
        assets: await assets.loadPgliteAssets(),
        log,
      })
      stopCache = cache.stop
      syncSocket = cache.syncSocket
      state = "ready"
      log("zero: zero-cache is up", { ms: Math.round(performance.now() - started), attempt })
      const crash = await cache.crashed
      if ((state as ZeroState) === "off") return
      stopCache = null
      syncSocket = null
      state = "failed"
      warn("zero: zero-cache stopped", { error: String(crash) })
      await cache.stop()
    } catch (error) {
      if ((state as ZeroState) === "off") return
      syncSocket = null
      state = "failed"
      warn("zero: zero-cache did not start", { error: error instanceof Error ? error.message : String(error), attempt })
    }
    if (attempt >= MAX_RESTARTS) return
    await Bun.sleep(RESTART_DELAY_MS)
    if ((state as ZeroState) !== "failed") return
    state = "starting"
    await start(attempt + 1)
  }
  void start(0)
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      const stop = stopCache
      stopCache = null
      syncSocket = null
      state = "off"
      await stop?.()
    }),
  )

  return {
    state: () => state,
    capabilities: [Capability.zero],
    serve: (connection) => serveZeroBridge(connection, () => syncSocket),
    touch: writer.touch,
    dropAsks: writer.dropAsks,
    store,
  }
})
