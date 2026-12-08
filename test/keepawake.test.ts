/**
 * Keep-awake (`src/keepawake.ts`): the modes over a fake inhibitor, the command per OS, and on Linux with logind the
 * real `systemd-inhibit` lock: listed while held, gone when released and when the daemon it watches dies.
 * (`impactd run` holding it only during a turn: `run.test.ts`.)
 */
import { describe, expect, test } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { type Inhibitor, inhibitCommand, makeKeepAwake, platformInhibitor } from "../src/keepawake.ts"

const fake = () => {
  const calls: Array<"acquire" | "release"> = []
  const inhibitor: Inhibitor = { acquire: () => calls.push("acquire"), release: () => calls.push("release") }
  return { calls, inhibitor }
}

const scoped = async <A>(make: Effect.Effect<A, never, Scope.Scope>) => {
  const scope = Effect.runSync(Scope.make())
  const value = Effect.runSync(make.pipe(Scope.provide(scope)))
  return { value, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) }
}

describe("keep-awake modes", () => {
  test("busy holds only while busy, once per change, and lets go on close", async () => {
    const { calls, inhibitor } = fake()
    const { value, close } = await scoped(makeKeepAwake("busy", inhibitor))
    expect(value.held()).toBe(false)
    value.setBusy(false)
    value.setBusy(true)
    value.setBusy(true)
    expect(value.held()).toBe(true)
    value.setBusy(false)
    value.setBusy(true)
    await close()
    expect(calls).toEqual(["acquire", "release", "acquire", "release"])
  })

  test("always holds from the start; off never does", async () => {
    const always = fake()
    const a = await scoped(makeKeepAwake("always", always.inhibitor))
    a.value.setBusy(false)
    expect(a.value.held()).toBe(true)
    await a.close()
    expect(always.calls).toEqual(["acquire", "release"])

    const off = fake()
    const o = await scoped(makeKeepAwake("off", off.inhibitor))
    o.value.setBusy(true)
    await o.close()
    expect(off.calls).toEqual([])
  })
})

describe("the inhibitor per OS", () => {
  test("caffeinate on macOS, systemd-inhibit on Linux (watching the daemon), a call on Windows", () => {
    expect(inhibitCommand("darwin", 42)).toEqual(["caffeinate", "-i", "-w", "42"])
    const linux = inhibitCommand("linux", 42)!
    expect(linux.slice(0, 2)).toEqual(["systemd-inhibit", "--what=idle:sleep"])
    expect(linux).toContain("--who=impactd")
    expect(linux.at(-1)).toBe("42")
    expect(inhibitCommand("win32", 42)).toBeUndefined()
  })

  const listed = () => {
    const result = Bun.spawnSync(["systemd-inhibit", "--list", "--no-pager"], { stdout: "pipe", stderr: "pipe" })
    return result.exitCode === 0 ? result.stdout.toString() : undefined
  }
  /** The inhibitors `systemd-inhibit --list` names impactd's. */
  const ours = () => (listed() ?? "").split("\n").filter((line) => /^impactd\s/.test(line)).length
  const until = async (check: () => boolean, ms: number) => {
    const started = Date.now()
    while (!check()) {
      if (Date.now() - started > ms) return false
      await Bun.sleep(100)
    }
    return true
  }
  const available = process.platform === "linux" && Bun.which("systemd-inhibit") !== null && listed() !== undefined

  test.skipIf(!available)(
    "Linux: listed while held, gone when released, and gone when the watched process dies",
    async () => {
      const before = ours()
      const warnings: Array<string> = []
      const inhibitor = platformInhibitor((message) => warnings.push(message), "linux", process.pid)
      inhibitor.acquire()
      expect(await until(() => ours() === before + 1, 5000)).toBe(true)
      inhibitor.release()
      expect(await until(() => ours() === before, 5000)).toBe(true)

      // A daemon killed while it held the lock leaves no inhibitor behind.
      const daemon = Bun.spawn(["sleep", "60"])
      const orphan = platformInhibitor((message) => warnings.push(message), "linux", daemon.pid)
      orphan.acquire()
      expect(await until(() => ours() === before + 1, 5000)).toBe(true)
      daemon.kill("SIGKILL")
      expect(await until(() => ours() === before, 15_000)).toBe(true)
      expect(warnings.every((warning) => warning.includes("exited"))).toBe(true)
    },
    30_000,
  )
})
