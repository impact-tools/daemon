/**
 * The Code replica end to end: a session's rows (written by `zero/Projection.ts` from its envelopes) reach a browser's
 * Zero client through the daemon's zero-cache (PGlite inside, Unix sockets only), the bridge, the Noise channel and the
 * mock relay, the way the web app reads them (`ZeroSocketMux`, the patched `createWebSocket`, the named query
 * `sessions.byId`); a row written afterwards follows live.
 *
 * Needs `assets/zero/pgdata.tar.gz` and the SQLite build (`bun run build:zero-native`).
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { Effect, Fiber, Redacted } from "effect"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { exportPublicKey, generateKeyPair } from "../src/channel/index.ts"
import { MachineApi } from "../src/machine/Api.ts"
import { makeMachine } from "../src/machine/Credentials.ts"
import type { CodeEnvelope } from "../src/protocol/contract/CodeEvent.ts"
import { codeQueries } from "../src/protocol/contract/zero/queries.ts"
import { makeConnector } from "../src/relay/Connector.ts"
import { hostGrants } from "../src/run.ts"
import { openCodeStore, type CodeStore } from "../src/storage/CodeStore.ts"
import { applyEnvelope } from "../src/zero/Projection.ts"
import { serveZeroBridge } from "../src/zero/ZeroBridge.ts"
import type { ZeroCache } from "../src/zero/ZeroCache.ts"
import { importZeroCache } from "../src/zero/ZeroHost.ts"
import { zeroThroughRelay } from "./browser.ts"
import { type MockApi, startMockApi } from "./mock-api.ts"
import { type MockRelay, startMockRelay } from "./mock-relay.ts"

const SESSION = "ses_zero_smoke"
const dataDir = mkdtempSync(path.join(tmpdir(), "impactd-zero-"))
let api: MockApi
let relay: MockRelay
let store: CodeStore
let cache: ZeroCache

const envelope = (seq: number, event: Record<string, unknown>): CodeEnvelope =>
  ({ sessionId: SESSION, seq, live: 0, at: 1_700_000_000_000 + seq, event }) as unknown as CodeEnvelope

beforeAll(async () => {
  const { startZeroCache, assets } = await importZeroCache()
  if (!existsSync(assets.pgdataArchive)) throw new Error("run `bun run build:zero-native` first")
  api = await startMockApi()
  relay = startMockRelay(api.jwks)
  api.settings.relayUrl = relay.url
  store = openCodeStore(dataDir)
  store.put("project", { id: "p1", name: "app", directory: "/w/app", createdAt: 1, updatedAt: 1 })
  store.put("workspace", {
    id: "p1",
    projectId: "p1",
    directory: "/w/app",
    kind: "local",
    name: "app",
    status: "idle",
    sessionCount: 1,
    createdAt: 1,
    updatedAt: 1,
  })
  store.put("session", {
    id: SESSION,
    workspaceId: "p1",
    projectId: "p1",
    directory: "/w/app",
    title: "",
    permissionMode: "ask",
    status: { _tag: "Idle" },
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    turnOpen: false,
  })
  const tokens = { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  for (const each of [
    envelope(0, { _tag: "SessionCreated", title: "Fix the build", directory: "/w/app" }),
    envelope(1, { _tag: "UserQueued", messageId: "msg_u1", text: "fix it", delivery: "steer" }),
    envelope(2, { _tag: "UserDelivered", messageId: "msg_u1" }),
    envelope(3, { _tag: "TurnStarted" }),
    envelope(4, { _tag: "StepStarted", messageId: "msg_a1", agent: "build", provider: "impact", model: "m" }),
    envelope(5, { _tag: "TextStarted", messageId: "msg_a1", part: 0 }),
    envelope(6, { _tag: "TextEnded", messageId: "msg_a1", part: 0, text: "Done." }),
    envelope(7, { _tag: "StepEnded", messageId: "msg_a1", finish: "stop", tokens, cost: 0.01, files: [] }),
    envelope(8, { _tag: "TurnEnded", outcome: "succeeded" }),
  ]) {
    store.transaction(() => applyEnvelope(store, each))
  }
  cache = await startZeroCache({ store, pgdataArchive: assets.pgdataArchive, log: () => undefined })
}, 120_000)

afterAll(async () => {
  await cache?.stop()
  store?.close()
  relay?.stop()
  await api?.stop()
  rmSync(dataDir, { recursive: true, force: true })
})

test("a browser's Zero client gets a session's rows through the relay, then a new one live", async () => {
  const withApi = <A, E>(effect: Effect.Effect<A, E, MachineApi>) =>
    effect.pipe(
      Effect.provide(MachineApi.layer({ api: api.api, fetch: globalThis.fetch.bind(globalThis), userAgent: "t" })),
    )
  const keyPair = generateKeyPair()
  const registered = await Effect.runPromise(
    withApi(
      Effect.flatMap(MachineApi, (client) =>
        client.register(
          { _tag: "JoinToken", joinToken: Redacted.make(api.createJoinToken("user_zed")) },
          {
            publicKey: exportPublicKey(keyPair.publicKey),
            hostname: "zero-box",
            os: "linux",
            arch: "x64",
            daemonVersion: "0.0.1",
            engineVersion: "2.4.3",
          },
        ),
      ),
    ),
  )
  const machine = makeMachine({ api: api.api, ...registered, keyPair })
  let online = false
  const daemon = Effect.runFork(
    withApi(
      Effect.gen(function* () {
        const client = yield* MachineApi
        const connector = yield* makeConnector({
          machineId: machine.machineId,
          keyPair: machine.keyPair,
          fetchGrant: hostGrants(client, machine),
          serve: (connection) => serveZeroBridge(connection, () => cache.syncSocket).pipe(Effect.andThen(Effect.never)),
          onState: (state) => void (online ||= state.state === "online"),
        })
        return yield* connector.run
      }).pipe(Effect.scoped),
    ),
  )
  let browser: Awaited<ReturnType<typeof zeroThroughRelay>> | undefined
  try {
    while (!online) await Bun.sleep(20)
    const tickets = await api.browserTickets(machine.machineId, "user_zed", "Bun")
    browser = await zeroThroughRelay(
      { relayUrl: relay.url, machineId: machine.machineId, daemonPublicKey: machine.publicKey, ...tickets },
      "user_zed",
    )
    const view = browser.zero.materialize(codeQueries.sessions.byId({ id: SESSION }))
    type Detail = {
      readonly title: string
      readonly head: number
      readonly parts: ReadonlyArray<{ kind: string; key: string; data: { text?: string } }>
      readonly messages: ReadonlyArray<unknown>
    }
    let current: Detail | undefined
    view.addListener((data) => {
      current = data as unknown as Detail | undefined
    })
    const latest = () => current
    const until = async (what: string, check: () => boolean) => {
      const from = Date.now()
      while (!check()) {
        if (Date.now() - from > 30_000) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(current)}`)
        await Bun.sleep(25)
      }
    }
    await until("the session's rows", () => (latest()?.parts.length ?? 0) >= 2)
    const detail = latest()!
    expect(detail.title).toBe("Fix the build")
    expect(detail.head).toBe(8)
    expect(detail.messages).toHaveLength(2)
    expect(detail.parts.map((part) => [part.kind, part.key])).toEqual([
      ["user", "u:msg_u1"],
      ["text", "t:msg_a1:0"],
    ])
    expect(detail.parts[1]!.data.text).toBe("Done.")

    store.transaction(() =>
      applyEnvelope(store, envelope(9, { _tag: "Notice", kind: "resume", text: "The daemon restarted." })),
    )
    await until("the live row", () => (latest()?.parts.length ?? 0) === 3)
    expect(latest()!.parts[2]!.kind).toBe("notice")
    view.destroy()
  } finally {
    await browser?.close()
    await Effect.runPromise(Fiber.interrupt(daemon))
  }
}, 120_000)
