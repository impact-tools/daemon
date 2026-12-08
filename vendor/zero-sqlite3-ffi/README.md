# @rocicorp/zero-sqlite3 (Impact FFI shim)

A private, in-repo stand-in for `@rocicorp/zero-sqlite3`, the better-sqlite3 fork that
zero-cache uses for its SQLite replica. The root `package.json` overrides the real package:

```json
"overrides": { "@rocicorp/zero-sqlite3": "file:./vendor/zero-sqlite3-ffi" }
```

so `bun install` links `node_modules/@rocicorp/zero-sqlite3` to this directory and never fetches the
native addon or runs its install script. It is not a workspace.

## Why

- The native `@rocicorp/zero-sqlite3` addon crashes Bun, and the daemon runs on Bun.
- zero-cache needs the SQLite **bedrock** branch (`BEGIN CONCURRENT`, `journal_mode = wal2`).
  `bun:sqlite`'s SQLite has neither, and the daemon's own `bun:sqlite` database is never
  swapped (no `Database.setCustomSQLite`).

`index.js` implements the better-sqlite3 subset zero-cache 1.12.0 calls over `bun:ffi`, against
`native/<platform>-<arch>/libsqlite3-bedrock.<dylib|so>`. `BEDROCK_SQLITE_LIB` overrides the
library path. A missing library throws an error that names the build command.

## Building the library

```bash
bun run build:zero-native
```

`scripts/build-zero-native.ts` downloads the `@rocicorp/zero-sqlite3@1.2.0` tarball (checked
against its pinned integrity; the package is never installed), takes the bedrock amalgamation
from its `deps/sqlite3/sqlite3.{c,h}`, and compiles it with the flags in `native/defines.txt`
(copied from the real package's `deps/defines.gypi`, plus `SQLITE_ENABLE_LOAD_EXTENSION`): the
host's `cc` for the host's target, `zig cc` for any other (`--all` builds every target of
`scripts/build.ts` but Windows, where Zero is off). It also writes `assets/zero/pgdata.tar.gz`,
the initialized PGlite data directory. The outputs are gitignored; the script skips work when
they exist for the same inputs. `scripts/build.ts` embeds both in the compiled impactd.

## API covered

zero-cache imports the default export (`Database`) and `{ SqliteError }` from
`zero-cache/src/db/sqlite-corruption.js`, `services/replicator/change-processor.js`,
`services/litestream/vfs-watermark-reader.js`, `zqlite/src/db.js`,
`zqlite/src/sqlite-cost-model.js` and `zqlite/src/table-source.js`.

`Database`

- `new Database(path?, { readonly, fileMustExist, timeout })` (URI filenames on; busy timeout
  defaults to 5000 ms)
- `prepare(sql)`, `exec(sql)`, `pragma(source, { simple })`, `close()`
- `transaction(fn)` with `.deferred`, `.immediate`, `.exclusive`; nested calls become savepoints
- `inTransaction`, `open`, `name`, `readonly`, `memory`
- `persistWal(on)` (`SQLITE_FCNTL_PERSIST_WAL`)
- `loadExtension(path)`; `unsafeMode()` and `defaultSafeIntegers()` are accepted no-ops
- static `SqliteError` and `SQLITE_SCANSTAT_*` constants

`Statement`

- `run(...)` returns `{ changes, lastInsertRowid }`; `get(...)`, `all(...)`, `iterate(...)`
- positional binds, a single array, or an object of named parameters (`@x`, `:x`, `$x`);
  numbers, bigints, strings, booleans, `null`/`undefined`, `Uint8Array`
- `safeIntegers(on)` returns INTEGER columns as `bigint`
- `columns()` (names only), `reader`, `readonly`, `source`
- `pluck(on)`, `raw(on)`; `iterate()` also has `nextBatch(maxRows)`, `restart(...)` and `return()`
- `scanStatusV2(index, op, flags)`, `scanStatusReset()` (the cost model), `finalize()`

`SqliteError` carries `code` as the extended result code name (for example
`SQLITE_CONSTRAINT_PRIMARYKEY`, `SQLITE_BUSY_SNAPSHOT`), the way better-sqlite3 reports it.

## Extending it for a newer Zero

When Zero is upgraded (together with the web client in impact-relay, which speaks the same sync protocol):

1. Set the shim's `version` to the `@rocicorp/zero-sqlite3` version the new Zero depends on and
   update the pinned tarball in `scripts/build-zero-native.ts`; diff the real package's
   `deps/defines.gypi` against `native/defines.txt`; rerun `bun run build:zero-native`.
2. List what zero-cache now calls:
   `rg -l "zero-sqlite3" node_modules/@rocicorp/zero/out --glob '*.js'`, then grep those files
   for method and property names on the database and statement objects. Anything missing here
   fails at runtime with `undefined is not a function`, usually only on a specific path
   (replication, the cost model, litestream).
3. Add each missing method to `index.js`: declare the C function it needs in the `dlopen`
   symbol table, keep better-sqlite3's semantics (return shapes, error codes, `safeIntegers`),
   and keep the [patch](../../patches/) hunks marked `PATCH(impact)` applying.
4. Run `bun test test/zero-smoke.test.ts` and `bun run egress`.
