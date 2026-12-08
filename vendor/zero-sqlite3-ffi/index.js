// @rocicorp/zero-sqlite3 replacement over bun:ffi and a bedrock-branch SQLite shared library
// (BEGIN CONCURRENT, wal2). The root package.json overrides @rocicorp/zero-sqlite3 with this
// package, because the native addon crashes Bun and bun:sqlite's SQLite has neither
// BEGIN CONCURRENT nor wal2 (and the daemon's own bun:sqlite is never swapped out).
// It covers the better-sqlite3 subset zero-cache 1.12.0 calls (persistWal, pluck/raw and batched iteration included); README.md lists it and says
// how to extend it when a newer Zero calls more.
//
// The library is native/<platform>-<arch>/libsqlite3-bedrock.<dylib|so>, built by
// `bun run build:zero-native` (scripts/build-zero-native.ts); the compiled impactd embeds it. BEDROCK_SQLITE_LIB overrides
// the path (tests, custom builds).
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dlopen, FFIType as T, ptr, CString, toArrayBuffer } from "bun:ffi";

const libraryFileName = () => {
  if (process.platform === "darwin") return "libsqlite3-bedrock.dylib";
  if (process.platform === "linux") return "libsqlite3-bedrock.so";
  throw new Error(
    `@rocicorp/zero-sqlite3 (impact ffi shim): no bedrock SQLite build for ${process.platform}; ` +
      "only macOS and Linux are supported",
  );
};

const resolveLibrary = () => {
  const override = process.env.BEDROCK_SQLITE_LIB;
  if (override) return override;
  const here = dirname(fileURLToPath(import.meta.url));
  const path = join(here, "native", `${process.platform}-${process.arch}`, libraryFileName());
  if (!existsSync(path)) {
    throw new Error(
      `@rocicorp/zero-sqlite3 (impact ffi shim): bedrock SQLite library not found at ${path}. ` +
        "Run `bun run build:zero-native` from the repository root.",
    );
  }
  return path;
};

const LIB = resolveLibrary();
const { symbols: S } = dlopen(LIB, {
  sqlite3_open_v2: { args: [T.ptr, T.ptr, T.i32, T.ptr], returns: T.i32 },
  sqlite3_close_v2: { args: [T.ptr], returns: T.i32 },
  sqlite3_file_control: { args: [T.ptr, T.ptr, T.i32, T.ptr], returns: T.i32 },
  sqlite3_extended_result_codes: { args: [T.ptr, T.i32], returns: T.i32 },
  sqlite3_busy_timeout: { args: [T.ptr, T.i32], returns: T.i32 },
  sqlite3_exec: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
  sqlite3_prepare_v2: { args: [T.ptr, T.ptr, T.i32, T.ptr, T.ptr], returns: T.i32 },
  sqlite3_finalize: { args: [T.ptr], returns: T.i32 },
  sqlite3_reset: { args: [T.ptr], returns: T.i32 },
  sqlite3_clear_bindings: { args: [T.ptr], returns: T.i32 },
  sqlite3_step: { args: [T.ptr], returns: T.i32 },
  sqlite3_bind_parameter_count: { args: [T.ptr], returns: T.i32 },
  sqlite3_bind_parameter_name: { args: [T.ptr, T.i32], returns: T.ptr },
  sqlite3_bind_null: { args: [T.ptr, T.i32], returns: T.i32 },
  sqlite3_bind_int64: { args: [T.ptr, T.i32, T.i64], returns: T.i32 },
  sqlite3_bind_double: { args: [T.ptr, T.i32, T.f64], returns: T.i32 },
  sqlite3_bind_text: { args: [T.ptr, T.i32, T.ptr, T.i32, T.i64], returns: T.i32 },
  sqlite3_bind_blob: { args: [T.ptr, T.i32, T.ptr, T.i32, T.i64], returns: T.i32 },
  sqlite3_column_count: { args: [T.ptr], returns: T.i32 },
  sqlite3_column_name: { args: [T.ptr, T.i32], returns: T.ptr },
  sqlite3_column_type: { args: [T.ptr, T.i32], returns: T.i32 },
  sqlite3_column_int64: { args: [T.ptr, T.i32], returns: T.i64 },
  sqlite3_column_double: { args: [T.ptr, T.i32], returns: T.f64 },
  sqlite3_column_text: { args: [T.ptr, T.i32], returns: T.ptr },
  sqlite3_column_blob: { args: [T.ptr, T.i32], returns: T.ptr },
  sqlite3_column_bytes: { args: [T.ptr, T.i32], returns: T.i32 },
  sqlite3_changes64: { args: [T.ptr], returns: T.i64 },
  sqlite3_last_insert_rowid: { args: [T.ptr], returns: T.i64 },
  sqlite3_get_autocommit: { args: [T.ptr], returns: T.i32 },
  sqlite3_errmsg: { args: [T.ptr], returns: T.ptr },
  sqlite3_extended_errcode: { args: [T.ptr], returns: T.i32 },
  sqlite3_stmt_readonly: { args: [T.ptr], returns: T.i32 },
  sqlite3_stmt_scanstatus_v2: { args: [T.ptr, T.i32, T.i32, T.i32, T.ptr], returns: T.i32 },
  sqlite3_stmt_scanstatus_reset: { args: [T.ptr], returns: T.void },
  sqlite3_enable_load_extension: { args: [T.ptr, T.i32], returns: T.i32 },
  sqlite3_load_extension: { args: [T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
});

const ROW = 100,
  DONE = 101;
const CODES = {
  1: "SQLITE_ERROR",
  2: "SQLITE_INTERNAL",
  3: "SQLITE_PERM",
  4: "SQLITE_ABORT",
  5: "SQLITE_BUSY",
  6: "SQLITE_LOCKED",
  7: "SQLITE_NOMEM",
  8: "SQLITE_READONLY",
  9: "SQLITE_INTERRUPT",
  10: "SQLITE_IOERR",
  11: "SQLITE_CORRUPT",
  12: "SQLITE_NOTFOUND",
  13: "SQLITE_FULL",
  14: "SQLITE_CANTOPEN",
  15: "SQLITE_PROTOCOL",
  17: "SQLITE_SCHEMA",
  18: "SQLITE_TOOBIG",
  19: "SQLITE_CONSTRAINT",
  20: "SQLITE_MISMATCH",
  21: "SQLITE_MISUSE",
  25: "SQLITE_RANGE",
  26: "SQLITE_NOTADB",
  517: "SQLITE_BUSY_SNAPSHOT",
  261: "SQLITE_BUSY_RECOVERY",
  262: "SQLITE_LOCKED_SHAREDCACHE",
  1555: "SQLITE_CONSTRAINT_PRIMARYKEY",
  2067: "SQLITE_CONSTRAINT_UNIQUE",
  787: "SQLITE_CONSTRAINT_FOREIGNKEY",
  1299: "SQLITE_CONSTRAINT_NOTNULL",
};
const codeName = (c) => CODES[c] ?? CODES[c & 0xff] ?? `SQLITE_${c}`;
const enc = new TextEncoder();
const cstr = (s) => enc.encode(s + "\0");
const ptrOut = () => new BigUint64Array(1);

const stmtRegistry = new FinalizationRegistry((h) => S.sqlite3_finalize(h));

export class SqliteError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "SqliteError";
    this.code = code;
  }
}

class Statement {
  #db;
  #h;
  #cols;
  #names;
  #safe = false;
  #pluck = false;
  #raw = false;
  #named = null;
  constructor(db, h, sql) {
    this.#db = db;
    this.#h = h;
    this.source = sql;
    const n = S.sqlite3_column_count(h);
    this.#cols = n;
    this.#names = Array.from({ length: n }, (_, i) =>
      new CString(S.sqlite3_column_name(h, i)).toString(),
    );
    this.reader = n > 0;
    this.readonly = S.sqlite3_stmt_readonly(h) !== 0;
    const pc = S.sqlite3_bind_parameter_count(h);
    for (let i = 1; i <= pc; i++) {
      const p = S.sqlite3_bind_parameter_name(h, i);
      if (p) (this.#named ??= new Map()).set(new CString(p).toString().slice(1), i);
    }
  }
  get handle() {
    return this.#h;
  }
  safeIntegers(on = true) {
    this.#safe = on;
    return this;
  }
  // better-sqlite3: `pluck` returns the first column only, `raw` each row as an array; turning one on turns the
  // other off.
  pluck(on = true) {
    this.#pluck = on;
    if (on) this.#raw = false;
    return this;
  }
  raw(on = true) {
    this.#raw = on;
    if (on) this.#pluck = false;
    return this;
  }
  #bindOne(i, v) {
    const h = this.#h;
    let rc;
    if (v === null || v === undefined) rc = S.sqlite3_bind_null(h, i);
    else if (typeof v === "number")
      rc =
        Number.isInteger(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER
          ? S.sqlite3_bind_int64(h, i, v)
          : S.sqlite3_bind_double(h, i, v);
    else if (typeof v === "bigint") rc = S.sqlite3_bind_int64(h, i, v);
    else if (typeof v === "string") {
      const b = enc.encode(v);
      rc = S.sqlite3_bind_text(h, i, b.length ? ptr(b) : ptr(cstr("")), b.length, -1);
    } else if (typeof v === "boolean") rc = S.sqlite3_bind_int64(h, i, v ? 1 : 0);
    else if (v instanceof Uint8Array)
      rc = S.sqlite3_bind_blob(h, i, v.length ? ptr(v) : ptr(new Uint8Array(1)), v.length, -1);
    else throw new TypeError("unsupported bind value " + typeof v);
    if (rc) this.#db._throw(rc);
  }
  #bind(args) {
    const h = this.#h;
    S.sqlite3_reset(h);
    S.sqlite3_clear_bindings(h);
    if (args.length === 1 && Array.isArray(args[0])) args = args[0];
    let pos = 1;
    for (const a of args) {
      if (a !== null && typeof a === "object" && !(a instanceof Uint8Array) && !Array.isArray(a)) {
        for (const [k, v] of Object.entries(a)) {
          const i = this.#named?.get(k);
          if (i) this.#bindOne(i, v);
        }
      } else this.#bindOne(pos++, a);
    }
  }
  #row() {
    const h = this.#h,
      o = this.#raw ? [] : {};
    const cols = this.#pluck ? Math.min(1, this.#cols) : this.#cols;
    for (let i = 0; i < cols; i++) {
      let v;
      switch (S.sqlite3_column_type(h, i)) {
        case 1: {
          const x = S.sqlite3_column_int64(h, i);
          v = this.#safe ? BigInt(x) : Number(x);
          break;
        }
        case 2:
          v = S.sqlite3_column_double(h, i);
          break;
        case 3: {
          const n = S.sqlite3_column_bytes(h, i);
          const p = S.sqlite3_column_text(h, i);
          v = n ? new CString(p, 0, n).toString() : "";
          break;
        }
        case 4: {
          const n = S.sqlite3_column_bytes(h, i);
          const p = S.sqlite3_column_blob(h, i);
          v = n ? Buffer.from(toArrayBuffer(p, 0, n).slice(0)) : Buffer.alloc(0);
          break;
        }
        default:
          v = null;
      }
      if (this.#pluck) return v;
      if (this.#raw) o.push(v);
      else o[this.#names[i]] = v;
    }
    return o;
  }
  #step() {
    const rc = S.sqlite3_step(this.#h);
    if (rc === ROW || rc === DONE) return rc;
    S.sqlite3_reset(this.#h);
    this.#db._throw(rc);
  }
  run(...a) {
    this.#bind(a);
    while (this.#step() === ROW);
    S.sqlite3_reset(this.#h);
    const db = this.#db.handle;
    return {
      changes: Number(S.sqlite3_changes64(db)),
      lastInsertRowid: Number(S.sqlite3_last_insert_rowid(db)),
    };
  }
  get(...a) {
    this.#bind(a);
    const r = this.#step() === ROW ? this.#row() : undefined;
    S.sqlite3_reset(this.#h);
    return r;
  }
  all(...a) {
    this.#bind(a);
    const out = [];
    while (this.#step() === ROW) out.push(this.#row());
    S.sqlite3_reset(this.#h);
    return out;
  }
  // zero-sqlite3 1.2.0's iterator: `next`, `return`, and `nextBatch(maxRows)` (up to maxRows rows in one call; raw
  // mode gives one flat array of rowCount * columnCount values; a short batch is the last), `restart(...params)` to
  // run a finished iterator again.
  iterate(...a) {
    const stmt = this;
    let alive = true;
    stmt.#bind(a);
    const finish = () => {
      if (!alive) return;
      alive = false;
      S.sqlite3_reset(stmt.#h);
    };
    const stepRow = () => {
      let rc;
      try {
        rc = stmt.#step();
      } catch (e) {
        alive = false;
        throw e;
      }
      if (rc === ROW) return true;
      finish();
      return false;
    };
    const iterator = {
      next() {
        if (!alive || !stepRow()) return { done: true, value: undefined };
        return { done: false, value: stmt.#row() };
      },
      nextBatch(maxRows) {
        const out = [];
        for (let i = 0; alive && i < maxRows; i++) {
          if (!stepRow()) break;
          const row = stmt.#row();
          if (stmt.#raw) for (const v of row) out.push(v);
          else out.push(row);
        }
        return out;
      },
      restart(...params) {
        if (alive) throw new TypeError("The iterator must be finished before it is restarted");
        stmt.#bind(params);
        alive = true;
        return iterator;
      },
      return() {
        finish();
        return { done: true, value: undefined };
      },
      [Symbol.iterator]() {
        return iterator;
      },
    };
    return iterator;
  }
  columns() {
    return this.#names.map((name) => ({
      name,
      column: null,
      table: null,
      database: null,
      type: null,
    }));
  }
  scanStatusV2(idx, op, flags) {
    const out = new BigInt64Array(1);
    if (S.sqlite3_stmt_scanstatus_v2(this.#h, idx, op, flags, ptr(out))) return undefined;
    if (op === 3 || op === 4) {
      const p = Number(out[0]);
      return p ? new CString(p).toString() : undefined;
    } // NAME/EXPLAIN
    if (op === 2) return new Float64Array(out.buffer)[0]; // EST is a double
    return Number(out[0]);
  }
  scanStatusReset() {
    S.sqlite3_stmt_scanstatus_reset(this.#h);
  }
  finalize() {
    if (this.#h) {
      stmtRegistry.unregister(this);
      S.sqlite3_finalize(this.#h);
      this.#h = 0;
    }
  }
}

export default class Database {
  static SQLITE_SCANSTAT_NLOOP = 0;
  static SQLITE_SCANSTAT_NVISIT = 1;
  static SQLITE_SCANSTAT_EST = 2;
  static SQLITE_SCANSTAT_NAME = 3;
  static SQLITE_SCANSTAT_EXPLAIN = 4;
  static SQLITE_SCANSTAT_SELECTID = 5;
  static SQLITE_SCANSTAT_PARENTID = 6;
  static SQLITE_SCANSTAT_NCYCLE = 7;
  static SQLITE_SCANSTAT_COMPLEX = 1;
  static SqliteError = SqliteError;
  #h;
  #stmts = new Set();
  name;
  readonly;
  memory;
  open = false;
  constructor(path = ":memory:", options = {}) {
    if (!path) path = ":memory:";
    this.name = path;
    this.readonly = !!options.readonly;
    this.memory = path === ":memory:";
    const flags = options.readonly ? 0x1 : 0x2 | (options.fileMustExist ? 0 : 0x4); // READONLY | READWRITE|CREATE
    const out = ptrOut();
    const rc = S.sqlite3_open_v2(
      ptr(cstr(path)),
      ptr(out),
      flags | 0x40 /* URI */ | 0x8000 /* NOMUTEX */,
      null,
    );
    this.#h = Number(out[0]);
    if (rc) {
      const m = this.#h ? new CString(S.sqlite3_errmsg(this.#h)).toString() : "open failed";
      if (this.#h) S.sqlite3_close_v2(this.#h);
      throw new SqliteError(m, codeName(rc));
    }
    this.open = true;
    S.sqlite3_extended_result_codes(this.#h, 1);
    S.sqlite3_busy_timeout(this.#h, options.timeout ?? 5000);
  }
  get handle() {
    return this.#h;
  }
  get inTransaction() {
    return S.sqlite3_get_autocommit(this.#h) === 0;
  }
  _throw(rc) {
    const code = S.sqlite3_extended_errcode(this.#h) || rc;
    throw new SqliteError(new CString(S.sqlite3_errmsg(this.#h)).toString(), codeName(code));
  }
  prepare(sql) {
    const out = ptrOut();
    const b = cstr(sql);
    const rc = S.sqlite3_prepare_v2(this.#h, ptr(b), b.length, ptr(out), null);
    if (rc) this._throw(rc);
    const h = Number(out[0]);
    if (!h) throw new RangeError("The supplied SQL string contains no statements");
    const st = new Statement(this, h, sql);
    this.#stmts.add(new WeakRef(st));
    stmtRegistry.register(st, h, st);
    return st;
  }
  exec(sql) {
    const rc = S.sqlite3_exec(this.#h, ptr(cstr(sql)), null, null, null);
    if (rc) this._throw(rc);
    return this;
  }
  pragma(src, opts = {}) {
    const st = this.prepare(`PRAGMA ${src}`);
    try {
      const rows = st.all();
      if (opts.simple) {
        const r = rows[0];
        return r ? r[Object.keys(r)[0]] : undefined;
      }
      return rows;
    } finally {
      st.finalize();
    }
  }
  transaction(fn) {
    const self = this;
    const mk = (begin) =>
      function (...args) {
        if (self.inTransaction) {
          self.exec("SAVEPOINT zs");
          try {
            const r = fn.apply(this, args);
            self.exec("RELEASE zs");
            return r;
          } catch (e) {
            self.exec("ROLLBACK TO zs");
            self.exec("RELEASE zs");
            throw e;
          }
        }
        self.exec(begin);
        try {
          const r = fn.apply(this, args);
          self.exec("COMMIT");
          return r;
        } catch (e) {
          if (self.inTransaction) self.exec("ROLLBACK");
          throw e;
        }
      };
    const t = mk("BEGIN");
    t.deferred = t;
    t.immediate = mk("BEGIN IMMEDIATE");
    t.exclusive = mk("BEGIN EXCLUSIVE");
    return t;
  }
  unsafeMode() {
    return this;
  }
  // zero-sqlite3 1.2.0: keep the WAL file when the last connection closes (SQLITE_FCNTL_PERSIST_WAL = 10); an
  // in-memory database has none (SQLITE_NOTFOUND = 12).
  persistWal(persist = true) {
    const arg = new Int32Array([persist ? 1 : 0]);
    const rc = S.sqlite3_file_control(this.#h, ptr(cstr("main")), 10, ptr(arg));
    if (rc !== 0 && rc !== 12) this._throw(rc);
    return this;
  }
  defaultSafeIntegers() {
    return this;
  }
  loadExtension(p) {
    S.sqlite3_enable_load_extension(this.#h, 1);
    const rc = S.sqlite3_load_extension(this.#h, ptr(cstr(p)), null, null);
    if (rc) this._throw(rc);
    return this;
  }
  close() {
    if (!this.open) return this;
    for (const r of this.#stmts) r.deref()?.finalize();
    this.#stmts.clear();
    S.sqlite3_close_v2(this.#h);
    this.open = false;
    return this;
  }
}
