/**
 * `impactd login` against the mock API, from source: the device flow (client `impact-daemon`, the session signed out
 * after registering) and a join token read from stdin (single use). `machine.json` is 0600 in a 0700 directory, holds
 * the machine token and key pair but never the session or the join token, and a second login keeps the key.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { startMockApi, type MockApi } from "./mock-api.ts"

const MAIN = path.join(import.meta.dir, "..", "src", "main.ts")
const root = mkdtempSync(path.join(tmpdir(), "impactd-login-"))
let mock: MockApi

beforeAll(async () => {
  mock = await startMockApi()
})
afterAll(async () => {
  await mock.stop()
  rmSync(root, { recursive: true, force: true })
})

const spawnImpactd = (args: Array<string>, stdin?: string) =>
  Bun.spawn([process.execPath, MAIN, ...args], {
    env: { HOME: root, PATH: "/usr/bin:/bin" },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  })

const finish = async (proc: ReturnType<typeof spawnImpactd>) => {
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}

/** Starts a device login and approves its code as soon as it is printed. */
const deviceLogin = async (data: string, userId: string) => {
  const proc = spawnImpactd(["login", "--api", mock.api, "--data", data])
  const decoder = new TextDecoder()
  let stdout = ""
  const reader = proc.stdout.getReader()
  while (!/Confirm code: (\S+)/.test(stdout)) {
    const { done, value } = await reader.read()
    if (done) break
    stdout += decoder.decode(value)
  }
  const userCode = /Confirm code: (\S+)/.exec(stdout)?.[1]
  expect(userCode).toBeDefined()
  expect(stdout).toContain(`${mock.api}/device?user_code=${userCode}`)
  mock.approve(userCode!, userId)
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    stdout += decoder.decode(value)
  }
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code }
}

const machineFile = (data: string) => JSON.parse(readFileSync(path.join(data, "machine.json"), "utf8"))

describe("device flow", () => {
  test("registers, writes machine.json 0600, signs the session out", async () => {
    const data = path.join(root, "device")
    const result = await deviceLogin(data, "user_alice")
    if (result.code !== 0) console.error(result.stderr)
    expect(result.code).toBe(0)
    const file = machineFile(data)
    expect(file.machineId).toMatch(/^mch_[0-9a-z]{24}$/)
    expect(file.api).toBe(mock.api)
    expect(statSync(path.join(data, "machine.json")).mode & 0o777).toBe(0o600)
    expect(statSync(data).mode & 0o777).toBe(0o700)
    expect(mock.machines.get(file.machineId)?.userId).toBe("user_alice")
    expect(mock.machines.get(file.machineId)?.publicKey).toBe(file.publicKey)
    // The device session registered (as a person) and was signed out right after.
    expect(mock.calls.some((call) => call.rpc === "MachinesRegister" && call.caller === "Person")).toBe(true)
    const sessions = [...mock.sessions.entries()]
    expect(sessions.length).toBeGreaterThan(0)
    expect(sessions.every(([, session]) => session.signedOut)).toBe(true)
    const text = readFileSync(path.join(data, "machine.json"), "utf8")
    for (const [token] of sessions) {
      expect(text).not.toContain(token)
      expect(result.stdout + result.stderr).not.toContain(token)
    }
    expect(result.stdout).not.toContain(file.machineToken)
    expect(result.stdout).toContain(file.machineId)

    // Again: the same key, the same machine, a new token.
    const again = await deviceLogin(data, "user_alice")
    expect(again.code).toBe(0)
    const second = machineFile(data)
    expect(second.machineId).toBe(file.machineId)
    expect(second.publicKey).toBe(file.publicKey)
    expect(second.machineToken).not.toBe(file.machineToken)
  }, 30_000)
})

describe("join token", () => {
  test("from stdin, single use; never in argv, the file or the output", async () => {
    const data = path.join(root, "join")
    const token = mock.createJoinToken("user_bob")
    const result = await finish(spawnImpactd(["login", "--token", "--api", mock.api, "--data", data], `${token}\n`))
    if (result.code !== 0) console.error(result.stderr)
    expect(result.code).toBe(0)
    const file = machineFile(data)
    expect(mock.machines.get(file.machineId)?.userId).toBe("user_bob")
    expect(readFileSync(path.join(data, "machine.json"), "utf8")).not.toContain(token)
    expect(result.stdout + result.stderr).not.toContain(token)
    expect(mock.calls.some((call) => call.rpc === "MachinesRegister" && call.caller === "Anonymous")).toBe(true)

    const reused = await finish(
      spawnImpactd(["login", "--token", "--api", mock.api, "--data", path.join(root, "join2")], `${token}\n`),
    )
    expect(reused.code).not.toBe(0)
    expect(reused.stdout + reused.stderr).toContain("JoinTokenInvalid")
    expect(reused.stdout + reused.stderr).not.toContain(token)
  }, 30_000)

  test("a corrupted machine.json is set aside, never deleted, and a new key is made", async () => {
    const data = path.join(root, "corrupt")
    const first = await finish(
      spawnImpactd(["login", "--token", "--api", mock.api, "--data", data], `${mock.createJoinToken("user_carol")}\n`),
    )
    expect(first.code).toBe(0)
    const before = machineFile(data)
    writeFileSync(path.join(data, "machine.json"), "{not json", { mode: 0o600 })
    const result = await finish(
      spawnImpactd(["login", "--token", "--api", mock.api, "--data", data], `${mock.createJoinToken("user_carol")}\n`),
    )
    expect(result.code).toBe(0)
    expect(result.stderr).toContain("machine.json.corrupt-")
    expect(machineFile(data).publicKey).not.toBe(before.publicKey)
  }, 30_000)
})
