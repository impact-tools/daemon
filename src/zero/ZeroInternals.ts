/**
 * The two zero-cache internals the Zero host needs that `@rocicorp/zero` does not export: `runWorker` (the zero-cache
 * runner) and the lexi-version codec Zero uses for watermarks. The package's exports map has no `./out/*`, so they are
 * imported by their path in `node_modules`, which `bun build --compile` bundles like any relative import. A Zero bump
 * re-checks both paths and `runWorker`'s signature.
 *
 * Ported from Impact Desktop (`packages/server/src/zero/ZeroInternals.ts`, Apache-2.0; see NOTICE), which loads them
 * by absolute path at run time instead.
 */
import type { EventEmitter } from "node:events"
import * as runner from "../../node_modules/@rocicorp/zero/out/zero-cache/src/server/runner/run-worker.js"
import * as lexi from "../../node_modules/@rocicorp/zero/out/zero-cache/src/types/lexi-version.js"

/**
 * The parent "process" zero-cache's runner talks to in single-process mode: it `send`s `["ready", …]` once every worker
 * is up, listens for `SIGTERM`/`SIGINT` on it and emits `exit` on it when it has drained.
 */
export interface ZeroWorkerParent extends EventEmitter {
  send(message: unknown, sendHandle?: unknown, callback?: (error: Error | null) => void): boolean
  kill(signal?: NodeJS.Signals): void
  pid?: number | undefined
  onMessageType(type: string, handler: (message: unknown) => void): this
  onceMessageType(type: string, handler: (message: unknown) => void): this
}

/** `runWorker(parent, env)` from zero-cache's runner. Resolves once zero-cache has exited. */
export type RunWorker = (parent: ZeroWorkerParent | null, env: NodeJS.ProcessEnv) => Promise<void>

export const runWorker = runner.runWorker as unknown as RunWorker

/** A changelog sequence number as a Zero watermark (lexicographically sortable). */
export const versionToLexi = lexi.versionToLexi as (version: number | bigint) => string

/** A Zero watermark back to the sequence number. */
export const versionFromLexi = lexi.versionFromLexi as (lexi: string) => bigint
