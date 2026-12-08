/**
 * The daemon's log: `<data>/logs/impactd.log` (`~/.impactd/logs/impactd.log`), one JSON line per entry, rotated by size
 * (`impactd.log.1` … `.<KEEP>`, the oldest dropped). `impactd run` logs there and NOT also to stderr: the CLI's launcher
 * sends the daemon's stdout and stderr to `impactd.console.log` beside it (launchd, systemd, Task Scheduler and the
 * detached start alike), which keeps what the daemon prints when it cannot start (exit 78's message, a crash), while
 * `impact daemon logs` reads this file and follows it across a rotation (the file shrinks, it starts over).
 *
 * Written synchronously (a daemon logs a few lines a minute), 0600 in a 0700 directory, like everything under
 * `~/.impactd`. A line never holds a secret: callers log tags and messages, never keys, tokens or file contents.
 */
import { Logger } from "effect"
import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs"
import path from "node:path"

export const LOG_DIRECTORY = "logs"
export const LOG_FILE = "impactd.log"
/** A file past this size is rotated before the next line. */
export const MAX_BYTES = 10 * 1024 * 1024
/** Rotated files kept (`impactd.log.1` is the newest). */
export const KEEP = 3

/** Where the log of state directory `dataDir` lives. */
export const logPath = (dataDir: string) => path.join(dataDir, LOG_DIRECTORY, LOG_FILE)

export interface LogFile {
  readonly path: string
  /** Appends one line (a newline is added), rotating first when the file is full. Never throws. */
  readonly write: (line: string) => void
  readonly close: () => void
}

/** Opens (creating) the log file of `dataDir`. */
export const openLogFile = (
  dataDir: string,
  options: { readonly maxBytes?: number; readonly keep?: number } = {},
): LogFile => {
  const maxBytes = options.maxBytes ?? MAX_BYTES
  const keep = Math.max(1, options.keep ?? KEEP)
  const directory = path.join(dataDir, LOG_DIRECTORY)
  const file = path.join(directory, LOG_FILE)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  try {
    chmodSync(directory, 0o700)
  } catch {
    // Windows, or a directory the user set up otherwise: the file's own mode still holds.
  }
  let fd = -1
  let size = 0
  const open = () => {
    fd = openSync(file, "a", 0o600)
    size = fstatSync(fd).size
  }
  const rotate = () => {
    closeSync(fd)
    rmSync(`${file}.${keep}`, { force: true })
    for (let index = keep - 1; index >= 1; index -= 1) {
      try {
        renameSync(`${file}.${index}`, `${file}.${index + 1}`)
      } catch {
        // Not there yet.
      }
    }
    renameSync(file, `${file}.1`)
    open()
  }
  open()
  return {
    path: file,
    write: (line) => {
      try {
        const bytes = Buffer.from(`${line}\n`)
        if (size > 0 && size + bytes.length > maxBytes) rotate()
        writeSync(fd, bytes)
        size += bytes.length
      } catch {
        // A full disk or a file taken away: the daemon keeps running without its log.
      }
    },
    close: () => {
      try {
        closeSync(fd)
      } catch {
        // Already closed.
      }
    },
  }
}

/** An Effect logger writing JSON lines (`Logger.formatJson`) to `file`. */
export const fileLogger = (file: LogFile) => Logger.map(Logger.formatJson, (line) => file.write(line))
