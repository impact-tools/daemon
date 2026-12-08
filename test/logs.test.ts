/**
 * The daemon's log file (`src/logs.ts`): JSON lines from Effect's logger, 0600 in a 0700 directory, rotated by size
 * with a fixed number of old files kept. (`impactd run` writing there and not to stderr: `run.test.ts`.)
 */
import { afterAll, describe, expect, test } from "bun:test"
import { Effect, Logger } from "effect"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileLogger, logPath, openLogFile } from "../src/logs.ts"

const root = mkdtempSync(path.join(tmpdir(), "impactd-logs-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("the log file", () => {
  test("Effect's log lines land there as JSON, 0600 in a 0700 directory", async () => {
    const dataDir = path.join(root, "a")
    const file = openLogFile(dataDir)
    expect(file.path).toBe(logPath(dataDir))
    await Effect.runPromise(
      Effect.logInfo("impactd is up").pipe(
        Effect.annotateLogs({ machine: "mch_1" }),
        Effect.provide(Logger.layer([fileLogger(file)])),
      ),
    )
    file.close()
    const lines = readFileSync(file.path, "utf8").trim().split("\n")
    expect(lines).toHaveLength(1)
    const entry = JSON.parse(lines[0]!)
    expect(entry.message).toBe("impactd is up")
    expect(entry.level).toBe("INFO")
    expect(entry.annotations).toEqual({ machine: "mch_1" })
    if (process.platform !== "win32") {
      expect(statSync(file.path).mode & 0o777).toBe(0o600)
      expect(statSync(path.dirname(file.path)).mode & 0o777).toBe(0o700)
    }
  })

  test("rotates past the size limit and keeps the newest files only; a reopened file appends", () => {
    const dataDir = path.join(root, "b")
    const line = "x".repeat(99)
    const file = openLogFile(dataDir, { maxBytes: 1000, keep: 2 })
    for (let index = 0; index < 35; index += 1) file.write(`${index} ${line}`)
    file.close()
    const current = logPath(dataDir)
    expect(statSync(current).size).toBeLessThanOrEqual(1000)
    expect(existsSync(`${current}.1`)).toBe(true)
    expect(existsSync(`${current}.2`)).toBe(true)
    expect(existsSync(`${current}.3`)).toBe(false)
    const newest = readFileSync(current, "utf8").trim().split("\n")
    expect(newest.at(-1)!.startsWith("34 ")).toBe(true)
    const previous = readFileSync(`${current}.1`, "utf8").trim().split("\n")
    expect(Number(previous.at(-1)!.split(" ")[0]) + 1).toBe(Number(newest[0]!.split(" ")[0]))

    const again = openLogFile(dataDir, { maxBytes: 1000, keep: 2 })
    again.write("after a restart")
    again.close()
    expect(readFileSync(current, "utf8").trim().split("\n").at(-1)).toBe("after a restart")
  })
})
