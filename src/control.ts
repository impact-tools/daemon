/**
 * The local control socket of a running `impactd run`: how `impactd status` and `impactd stop` (and the CLI's
 * `impact daemon status|stop`) reach it. A Unix socket `<data>/impactd.sock` (0600, in the 0700 state directory), a
 * named pipe on Windows; never TCP. One JSON line in (`{"command":"status"|"stop"}`), one JSON line out.
 *
 * It doubles as the single-instance lock: `run.lock` (created exclusively, holding the pid) and a socket that
 * answers mean another daemon runs on this state directory, and a second `run` refuses to start. A lock whose daemon
 * is gone (no answer) is stale and taken over.
 */
import { Effect, Schema, type Scope } from "effect"
import { createHash } from "node:crypto"
import { chmodSync, closeSync, openSync, rmSync, statSync, writeSync } from "node:fs"
import net from "node:net"
import path from "node:path"

export const LOCK_FILE = "run.lock"

/** Where the control socket of state directory `dataDir` lives. */
export const controlPath = (dataDir: string) =>
  process.platform === "win32"
    ? `\\\\.\\pipe\\impactd-${createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 16)}`
    : path.join(dataDir, "impactd.sock")

export class AlreadyRunning extends Schema.TaggedError<AlreadyRunning>()("AlreadyRunning", {
  message: Schema.String,
}) {}

export class ControlFailed extends Schema.TaggedError<ControlFailed>()("ControlFailed", { message: Schema.String }) {}

const Request = Schema.fromJsonString(Schema.Struct({ command: Schema.Literals(["status", "stop"]) }))
const decodeRequest = Schema.decodeUnknownOption(Request)

/** Sends one command to the daemon of `dataDir`; succeeds with its answer, or `undefined` when none runs. */
export const sendControl = (dataDir: string, command: "status" | "stop", timeoutMs = 5000) =>
  Effect.callback<unknown, ControlFailed>((resume) => {
    const socket = net.createConnection(controlPath(dataDir))
    let buffer = ""
    let settled = false
    const settle = (effect: Effect.Effect<unknown, ControlFailed>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resume(effect)
    }
    const timer = setTimeout(
      () => settle(Effect.fail(new ControlFailed({ message: "impactd did not answer on its control socket" }))),
      timeoutMs,
    )
    socket.setEncoding("utf8")
    socket.on("connect", () => socket.write(`${JSON.stringify({ command })}\n`))
    socket.on("data", (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf("\n")
      if (newline < 0) return
      try {
        settle(Effect.succeed(JSON.parse(buffer.slice(0, newline)) as unknown))
      } catch {
        settle(Effect.fail(new ControlFailed({ message: "impactd answered something unreadable" })))
      }
    })
    socket.on("error", (error: NodeJS.ErrnoException) =>
      settle(
        error.code === "ENOENT" || error.code === "ECONNREFUSED"
          ? Effect.succeed(undefined)
          : Effect.fail(new ControlFailed({ message: `control socket: ${error.code ?? "error"}` })),
      ),
    )
    socket.on("close", () => settle(Effect.fail(new ControlFailed({ message: "impactd closed its control socket" }))))
    return Effect.sync(() => settle(Effect.succeed(undefined)))
  })

export interface ControlHandlers {
  /** The status report (JSON-safe; never a secret). */
  readonly status: () => unknown
  /** Asks the daemon to stop; called after the answer is written. */
  readonly stop: () => void
}

/**
 * Takes the lock and serves the control socket until the scope closes (which removes both). Fails with
 * {@link AlreadyRunning} when another daemon answers on this state directory.
 */
export const serveControl = Effect.fnUntraced(function* (
  dataDir: string,
  handlers: ControlHandlers,
): Effect.fn.Return<void, AlreadyRunning | ControlFailed, Scope.Scope> {
  const lock = path.join(dataDir, LOCK_FILE)
  const socketPath = controlPath(dataDir)
  yield* Effect.acquireRelease(acquireLock(dataDir, lock), () => Effect.sync(() => rmSync(lock, { force: true })))
  const server = net.createServer((connection) => {
    connection.setEncoding("utf8")
    let buffer = ""
    connection.on("data", (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf("\n")
      if (newline < 0) {
        if (buffer.length > 4096) connection.destroy()
        return
      }
      const request = decodeRequest(buffer.slice(0, newline))
      if (request._tag === "None") {
        connection.end(`${JSON.stringify({ error: "unknown command" })}\n`)
        return
      }
      if (request.value.command === "status") {
        connection.end(`${JSON.stringify(handlers.status())}\n`)
        return
      }
      connection.end(`${JSON.stringify({ stopping: true })}\n`, () => handlers.stop())
    })
    connection.on("error", () => connection.destroy())
  })
  yield* Effect.acquireRelease(
    Effect.callback<void, ControlFailed>((resume) => {
      if (process.platform !== "win32") rmSync(socketPath, { force: true })
      server.once("error", (error: NodeJS.ErrnoException) =>
        resume(Effect.fail(new ControlFailed({ message: `cannot open the control socket: ${error.code ?? "error"}` }))),
      )
      server.listen(socketPath, () => {
        if (process.platform !== "win32") chmodSync(socketPath, 0o600)
        resume(Effect.void)
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void))
        if (process.platform !== "win32") rmSync(socketPath, { force: true })
      }),
  )
})

/** Creates the lock exclusively; a lock whose daemon does not answer is stale and replaced once. */
const acquireLock = (dataDir: string, lock: string): Effect.Effect<void, AlreadyRunning | ControlFailed> =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const created = yield* Effect.try({
        try: () => {
          const fd = openSync(lock, "wx", 0o600)
          writeSync(fd, `${process.pid}\n`)
          closeSync(fd)
          return true
        },
        catch: (error) => error as NodeJS.ErrnoException,
      }).pipe(
        Effect.catch((error) =>
          error.code === "EEXIST"
            ? Effect.succeed(false)
            : Effect.fail(new ControlFailed({ message: `cannot create ${lock}: ${error.code ?? "error"}` })),
        ),
      )
      if (created) return
      const answer = yield* sendControl(dataDir, "status", 2000).pipe(Effect.orElseSucceed(() => undefined))
      if (answer !== undefined) {
        return yield* new AlreadyRunning({ message: `impactd already runs for ${dataDir} (see \`impactd status\`)` })
      }
      // No answer. A lock younger than two seconds may be a daemon still starting: look again later. An older one
      // is stale (its daemon is gone) and is removed.
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0)
      if (age < 2000) {
        yield* Effect.sleep("1 second")
        continue
      }
      rmSync(lock, { force: true })
    }
    return yield* new AlreadyRunning({ message: `impactd already runs for ${dataDir}, or is starting` })
  })
