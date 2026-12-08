/**
 * The daemon's copy of the Code replica (`protocol/contract/zero/schema.ts`): one SQLite file (`<dataDir>/zero/code.db`,
 * `bun:sqlite`) with a table per Zero table, the same names and columns (JSON as TEXT, booleans as INTEGER). The
 * Zero host serves it to zero-cache (`zero/ZeroChangeSource.ts`); `zero/ZeroWriter.ts` writes it as the sessions'
 * events happen.
 *
 * Every insert, update and delete leaves one row per touched record in `_zero_changelog` (triggers; a record written
 * twice keeps only its latest entry, so the backlog grows with the records, not the writes). The change source sends
 * what the changelog holds after zero-cache's watermark and trims it on zero-cache's acks.
 *
 * A column the contract adds is added here at open (`ALTER TABLE … ADD COLUMN`); nothing is ever dropped. The
 * fingerprint of the tables (with the store's random id) tells the Zero host when zero-cache's replica no longer
 * matches this file and must sync from scratch.
 */
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import { CODE_ZERO_SCHEMA_VERSION, codeZeroSchema, type CodeZeroTable } from "../protocol/contract/zero/schema.ts"

/** A column's storage type: Zero's value type, as SQLite keeps it. */
export type ColumnType = "string" | "number" | "boolean" | "json"

export interface ColumnSpec {
  readonly name: string
  readonly type: ColumnType
  readonly optional: boolean
}

export interface TableSpec {
  readonly name: CodeZeroTable
  readonly key: string
  readonly columns: ReadonlyArray<ColumnSpec>
}

/** A record of a replica table, in Zero's terms (JSON parsed, booleans as booleans, absent optionals as null). */
export type Row = Record<string, unknown>

/** The replica's tables, read from the contract's schema. */
export const TABLES: ReadonlyArray<TableSpec> = Object.values(codeZeroSchema.tables).map((table) => {
  const key = table.primaryKey[0]
  if (key === undefined || table.primaryKey.length !== 1) throw new Error(`${table.name}: one key column expected`)
  return {
    name: table.name as CodeZeroTable,
    key,
    columns: Object.entries(table.columns).map(([name, column]) => ({
      name,
      type: column.type as ColumnType,
      optional: column.optional === true,
    })),
  }
})

const SPECS = new Map(TABLES.map((table) => [table.name, table]))

/** The spec of `table`. */
export const tableSpec = (table: CodeZeroTable): TableSpec => SPECS.get(table)!

const SQL_TYPES: Record<ColumnType, string> = { string: "TEXT", number: "REAL", boolean: "INTEGER", json: "TEXT" }

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

/** The fingerprint of the tables' shape and the store's identity (see the module comment). */
const fingerprintOf = (storeId: string) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        CODE_ZERO_SCHEMA_VERSION,
        storeId,
        TABLES.map((table) => [table.name, table.key, table.columns.map((c) => [c.name, c.type, c.optional])]),
      ]),
    )
    .digest("hex")
    .slice(0, 16)

const encode = (type: ColumnType, value: unknown): string | number | null => {
  if (value === undefined || value === null) return null
  switch (type) {
    case "json":
      return JSON.stringify(value)
    case "boolean":
      return value === true ? 1 : 0
    default:
      return value as string | number
  }
}

const decode = (type: ColumnType, value: unknown): unknown => {
  if (value === null || value === undefined) return null
  switch (type) {
    case "json":
      return JSON.parse(value as string)
    case "boolean":
      return value === 1 || value === true
    default:
      return value
  }
}

export interface ChangelogEntry {
  readonly seq: number
  readonly tbl: CodeZeroTable
  readonly rowId: string
}

export interface CodeStore {
  /** `<dataDir>/zero`: the store, and the Zero host's files beside it. */
  readonly directory: string
  /** Changes when the store is new or its tables changed: the replica built from an older one is stale. */
  readonly fingerprint: string
  readonly get: (table: CodeZeroTable, id: string) => Row | undefined
  /** Records of `table` whose `column` is `value`. */
  readonly where: (table: CodeZeroTable, column: string, value: string | number) => ReadonlyArray<Row>
  readonly all: (table: CodeZeroTable) => IterableIterator<Row>
  /** Inserts or replaces a whole record (missing optional columns become null). */
  readonly put: (table: CodeZeroTable, row: Row) => void
  /** Changes some columns of a record; false when there is none. Unchanged values write nothing. */
  readonly patch: (table: CodeZeroTable, id: string, fields: Row) => boolean
  readonly remove: (table: CodeZeroTable, id: string) => void
  readonly removeWhere: (table: CodeZeroTable, column: string, value: string | number) => void
  /** Runs `body` in one transaction (nested calls join it). */
  readonly transaction: <A>(body: () => A) => A
  readonly meta: (key: string) => string | undefined
  readonly setMeta: (key: string, value: string) => void
  /** The highest changelog seq ever given (never reused, even after a trim). */
  readonly currentSeq: () => number
  readonly changesAfter: (seq: number, limit: number) => ReadonlyArray<ChangelogEntry>
  readonly trim: (seq: number) => void
  /** Called once after each burst of writes (a microtask after the first). */
  readonly onWrite: (listener: () => void) => () => void
  readonly close: () => void
}

/** Opens (and creates or extends) the store in `<dataDir>/zero/code.db`. */
export const openCodeStore = (dataDir: string): CodeStore => {
  const directory = path.join(dataDir, "zero")
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  const db = new Database(path.join(directory, "code.db"), { create: true, strict: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("PRAGMA synchronous = NORMAL")
  db.run("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  db.run(
    "CREATE TABLE IF NOT EXISTS _zero_changelog (seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, row_id TEXT NOT NULL)",
  )
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS _zero_changelog_row ON _zero_changelog (tbl, row_id)")
  for (const table of TABLES) {
    const name = quote(table.name)
    const columns = table.columns.map(
      (column) => `${quote(column.name)} ${SQL_TYPES[column.type]}${column.name === table.key ? " PRIMARY KEY" : ""}`,
    )
    db.run(`CREATE TABLE IF NOT EXISTS ${name} (${columns.join(", ")})`)
    const present = new Set(
      (db.query(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>).map((column) => column.name),
    )
    for (const column of table.columns) {
      if (!present.has(column.name))
        db.run(`ALTER TABLE ${name} ADD COLUMN ${quote(column.name)} ${SQL_TYPES[column.type]}`)
    }
    for (const [event, ref] of [
      ["INSERT", "NEW"],
      ["UPDATE", "NEW"],
      ["DELETE", "OLD"],
    ] as const) {
      db.run(
        `CREATE TRIGGER IF NOT EXISTS ${quote(`_zero_${table.name}_${event.toLowerCase()}`)} AFTER ${event} ON ${name} BEGIN DELETE FROM _zero_changelog WHERE tbl = '${table.name}' AND row_id = ${ref}.${quote(table.key)}; INSERT INTO _zero_changelog (tbl, row_id) VALUES ('${table.name}', ${ref}.${quote(table.key)}); END`,
      )
    }
  }
  for (const [table, column] of [
    ["workspace", "projectId"],
    ["session", "workspaceId"],
    ["message", "sessionId"],
    ["part", "sessionId"],
    ["ask", "sessionId"],
    ["terminal", "workspaceId"],
  ] as const) {
    db.run(`CREATE INDEX IF NOT EXISTS ${quote(`${table}_${column}`)} ON ${quote(table)} (${quote(column)})`)
  }

  const metaGet = db.query("SELECT value FROM _meta WHERE key = ?")
  const metaSet = db.query(
    "INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  )
  const meta = (key: string) => (metaGet.get(key) as { value: string } | null)?.value
  const setMeta = (key: string, value: string) => void metaSet.run(key, value)
  let storeId = meta("storeId")
  if (storeId === undefined) {
    storeId = randomUUID()
    setMeta("storeId", storeId)
  }

  const listeners = new Set<() => void>()
  let scheduled = false
  const written = () => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      for (const listener of listeners) listener()
    })
  }

  const rowOf = (spec: TableSpec, raw: Record<string, unknown> | null): Row | undefined => {
    if (raw === null) return undefined
    const row: Row = {}
    for (const column of spec.columns) row[column.name] = decode(column.type, raw[column.name])
    return row
  }

  const statements = new Map<string, ReturnType<Database["query"]>>()
  const statement = (sql: string) => {
    let found = statements.get(sql)
    if (found === undefined) {
      found = db.query(sql)
      statements.set(sql, found)
    }
    return found
  }

  const get = (table: CodeZeroTable, id: string) => {
    const spec = tableSpec(table)
    return rowOf(spec, statement(`SELECT * FROM ${quote(table)} WHERE ${quote(spec.key)} = ?`).get(id) as never)
  }

  const where = (table: CodeZeroTable, column: string, value: string | number) => {
    const spec = tableSpec(table)
    return (statement(`SELECT * FROM ${quote(table)} WHERE ${quote(column)} = ?`).all(value) as Array<never>).map(
      (raw) => rowOf(spec, raw)!,
    )
  }

  function* all(table: CodeZeroTable): IterableIterator<Row> {
    const spec = tableSpec(table)
    for (const raw of statement(`SELECT * FROM ${quote(table)}`).iterate() as IterableIterator<never>) {
      yield rowOf(spec, raw)!
    }
  }

  const put = (table: CodeZeroTable, row: Row) => {
    const spec = tableSpec(table)
    const names = spec.columns.map((column) => quote(column.name))
    const updates = spec.columns
      .filter((column) => column.name !== spec.key)
      .map((column) => `${quote(column.name)} = excluded.${quote(column.name)}`)
    statement(
      `INSERT INTO ${quote(table)} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) ON CONFLICT (${quote(spec.key)}) DO UPDATE SET ${updates.join(", ")}`,
    ).run(...spec.columns.map((column) => encode(column.type, row[column.name])))
    written()
  }

  const patch = (table: CodeZeroTable, id: string, fields: Row) => {
    const spec = tableSpec(table)
    const current = get(table, id)
    if (current === undefined) return false
    const changed = spec.columns.filter(
      (column) =>
        column.name !== spec.key &&
        column.name in fields &&
        JSON.stringify(fields[column.name] ?? null) !== JSON.stringify(current[column.name] ?? null),
    )
    if (changed.length === 0) return true
    statement(
      `UPDATE ${quote(table)} SET ${changed.map((column) => `${quote(column.name)} = ?`).join(", ")} WHERE ${quote(spec.key)} = ?`,
    ).run(...changed.map((column) => encode(column.type, fields[column.name])), id)
    written()
    return true
  }

  const remove = (table: CodeZeroTable, id: string) => {
    const spec = tableSpec(table)
    if (statement(`DELETE FROM ${quote(table)} WHERE ${quote(spec.key)} = ?`).run(id).changes > 0) written()
  }

  const removeWhere = (table: CodeZeroTable, column: string, value: string | number) => {
    if (statement(`DELETE FROM ${quote(table)} WHERE ${quote(column)} = ?`).run(value).changes > 0) written()
  }

  let depth = 0
  const transaction = <A>(body: () => A): A => {
    if (depth > 0) return body()
    depth += 1
    try {
      return db.transaction(body)()
    } finally {
      depth -= 1
    }
  }

  return {
    directory,
    fingerprint: fingerprintOf(storeId),
    get,
    where,
    all,
    put,
    patch,
    remove,
    removeWhere,
    transaction,
    meta,
    setMeta,
    currentSeq: () =>
      (
        statement(
          "SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name = '_zero_changelog'), 0) AS seq",
        ).get() as { seq: number }
      ).seq,
    changesAfter: (seq, limit) =>
      (
        statement("SELECT seq, tbl, row_id FROM _zero_changelog WHERE seq > ? ORDER BY seq LIMIT ?").all(
          seq,
          limit,
        ) as Array<{ seq: number; tbl: CodeZeroTable; row_id: string }>
      ).map((entry) => ({ seq: entry.seq, tbl: entry.tbl, rowId: entry.row_id })),
    trim: (seq) => void statement("DELETE FROM _zero_changelog WHERE seq <= ?").run(seq),
    onWrite: (listener) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    close: () => db.close(),
  }
}
