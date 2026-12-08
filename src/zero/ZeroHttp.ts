/**
 * Where the daemon's zero-cache reaches the daemon, with no TCP port anywhere (the daemon never listens on one, and the
 * deny-all check, `bun run egress`, refuses any):
 *
 * - The change source: a WebSocket on a Unix socket in the Zero host's 0700 directory (`Bun.serve({ unix })`), which
 *   zero-cache dials as `ws+unix://<socket>:/changes/v0/stream` (`ZERO_UPSTREAM_DB`), handed to `ZeroChangeSource.ts`.
 * - The named queries (`ZERO_QUERY_URL`): an address no network knows (`http://zero-query.impactd.invalid/query`)
 *   that {@link installQueryEndpoint} answers in process, in front of the egress guard of `globalThis.fetch`
 *   (`egress.ts`): zero-cache's `fetch` of it never leaves the process. `handleQueryRequest` turns each query a client
 *   opened into its AST over the contract's schema and queries (`protocol/contract/zero/`). An unknown name or bad
 *   arguments come back in Zero's own body (an error per query).
 *
 * Ported from Impact Desktop (`packages/server/src/zero/ZeroHttp.ts`, `ZeroQueries.ts`, Apache-2.0; see NOTICE), which
 * serves both on a loopback TCP port.
 */
import { mustGetQuery, type ReadonlyJSONValue } from "@rocicorp/zero"
import { handleQueryRequest } from "@rocicorp/zero/server"
import type { ServerWebSocket } from "bun"
import { rmSync } from "node:fs"
import { codeQueries } from "../protocol/contract/zero/queries.ts"
import { codeZeroSchema } from "../protocol/contract/zero/schema.ts"
import type { ChangeSourceConnection, ZeroChangeSource } from "./ZeroChangeSource.ts"

/** The path zero-cache dials for a custom change source (change-protocol/v0). */
export const CHANGE_SOURCE_PATH = "/changes/v0/stream"

/** zero-cache's query endpoint: answered in process, never resolved or dialed. */
export const QUERY_URL = "http://zero-query.impactd.invalid/query"

/** Largest frame the change-source socket takes from zero-cache (it sends only status messages). */
const MAX_FRAME_BYTES = 1024 * 1024

interface SocketData {
  readonly url: URL
  connection: ChangeSourceConnection | null
}

export interface ChangeSourceServer {
  /** `ws+unix://<socket>:/changes/v0/stream` (`ZERO_UPSTREAM_DB`). */
  readonly url: string
  readonly stop: () => void
}

/** Serves the change source on the Unix socket `socketPath` (removed first when a previous run left it). */
export const serveChangeSource = (socketPath: string, changeSource: ZeroChangeSource): ChangeSourceServer => {
  rmSync(socketPath, { force: true })
  const server = Bun.serve<SocketData>({
    unix: socketPath,
    fetch(request, srv) {
      const url = new URL(request.url)
      if (url.pathname === CHANGE_SOURCE_PATH && srv.upgrade(request, { data: { url, connection: null } })) {
        return undefined
      }
      return new Response("not found", { status: 404 })
    },
    websocket: {
      maxPayloadLength: MAX_FRAME_BYTES,
      open(ws: ServerWebSocket<SocketData>) {
        ws.data.connection = changeSource.connect(
          { send: (text) => void ws.send(text), close: (code, reason) => ws.close(code, reason) },
          ws.data.url,
        )
      },
      message(ws, message) {
        ws.data.connection?.receive(typeof message === "string" ? message : message.toString("utf8"))
      },
      close(ws) {
        ws.data.connection?.disconnect()
        ws.data.connection = null
      },
    },
  })
  return {
    url: `ws+unix://${socketPath}:${CHANGE_SOURCE_PATH}`,
    stop: () => {
      void server.stop(true)
      rmSync(socketPath, { force: true })
    },
  }
}

const resolveQuery = (name: string, args: ReadonlyJSONValue | undefined) =>
  mustGetQuery(codeQueries, name).fn({ args, ctx: undefined })

const withoutUserId = (body: unknown): unknown => {
  if (Array.isArray(body)) return body.map(withoutUserId)
  if (typeof body !== "object" || body === null || !("userID" in body)) return body
  const { userID: _, ...rest } = body as Record<string, unknown>
  return rest
}

/** Answers one `POST /query` from zero-cache. Never rejects. */
export const answerQueryRequest = async (request: Request): Promise<Response> => {
  try {
    const body = await handleQueryRequest({
      handler: resolveQuery,
      schema: codeZeroSchema,
      request,
      userID: undefined,
    })
    // No user to vouch for: the channel's admission already checked that the browser is the machine's owner, and the
    // client's own userID (the web's `code-<userId>`) names its local copy only. Without a `userID` in the answer,
    // zero-cache keeps the one the client claims.
    return Response.json(withoutUserId(body))
  } catch {
    return new Response("bad query request", { status: 400 })
  }
}

/**
 * Puts the query endpoint in front of `globalThis.fetch` (the egress guard): a request to {@link QUERY_URL} is answered
 * here, everything else goes on to the guard as before. Returns the undo.
 */
export const installQueryEndpoint = (): (() => void) => {
  const guarded = globalThis.fetch
  const endpoint = new URL(QUERY_URL)
  const isQuery = (input: RequestInfo | URL) => {
    try {
      const url = new URL(input instanceof Request ? input.url : String(input))
      return url.origin === endpoint.origin && url.pathname === endpoint.pathname
    } catch {
      return false
    }
  }
  const wrapped = (input: RequestInfo | URL, init?: RequestInit) =>
    isQuery(input) ? answerQueryRequest(new Request(input, init)) : guarded(input, init)
  globalThis.fetch = Object.assign(wrapped, { preconnect: () => undefined }) as typeof fetch
  return () => {
    if (globalThis.fetch === (wrapped as unknown)) globalThis.fetch = guarded
  }
}
