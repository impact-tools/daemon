/**
 * The relay connector against the mock relay and the mock API, in process: online after `sync`; a browser through
 * the relay gets Noise + admission + RPC; reconnects with backoff after a relay restart or silence; 4409 stops it
 * (replaced); 4401 is retried once with a fresh host token and stops it for good when the API refuses the machine.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Exit, Fiber, Redacted } from "effect"
import { exportPublicKey, generateKeyPair, newConnectionId, signAdmission } from "../src/channel/index.ts"
import { MachineApi } from "../src/machine/Api.ts"
import { type Machine, makeMachine } from "../src/machine/Credentials.ts"
import {
  backoffDelay,
  type ConnectorSettings,
  DEFAULT_SETTINGS,
  makeConnector,
  type RelayEnd,
  type RelayState,
} from "../src/relay/Connector.ts"
import { hostGrants } from "../src/run.ts"
import { echoThroughRelay, serveEcho, succeeded } from "./browser.ts"
import { type MockApi, startMockApi } from "./mock-api.ts"
import { type MockRelay, startMockRelay } from "./mock-relay.ts"

const FAST: Partial<ConnectorSettings> = {
  backoffMin: "50 millis",
  backoffMax: "200 millis",
  pingInterval: "100 millis",
  silenceTimeout: "500 millis",
}

let api: MockApi
let relay: MockRelay

beforeAll(async () => {
  api = await startMockApi()
  relay = startMockRelay(api.jwks)
  api.settings.relayUrl = relay.url
})
afterAll(async () => {
  relay.stop()
  await api.stop()
})

const withApi = <A, E>(effect: Effect.Effect<A, E, MachineApi>) =>
  effect.pipe(
    Effect.provide(
      MachineApi.layer({ api: api.api, fetch: globalThis.fetch.bind(globalThis), userAgent: "impactd-test" }),
    ),
  )

/** A machine registered for `userId` with a join token. */
const register = async (userId: string): Promise<Machine> => {
  const keyPair = generateKeyPair()
  const registered = await Effect.runPromise(
    withApi(
      Effect.flatMap(MachineApi, (client) =>
        client.register(
          { _tag: "JoinToken", joinToken: Redacted.make(api.createJoinToken(userId)) },
          {
            publicKey: exportPublicKey(keyPair.publicKey),
            hostname: "test-box",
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

/** Starts a connector for `machine`; `states` records every state, `ended` resolves with how it stopped. */
const startConnector = (machine: Machine) => {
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
          settings: FAST,
        })
        return yield* connector.run
      }).pipe(Effect.scoped),
    ),
  )
  const ended: Promise<RelayEnd | undefined> = Effect.runPromise(Fiber.await(fiber)).then((exit) =>
    Exit.isSuccess(exit) ? exit.value : undefined,
  )
  return { states, ended, stop: () => Effect.runPromise(Fiber.interrupt(fiber)) }
}

const until = async (what: string, check: () => boolean, ms = 5000) => {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(20)
  }
}
const onlineCount = (states: ReadonlyArray<RelayState>) => states.filter((state) => state.state === "online").length

describe("backoff", () => {
  test("doubles from the minimum to the maximum within ±30 %", () => {
    expect(backoffDelay(1, DEFAULT_SETTINGS, () => 0.5)).toBe(1000)
    expect(backoffDelay(2, DEFAULT_SETTINGS, () => 0.5)).toBe(2000)
    expect(backoffDelay(10, DEFAULT_SETTINGS, () => 0.5)).toBe(30_000)
    expect(backoffDelay(1, DEFAULT_SETTINGS, () => 0)).toBe(700)
    expect(backoffDelay(10, DEFAULT_SETTINGS, () => 1)).toBe(39_000)
  })
})

describe("connector", () => {
  test("online; a browser gets Noise, admission and RPC through the relay; others are refused", async () => {
    const machine = await register("user_dana")
    const connector = startConnector(machine)
    try {
      await until("online", () => onlineCount(connector.states) > 0)
      const tickets = await api.browserTickets(machine.machineId, "user_dana", "Firefox on Linux")
      const echo = await echoThroughRelay(
        { relayUrl: relay.url, machineId: machine.machineId, daemonPublicKey: machine.publicKey, ...tickets },
        "hello",
      )
      expect(succeeded(echo)).toBe("Firefox on Linux: hello")

      // Another user's admission (signed by the API, right machine and connection) is refused inside the channel.
      const stranger = await api.browserTickets(machine.machineId, "user_dana")
      const forged = await echoThroughRelay(
        {
          relayUrl: relay.url,
          machineId: machine.machineId,
          daemonPublicKey: machine.publicKey,
          ...stranger,
          admission: await signAdmission(api.signingKey, {
            sub: "user_mallory",
            mid: machine.machineId,
            cid: stranger.cid,
            label: "x",
          }),
        },
        "hello",
      )
      expect(Exit.isFailure(forged)).toBe(true)

      // An admission for another connection is refused too.
      const replay = await api.browserTickets(machine.machineId, "user_dana")
      const replayed = await echoThroughRelay(
        {
          relayUrl: relay.url,
          machineId: machine.machineId,
          daemonPublicKey: machine.publicKey,
          ...replay,
          admission: await signAdmission(api.signingKey, {
            sub: "user_dana",
            mid: machine.machineId,
            cid: newConnectionId(),
            label: "x",
          }),
        },
        "hello",
      )
      expect(Exit.isFailure(replayed)).toBe(true)
    } finally {
      await connector.stop()
    }
  }, 30_000)

  test("reconnects after the relay restarts (1012), after a reset object (1006) and after silence", async () => {
    const machine = await register("user_erin")
    const connector = startConnector(machine)
    try {
      await until("online", () => onlineCount(connector.states) === 1)
      relay.closeControl(machine.machineId, 1012, "restarting")
      await until("online again", () => onlineCount(connector.states) === 2)
      const waiting = connector.states.find((state) => state.state === "waiting")
      expect(waiting?.state === "waiting" && waiting.lastClose.code).toBe(1012)

      // A deploy that resets the machine's object: the socket just ends (1006), and the daemon is back at once.
      relay.dropControl(machine.machineId)
      await until("online after a reset", () => onlineCount(connector.states) === 3)
      const dropped = connector.states.filter((state) => state.state === "waiting").at(-1)
      expect(dropped?.state === "waiting" && dropped.lastClose.code).toBe(1006)
      expect(dropped?.state === "waiting" && dropped.attempt).toBe(1)

      relay.setSilent(true)
      await until("dropped for silence", () =>
        connector.states.some((state) => state.state === "waiting" && state.lastClose.reason === "relay silent"),
      )
      relay.setSilent(false)
      await until("online after silence", () => onlineCount(connector.states) >= 4)
    } finally {
      relay.setSilent(false)
      await connector.stop()
    }
  }, 30_000)

  test("4409: a newer control socket of the same machine wins and this one stops", async () => {
    const machine = await register("user_fay")
    const first = startConnector(machine)
    await until("first online", () => onlineCount(first.states) > 0)
    const second = startConnector(machine)
    try {
      expect(await first.ended).toEqual({ state: "replaced" })
      await until("second online", () => onlineCount(second.states) > 0)
      const opens = relay.controlOpens()
      await Bun.sleep(500)
      expect(relay.controlOpens()).toBe(opens)
    } finally {
      await second.stop()
    }
  }, 30_000)

  test("4401 with the API still vouching: one fresh token, back online", async () => {
    const machine = await register("user_gus")
    const connector = startConnector(machine)
    try {
      await until("online", () => onlineCount(connector.states) === 1)
      const grantsBefore = api.calls.filter((call) => call.rpc === "MachinesHostToken").length
      relay.closeControl(machine.machineId, 4401, "ticket refused")
      await until("online again", () => onlineCount(connector.states) === 2)
      expect(api.calls.filter((call) => call.rpc === "MachinesHostToken").length).toBeGreaterThan(grantsBefore)
    } finally {
      await connector.stop()
    }
  }, 30_000)

  test("revoked: 4401, the API refuses the machine, no reconnects", async () => {
    const machine = await register("user_hal")
    const connector = startConnector(machine)
    await until("online", () => onlineCount(connector.states) > 0)
    api.revoke(machine.machineId)
    relay.revoke(machine.machineId)
    const end = await connector.ended
    expect(end?.state).toBe("revoked")
    const opens = relay.controlOpens()
    await Bun.sleep(500)
    expect(relay.controlOpens()).toBe(opens)
  }, 30_000)

  test("revoked at the relay only: the fresh token is refused too, and it stops", async () => {
    const machine = await register("user_ivy")
    const connector = startConnector(machine)
    await until("online", () => onlineCount(connector.states) > 0)
    relay.revoke(machine.machineId)
    const end = await connector.ended
    expect(end).toEqual({ state: "revoked", reason: "the relay refused this machine" })
  }, 30_000)
})
