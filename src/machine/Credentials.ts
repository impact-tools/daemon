/**
 * The machine's credentials: `<data>/machine.json` (by default `~/.impactd/machine.json`), mode 0600 in a 0700
 * directory. It holds what `impactd login` got from Impact and the daemon's static X25519 key pair:
 *
 * | field          | what                                                                         |
 * | -------------- | ---------------------------------------------------------------------------- |
 * | `api`          | the API origin the machine is registered with (`https://api.impact-relay.com`) |
 * | `machineId`    | `mch_…`                                                                      |
 * | `name`         | the machine's name in Impact (its hostname at registration)                  |
 * | `machineToken` | the secret the daemon presents as `Authorization: Machine <id>.<token>`      |
 * | `publicKey`    | X25519, base64url (the browser checks it against Settings → Machines)        |
 * | `secretKey`    | X25519, base64url                                                            |
 *
 * The inference key is never here: the daemon fetches it with the machine token at start and keeps it in memory.
 *
 * A file that does not parse, fails the schema, or whose secret key does not give its public key is CORRUPTED: the
 * daemon refuses to start and asks for `impact daemon login`. It is never replaced silently (a new key pair would be a
 * new machine to the browser), and `login` sets it aside instead of deleting it. A file that group or others can read
 * is refused too, as ssh refuses an exposed private key.
 */
import { Effect, Predicate, Redacted, Schema } from "effect"
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs"
import path from "node:path"
import {
  exportPublicKey,
  exportSecretKey,
  importSecretKey,
  keyFingerprint,
  keyPairFromSecretKey,
  type KeyPair,
} from "../channel/index.ts"
import { MachineId, MachinePublicKey } from "../protocol/contract/index.ts"

export const MACHINE_FILE = "machine.json"

/** Owner-only permissions: the file, and the state directory around it. */
const FILE_MODE = 0o600
const DIRECTORY_MODE = 0o700

/** Whether this platform has POSIX permission bits worth checking (Windows keeps ACLs instead). */
const POSIX = process.platform !== "win32"

const MachineFile = Schema.Struct({
  version: Schema.Literal(1),
  api: Schema.String,
  machineId: MachineId,
  name: Schema.String,
  machineToken: Schema.String.check(Schema.isNonEmpty()),
  publicKey: MachinePublicKey,
  secretKey: Schema.String,
  registeredAt: Schema.String,
})
const MachineFileJson = Schema.fromJsonString(MachineFile)

/** A registered machine, as the daemon holds it in memory. */
export interface Machine {
  /** The API origin, without a trailing slash. */
  readonly api: string
  readonly machineId: MachineId
  readonly name: string
  readonly machineToken: Redacted.Redacted<string>
  readonly keyPair: KeyPair
  /** base64url of the public key. */
  readonly publicKey: string
  /** What people compare (`ABCD-EFGH-IJKL-MNOP`). */
  readonly fingerprint: string
  readonly registeredAt: string
}

export class NotRegistered extends Schema.TaggedError<NotRegistered>()("NotRegistered", {
  path: Schema.String,
  message: Schema.String,
}) {}

export class CredentialsCorrupted extends Schema.TaggedError<CredentialsCorrupted>()("CredentialsCorrupted", {
  path: Schema.String,
  message: Schema.String,
}) {}

export class CredentialsExposed extends Schema.TaggedError<CredentialsExposed>()("CredentialsExposed", {
  path: Schema.String,
  mode: Schema.String,
  message: Schema.String,
}) {}

export class CredentialsWriteFailed extends Schema.TaggedError<CredentialsWriteFailed>()("CredentialsWriteFailed", {
  path: Schema.String,
  message: Schema.String,
}) {}

export type ReadError = NotRegistered | CredentialsCorrupted | CredentialsExposed

/** Where the credentials of the state directory `dataDir` live. */
export const machinePath = (dataDir: string) => path.join(dataDir, MACHINE_FILE)

const loginHint = "run `impact daemon login` to register this machine again"

/** Builds the in-memory machine from its parts; the public key is derived from the secret key. */
export const makeMachine = (input: {
  readonly api: string
  readonly machineId: MachineId
  readonly name: string
  readonly machineToken: Redacted.Redacted<string>
  readonly keyPair: KeyPair
  readonly registeredAt?: string
}): Machine => {
  const publicKey = exportPublicKey(input.keyPair.publicKey)
  return {
    api: input.api.replace(/\/+$/, ""),
    machineId: input.machineId,
    name: input.name,
    machineToken: input.machineToken,
    keyPair: input.keyPair,
    publicKey,
    fingerprint: keyFingerprint(publicKey),
    registeredAt: input.registeredAt ?? new Date().toISOString(),
  }
}

/**
 * Reads and checks `<dataDir>/machine.json`. Fails with {@link NotRegistered} when there is none,
 * {@link CredentialsExposed} when others may read it, and {@link CredentialsCorrupted} for anything unreadable. Error
 * messages never quote the file.
 */
export const readMachine = Effect.fnUntraced(function* (dataDir: string): Effect.fn.Return<Machine, ReadError> {
  const file = machinePath(dataDir)
  const stat = yield* Effect.try({
    try: () => statSync(file, { throwIfNoEntry: false }),
    catch: (cause) =>
      new CredentialsCorrupted({ path: file, message: `${file} cannot be read (${errorCode(cause)}): ${loginHint}` }),
  })
  if (stat === undefined) {
    return yield* new NotRegistered({
      path: file,
      message: `This machine is not registered (no ${file}): run \`impact daemon login\``,
    })
  }
  if (!stat.isFile()) {
    return yield* new CredentialsCorrupted({ path: file, message: `${file} is not a file: ${loginHint}` })
  }
  if (POSIX && (stat.mode & 0o077) !== 0) {
    const mode = (stat.mode & 0o777).toString(8)
    return yield* new CredentialsExposed({
      path: file,
      mode,
      message: `${file} is readable by other users (mode ${mode}): run \`chmod 600 ${file}\`, or revoke the machine in Impact and log in again`,
    })
  }
  const text = yield* Effect.try({
    try: () => readFileSync(file, "utf8"),
    catch: (cause) =>
      new CredentialsCorrupted({ path: file, message: `${file} cannot be read (${errorCode(cause)}): ${loginHint}` }),
  })
  const corrupted = (what: string) =>
    new CredentialsCorrupted({ path: file, message: `${file} is corrupted (${what}): ${loginHint}` })
  const decoded = yield* Schema.decodeUnknownEffect(MachineFileJson)(text).pipe(
    Effect.mapError(() => corrupted("not a machine file")),
  )
  const keyPair = yield* Effect.try({
    try: () => keyPairFromSecretKey(importSecretKey(decoded.secretKey)),
    catch: () => corrupted("bad secret key"),
  })
  if (exportPublicKey(keyPair.publicKey) !== decoded.publicKey) return yield* corrupted("the key pair does not match")
  return makeMachine({
    api: decoded.api,
    machineId: decoded.machineId,
    name: decoded.name,
    machineToken: Redacted.make(decoded.machineToken),
    keyPair,
    registeredAt: decoded.registeredAt,
  })
})

/**
 * Writes `<dataDir>/machine.json` atomically: a new 0600 file next to it (created exclusively), synced, then renamed
 * over the old one. The directory is made (or tightened to) 0700.
 */
export const writeMachine = Effect.fnUntraced(function* (dataDir: string, machine: Machine) {
  const file = machinePath(dataDir)
  const text = `${JSON.stringify(
    {
      version: 1,
      api: machine.api,
      machineId: machine.machineId,
      name: machine.name,
      machineToken: Redacted.value(machine.machineToken),
      publicKey: machine.publicKey,
      secretKey: exportSecretKey(machine.keyPair.secretKey),
      registeredAt: machine.registeredAt,
    } satisfies typeof MachineFile.Encoded,
    null,
    2,
  )}\n`
  yield* Effect.try({
    try: () => {
      ensureStateDirectory(dataDir)
      const temporary = `${file}.${crypto.randomUUID()}.tmp`
      const fd = openSync(temporary, "wx", FILE_MODE)
      try {
        writeSync(fd, text)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      if (POSIX) chmodSync(temporary, FILE_MODE)
      renameSync(temporary, file)
    },
    catch: (cause) => new CredentialsWriteFailed({ path: file, message: `cannot write ${file} (${errorCode(cause)})` }),
  })
})

/** Deletes `<dataDir>/machine.json`; succeeds with whether there was one. */
export const removeMachine = (dataDir: string) =>
  Effect.try({
    try: () => {
      const file = machinePath(dataDir)
      if (statSync(file, { throwIfNoEntry: false }) === undefined) return false
      rmSync(file)
      return true
    },
    catch: (cause) =>
      new CredentialsWriteFailed({
        path: machinePath(dataDir),
        message: `cannot delete ${machinePath(dataDir)} (${errorCode(cause)})`,
      }),
  })

/**
 * Moves a corrupted `machine.json` aside (`machine.json.corrupt-<time>`, still 0600) so `login` can write a new one
 * without destroying what was there. Succeeds with the new path.
 */
export const setAsideMachine = (dataDir: string) =>
  Effect.try({
    try: () => {
      const file = machinePath(dataDir)
      const aside = `${file}.corrupt-${new Date().toISOString().replaceAll(":", "-")}`
      renameSync(file, aside)
      if (POSIX) chmodSync(aside, FILE_MODE)
      return aside
    },
    catch: (cause) =>
      new CredentialsWriteFailed({
        path: machinePath(dataDir),
        message: `cannot move ${machinePath(dataDir)} aside (${errorCode(cause)})`,
      }),
  })

/** Makes the state directory if needed and keeps it owner-only. */
export const ensureStateDirectory = (dataDir: string) => {
  mkdirSync(dataDir, { recursive: true, mode: DIRECTORY_MODE })
  if (POSIX) chmodSync(dataDir, DIRECTORY_MODE)
}

/** A filesystem error's code (`ENOENT`, `EACCES`), never its message (which may quote paths or contents). */
export const errorCode = (cause: unknown) =>
  Predicate.hasProperty(cause, "code") && Predicate.isString(cause.code) ? cause.code : "error"
