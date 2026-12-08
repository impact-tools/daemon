/**
 * zero-cache inside the daemon process:
 *
 *   1. PGlite (its CVR and change database), persistent in `<dataDir>/zero/pg`, created on first start from the
 *      pre-initdb data directory `assets/zero/pgdata.tar.gz` (`bun run build:zero-native`; initdb never runs here), and
 *      served to zero-cache through pglite-socket on a Unix socket;
 *   2. the change source (`ZeroHttp.ts`) on another Unix socket, and the query endpoint in process;
 *   3. `runWorker(parent, env)` in SINGLE_PROCESS mode with an EventEmitter parent; its `["ready"]` ends the start.
 *      zero-cache's own listeners are Unix sockets too (`ZERO_LISTEN_DIR`, a patch of `@rocicorp/zero`): what the
 *      bridge (`ZeroBridge.ts`) dials is `<run>/zero-<port>.sock`.
 *
 * No TCP port, no outbound connection: the patched `@rocicorp/zero` loads no `.env`, starts no OpenTelemetry export
 * and no anonymous telemetry, and every address in its environment is a Unix socket or the in-process query endpoint.
 * The settings are passed in `env` only; `process.env` gets the two names zero-cache reads from there (`SINGLE_PROCESS`
 * and `ZERO_LISTEN_DIR`, neither a secret).
 *
 * `stop` is the SIGTERM path: zero-cache drains (at most {@link SHUTDOWN_TIMEOUT_MS}), then pglite-socket stops and
 * PGlite closes. When the store's fingerprint changed (`CodeStore.ts`), the replica files go and zero-cache syncs from
 * scratch.
 *
 * Ported from Impact Desktop (`packages/server/src/zero/ZeroCache.ts`, Apache-2.0; see NOTICE).
 */
import { PGlite } from "@electric-sql/pglite"
import { PGLiteSocketServer } from "@electric-sql/pglite-socket"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import path from "node:path"
import type { CodeStore } from "../storage/CodeStore.ts"
import { makeZeroChangeSource } from "./ZeroChangeSource.ts"
import { installQueryEndpoint, QUERY_URL, serveChangeSource } from "./ZeroHttp.ts"
import { guardPgliteSession } from "./PgliteSessionGuard.ts"
import { runWorker, type ZeroWorkerParent } from "./ZeroInternals.ts"

/** How long `stop` waits for zero-cache to drain. */
const SHUTDOWN_TIMEOUT_MS = 10_000

/** pglite-socket's connection cap; zero-cache opens a few CVR and change-DB connections. */
const PG_MAX_CONNECTIONS = 64

/** zero-cache's port number: only names its sockets (`zero-4848.sock`, and `zero-4849.sock` for the change streamer). */
export const ZERO_PORT = 4848

/** PGlite's server flags (shared_buffers=16MB keeps its memory small). */
const PG_START_PARAMS = [
  "--single",
  "-F",
  "-O",
  "-j",
  "-c",
  "search_path=public",
  "-c",
  "exit_on_error=false",
  "-c",
  "log_checkpoints=false",
  "-c",
  "max_worker_processes=0",
  "-c",
  "max_parallel_workers=0",
  "-c",
  "max_parallel_workers_per_gather=0",
  "-c",
  "io_method=sync",
  "-c",
  "max_parallel_maintenance_workers=0",
  "-c",
  "shared_buffers=16MB",
]

const FINGERPRINT_FILE = "replica.fingerprint"

/** What PGlite needs that a compiled binary embeds (`scripts/build.ts`); from `node_modules` otherwise. */
export interface PgliteAssets {
  readonly pgliteWasmModule?: WebAssembly.Module | undefined
  readonly fsBundle?: Blob | undefined
}

export interface ZeroCacheOptions {
  readonly store: CodeStore
  /** The pre-initdb PGlite data directory archive. */
  readonly pgdataArchive: string
  readonly assets?: PgliteAssets | undefined
  readonly log: (message: string, fields?: Record<string, unknown>) => void
  /** zero-cache's own log level (it logs to stdout, which the daemon's launcher keeps): `error` by default. */
  readonly logLevel?: "debug" | "info" | "warn" | "error" | undefined
}

export interface ZeroCache {
  /** zero-cache's sync socket (what the bridge dials). */
  readonly syncSocket: string
  /** Settles when zero-cache stopped by itself (a crash): its error. */
  readonly crashed: Promise<unknown>
  readonly stop: () => Promise<void>
}

/** The parent "process" zero-cache's runner talks to. */
const makeParent = (onReady: () => void): ZeroWorkerParent => {
  const parent = new EventEmitter() as ZeroWorkerParent
  parent.send = (message: unknown) => {
    if (Array.isArray(message) && message[0] === "ready") onReady()
    return true
  }
  parent.kill = () => undefined
  parent.pid = process.pid
  parent.onMessageType = () => parent
  parent.onceMessageType = () => parent
  return parent
}

const removeReplica = (replicaFile: string) => {
  for (const suffix of ["", "-wal", "-wal2", "-shm"]) rmSync(`${replicaFile}${suffix}`, { force: true })
}

/** A directory for the sockets: `<zero>/run`, or a private one in the temp dir when that path is too long for one. */
const socketDirectory = (zeroDir: string) => {
  const preferred = path.join(zeroDir, "run")
  // sun_path holds 104 bytes on macOS; the longest name here is `.s.PGSQL.5432` / `zero-4849.sock`.
  if (preferred.length <= 80) {
    mkdirSync(preferred, { recursive: true, mode: 0o700 })
    return preferred
  }
  const short = path.join("/tmp", `impactd-${process.getuid?.() ?? "u"}-${randomUUID().slice(0, 8)}`)
  mkdirSync(short, { recursive: true, mode: 0o700 })
  return short
}

/** Starts PGlite, the change source and zero-cache; resolves once zero-cache is ready. */
export const startZeroCache = async (options: ZeroCacheOptions): Promise<ZeroCache> => {
  const { store, log } = options
  const zeroDir = store.directory
  const pgDir = path.join(zeroDir, "pg")
  const replicaFile = path.join(zeroDir, "replica.db")
  const fingerprintFile = path.join(zeroDir, FINGERPRINT_FILE)
  if (!existsSync(fingerprintFile) || (await Bun.file(fingerprintFile).text()) !== store.fingerprint) {
    removeReplica(replicaFile)
    await Bun.write(fingerprintFile, store.fingerprint)
  }
  const run = socketDirectory(zeroDir)
  for (const name of [".s.PGSQL.5432", `zero-${ZERO_PORT}.sock`, `zero-${ZERO_PORT + 1}.sock`, "changes.sock"]) {
    rmSync(path.join(run, name), { force: true })
  }

  const cleanups: Array<() => Promise<void> | void> = []
  const cleanup = async () => {
    for (const step of cleanups.splice(0).reverse()) {
      try {
        await step()
      } catch (error) {
        log("zero: a cleanup step failed", { error: String(error) })
      }
    }
  }

  try {
    // 1. PGlite behind pglite-socket.
    const firstStart = !existsSync(path.join(pgDir, "PG_VERSION"))
    if (firstStart && !existsSync(options.pgdataArchive)) {
      throw new Error(`the PGlite data archive is missing (${options.pgdataArchive}); run bun run build:zero-native`)
    }
    const pg = await PGlite.create(pgDir, {
      startParams: PG_START_PARAMS,
      ...(firstStart ? { loadDataDir: Bun.file(options.pgdataArchive) } : {}),
      ...(options.assets?.pgliteWasmModule === undefined ? {} : { pgliteWasmModule: options.assets.pgliteWasmModule }),
      ...(options.assets?.fsBundle === undefined ? {} : { fsBundle: options.assets.fsBundle }),
    })
    cleanups.push(() => pg.close())
    const pgSocket = path.join(run, ".s.PGSQL.5432")
    const pgServer = new PGLiteSocketServer({
      // One PGlite session behind several sockets: keep each extended-protocol cycle whole.
      db: guardPgliteSession(pg),
      path: pgSocket,
      maxConnections: PG_MAX_CONNECTIONS,
    })
    await pgServer.start()
    cleanups.push(() => pgServer.stop())
    const pgUrl = `postgres://postgres:postgres@unix/postgres?socket=${encodeURIComponent(pgSocket)}&sslmode=disable`

    // 2. The change source and the query endpoint.
    const changeSource = makeZeroChangeSource(store, log)
    cleanups.push(() => changeSource.close())
    const changes = serveChangeSource(path.join(run, "changes.sock"), changeSource)
    cleanups.push(() => changes.stop())
    cleanups.push(installQueryEndpoint())

    // 3. zero-cache.
    const env: Record<string, string> = {
      SINGLE_PROCESS: "1",
      ZERO_LISTEN_DIR: run,
      ZERO_UPSTREAM_TYPE: "custom",
      ZERO_UPSTREAM_DB: changes.url,
      ZERO_CVR_DB: pgUrl,
      ZERO_CHANGE_DB: pgUrl,
      ZERO_CVR_MAX_CONNS: "4",
      ZERO_REPLICA_FILE: replicaFile,
      ZERO_PORT: String(ZERO_PORT),
      ZERO_QUERY_URL: QUERY_URL,
      ZERO_NUM_SYNC_WORKERS: "1",
      ZERO_ENABLE_QUERY_PLANNER: "false",
      ZERO_ENABLE_TELEMETRY: "false",
      ZERO_ENABLE_STARTUP_MESSAGE: "0",
      ZERO_ENABLE_CRUD_MUTATIONS: "false",
      ZERO_AUTO_RESET: "true",
      ZERO_APP_PUBLICATIONS: "",
      ZERO_ADMIN_PASSWORD: randomUUID(),
      ZERO_LOG_LEVEL: options.logLevel ?? "error",
    }
    // zero-cache reads these two from `process.env` itself (its single-process switch and the listener patch).
    process.env["SINGLE_PROCESS"] = "1"
    process.env["ZERO_LISTEN_DIR"] = run

    const exited = Promise.withResolvers<number>()
    const ready = Promise.withResolvers<void>()
    const parent = makeParent(() => ready.resolve())
    parent.once("exit", (code: unknown) => exited.resolve(typeof code === "number" ? code : 0))
    let stopping = false
    const worker = runWorker(parent, env)
    const crashed = worker.then(
      () => (stopping ? new Promise<never>(() => undefined) : new Error("zero-cache exited")),
      (error: unknown) => error,
    )
    await Promise.race([
      ready.promise,
      crashed.then((error) => Promise.reject(error instanceof Error ? error : new Error(String(error)))),
    ])
    cleanups.push(async () => {
      stopping = true
      parent.emit("SIGTERM", "SIGTERM")
      const drained = await Promise.race([
        exited.promise.then(() => true),
        Bun.sleep(SHUTDOWN_TIMEOUT_MS).then(() => false),
      ])
      if (!drained) log("zero: zero-cache did not drain in time")
    })
    return { syncSocket: path.join(run, `zero-${ZERO_PORT}.sock`), crashed, stop: cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}
