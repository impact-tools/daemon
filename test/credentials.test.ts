import { describe, expect, test } from "bun:test"
import { Effect, Redacted } from "effect"
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { exportSecretKey, generateKeyPair } from "../src/channel/index.ts"
import { makeMachine, readMachine, removeMachine, writeMachine } from "../src/machine/Credentials.ts"
import type { MachineId } from "../src/protocol/contract/index.ts"

const fresh = () => mkdtempSync(path.join(tmpdir(), "impactd-cred-"))
const machine = () =>
  makeMachine({
    api: "https://api.example.test/",
    machineId: "mch_abcdefghijklmnopqrstuvwx" as MachineId,
    name: "box",
    machineToken: Redacted.make("imt_secret_token"),
    keyPair: generateKeyPair(),
  })
const failureOf = (dir: string) => Effect.runSync(readMachine(dir).pipe(Effect.flip))

describe("machine.json", () => {
  test("round-trips, 0600 in a 0700 directory, the API without a trailing slash", () => {
    const dir = path.join(fresh(), "state")
    const written = machine()
    Effect.runSync(writeMachine(dir, written))
    expect(statSync(path.join(dir, "machine.json")).mode & 0o777).toBe(0o600)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    const read = Effect.runSync(readMachine(dir))
    expect(read.api).toBe("https://api.example.test")
    expect(read.machineId).toBe(written.machineId)
    expect(Redacted.value(read.machineToken)).toBe("imt_secret_token")
    expect(read.publicKey).toBe(written.publicKey)
    expect(read.fingerprint).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/)
    // Never printed by accident.
    expect(String(read.machineToken)).not.toContain("imt_secret_token")
    expect(Effect.runSync(removeMachine(dir))).toBe(true)
    expect(failureOf(dir)._tag).toBe("NotRegistered")
  })

  test("a corrupted file is refused and left as it is", () => {
    const dir = fresh()
    const file = path.join(dir, "machine.json")
    for (const text of ["{not json", "{}", JSON.stringify({ version: 2 })]) {
      writeFileSync(file, text, { mode: 0o600 })
      const failure = failureOf(dir)
      expect(failure._tag).toBe("CredentialsCorrupted")
      expect(failure.message).toContain("impact daemon login")
      expect(readFileSync(file, "utf8")).toBe(text)
    }
  })

  test("a key pair that does not match is corrupted; the message never quotes the file", () => {
    const dir = fresh()
    Effect.runSync(writeMachine(dir, machine()))
    const file = path.join(dir, "machine.json")
    const json = JSON.parse(readFileSync(file, "utf8"))
    json.secretKey = exportSecretKey(generateKeyPair().secretKey)
    writeFileSync(file, JSON.stringify(json), { mode: 0o600 })
    const failure = failureOf(dir)
    expect(failure._tag).toBe("CredentialsCorrupted")
    expect(failure.message).not.toContain(json.secretKey)
    expect(failure.message).not.toContain("imt_secret_token")
  })

  test.skipIf(process.platform === "win32")("a file others can read is refused", () => {
    const dir = fresh()
    Effect.runSync(writeMachine(dir, machine()))
    chmodSync(path.join(dir, "machine.json"), 0o644)
    const failure = failureOf(dir)
    expect(failure._tag).toBe("CredentialsExposed")
    expect(failure.message).toContain("chmod 600")
  })
})
