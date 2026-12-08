/**
 * The files the Zero host needs besides code: the pre-initdb PGlite data directory (`assets/zero/pgdata.tar.gz`) and
 * the bedrock SQLite library of the zero-sqlite3 shim, both made by `bun run build:zero-native`, and PGlite's own wasm
 * and data. From the checkout here; a compiled binary embeds them (`scripts/build.ts` replaces this module).
 */
import path from "node:path"
import type { PgliteAssets } from "./ZeroCache.ts"

/** The pre-initdb PGlite data directory archive. */
export const pgdataArchive: string = path.join(import.meta.dir, "..", "..", "assets", "zero", "pgdata.tar.gz")

/** The shim's bedrock SQLite library (`vendor/zero-sqlite3-ffi`; `bun install` copies the shim without it). */
export const bedrockLibrary: string = path.join(
  import.meta.dir,
  "..",
  "..",
  "vendor",
  "zero-sqlite3-ffi",
  "native",
  `${process.platform}-${process.arch}`,
  process.platform === "darwin" ? "libsqlite3-bedrock.dylib" : "libsqlite3-bedrock.so",
)

/** PGlite's wasm and data: from `node_modules` (PGlite finds them itself). */
export const loadPgliteAssets = async (): Promise<PgliteAssets> => ({})
