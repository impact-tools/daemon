/**
 * The custom Zero upstream (`ZERO_UPSTREAM_TYPE=custom`): serves change-protocol/v0 to the daemon's zero-cache from the
 * {@link CodeStore}, over the WebSocket `ZeroHttp.ts` accepts.
 *
 * - Without `lastWatermark` (a new replica): one transaction with the three service tables zero-cache needs
 *   (`{app}_{shard}.clients`, `.mutations`, `{app}.permissions` with its one row), then every replica table, its
 *   indexes and all its records, at the changelog's current seq.
 * - With one: what the changelog holds after it, in transactions of up to {@link CHANGE_BATCH_LIMIT} entries, each
 *   carrying the current state of the records it touched (present: an insert, which zero-cache applies as an upsert;
 *   gone: a delete). A watermark ahead of the changelog (the store was recreated) asks zero-cache for a reset.
 * - zero-cache's acks trim the changelog. Writes are coalesced: one pump a few milliseconds after a burst.
 *
 * Ported from Impact Desktop (`packages/server/src/zero/ZeroChangeSource.ts`, Apache-2.0; see NOTICE).
 */
import type { v0 } from "@rocicorp/zero/change-protocol/v0"
import { type ColumnType, type CodeStore, TABLES, type Row, tableSpec } from "../storage/CodeStore.ts"
import type { CodeZeroTable } from "../protocol/contract/zero/schema.ts"
import { versionFromLexi, versionToLexi } from "./ZeroInternals.ts"

/** Changelog entries per upstream transaction. */
export const CHANGE_BATCH_LIMIT = 2000

/** How long after a write the pump runs, so a burst of writes is one transaction. */
const COALESCE_MS = 5

type ChangeMessage = v0.ChangeStreamMessage

/** Where the change source sends: one zero-cache WebSocket. */
export interface ChangeSourceSocket {
  readonly send: (text: string) => void
  readonly close: (code: number, reason: string) => void
}

/** One connected zero-cache. */
export interface ChangeSourceConnection {
  /** One upstream frame (status messages; acks trim the changelog). */
  readonly receive: (text: string) => void
  readonly disconnect: () => void
}

export interface ZeroChangeSource {
  readonly connect: (socket: ChangeSourceSocket, url: URL) => ChangeSourceConnection
  /** Stops the write loop. */
  readonly close: () => void
}

const PG_TYPES: Record<ColumnType, string> = { string: "text", number: "float8", boolean: "bool", json: "jsonb" }

interface Connection {
  readonly socket: ChangeSourceSocket
  /** The last changelog seq sent. */
  cursor: number
}

const relation = (schema: string, name: string, key: ReadonlyArray<string>) => ({
  schema,
  name,
  rowKey: { columns: [...key] },
})

const createTable = (
  schema: string,
  name: string,
  columns: ReadonlyArray<{ readonly name: string; readonly pg: string; readonly notNull: boolean }>,
  key: ReadonlyArray<string>,
): ChangeMessage =>
  [
    "data",
    {
      tag: "create-table",
      spec: {
        schema,
        name,
        columns: Object.fromEntries(
          columns.map((column, pos) => [
            column.name,
            { pos, dataType: column.pg, notNull: column.notNull || key.includes(column.name) },
          ]),
        ),
        primaryKey: [...key],
      },
      metadata: { rowKey: Object.fromEntries(key.map((column) => [column, {}])) },
    },
  ] as ChangeMessage

const createIndex = (
  schema: string,
  table: string,
  name: string,
  columns: ReadonlyArray<string>,
  unique: boolean,
): ChangeMessage =>
  [
    "data",
    {
      tag: "create-index",
      spec: {
        schema,
        tableName: table,
        name,
        unique,
        columns: Object.fromEntries(columns.map((column) => [column, "ASC" as const])),
      },
    },
  ] as ChangeMessage

/** The tables every custom change source must publish. */
const serviceTables = (app: string, shard: number) => {
  const shardSchema = `${app}_${shard}`
  return [
    {
      schema: shardSchema,
      name: "clients",
      key: ["clientGroupID", "clientID"],
      columns: [
        ["clientGroupID", "text"],
        ["clientID", "text"],
        ["lastMutationID", "int8"],
        ["userID", "text"],
      ],
    },
    {
      schema: shardSchema,
      name: "mutations",
      key: ["clientGroupID", "clientID", "mutationID"],
      columns: [
        ["clientGroupID", "text"],
        ["clientID", "text"],
        ["mutationID", "int8"],
        ["mutation", "json"],
      ],
    },
    {
      schema: app,
      name: "permissions",
      key: ["lock"],
      columns: [
        ["lock", "bool"],
        ["permissions", "json"],
        ["hash", "text"],
      ],
    },
  ] as const
}

/** Secondary indexes the named queries read by (`protocol/contract/zero/queries.ts`). */
const SECONDARY_INDEXES: Partial<Record<CodeZeroTable, ReadonlyArray<ReadonlyArray<string>>>> = {
  workspace: [["projectId"]],
  session: [["workspaceId"], ["updatedAt", "id"]],
  message: [["sessionId"]],
  part: [["sessionId", "position"]],
  ask: [["sessionId"]],
  terminal: [["workspaceId"]],
}

const insert = (table: CodeZeroTable, row: Row): ChangeMessage =>
  ["data", { tag: "insert", relation: relation("public", table, [tableSpec(table).key]), new: row }] as ChangeMessage

const remove = (table: CodeZeroTable, id: string): ChangeMessage => {
  const key = tableSpec(table).key
  return ["data", { tag: "delete", relation: relation("public", table, [key]), key: { [key]: id } }] as ChangeMessage
}

/** The change source over `store`; see the module comment. */
export const makeZeroChangeSource = (
  store: CodeStore,
  log: (message: string, fields?: Record<string, unknown>) => void,
): ZeroChangeSource => {
  const connections = new Set<Connection>()
  const send = (connection: Connection, message: unknown) => connection.socket.send(JSON.stringify(message))

  const initialSync = (connection: Connection, app: string, shard: number) =>
    store.transaction(() => {
      const seq = store.currentSeq()
      const watermark = versionToLexi(seq)
      send(connection, ["begin", { tag: "begin" }, { commitWatermark: watermark }])
      for (const table of serviceTables(app, shard)) {
        send(
          connection,
          createTable(
            table.schema,
            table.name,
            table.columns.map(([name, pg]) => ({ name, pg, notNull: false })),
            table.key,
          ),
        )
        send(connection, createIndex(table.schema, table.name, `${table.name}_pkey`, table.key, true))
      }
      // zero-cache reads exactly one permissions row; null permissions: named queries only.
      send(connection, [
        "data",
        {
          tag: "insert",
          relation: relation(app, "permissions", ["lock"]),
          new: { lock: true, permissions: null, hash: null },
        },
      ])
      let rows = 0
      for (const table of TABLES) {
        send(
          connection,
          createTable(
            "public",
            table.name,
            table.columns.map((column) => ({
              name: column.name,
              pg: PG_TYPES[column.type],
              notNull: !column.optional,
            })),
            [table.key],
          ),
        )
        send(connection, createIndex("public", table.name, `${table.name}_pkey`, [table.key], true))
        for (const columns of SECONDARY_INDEXES[table.name] ?? []) {
          send(connection, createIndex("public", table.name, `${table.name}_${columns.join("_")}`, columns, false))
        }
        for (const row of store.all(table.name)) {
          send(connection, insert(table.name, row))
          rows += 1
        }
      }
      send(connection, ["commit", { tag: "commit" }, { watermark }])
      connection.cursor = seq
      return rows
    })

  /** One transaction of what the changelog holds after the cursor; how many records it carried. */
  const pumpBatch = (connection: Connection) =>
    store.transaction(() => {
      const changes = store.changesAfter(connection.cursor, CHANGE_BATCH_LIMIT)
      const lastChange = changes.at(-1)
      if (lastChange === undefined) return 0
      const touched = new Map<string, { table: CodeZeroTable; id: string }>()
      for (const change of changes)
        touched.set(`${change.tbl}\u0000${change.rowId}`, { table: change.tbl, id: change.rowId })
      const watermark = versionToLexi(lastChange.seq)
      send(connection, ["begin", { tag: "begin" }, { commitWatermark: watermark }])
      for (const { table, id } of touched.values()) {
        const row = store.get(table, id)
        send(connection, row === undefined ? remove(table, id) : insert(table, row))
      }
      send(connection, ["commit", { tag: "commit", commitTimeMs: Date.now() }, { watermark }])
      connection.cursor = lastChange.seq
      return touched.size
    })

  const pumpConnection = (connection: Connection) => {
    try {
      while (connections.has(connection) && pumpBatch(connection) > 0) {
        // the next batch
      }
    } catch (error) {
      log("zero: the change source could not send", { error: String(error) })
      connection.socket.close(1011, "change source failed")
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const stopListening = store.onWrite(() => {
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      for (const connection of connections) pumpConnection(connection)
    }, COALESCE_MS)
  })

  const receive = (text: string) => {
    try {
      const message = JSON.parse(text) as unknown
      if (!Array.isArray(message) || message[0] !== "status") return
      const watermark = (message[2] as { watermark?: unknown } | undefined)?.watermark
      if (typeof watermark === "string") store.trim(Number(versionFromLexi(watermark)))
    } catch (error) {
      log("zero: ignored a bad upstream message from zero-cache", { error: String(error) })
    }
  }

  const connect = (socket: ChangeSourceSocket, url: URL): ChangeSourceConnection => {
    const app = url.searchParams.get("appID") ?? "zero"
    const shard = Number(url.searchParams.get("shardNum") ?? 0)
    const lastWatermark = url.searchParams.get("lastWatermark")
    const connection: Connection = { socket, cursor: 0 }
    if (lastWatermark !== null && lastWatermark !== "") {
      connection.cursor = Number(versionFromLexi(lastWatermark))
      if (connection.cursor > store.currentSeq()) {
        log("zero: the replica is ahead of the store, asking zero-cache to reset")
        send(connection, ["control", { tag: "reset-required", message: "the daemon's store was recreated" }])
        return { receive: () => undefined, disconnect: () => undefined }
      }
    } else {
      const rows = initialSync(connection, app, shard)
      log("zero: initial sync sent", { rows })
    }
    connections.add(connection)
    pumpConnection(connection)
    return { receive, disconnect: () => void connections.delete(connection) }
  }

  return {
    connect,
    close: () => {
      stopListening()
      if (timer !== undefined) clearTimeout(timer)
      connections.clear()
    },
  }
}
