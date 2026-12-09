/**
 * `impactd run` as a process, from source, against the mock API, the mock /v1 and the mock relay: it fetches the
 * inference key with the machine token, boots the engine, goes online at the relay, serves `CodeRpcs` to an admitted
 * browser connection, answers `status` on its control
 * socket, refuses a second instance, turns `revoked` (and stays up) when Impact revokes the machine, and stops on
 * `stop`. The key and the machine token never show in its environment, its output or its files (but `machine.json`
 * for the token). It reads Impact's models (a session may use any with tools), holds the machine awake only while a
 * turn runs (`systemd-inhibit --list` on Linux), and logs to `logs/impactd.log`, not to stderr. A corrupted
 * `machine.json` stops it with exit code 78 and is left as it was.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { logPath } from "../src/logs.ts"
import { Capability } from "../src/protocol/contract/Capabilities.ts"
import { capabilities } from "../src/server/CodeServer.ts"
import { codeThroughRelay, succeeded } from "./browser.ts"
import { type MockApi, startMockApi } from "./mock-api.ts"
import { type MockRelay, startMockRelay } from "./mock-relay.ts"
import { startMockV1 } from "./mock-v1.ts"

const MAIN = path.join(import.meta.dir, "..", "src", "main.ts")
const KEY = `isk_run_${crypto.randomUUID().replaceAll("-", "")}`
const root = mkdtempSync(path.join(tmpdir(), "impactd-run-"))
const v1 = startMockV1({ key: KEY, file: "SMOKE.md" })
let api: MockApi
let relay: MockRelay

beforeAll(async () => {
  api = await startMockApi({ inferenceKey: KEY, inferenceBaseUrl: v1.url })
  relay = startMockRelay(api.jwks)
  api.settings.relayUrl = relay.url
})
afterAll(async () => {
  relay.stop()
  await api.stop()
  v1.stop()
  rmSync(root, { recursive: true, force: true })
})

const env = (home: string) => ({ HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/sh" })
const impactd = (home: string, args: Array<string>, stdin?: string) =>
  Bun.spawn([process.execPath, MAIN, ...args, "--data", path.join(home, ".impactd")], {
    env: env(home),
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  })
const output = async (proc: ReturnType<typeof impactd>) => {
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}
const status = async (home: string) =>
  JSON.parse((await output(impactd(home, ["status", "--json"]))).stdout) as Record<string, any>
const until = async (what: string, check: () => Promise<boolean>, ms = 20_000) => {
  const started = Date.now()
  while (!(await check())) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(200)
  }
}
/** `systemd-inhibit --list` where logind answers (Linux), else `undefined`. */
const inhibitList = () => {
  if (process.platform !== "linux" || Bun.which("systemd-inhibit") === null) return undefined
  const result = Bun.spawnSync(["systemd-inhibit", "--list", "--no-pager"], { stdout: "pipe", stderr: "pipe" })
  return result.exitCode === 0 ? result.stdout.toString() : undefined
}
const filesContaining = (dir: string, needle: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(needle))

describe("impactd run", () => {
  test("online, single instance, secrets kept in memory, revoked, stopped", async () => {
    const home = path.join(root, "a")
    const data = path.join(home, ".impactd")
    expect(
      (await output(impactd(home, ["login", "--token", "--api", api.api], `${api.createJoinToken("user_run")}\n`)))
        .code,
    ).toBe(0)
    const machine = JSON.parse(readFileSync(path.join(data, "machine.json"), "utf8"))
    const token = machine.machineToken as string

    const daemon = impactd(home, ["run", "--model", "mock-coder"])
    const logs = output(daemon)
    try {
      await until("online", async () => (await status(home)).state === "online")
      const report = await status(home)
      expect(report.machine.id).toBe(machine.machineId)
      expect(report.inference).toEqual({ baseUrl: v1.url, key: "held" })
      expect(report.relay.state).toBe("online")
      expect(JSON.stringify(report)).not.toContain(KEY)
      expect(JSON.stringify(report)).not.toContain(token)
      expect(api.calls.some((call) => call.rpc === "MachinesInferenceKey" && call.caller === "Machine")).toBe(true)

      // A browser connection through the relay is served the daemon's CodeRpcs.
      const tickets = await api.browserTickets(machine.machineId, "user_run", "Firefox on Linux")
      const info = await codeThroughRelay(
        { relayUrl: relay.url, machineId: machine.machineId, daemonPublicKey: machine.publicKey, ...tickets },
        (client) => client.Info(),
      )
      expect(succeeded(info)?.capabilities).toEqual([
        ...capabilities(true),
        Capability.gitMessage,
        Capability.modesV2,
        Capability.zero,
      ])
      // The API is told exactly what Info announces.
      expect(api.machines.get(machine.machineId)?.capabilities).toEqual(succeeded(info)?.capabilities)

      // Impact's models with tools are offered (not the image model), and keep-awake holds only during a turn.
      expect(report.models).toBe(2)
      expect(report.keepAwake).toEqual({ mode: "busy", held: false })
      const project = path.join(home, "project")
      mkdirSync(project, { recursive: true })
      const chatsBefore = v1.requests.filter((request) => request.path === "/v1/chat/completions").length
      const prompted = await codeThroughRelay(
        { relayUrl: relay.url, machineId: machine.machineId, daemonPublicKey: machine.publicKey, ...tickets },
        (client) =>
          Effect.gen(function* () {
            const session = yield* client.SessionsCreate({ directory: project, model: "mock-other" })
            return yield* client.SessionPrompt({ sessionId: session.id, clientMessageId: "run-long", text: "[S-long]" })
          }),
      )
      expect(succeeded(prompted)).toBeDefined()
      await until("held", async () => (await status(home)).keepAwake.held === true, 10_000)
      if (inhibitList() !== undefined) expect(inhibitList()).toMatch(/^impactd\s/m)
      await until("released", async () => (await status(home)).keepAwake.held === false, 30_000)
      if (inhibitList() !== undefined) expect(inhibitList()).not.toMatch(/^impactd\s/m)
      const chats = v1.requests.filter((request) => request.path === "/v1/chat/completions").slice(chatsBefore)
      expect(chats.length).toBeGreaterThan(0)
      expect(chats.every((request) => request.model === "mock-other")).toBe(true)

      const second = await output(impactd(home, ["run", "--model", "mock-coder"]))
      expect(second.code).not.toBe(0)
      expect(second.stdout + second.stderr).toContain("AlreadyRunning")

      if (process.platform === "linux") {
        const environ = readFileSync(`/proc/${daemon.pid}/environ`)
        expect(environ.includes(KEY)).toBe(false)
        expect(environ.includes(token)).toBe(false)
      }
      expect(filesContaining(data, KEY)).toEqual([])
      expect(filesContaining(data, token)).toEqual([path.join(data, "machine.json")])

      api.revoke(machine.machineId)
      relay.revoke(machine.machineId)
      await until("revoked", async () => (await status(home)).state === "revoked")
      expect((await status(home)).message).toContain("impact daemon login")
      expect(daemon.exitCode).toBeNull()

      const stopped = await output(impactd(home, ["stop"]))
      expect(stopped.stdout).toContain("impactd stopped")
    } finally {
      daemon.kill()
    }
    const { stdout, stderr, code } = await logs
    expect(code).toBe(0)
    for (const secret of [KEY, token]) {
      expect(stdout).not.toContain(secret)
      expect(stderr).not.toContain(secret)
    }
    // The log file has it all; stderr (the launcher's console log) stays empty of log lines.
    const log = readFileSync(logPath(data), "utf8")
    expect(log).toContain("impactd is up")
    expect(log).toContain("revoked")
    expect(log).not.toContain(KEY)
    expect(log).not.toContain(token)
    expect(stderr).not.toContain("impactd is up")
    expect(stderr).not.toContain("revoked")
    expect(existsSync(path.join(data, "run.lock"))).toBe(false)
    expect(existsSync(path.join(data, "impactd.sock"))).toBe(false)
    expect((await status(home)).state).toBe("stopped")
  }, 90_000)

  test("a corrupted machine.json: exit 78, the file untouched", async () => {
    const home = path.join(root, "b")
    expect(
      (await output(impactd(home, ["login", "--token", "--api", api.api], `${api.createJoinToken("user_run2")}\n`)))
        .code,
    ).toBe(0)
    const file = path.join(home, ".impactd", "machine.json")
    writeFileSync(file, "{broken", { mode: 0o600 })
    const result = await output(impactd(home, ["run", "--model", "mock-coder"]))
    expect(result.code).toBe(78)
    expect(result.stderr).toContain("corrupted")
    expect(readFileSync(file, "utf8")).toBe("{broken")
  }, 30_000)

  test("not registered: exit 78", async () => {
    const result = await output(impactd(path.join(root, "c"), ["run"]))
    expect(result.code).toBe(78)
    expect(result.stderr).toContain("impact daemon login")
  })
})
