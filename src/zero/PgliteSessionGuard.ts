/**
 * PGlite is one Postgres session, and pglite-socket 0.2.15 shares it between every socket by
 * queueing single protocol messages. It keeps one socket's messages together only while PGlite
 * reports an open transaction, so two sockets that each send an extended-protocol cycle
 * (Parse, Bind, Describe, Execute, ..., Sync) can interleave inside one cycle. One socket's Bind
 * then replaces the other's unnamed portal ("portal \"\" does not exist", 34000), or a query runs
 * between another socket's BEGIN and its SET TRANSACTION (25001). zero-cache opens several CVR
 * and change-DB connections, so two Zero client groups hydrating at once hit this.
 *
 * Ported from Impact Desktop (`packages/server/src/zero/PgliteSessionGuard.ts`, Apache-2.0; see NOTICE).
 *
 * `guardPgliteSession(db)` returns a view of `db` for `PGLiteSocketServer` whose
 * `isInTransaction()` also reports true while an extended-protocol cycle is open, from its first
 * message until its Sync. The queue then serves the socket that started the cycle until the
 * Sync, as it does for a transaction. A simple Query ('Q') and Terminate ('X') complete in the
 * message that carries them. The ROLLBACK the server runs when the socket inside a cycle
 * disconnects closes the cycle too.
 */
import type { PGlite } from "@electric-sql/pglite"

/** Frontend message types that end the extended-protocol cycle they belong to. */
const CYCLE_END = new Set(["S".charCodeAt(0), "Q".charCodeAt(0), "X".charCodeAt(0)])

/** Frontend message types of an extended-protocol cycle: Parse, Bind, Describe, Execute, Close, Flush. */
const CYCLE_MESSAGE = new Set(["P", "B", "D", "E", "C", "H"].map((type) => type.charCodeAt(0)))

/** `db` for `PGLiteSocketServer`, keeping each socket's extended-protocol cycles whole. */
export const guardPgliteSession = (db: PGlite): PGlite => {
  let cycleOpen = false
  const track = (message: Uint8Array) => {
    const type = message[0]
    if (type === undefined) return
    if (CYCLE_END.has(type)) cycleOpen = false
    else if (CYCLE_MESSAGE.has(type)) cycleOpen = true
  }
  return new Proxy(db, {
    get(target, property) {
      if (property === "isInTransaction") {
        // A socket can close after PGlite did (shutdown order); a closed session has no transaction.
        return () => !target.closed && (cycleOpen || target.isInTransaction())
      }
      if (property === "execProtocolRawStream") {
        return (message: Uint8Array, options: Parameters<PGlite["execProtocolRawStream"]>[1]) => {
          track(message)
          return target.execProtocolRawStream(message, options)
        }
      }
      if (property === "exec") {
        return (query: string, options?: Parameters<PGlite["exec"]>[1]) => {
          if (/^\s*rollback\b/i.test(query)) cycleOpen = false
          return target.exec(query, options)
        }
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}
