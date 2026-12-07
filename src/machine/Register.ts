/**
 * `impactd login`: registers this machine with Impact and writes `machine.json` (MVP §1.4, P1 and P2).
 *
 * - Device flow (default): `POST /api/auth/device/code` as the client `impact-daemon`, the person approves the code on
 *   `/device`, the daemon polls for a session (purpose `daemon-login`, ten minutes, good for nothing but
 *   `MachinesRegister`), registers, and signs that session out at once.
 * - Join token (`--token`, for servers): the `ijoin_…` token from Settings → Machines is read from the terminal
 *   without echo, or from the first line of stdin; never from argv or a URL. It is single-use.
 *
 * Registering again keeps the machine's key pair: the API recognises the same public key and issues a new token
 * (the old one stops working). A corrupted or exposed `machine.json` is set aside (never deleted) and a new key pair
 * is made; the old machine stays in Settings → Machines until it is revoked there.
 */
import { Console, Effect, Redacted, Schema } from "effect"
import { arch, hostname } from "node:os"
import { exportPublicKey, generateKeyPair, type KeyPair } from "../channel/index.ts"
import { MACHINE_NAME_MAX, type MachineOs } from "../protocol/contract/index.ts"
import { MachineApi, type RegisterAuth } from "./Api.ts"
import { type Machine, makeMachine, readMachine, setAsideMachine, writeMachine } from "./Credentials.ts"

export class UnsupportedPlatform extends Schema.TaggedError<UnsupportedPlatform>()("UnsupportedPlatform", {
  message: Schema.String,
}) {}

/** `code.machine.os` of this platform. */
export const machineOs = (platform: NodeJS.Platform = process.platform): MachineOs | undefined =>
  platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : undefined

export interface LoginOptions {
  readonly dataDir: string
  readonly daemonVersion: string
  readonly engineVersion: string
  /** A join token instead of the device flow. */
  readonly joinToken?: Redacted.Redacted<string> | undefined
}

/** The key pair to register: this machine's own when its credentials are sound, else a new one. */
const keyPairFor = Effect.fnUntraced(function* (dataDir: string) {
  const existing = yield* readMachine(dataDir).pipe(Effect.result)
  if (existing._tag === "Success") {
    yield* Console.log(
      `Registering ${existing.success.name} (${existing.success.machineId}) again with its key ${existing.success.fingerprint}.`,
    )
    return existing.success.keyPair
  }
  if (existing.failure._tag !== "NotRegistered") {
    const aside = yield* setAsideMachine(dataDir)
    yield* Console.error(`${existing.failure.message.split(":")[0]}; it was moved to ${aside}.`)
    yield* Console.error("This machine gets a new key. Revoke the old machine in Settings → Machines.")
  }
  return generateKeyPair() as KeyPair
})

/** Registers this machine and writes its credentials; succeeds with the machine. */
export const login = Effect.fn("login")(function* (options: LoginOptions) {
  const api = yield* MachineApi
  const os = machineOs()
  if (os === undefined)
    return yield* new UnsupportedPlatform({ message: `impactd does not run on ${process.platform}` })
  const keyPair = yield* keyPairFor(options.dataDir)
  const register = (auth: RegisterAuth) =>
    api
      .register(auth, {
        publicKey: exportPublicKey(keyPair.publicKey),
        hostname: (hostname() || "machine").slice(0, 255),
        os,
        arch: arch().slice(0, 32),
        daemonVersion: options.daemonVersion,
        engineVersion: options.engineVersion,
      })
      .pipe(
        Effect.map((registered) =>
          makeMachine({
            api: api.api,
            machineId: registered.machineId,
            name: registered.name.slice(0, MACHINE_NAME_MAX),
            machineToken: registered.machineToken,
            keyPair,
          }),
        ),
      )
  let machine: Machine
  if (options.joinToken !== undefined) {
    machine = yield* register({ _tag: "JoinToken", joinToken: options.joinToken })
  } else {
    const code = yield* api.deviceCode
    yield* Console.log(
      `Open this URL in your browser to add this machine to your Impact account:\n\n  ${code.verificationUrl}\n`,
    )
    yield* Console.log(`Confirm code: ${code.userCode}\n`)
    yield* Console.log("Waiting for approval…")
    const session = yield* api.deviceToken(code)
    machine = yield* register({ _tag: "Session", session }).pipe(Effect.ensuring(api.signOut(session)))
  }
  yield* writeMachine(options.dataDir, machine)
  return machine
})
