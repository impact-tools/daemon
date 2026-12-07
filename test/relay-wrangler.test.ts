/**
 * The connector against the REAL relay: `packages/code-relay` of the impact-relay monorepo next to this repository,
 * in local `wrangler dev` (no Cloudflare account, nothing deployed, presence off). Skipped when the monorepo or its
 * installed relay package is not there (CI of this repository) or with IMPACTD_SKIP_WRANGLER=1.
 *
 * Shows: online after `sync`; a browser through the relay with Noise, admission and RPC; the relay's admin revoke
 * closes the control socket with 4401 and, with the API refusing the machine too, the connector stops for good.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Exit, Fiber, Redacted } from "effect"
import { createHmac } from "node:crypto"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { exportPublicKey, generateKeyPair } from "../src/channel/index.ts"
import { MachineApi } from "../src/machine/Api.ts"
import { type Machine, makeMachine } from "../src/machine/Credentials.ts"
import { makeConnector, type RelayEnd, type RelayState } from "../src/relay/Connector.ts"
import { hostGrants } from "../src/run.ts"
import { echoThroughRelay, serveEcho, succeeded } from "./browser.ts"
import { type MockApi, startMockApi } from "./mock-api.ts"

const RELAY_DIR = path.resolve(
  process.env.IMPACT_RELAY_DIR ?? path.join(import.meta.dir, "..", "..", "impact-relay"),
  "packages",
  "code-relay",
)
const WRANGLER_VERSION = "4.151.3"
const PORT = 8797
const available =
  process.env.IMPACTD_SKIP_WRANGLER !== "1" &&
  existsSync(path.join(RELAY_DIR, "wrangler.jsonc")) &&
  existsSync(path.join(RELAY_DIR, "node_modules", "@impact-llm", "code-channel"))

const ADMIN_SECRET = crypto.randomUUID()
const base = `http://127.0.0.1:${PORT}`
let api: MockApi
let wrangler: ReturnType<typeof Bun.spawn> | undefined
let persist: string

beforeAll(async () => {
  if (!available) return
  api = await startMockApi()
  api.settings.relayUrl = `ws://127.0.0.1:${PORT}/ws`
  persist = mkdtempSync(path.join(tmpdir(), "impactd-wrangler-"))
  const vars = { RELAY_JWKS: JSON.stringify(api.jwks), ADMIN_SECRET, PRESENCE_SECRET: "", PRESENCE_URL: "" }
  wrangler = Bun.spawn(
    [
      "setsid",
      process.execPath,
      "x",
      `wrangler@${WRANGLER_VERSION}`,
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(PORT),
      "--persist-to",
      persist,
      "--live-reload=false",
      "--show-interactive-dev-session=false",
      ...Object.entries(vars).flatMap(([name, value]) => ["--var", `${name}:${value}`]),
    ],
    {
      cwd: RELAY_DIR,
      stdout: "ignore",
      stderr: "ignore",
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
    },
  )
  const started = Date.now()
  for (;;) {
    if (wrangler.exitCode !== null) throw new Error("wrangler dev exited")
    if (
      await fetch(`${base}/health`)
        .then((r) => r.ok)
        .catch(() => false)
    )
      break
    if (Date.now() - started > 90_000) throw new Error("wrangler dev did not start")
    await Bun.sleep(200)
  }
}, 120_000)

afterAll(async () => {
  if (!available) return
  if (wrangler !== undefined) {
    try {
      process.kill(-wrangler.pid, "SIGKILL")
    } catch {
      wrangler.kill("SIGKILL")
    }
    await wrangler.exited
  }
  await api.stop()
  rmSync(persist, { recursive: true, force: true })
})

const withApi = <A, E>(effect: Effect.Effect<A, E, MachineApi>) =>
  effect.pipe(
    Effect.provide(
      MachineApi.layer({ api: api.api, fetch: globalThis.fetch.bind(globalThis), userAgent: "impactd-test" }),
    ),
  )

const register = async (userId: string): Promise<Machine> => {
  const keyPair = generateKeyPair()
  const registered = await Effect.runPromise(
    withApi(
      Effect.flatMap(MachineApi, (client) =>
        client.register(
          { _tag: "JoinToken", joinToken: Redacted.make(api.createJoinToken(userId)) },
          {
            publicKey: exportPublicKey(keyPair.publicKey),
            hostname: "wrangler-box",
            os: "linux",
            arch: "x64",
            daemonVersion: "0.0.1",
            engineVersion: "2.4.3",
          },
        ),
      ),
    ),
  )
  return makeMachine({ api: api.api, ...registered, keyPair })
}

/** A signed admin call, as the API makes it. */
const admin = async (action: "revoke", body: Record<string, unknown>) => {
  const text = JSON.stringify(body)
  const t = Math.floor(Date.now() / 1000)
  const v1 = createHmac("sha256", ADMIN_SECRET).update(`${t}.${text}`).digest("hex")
  const response = await fetch(`${base}/admin/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-impact-relay-signature": `t=${t},v1=${v1}` },
    body: text,
  })
  return response.status
}

describe.skipIf(!available)("against the relay in wrangler dev", () => {
  test("online, a browser served end to end, revoke stops it for good", async () => {
    const machine = await register("user_wrangler")
    const states: Array<RelayState> = []
    const fiber = Effect.runFork(
      withApi(
        Effect.gen(function* () {
          const client = yield* MachineApi
          const connector = yield* makeConnector({
            machineId: machine.machineId,
            keyPair: machine.keyPair,
            fetchGrant: hostGrants(client, machine),
            serve: serveEcho,
            onState: (state) => states.push(state),
            settings: { backoffMin: "100 millis", backoffMax: "500 millis" },
          })
          return yield* connector.run
        }).pipe(Effect.scoped),
      ),
    )
    const ended: Promise<RelayEnd | undefined> = Effect.runPromise(Fiber.await(fiber)).then((exit) =>
      Exit.isSuccess(exit) ? exit.value : undefined,
    )
    try {
      const started = Date.now()
      while (!states.some((state) => state.state === "online")) {
        if (Date.now() - started > 15_000) throw new Error("not online")
        await Bun.sleep(50)
      }
      const tickets = await api.browserTickets(machine.machineId, "user_wrangler", "Chrome on macOS")
      const echo = await echoThroughRelay(
        {
          relayUrl: api.settings.relayUrl,
          machineId: machine.machineId,
          daemonPublicKey: machine.publicKey,
          ...tickets,
        },
        "through workerd",
      )
      expect(succeeded(echo)).toBe("Chrome on macOS: through workerd")

      api.revoke(machine.machineId)
      expect(await admin("revoke", { mid: machine.machineId })).toBe(200)
      const end = await Promise.race([ended, Bun.sleep(15_000).then(() => "timeout" as const)])
      expect(end).not.toBe("timeout")
      expect((end as RelayEnd).state).toBe("revoked")
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber))
    }
  }, 60_000)
})
