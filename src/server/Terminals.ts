/**
 * Terminals (`terminal.v1`): one PTY (bun-pty) per terminal, a shell in a folder the client may reach, with the
 * daemon's environment (which holds no Impact credential: `refuseKeyInEnvironment`). Output is kept per terminal (the
 * last {@link KEPT_BYTES}) and counted, so `TerminalAttach({ after })` replays what a client missed and goes on live.
 * Terminals end with the daemon; they are listed in the state (`State.ts`) for replication.
 */
import { spawn, type IPty } from "bun-pty"
import { randomBytes } from "node:crypto"
import { Effect, Queue, Stream } from "effect"
import { type TerminalChunk, TerminalOff } from "../protocol/contract/CodeRpcs.ts"
import type { CodeState, TerminalRecord } from "./State.ts"

export const KEPT_BYTES = 512 * 1024
/** Terminals open at once, at most. */
export const MAX_TERMINALS = 32

interface Live {
  record: TerminalRecord
  readonly pty: IPty
  /** kept output: chunks from byte `start` to `cursor` */
  chunks: Array<Uint8Array>
  start: number
  cursor: number
  exited: { code: number | null } | undefined
  readonly listeners: Set<(chunk: TerminalChunk) => void>
}

export interface Terminals {
  readonly open: (input: {
    readonly directory: string
    readonly workspaceId: string | null
    readonly cols: number
    readonly rows: number
    readonly command?: string | undefined
    readonly title?: string | undefined
  }) => Effect.Effect<{ readonly terminalId: string; readonly cursor: number }, TerminalOff>
  readonly write: (terminalId: string, data: Uint8Array) => Effect.Effect<void, TerminalOff>
  readonly resize: (terminalId: string, cols: number, rows: number) => Effect.Effect<void, TerminalOff>
  readonly close: (terminalId: string) => Effect.Effect<void>
  readonly rename: (terminalId: string, title: string) => Effect.Effect<void, TerminalOff>
  readonly attach: (terminalId: string, after: number | undefined) => Stream.Stream<TerminalChunk, TerminalOff>
  /** Closes every terminal in `directory` (or below it). */
  readonly closeIn: (directory: string) => Effect.Effect<void>
  readonly closeAll: () => void
}

const shellOf = (command: string | undefined): [string, Array<string>] => {
  if (process.platform === "win32") {
    const shell = process.env.COMSPEC ?? "powershell.exe"
    return command === undefined
      ? [shell, []]
      : [shell, shell.toLowerCase().includes("cmd") ? ["/c", command] : ["-Command", command]]
  }
  const shell = process.env.SHELL ?? "/bin/bash"
  return command === undefined ? [shell, ["-l"]] : [shell, ["-lc", command]]
}

const dims = (value: number, fallback: number) =>
  Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), 1000) : fallback

export const makeTerminals = (state: CodeState, enabled: () => boolean): Terminals => {
  const live = new Map<string, Live>()
  const encoder = new TextEncoder()
  const gone = (terminalId: string) => new TerminalOff({ message: `no open terminal ${terminalId}` })
  const off = () => new TerminalOff({ message: "the terminal is off on this machine" })
  const find = (terminalId: string): Effect.Effect<Live, TerminalOff> => {
    const terminal = live.get(terminalId)
    return terminal === undefined ? Effect.fail(gone(terminalId)) : Effect.succeed(terminal)
  }

  const put = (terminal: Live, patch: Partial<TerminalRecord>) => {
    terminal.record = { ...terminal.record, ...patch, updatedAt: Date.now() }
    state.putTerminal(terminal.record)
  }

  const kill = (terminal: Live) => {
    try {
      terminal.pty.kill()
    } catch {
      // already ended
    }
  }

  const close = (terminalId: string) =>
    Effect.sync(() => {
      const terminal = live.get(terminalId)
      if (terminal === undefined) return
      live.delete(terminalId)
      kill(terminal)
      for (const listener of terminal.listeners)
        listener({ cursor: terminal.cursor, data: new Uint8Array(), exited: terminal.exited ?? { code: null } })
      terminal.listeners.clear()
      state.removeTerminal(terminalId)
    })

  return {
    open: (input) =>
      Effect.suspend(() => {
        if (!enabled()) return Effect.fail(off())
        if (live.size >= MAX_TERMINALS)
          return Effect.fail(new TerminalOff({ message: `at most ${MAX_TERMINALS} terminals at once` }))
        const [file, args] = shellOf(input.command)
        const cols = dims(input.cols, 80)
        const rows = dims(input.rows, 24)
        return Effect.try({
          try: () =>
            spawn(file, args, {
              name: "xterm-256color",
              cols,
              rows,
              cwd: input.directory,
              env: { ...(process.env as Record<string, string>), TERM: "xterm-256color", COLORTERM: "truecolor" },
            }),
          catch: (cause) => new TerminalOff({ message: `could not start a shell: ${String(cause)}` }),
        }).pipe(
          Effect.map((pty) => {
            const id = `term_${randomBytes(9).toString("base64url")}`
            const now = Date.now()
            const terminal: Live = {
              record: {
                id,
                directory: input.directory,
                workspaceId: input.workspaceId,
                title: input.title ?? (input.command === undefined ? "Terminal" : input.command.slice(0, 60)),
                command: input.command ?? null,
                cols,
                rows,
                createdAt: now,
                updatedAt: now,
              },
              pty,
              chunks: [],
              start: 0,
              cursor: 0,
              exited: undefined,
              listeners: new Set(),
            }
            live.set(id, terminal)
            state.putTerminal(terminal.record)
            pty.onData((text) => {
              const data = encoder.encode(text)
              terminal.chunks.push(data)
              terminal.cursor += data.byteLength
              while (terminal.cursor - terminal.start > KEPT_BYTES && terminal.chunks.length > 1) {
                terminal.start += terminal.chunks.shift()!.byteLength
              }
              for (const listener of terminal.listeners) listener({ cursor: terminal.cursor, data })
            })
            pty.onExit(({ exitCode }) => {
              terminal.exited = { code: Number.isInteger(exitCode) ? exitCode : null }
              for (const listener of terminal.listeners)
                listener({ cursor: terminal.cursor, data: new Uint8Array(), exited: terminal.exited })
              if (live.has(id)) put(terminal, { exitCode: terminal.exited.code })
            })
            return { terminalId: id, cursor: 0 }
          }),
        )
      }),
    write: (terminalId, data) =>
      find(terminalId).pipe(
        Effect.flatMap((terminal) =>
          terminal.exited !== undefined
            ? Effect.fail(new TerminalOff({ message: "the terminal has ended" }))
            : Effect.sync(() => terminal.pty.write(new TextDecoder().decode(data))),
        ),
      ),
    resize: (terminalId, cols, rows) =>
      find(terminalId).pipe(
        Effect.flatMap((terminal) =>
          Effect.sync(() => {
            if (terminal.exited !== undefined) return
            terminal.pty.resize(dims(cols, terminal.record.cols), dims(rows, terminal.record.rows))
            put(terminal, { cols: dims(cols, terminal.record.cols), rows: dims(rows, terminal.record.rows) })
          }),
        ),
      ),
    close,
    rename: (terminalId, title) =>
      find(terminalId).pipe(
        Effect.flatMap((terminal) =>
          Effect.sync(() => put(terminal, { title: title.trim().slice(0, 200) || terminal.record.title })),
        ),
      ),
    attach: (terminalId, after) =>
      Stream.callback<TerminalChunk, TerminalOff>((queue) =>
        Effect.gen(function* () {
          const terminal = live.get(terminalId)
          if (terminal === undefined) return yield* Queue.fail(queue, gone(terminalId))
          // what is kept after `after`, as one chunk
          const from = Math.max(terminal.start, Math.min(after ?? 0, terminal.cursor))
          const kept = new Uint8Array(terminal.cursor - from)
          let offset = 0
          let position = terminal.start
          for (const chunk of terminal.chunks) {
            const end = position + chunk.byteLength
            if (end > from) {
              const piece = chunk.subarray(Math.max(0, from - position))
              kept.set(piece, offset)
              offset += piece.byteLength
            }
            position = end
          }
          const listener = (chunk: TerminalChunk) => {
            Queue.offerUnsafe(queue, chunk)
            if (chunk.exited !== undefined) Queue.endUnsafe(queue)
          }
          if (terminal.exited !== undefined) {
            Queue.offerUnsafe(queue, { cursor: terminal.cursor, data: kept, exited: terminal.exited })
            Queue.endUnsafe(queue)
            return
          }
          Queue.offerUnsafe(queue, { cursor: terminal.cursor, data: kept })
          yield* Effect.acquireRelease(
            Effect.sync(() => terminal.listeners.add(listener)),
            () => Effect.sync(() => terminal.listeners.delete(listener)),
          )
        }),
      ),
    closeIn: (directory) =>
      Effect.forEach(
        [...live.values()].filter(
          (terminal) =>
            terminal.record.directory === directory || terminal.record.directory.startsWith(`${directory}/`),
        ),
        (terminal) => close(terminal.record.id),
        { discard: true },
      ),
    closeAll: () => {
      for (const id of [...live.keys()]) Effect.runSync(close(id))
    },
  }
}
