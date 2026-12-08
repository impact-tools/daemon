/**
 * A small stand-in for the Code relay (`packages/code-relay` in the monorepo) for tests that cannot run
 * `wrangler dev`: tickets checked with `code-channel` (EdDSA by `kid`, never from the URL), one control socket per
 * machine (a newer one replaces the older with 4409), a data socket per browser connection paired by `cid`, the
 * `relay_closing` notice before every close it makes, and `ping` → `pong`. Only what the daemon's tests need.
 */
import type { ServerWebSocket } from "bun"
import {
  CONNECTION_ID_PARAM,
  encodeRelayControl,
  type Jwks,
  RELAY_SUBPROTOCOL,
  RelayCloseCode,
  tokenFromProtocols,
  verifyRelayTicket,
} from "../src/channel/index.ts"

type Role = "control" | "data" | "client" | "refused"
interface SocketData {
  role: Role
  mid: string
  cid: string
  refuse?: { code: number; reason: string }
}
type Socket = ServerWebSocket<SocketData>

export const startMockRelay = (jwks: Jwks) => {
  const controls = new Map<string, Socket>()
  const clients = new Map<string, Socket>()
  const datas = new Map<string, Socket>()
  const pending = new Map<string, Array<string | Buffer>>()
  const revoked = new Set<string>()
  const events: Array<string> = []
  let silent = false

  const closeWith = (ws: Socket, code: number, reason: string) => {
    try {
      ws.send(encodeRelayControl({ type: "relay_closing", code, reason }))
      ws.close(code, reason)
    } catch {
      // Already closed.
    }
  }
  /** Passes a close on to the other end of a connection: codes a close frame cannot carry become 1001. */
  const passClose = (ws: Socket | undefined, code: number, reason: string) => {
    if (ws === undefined) return
    const sendable = code === 1005 || code === 1006 || code === 1015 ? 1001 : code
    try {
      ws.close(sendable, reason)
    } catch {
      // Already closed.
    }
  }

  const server = Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const url = new URL(request.url)
      if (url.pathname !== "/ws") return new Response("not found", { status: 404 })
      const headers = { "Sec-WebSocket-Protocol": RELAY_SUBPROTOCOL }
      const token = tokenFromProtocols(request.headers.get("sec-websocket-protocol"))
      const check = token === null ? null : await verifyRelayTicket(token, jwks)
      const cid = url.searchParams.get(CONNECTION_ID_PARAM) ?? ""
      let data: SocketData
      if (check === null || !check.ok) {
        data = {
          role: "refused",
          mid: "",
          cid: "",
          refuse: { code: RelayCloseCode.unauthorized, reason: "ticket refused" },
        }
      } else if (revoked.has(check.claims.mid)) {
        data = {
          role: "refused",
          mid: "",
          cid: "",
          refuse: { code: RelayCloseCode.unauthorized, reason: "machine revoked" },
        }
      } else if (check.claims.role === "client") {
        data = controls.has(check.claims.mid)
          ? { role: "client", mid: check.claims.mid, cid: check.claims.cid }
          : { role: "refused", mid: "", cid: "", refuse: { code: RelayCloseCode.hostOffline, reason: "no daemon" } }
      } else if (cid === "") {
        data = { role: "control", mid: check.claims.mid, cid: "" }
      } else {
        data = clients.has(cid)
          ? { role: "data", mid: check.claims.mid, cid }
          : {
              role: "refused",
              mid: "",
              cid: "",
              refuse: { code: RelayCloseCode.hostOffline, reason: "unknown connection" },
            }
      }
      return server.upgrade(request, { headers, data }) ? undefined : new Response("upgrade failed", { status: 400 })
    },
    websocket: {
      open(ws) {
        const { role, mid, cid } = ws.data
        events.push(`open ${role}${cid ? ` ${cid}` : ""}`)
        if (role === "refused") return closeWith(ws, ws.data.refuse!.code, ws.data.refuse!.reason)
        if (role === "control") {
          const previous = controls.get(mid)
          controls.set(mid, ws)
          if (previous !== undefined) closeWith(previous, RelayCloseCode.replaced, "replaced")
          const cids = [...clients.values()]
            .filter((client) => client.data.mid === mid)
            .map((client) => client.data.cid)
          ws.send(encodeRelayControl({ type: "sync", cids }))
        } else if (role === "client") {
          clients.set(cid, ws)
          controls.get(mid)?.send(encodeRelayControl({ type: "connected", cid }))
        } else {
          datas.set(cid, ws)
          for (const message of pending.get(cid) ?? []) ws.send(message)
          pending.delete(cid)
        }
      },
      message(ws, message) {
        if (message === "ping") {
          if (!silent) ws.send("pong")
          return
        }
        const { role, cid } = ws.data
        if (role === "client") {
          const data = datas.get(cid)
          if (data === undefined) pending.set(cid, [...(pending.get(cid) ?? []), message])
          else data.send(message)
        } else if (role === "data") {
          clients.get(cid)?.send(message)
        }
      },
      close(ws, code, reason) {
        const { role, mid, cid } = ws.data
        events.push(`close ${role}${cid ? ` ${cid}` : ""} ${code}`)
        if (role === "control" && controls.get(mid) === ws) controls.delete(mid)
        if (role === "client" && clients.get(cid) === ws) {
          clients.delete(cid)
          pending.delete(cid)
          controls.get(mid)?.send(encodeRelayControl({ type: "disconnected", cid }))
          passClose(datas.get(cid), code, reason)
        }
        if (role === "data" && datas.get(cid) === ws) {
          datas.delete(cid)
          passClose(clients.get(cid), code, reason)
        }
      },
    },
  })

  return {
    url: `ws://127.0.0.1:${server.port}/ws`,
    events,
    controls,
    /** Opens of control sockets so far. */
    controlOpens: () => events.filter((event) => event === "open control").length,
    /** The relay forgets the machine for good: its control socket gets 4401, as do later tickets. */
    revoke: (mid: string) => {
      revoked.add(mid)
      const control = controls.get(mid)
      if (control !== undefined) closeWith(control, RelayCloseCode.unauthorized, "machine revoked")
    },
    /** Closes the machine's control socket with `code` (after the notice, as the relay does). */
    closeControl: (mid: string, code: number, reason = "test") => {
      const control = controls.get(mid)
      if (control !== undefined) closeWith(control, code, reason)
    },
    /** Drops the machine's control socket without a close frame or notice, as a deploy that resets its object (1006). */
    dropControl: (mid: string) => {
      controls.get(mid)?.terminate()
    },
    /** Stops answering pings (a relay that went silent). */
    setSilent: (on: boolean) => {
      silent = on
    },
    stop: () => server.stop(true),
  }
}

export type MockRelay = ReturnType<typeof startMockRelay>
