/**
 * End-to-end smoke: impactd (from source, or the compiled binary in IMPACTD_BIN) runs one real agent turn against a
 * local mock of Impact's /v1, with a clean environment and the key on stdin. Proves: the engine boots on effect 4.1.7,
 * tools run (read + shell), the key reaches only the inference Authorization header, the agent's shell sees no
 * credential variables, and nothing else leaves the process.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import pkg from "../package.json" with { type: "json" }
import { type EgressRecord, userAgent } from "../src/egress.ts"
import { ENGINE } from "../src/engine.ts"
import { startMockApi } from "./mock-api.ts"
import { startMockV1 } from "./mock-v1.ts"

const KEY = `isk_smoke_${crypto.randomUUID().replaceAll("-", "")}`
const MAGIC = `MAGIC_LINE=impactd-${crypto.randomUUID().slice(0, 8)}`
const root = mkdtempSync(path.join(tmpdir(), "impactd-smoke-"))
const project = path.join(root, "project")
const mock = startMockV1({ key: KEY, file: "SMOKE.md" })

beforeAll(() => {
  Bun.spawnSync(["mkdir", "-p", project])
  writeFileSync(path.join(project, "SMOKE.md"), `Smoke fixture.\n${MAGIC}\n`)
})
afterAll(() => {
  mock.stop()
  rmSync(root, { recursive: true, force: true })
})

const command = process.env.IMPACTD_BIN
  ? [path.resolve(process.env.IMPACTD_BIN)]
  : [process.execPath, path.join(import.meta.dir, "..", "src", "main.ts")]

test(
  "one agent turn: read + shell against Impact-shaped /v1, key only on inference",
  async () => {
    const proc = Bun.spawn(
      [
        ...command,
        "smoke",
        "--inference",
        mock.url,
        "--model",
        "mock-coder",
        "--data",
        path.join(root, "data"),
        "--project",
        project,
        "--timeout",
        "60",
      ],
      {
        // A clean environment: what `impactd` gets from its service manager.
        env: { HOME: root, PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
        stdin: new Blob([`${KEY}\n`]),
        stdout: "pipe",
        stderr: "pipe",
        cwd: root,
      },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (code !== 0) console.error(stderr.slice(-4000))
    expect(code).toBe(0)
    expect(stderr).not.toContain(KEY)
    expect(stdout).not.toContain(KEY)

    const report = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
      transcript: string
      keyInTranscript: boolean
      egress: Array<EgressRecord>
      bootMs: number
      turnMs: number
    }
    // The agent read the file and ran the shell command.
    expect(report.transcript).toContain(MAGIC)
    expect(report.transcript).toContain("SHELL_OK 42")
    // The shell saw no credential-looking variable names.
    expect(report.transcript).toMatch(/ENV_NAMES: ?(\\n|")/)
    expect(report.transcript).not.toMatch(/ENV_NAMES: ?[A-Z]/)
    expect(report.transcript).toMatch(/SECRETS_IN_ENV: ?0/)
    expect(report.keyInTranscript).toBe(false)

    // Inference: streamed, with usage, always with the right key.
    const chats = mock.requests.filter((r) => r.path === "/v1/chat/completions")
    expect(chats.length).toBeGreaterThanOrEqual(3)
    expect(chats.every((r) => r.authOk && r.stream === true && r.includeUsage === true)).toBe(true)
    expect(chats.every((r) => !r.headerNames.includes("x-impactd-call"))).toBe(true)
    // Attributed to impactd (MVP §2.3): impactd/<version> opencode/<version> (<os>-<arch>).
    expect(chats.every((r) => r.userAgent === userAgent(pkg.version, ENGINE))).toBe(true)
    expect(chats[0]!.userAgent).toMatch(/^impactd\/\S+ opencode\/\S+ \([a-z0-9]+-[a-z0-9]+\)$/)

    // Nothing but the inference origin was let out; keyed requests went only there.
    const origin = new URL(mock.url).origin
    expect(report.egress.filter((r) => r.allowed).every((r) => r.origin === origin)).toBe(true)
    expect(report.egress.filter((r) => r.keyed).every((r) => r.origin === origin)).toBe(true)
    // Local model discovery (LM Studio, Ollama, vLLM) is off in the config, not just refused by the guard.
    expect(report.egress.filter((r) => /^http:\/\/127\.0\.0\.1:(1234|11434|8000)$/.test(r.origin))).toEqual([])
    console.log(
      JSON.stringify({
        bootMs: report.bootMs,
        turnMs: report.turnMs,
        modelCalls: chats.length,
        denied: report.egress.filter((r) => !r.allowed).map((r) => `${r.via} ${r.origin}${r.path}`),
        userAgent: chats[0]?.userAgent,
      }),
    )
  },
  { timeout: 120_000 },
)

test("a key in the environment is refused", async () => {
  const proc = Bun.spawn(
    [
      ...command,
      "smoke",
      "--inference",
      mock.url,
      "--model",
      "mock-coder",
      "--project",
      project,
      "--data",
      path.join(root, "data2"),
    ],
    {
      env: { HOME: root, PATH: "/usr/bin:/bin", IMPACT_API_KEY: "should-not-be-here" },
      stdin: new Blob([`${KEY}\n`]),
      stdout: "pipe",
      stderr: "pipe",
      cwd: root,
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const output = stdout + stderr
  expect(code).not.toBe(0)
  expect(output).toContain("KeyInEnvironment")
  expect(output).toContain("IMPACT_API_KEY")
  expect(output).not.toContain("should-not-be-here")
})

test(
  "the machine's key (run's path): fetched with the machine token, kept out of the shell, files and output",
  async () => {
    const api = await startMockApi({ inferenceKey: KEY, inferenceBaseUrl: mock.url })
    const home = path.join(root, "machine-home")
    const data = path.join(home, ".impactd")
    try {
      const env = { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/sh" }
      const login = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "..", "src", "main.ts"),
          "login",
          "--token",
          "--api",
          api.api,
          "--data",
          data,
        ],
        {
          env,
          stdin: new Blob([`${api.createJoinToken("user_smoke")}\n`]),
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      expect(await login.exited).toBe(0)
      const machineToken = JSON.parse(readFileSync(path.join(data, "machine.json"), "utf8")).machineToken as string
      const before = mock.requests.length
      const proc = Bun.spawn(
        [
          ...command,
          "smoke",
          "--machine",
          "--model",
          "mock-coder",
          "--data",
          data,
          "--project",
          project,
          "--timeout",
          "60",
        ],
        {
          env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          cwd: home,
        },
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      if (code !== 0) console.error(stderr.slice(-4000))
      expect(code).toBe(0)
      for (const secret of [KEY, machineToken]) {
        expect(stdout).not.toContain(secret)
        expect(stderr).not.toContain(secret)
      }
      const report = JSON.parse(stdout.trim().split("\n").at(-1)!) as { transcript: string; keyInTranscript: boolean }
      expect(report.transcript).toContain("SHELL_OK 42")
      expect(report.transcript).toMatch(/SECRETS_IN_ENV: ?0/)
      expect(report.keyInTranscript).toBe(false)
      const chats = mock.requests.slice(before).filter((r) => r.path === "/v1/chat/completions")
      expect(chats.length).toBeGreaterThanOrEqual(3)
      expect(chats.every((r) => r.authOk && r.userAgent === userAgent(pkg.version, ENGINE))).toBe(true)
      expect(api.calls.some((call) => call.rpc === "MachinesInferenceKey" && call.caller === "Machine")).toBe(true)
      // The inference key is in no file of the state directory (the engine's database, its config, machine.json).
      expect(filesContaining(data, KEY)).toEqual([])
    } finally {
      await api.stop()
    }
  },
  { timeout: 120_000 },
)

/** Files under `dir` whose bytes contain `needle`. */
const filesContaining = (dir: string, needle: string): Array<string> =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(needle))
