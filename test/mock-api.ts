/**
 * A fake of Impact's API for the daemon's tests: better-auth's device flow (`/api/auth/device/code`, `/device/token`,
 * `/sign-out`, client `impact-daemon` only) and `MachineHostRpcs` on `POST /api/code/rpc`, served by effect's real
 * `RpcServer` (NDJSON) with a `MachineAuth` middleware that reads `Authorization` as the API does: `Bearer` of a
 * `daemon-login` session, `Machine <id>.<token>`, or nothing (join tokens only).
 *
 * It signs host tokens and admissions with a key made for the run (`code-channel`'s `Jwt.ts`), like the API's
 * `CODE_SIGNING_KEYS`. Secrets it hands out are random per run; `calls` records which RPC was called how, never a
 * secret.
 */
import { Effect, Layer, Redacted } from "effect"
import { HttpRouter } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { createHash } from "node:crypto"
import {
  generateSigningKey,
  newConnectionId,
  newMachineId,
  publicJwk,
  signAdmission,
  signClientTicket,
  signHostTicket,
  type SigningJwk,
} from "../src/channel/index.ts"
import {
  JoinTokenInvalid,
  MACHINE_HOST_RPC_PATH,
  MachineAuth,
  MachineCaller,
  type MachineCallerShape,
  MachineHostRpcs,
  type MachineId,
  MachineLimitReached,
  MachineRevoked,
  MachineUnauthorized,
  MACHINES_PER_USER,
} from "../src/protocol/contract/index.ts"

export interface MockMachine {
  readonly id: MachineId
  readonly userId: string
  readonly publicKey: string
  name: string
  tokenHash: string | null
  revoked: boolean
  versions: { daemon: string; engine: string } | null
  /** What the daemon last reported to `MachinesHostToken`. */
  capabilities: ReadonlyArray<string> | null
}

export interface MockApiOptions {
  /** The inference key `MachinesInferenceKey` answers (the mock /v1's key). */
  readonly inferenceKey?: string
  /** The `/v1` base URL `MachinesInferenceKey` answers. */
  readonly inferenceBaseUrl?: string
  /** The relay's `/ws` address `MachinesHostToken` answers. */
  readonly relayUrl?: string
  readonly hostTokenLifetimeSeconds?: number
  readonly minDaemonVersion?: string
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
const random = (prefix: string) => `${prefix}${crypto.randomUUID().replaceAll("-", "")}`

export const startMockApi = async (options: MockApiOptions = {}) => {
  const signingKey: SigningJwk = await generateSigningKey("mock-1")
  const jwks = { keys: [publicJwk(signingKey)] }
  const settings = {
    inferenceKey: options.inferenceKey ?? random("isk_mock_"),
    inferenceBaseUrl: options.inferenceBaseUrl ?? "http://127.0.0.1:9/v1",
    relayUrl: options.relayUrl ?? "ws://127.0.0.1:9/ws",
    hostTokenLifetimeSeconds: options.hostTokenLifetimeSeconds ?? 900,
    minDaemonVersion: options.minDaemonVersion ?? "0.0.1",
  }
  const machines = new Map<string, MockMachine>()
  const sessions = new Map<string, { userId: string; signedOut: boolean }>()
  const deviceCodes = new Map<
    string,
    { userCode: string; approvedBy: string | null; denied: boolean; clientId: string }
  >()
  const joinTokens = new Map<string, { userId: string; used: boolean; expiresAt: number }>()
  const calls: Array<{ readonly rpc: string; readonly caller: MachineCallerShape["_tag"] }> = []
  const auth: Array<{ readonly path: string; readonly authorization: "bearer" | "none" }> = []
  /** Answers every RPC with this error instead (e.g. to play an API that is down). */
  let outage = false

  const callerOf = (
    authorization: string | undefined,
  ): Effect.Effect<MachineCallerShape, MachineUnauthorized | MachineRevoked> => {
    if (authorization === undefined) return Effect.succeed({ _tag: "Anonymous" })
    if (authorization.startsWith("Bearer ")) {
      const session = sessions.get(authorization.slice(7))
      return session === undefined || session.signedOut
        ? Effect.fail(new MachineUnauthorized({ message: "no session" }))
        : Effect.succeed({ _tag: "Person", userId: session.userId })
    }
    const match = /^Machine (mch_[0-9a-z]{24})\.(.+)$/.exec(authorization)
    const machine = match ? machines.get(match[1]!) : undefined
    if (machine === undefined) return Effect.fail(new MachineUnauthorized({ message: "unknown machine" }))
    if (machine.revoked) return Effect.fail(new MachineRevoked({ machineId: machine.id }))
    if (machine.tokenHash !== sha256(match![2]!))
      return Effect.fail(new MachineUnauthorized({ message: "wrong token" }))
    return Effect.succeed({ _tag: "Machine", userId: machine.userId, machineId: machine.id })
  }

  const AuthLive = Layer.succeed(
    MachineAuth,
    MachineAuth.of((effect, { headers, rpc }) =>
      callerOf(headers.authorization).pipe(
        Effect.tap((caller) => Effect.sync(() => calls.push({ rpc: rpc._tag, caller: caller._tag }))),
        Effect.flatMap((caller) => Effect.provideService(effect, MachineCaller, caller)),
      ),
    ),
  )

  const machineOf = (caller: MachineCallerShape) =>
    caller._tag === "Machine"
      ? Effect.succeed(machines.get(caller.machineId)!)
      : Effect.fail(new MachineUnauthorized({ message: "a machine's call" }))

  const HandlersLive = MachineHostRpcs.toLayer({
    MachinesRegister: (payload) =>
      Effect.gen(function* () {
        const caller = yield* MachineCaller
        let userId: string
        if (payload.joinToken !== undefined) {
          const join = joinTokens.get(Redacted.value(payload.joinToken))
          if (join === undefined || join.used || join.expiresAt < Date.now()) {
            return yield* new JoinTokenInvalid({ message: "This join token is unknown, used or expired." })
          }
          join.used = true
          userId = join.userId
        } else if (caller._tag === "Person") {
          userId = caller.userId
        } else {
          return yield* Effect.die("register needs a session or a join token")
        }
        const token = random("imt_")
        const existing = [...machines.values()].find(
          (m) => m.userId === userId && m.publicKey === payload.publicKey && !m.revoked,
        )
        if (existing !== undefined) {
          existing.tokenHash = sha256(token)
          return { machineId: existing.id, machineToken: Redacted.make(token), name: existing.name }
        }
        const live = [...machines.values()].filter((m) => m.userId === userId && !m.revoked).length
        if (live >= MACHINES_PER_USER) return yield* new MachineLimitReached({ limit: MACHINES_PER_USER })
        const machine: MockMachine = {
          id: newMachineId() as MachineId,
          userId,
          publicKey: payload.publicKey,
          name: payload.hostname.slice(0, 64),
          tokenHash: sha256(token),
          revoked: false,
          versions: null,
          capabilities: null,
        }
        machines.set(machine.id, machine)
        return { machineId: machine.id, machineToken: Redacted.make(token), name: machine.name }
      }),
    MachinesHostToken: (payload) =>
      Effect.gen(function* () {
        const machine = yield* machineOf(yield* MachineCaller)
        machine.versions = { daemon: payload.daemonVersion, engine: payload.engineVersion }
        machine.capabilities = payload.capabilities
        const hostJwt = yield* Effect.promise(() =>
          signHostTicket(signingKey, {
            sub: machine.userId,
            mid: machine.id,
            lifetimeSeconds: settings.hostTokenLifetimeSeconds,
          }),
        )
        return {
          hostJwt: Redacted.make(hostJwt),
          expiresAt: Date.now() + settings.hostTokenLifetimeSeconds * 1000,
          relayUrl: settings.relayUrl,
          jwks,
          minDaemonVersion: settings.minDaemonVersion,
        }
      }),
    MachinesInferenceKey: () =>
      Effect.gen(function* () {
        yield* machineOf(yield* MachineCaller)
        return { key: Redacted.make(settings.inferenceKey), baseUrl: settings.inferenceBaseUrl }
      }),
  })

  const rpc = HttpRouter.toWebHandler(
    RpcServer.layerHttp({ group: MachineHostRpcs, path: MACHINE_HOST_RPC_PATH, protocol: "http" }).pipe(
      Layer.provide([HandlersLive, AuthLive, RpcSerialization.layerNdjson]),
    ),
    { disableLogger: true },
  )

  const json = (body: unknown, status = 200) => Response.json(body, { status })

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const authorization = request.headers.get("authorization")
      if (url.pathname.startsWith("/api/auth/"))
        auth.push({ path: url.pathname, authorization: authorization ? "bearer" : "none" })
      if (outage) return json({ error: "outage" }, 503)
      // effect's HTTP RPC client posts to the path with a trailing slash; the API's router takes both.
      if (url.pathname.replace(/\/$/, "") === MACHINE_HOST_RPC_PATH) return rpc.handler(request)
      if (request.method !== "POST") return json({ error: "not_found" }, 404)
      const body = (await request.json().catch(() => ({}))) as Record<string, string>
      switch (url.pathname) {
        case "/api/auth/device/code": {
          if (body.client_id !== "impact-daemon" && body.client_id !== "impact-cli") {
            return json({ error: "invalid_client", error_description: "unknown client" }, 400)
          }
          const deviceCode = random("dc_")
          const userCode = Math.random().toString(36).slice(2, 10).toUpperCase()
          deviceCodes.set(deviceCode, { userCode, approvedBy: null, denied: false, clientId: body.client_id })
          return json({
            device_code: deviceCode,
            user_code: userCode,
            verification_uri: `${url.origin}/device`,
            verification_uri_complete: `${url.origin}/device?user_code=${userCode}`,
            expires_in: 600,
            interval: 1,
          })
        }
        case "/api/auth/device/token": {
          const code = deviceCodes.get(body.device_code ?? "")
          if (code === undefined || body.client_id !== code.clientId) return json({ error: "invalid_grant" }, 400)
          if (code.denied) return json({ error: "access_denied" }, 400)
          if (code.approvedBy === null) return json({ error: "authorization_pending" }, 400)
          deviceCodes.delete(body.device_code!)
          const token = random("sess_")
          sessions.set(token, { userId: code.approvedBy, signedOut: false })
          return json({ access_token: token, token_type: "Bearer", expires_in: 600, scope: "" })
        }
        case "/api/auth/sign-out": {
          const session = authorization?.startsWith("Bearer ") ? sessions.get(authorization.slice(7)) : undefined
          if (session !== undefined) session.signedOut = true
          return json({ success: true })
        }
      }
      return json({ error: "not_found" }, 404)
    },
  })

  const api = `http://127.0.0.1:${server.port}`
  return {
    api,
    signingKey,
    jwks,
    settings,
    machines,
    sessions,
    calls,
    auth,
    /** Approves the device code shown as `userCode` for `userId`. */
    approve: (userCode: string, userId: string) => {
      const entry = [...deviceCodes.values()].find((code) => code.userCode === userCode)
      if (entry === undefined) throw new Error(`no device code ${userCode}`)
      entry.approvedBy = userId
    },
    deny: (userCode: string) => {
      const entry = [...deviceCodes.values()].find((code) => code.userCode === userCode)
      if (entry !== undefined) entry.denied = true
    },
    createJoinToken: (userId: string, ttlMs = 600_000) => {
      const token = random("ijoin_")
      joinTokens.set(token, { userId, used: false, expiresAt: Date.now() + ttlMs })
      return token
    },
    revoke: (machineId: string) => {
      const machine = machines.get(machineId)
      if (machine === undefined) throw new Error(`no machine ${machineId}`)
      machine.revoked = true
      machine.tokenHash = null
    },
    setOutage: (on: boolean) => {
      outage = on
    },
    /** A browser's client ticket and admission for `machineId`, as `CodeRelayTicket` answers them. */
    browserTickets: async (machineId: string, userId: string, label = "Test browser") => {
      const cid = newConnectionId()
      return {
        cid,
        ticket: await signClientTicket(signingKey, { sub: userId, mid: machineId, cid }),
        admission: await signAdmission(signingKey, { sub: userId, mid: machineId, cid, label }),
      }
    },
    stop: async () => {
      server.stop(true)
      await rpc.dispose()
    },
  }
}

export type MockApi = Awaited<ReturnType<typeof startMockApi>>
