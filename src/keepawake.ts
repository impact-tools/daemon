/**
 * Keep-awake: a machine that sleeps in the middle of a turn stops the agent and drops every browser connection, so
 * the daemon asks the OS not to idle-sleep while it works.
 *
 * - `busy` (the default): while any session's turn runs (busy, retrying, or waiting for the user's answer to an ask:
 *   the answer must still reach the machine), released as soon as every session is idle;
 * - `always`: for as long as the daemon runs;
 * - `off`: never.
 *
 * How, per OS (the display may still sleep and the lid still closes a laptop: only idle system sleep is held off):
 * - macOS: `caffeinate -i -w <daemon pid>` (exits by itself when the daemon is gone);
 * - Linux: `systemd-inhibit --what=idle:sleep --mode=block` around a shell that exits when the daemon is gone, so a
 *   killed daemon leaves no inhibitor behind (`systemd-inhibit --list` shows it as `impactd`); without logind (or when
 *   polkit refuses it, as on some servers) it logs a warning once and carries on;
 * - Windows: `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` through `bun:ffi`, reset when released (and
 *   by Windows when the process ends).
 */
import { Effect, Schema } from "effect"

export const KEEP_AWAKE_MODES = ["off", "busy", "always"] as const
export const KeepAwakeMode = Schema.Literals(KEEP_AWAKE_MODES)
export type KeepAwakeMode = typeof KeepAwakeMode.Type

/** What the OS is asked through: a held process, or a call on Windows. */
export interface Inhibitor {
  /** Starts holding the machine awake. */
  readonly acquire: () => void
  /** Stops holding it. */
  readonly release: () => void
}

/** Why the inhibitor holds the machine, as `systemd-inhibit --list` shows it. */
export const WHY = "Impact Code: an agent is working on this machine"

/** The command that holds the machine awake while it runs, for `platform` (`undefined` on Windows: no process). */
export const inhibitCommand = (platform: NodeJS.Platform, pid: number): ReadonlyArray<string> | undefined => {
  if (platform === "darwin") return ["caffeinate", "-i", "-w", String(pid)]
  if (platform === "win32") return undefined
  return [
    "systemd-inhibit",
    "--what=idle:sleep",
    "--who=impactd",
    `--why=${WHY}`,
    "--mode=block",
    "sh",
    "-c",
    'while kill -0 "$1" 2>/dev/null; do sleep 10; done',
    "impactd-keepawake",
    String(pid),
  ]
}

/** Holds the machine with a child process (`caffeinate`, `systemd-inhibit`) while acquired. */
const processInhibitor = (command: ReadonlyArray<string>, warn: (message: string) => void): Inhibitor => {
  let child: ReturnType<typeof Bun.spawn> | undefined
  let warned = false
  return {
    acquire: () => {
      if (child !== undefined) return
      try {
        const spawned = Bun.spawn([...command], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
        child = spawned
        void spawned.exited.then((code) => {
          // Released ones were already let go; one that ended while still held was refused by the OS.
          if (child !== spawned) return
          child = undefined
          if (!warned) {
            warned = true
            warn(`keep-awake: ${command[0]} exited with ${code}; the machine may sleep during a turn`)
          }
        })
      } catch {
        if (!warned) {
          warned = true
          warn(`keep-awake: ${command[0]} is not available; the machine may sleep during a turn`)
        }
      }
    },
    release: () => {
      const held = child
      child = undefined
      held?.kill()
    },
  }
}

const ES_CONTINUOUS = 0x80000000
const ES_SYSTEM_REQUIRED = 0x00000001

/** `SetThreadExecutionState` through `bun:ffi` (Windows). */
const windowsInhibitor = (warn: (message: string) => void): Inhibitor => {
  let call: ((flags: number) => number) | undefined
  try {
    // Required lazily: `bun:ffi` and kernel32 exist only where this runs.
    const ffi = require("bun:ffi") as typeof import("bun:ffi")
    const kernel32 = ffi.dlopen("kernel32.dll", {
      SetThreadExecutionState: { args: [ffi.FFIType.u32], returns: ffi.FFIType.u32 },
    })
    call = (flags) => kernel32.symbols.SetThreadExecutionState(flags) as number
  } catch {
    warn("keep-awake: SetThreadExecutionState is not available; the machine may sleep during a turn")
  }
  return {
    acquire: () => void call?.(ES_CONTINUOUS | ES_SYSTEM_REQUIRED),
    release: () => void call?.(ES_CONTINUOUS),
  }
}

/** The inhibitor for this OS. */
export const platformInhibitor = (
  warn: (message: string) => void,
  platform: NodeJS.Platform = process.platform,
  pid: number = process.pid,
): Inhibitor => {
  const command = inhibitCommand(platform, pid)
  return command === undefined ? windowsInhibitor(warn) : processInhibitor(command, warn)
}

export interface KeepAwake {
  /** Whether the machine is being held awake now. */
  readonly held: () => boolean
  /** The daemon's work changed (`busy` mode follows it; the other modes ignore it). */
  readonly setBusy: (busy: boolean) => void
}

/**
 * Keep-awake in `mode` over `inhibitor`, released when the scope closes. `always` acquires at once.
 */
export const makeKeepAwake = (mode: KeepAwakeMode, inhibitor: Inhibitor) =>
  Effect.acquireRelease(
    Effect.sync((): KeepAwake => {
      let held = false
      const hold = (on: boolean) => {
        if (on === held) return
        held = on
        if (on) inhibitor.acquire()
        else inhibitor.release()
      }
      if (mode === "always") hold(true)
      return {
        held: () => held,
        setBusy: (busy) => {
          if (mode === "busy") hold(busy)
        },
      }
    }),
    (keepAwake) => Effect.sync(() => keepAwake.held() && inhibitor.release()),
  )
