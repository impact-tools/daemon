/**
 * The deny-all scenario: `impactd` as users run it, a hardened session with a shell command and a PTY, the terminal,
 * then idle time, inside `observe.py`'s namespace, where every connection attempt is recorded.
 * Run it with `bun run egress` (README, "Use"): the observer fails the run on any attempt besides the
 * mocks this scenario starts (the Impact /v1, the API and the relay, all on 127.0.0.1).
 *
 * Phases (written to `$EGRESS_RUN_DIR/phases.jsonl`, the observer labels its records with them):
 *   login    `impactd login --token` against the mock API (registration: the API only)
 *   start    `impactd run`: the inference key, the model catalogue (`GET /v1/models`), the engine, the relay
 *   session  a browser through the relay: `Info`; `TerminalOpen`, refused while the terminal is off (0.1.0), opened
 *            and closed once `Info` announces `terminal.v1`; a session whose agent runs a shell command (asked, allowed
 *            once) that opens a PTY; the Changes tab (`VcsStatus`, `VcsDiff`)
 *   replica  a browser's Zero client syncs that session's rows from the daemon's zero-cache over the channel (`zero.v1`;
 *            zero-cache and PGlite run inside the daemon, on Unix sockets only)
 *   idle     nothing connected for `EGRESS_IDLE_SECONDS` (330 by default: past a 5-minute poller, such as the model
 *            catalogue fetch the spike saw every 300 s with the defaults)
 *   stop     `impactd stop`
 *
 * `IMPACTD_BIN` runs a compiled binary instead of `bun src/main.ts`.
 */
import { Effect, Exit, Fiber, Stream } from "effect"
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { askHash, Capability } from "../../src/protocol/contract/Capabilities.ts"
import type { CodeEnvelope, SessionId } from "../../src/protocol/contract/CodeEvent.ts"
import { codeQueries } from "../../src/protocol/contract/zero/queries.ts"
import { type BrowserOptions, codeThroughRelay, zeroThroughRelay } from "../browser.ts"
import type { CodeClient } from "../code-client.ts"
import { startMockApi } from "../mock-api.ts"
import { startMockRelay } from "../mock-relay.ts"
import { startMockV1 } from "../mock-v1.ts"

const RUN = process.env.EGRESS_RUN_DIR
if (RUN === undefined) throw new Error("run me under observe.py (bun run egress)")
const IDLE_SECONDS = Number(process.env.EGRESS_IDLE_SECONDS ?? 330)
const MAIN = path.join(import.meta.dir, "..", "..", "src", "main.ts")
const BIN = process.env.IMPACTD_BIN === undefined ? undefined : path.resolve(process.env.IMPACTD_BIN)
/** Runs in a PTY of its own (util-linux `script`): the agent's shell has none, opencode spawns it on pipes. */
const SHELL_COMMAND = "script -qec 'tty; echo PTY_OK' /dev/null; echo SHELL_OK $((6*7))"

const phase = (name: string, extra: Record<string, unknown> = {}) => {
  appendFileSync(path.join(RUN, "phases.jsonl"), `${JSON.stringify({ t: Date.now() / 1000, name, ...extra })}\n`)
  console.log(`scenario: ${name}${Object.keys(extra).length > 0 ? ` ${JSON.stringify(extra)}` : ""}`)
}
const check = (what: string, ok: boolean, detail?: unknown) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`)
  console.log(`scenario: ok ${what}`)
}
const until = async (what: string, test: () => boolean | Promise<boolean>, ms = 30_000) => {
  const started = Date.now()
  while (!(await test())) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(100)
  }
}

const home = path.join(RUN, "home")
const data = path.join(home, ".impactd")
const project = path.join(home, "project")
mkdirSync(project, { recursive: true })
writeFileSync(path.join(project, "README.md"), "egress check\n")
const git = Bun.spawnSync(["git", "init", "-q", project], { stdout: "ignore", stderr: "pipe" })
check("git init", git.exitCode === 0, git.stderr.toString())

const impactd = (args: Array<string>, stdin?: string) =>
  Bun.spawn([...(BIN === undefined ? [process.execPath, MAIN] : [BIN]), ...args, "--data", data], {
    cwd: home,
    env: { HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin", SHELL: "/bin/sh", LANG: "C.UTF-8" },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  })
const output = async (proc: ReturnType<typeof impactd>) => {
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}
const status = async () => JSON.parse((await output(impactd(["status", "--json"]))).stdout) as Record<string, any>

// --- the mocks: the only places the daemon may reach

phase("mocks")
const KEY = `isk_egress_${crypto.randomUUID().replaceAll("-", "")}`
const v1 = startMockV1({ key: KEY, file: "README.md" })
const api = await startMockApi({ inferenceKey: KEY, inferenceBaseUrl: v1.url })
const relay = startMockRelay(api.jwks)
api.settings.relayUrl = relay.url
const port = (url: string) => Number(new URL(url).port)
writeFileSync(
  path.join(RUN, "allowed.json"),
  JSON.stringify({ "impact /v1": port(v1.url), "impact api": port(api.api), relay: port(relay.url) }),
)

let daemon: ReturnType<typeof impactd> | undefined
let failed = false
try {
  phase("login")
  const login = await output(impactd(["login", "--token", "--api", api.api], `${api.createJoinToken("user_egress")}\n`))
  check("impactd login", login.code === 0, login.stderr.slice(-400))
  const machine = JSON.parse(readFileSync(path.join(data, "machine.json"), "utf8"))

  phase("start")
  daemon = impactd(["run", "--model", "mock-coder"])
  await until("online", async () => (await status()).state === "online")
  const report = await status()
  check("the catalogue's models with tools", report.models === 2, report.models)

  phase("session")
  const browser = async (): Promise<BrowserOptions> => ({
    relayUrl: relay.url,
    machineId: machine.machineId,
    daemonPublicKey: machine.publicKey,
    ...(await api.browserTickets(machine.machineId, "user_egress", "Egress check")),
  })
  const session = await codeThroughRelay(
    await browser(),
    (client) => Effect.promise(() => agentTurn(client)),
    "90 seconds",
  )
  if (Exit.isFailure(session)) throw new Error(`the session through the relay failed: ${String(session.cause)}`)
  console.log(`scenario: ${JSON.stringify(session.value)}`)

  phase("replica")
  check("Info announces zero.v1", session.value.capabilities.includes(Capability.zero), session.value.capabilities)
  const replica = await zeroThroughRelay(await browser(), "user_egress")
  try {
    const view = replica.zero.materialize(codeQueries.sessions.byId({ id: session.value.sessionId }))
    let synced: { readonly title: string; readonly parts: ReadonlyArray<unknown> } | undefined
    view.addListener((row) => void (synced = row as typeof synced))
    await until("the session's rows in the browser's replica", () => (synced?.parts.length ?? 0) > 0, 60_000)
    check("the replica has the session", synced?.title === "egress", synced?.title)
    view.destroy()
  } finally {
    await replica.close()
  }

  phase("idle", { seconds: IDLE_SECONDS })
  const idleEnds = Date.now() + IDLE_SECONDS * 1000
  while (Date.now() < idleEnds) {
    await Bun.sleep(Math.min(30_000, idleEnds - Date.now()))
    check("still online", (await status()).state === "online")
  }

  phase("stop")
  const stopped = await output(impactd(["stop"]))
  check("impactd stop", stopped.stdout.includes("impactd stopped"), stopped.stdout + stopped.stderr)
  const exited = await Promise.race([daemon.exited, Bun.sleep(15_000).then(() => "still running")])
  check("the daemon exited 0", exited === 0, exited)
  const keyed = v1.requests.filter((request) => request.authOk)
  check("every /v1 request carried the key", keyed.length === v1.requests.length, v1.requests.length - keyed.length)
  phase("done", {
    v1: Object.fromEntries(
      [...new Set(v1.requests.map((request) => request.path))].map((p) => [
        p,
        v1.requests.filter((request) => request.path === p).length,
      ]),
    ),
  })
} catch (error) {
  failed = true
  console.error(`scenario: FAILED: ${error instanceof Error ? error.message : String(error)}`)
} finally {
  daemon?.kill()
  relay.stop()
  await api.stop()
  v1.stop()
}
process.exit(failed ? 1 : 0)

/** One browser connection: the terminal refused, then an agent turn whose shell command is allowed once. */
async function agentTurn(client: CodeClient) {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
  const info = await run(client.Info())
  const terminal = await Effect.runPromiseExit(client.TerminalOpen({ directory: project, cols: 80, rows: 24 }))
  if (info.capabilities.includes(Capability.terminal)) {
    // The daemon's own PTY (opencode's, on bun-pty) once a release turns the terminal on: it must open and close.
    check("TerminalOpen", Exit.isSuccess(terminal), Exit.isFailure(terminal) ? String(terminal.cause) : undefined)
    if (Exit.isSuccess(terminal)) {
      // a command's bytes through TerminalAttach, then the shell closed
      const { terminalId } = terminal.value
      await run(client.TerminalWrite({ terminalId, data: new TextEncoder().encode("echo egress-$((6*7))\nexit\n") }))
      const chunks = await Effect.runPromiseExit(
        Stream.runCollect(client.TerminalAttach({ terminalId })).pipe(Effect.timeout("20 seconds")),
      )
      const text = Exit.isSuccess(chunks)
        ? chunks.value.map((chunk) => new TextDecoder().decode(chunk.data)).join("")
        : ""
      check("TerminalAttach shows the shell's output", text.includes("egress-42"), text.slice(-200))
      await run(client.TerminalClose({ terminalId }))
    }
  } else {
    const refusal = Exit.isFailure(terminal) ? String(terminal.cause) : "opened"
    check("TerminalOpen refused (TerminalOff)", refusal.includes("TerminalOff"), refusal)
  }

  const created = await run(client.SessionsCreate({ directory: project, title: "egress" }))
  const got: Array<CodeEnvelope> = []
  const fiber = Effect.runFork(
    client
      .SessionEvents({ sessionId: created.id as SessionId, after: null })
      .pipe(Stream.runForEach((envelope) => Effect.sync(() => void got.push(envelope)))),
  )
  const of = <T extends CodeEnvelope["event"]["_tag"]>(tag: T) =>
    got
      .map((envelope) => envelope.event)
      .filter((event): event is Extract<CodeEnvelope["event"], { _tag: T }> => event._tag === tag)
  await run(
    client.SessionPrompt({ sessionId: created.id, clientMessageId: "egress-1", text: `[S-sh ${SHELL_COMMAND}]` }),
  )
  await until("the shell command's permission ask", () => of("PermissionAsked").length === 1)
  const ask = of("PermissionAsked")[0]!.ask
  check("the ask is for the shell", ask.action === "shell", ask.action)
  await run(
    client.PermissionReply({
      sessionId: created.id as SessionId,
      requestId: ask.requestId,
      decision: "once",
      shownHash: await run(askHash(ask)),
    }),
  )
  await until("the turn's end", () => of("TurnEnded").length >= 1, 60_000)
  await Effect.runPromise(Fiber.interrupt(fiber))
  const result = JSON.stringify(of("ToolSucceeded")[0]?.content ?? of("ToolFailed")[0] ?? null)
  check("the shell command ran", result.includes("SHELL_OK 42"), result)
  const tty = /\/dev\/pts\/\d+/.exec(result)?.[0] ?? null
  check("its PTY opened", tty !== null && result.includes("PTY_OK"), result)
  check("the turn succeeded", of("TurnEnded").at(-1)?.outcome === "succeeded", of("TurnEnded").at(-1))
  const vcs = await run(client.VcsStatus({ directory: project }))
  await run(client.VcsDiff({ directory: project }))
  return { capabilities: info.capabilities, sessionId: created.id, tty, changedFiles: vcs.files.length }
}
