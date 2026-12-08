/**
 * `CodeRpcs` end to end: a client on the real end-to-end channel (`code-client.ts`, a socket pair instead of the
 * relay) against the daemon's server over the embedded engine and a mock /v1 that streams like Impact's.
 *
 * - a prompt streams its events; a shell command asks first (Ask mode), `once` runs it, `reject` refuses it, a reply
 *   naming another hash is refused (`AskChanged`); a retried prompt is the same message; forms are answered;
 * - a break at any event, then `SessionEvents(after)`, gives the same transcript as a client that never broke (also
 *   mid-stream);
 * - the model is never offered web fetch, web search or skills, and the daemon's state directory is out of its reach;
 * - `FsRead` outside the machine's roots (or inside the state directory) is `PathRefused`;
 * - after a restart in the middle of a turn (graceful or a crash), the turn ends `interrupted`/`shutdown` and the engine
 *   makes no /v1 call until the user writes again.
 *
 * With `IMPACTD_RECORD_FIXTURES=1` the streams of this run are written to `test/fixtures/envelopes-<version>.ndjson`
 * for the web's thread tests (a copy goes to the monorepo's `packages/public-schemas/test/fixtures/code/`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Exit, Schema } from "effect"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import pkg from "../package.json" with { type: "json" }
import { generateKeyPair } from "../src/channel/index.ts"
import { UNAVAILABLE_TOOLS } from "../src/engine.ts"
import { askHash } from "../src/protocol/contract/Capabilities.ts"
import { capabilities } from "../src/server/CodeServer.ts"
import { CodeEnvelope, isKnownCodeEvent, type SessionId } from "../src/protocol/contract/CodeEvent.ts"
import { type Connected, connect } from "./code-client.ts"
import { type Booted, boot, durable, events, until, watch } from "./code-harness.ts"
import { startMockV1 } from "./mock-v1.ts"

const KEY = `isk_code_${crypto.randomUUID().replaceAll("-", "")}`
const SECRET = `MACHINE_SECRET_${crypto.randomUUID().slice(0, 8)}`
const root = mkdtempSync(path.join(tmpdir(), "impactd-code-"))
const v1 = startMockV1({ key: KEY, file: "SMOKE.md" })
const FIXTURE = path.join(import.meta.dir, "fixtures", `envelopes-${pkg.version}.ndjson`)
const recorded: Array<CodeEnvelope> = []

afterAll(() => {
  v1.stop()
  rmSync(root, { recursive: true, force: true })
})

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const runExit = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromiseExit(effect)
const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? ((exit.cause.reasons[0] as { error?: { _tag?: string } } | undefined)?.error?._tag ?? "defect")
    : "success"
const sid = (id: string) => id as SessionId
const lastSeq = (got: ReadonlyArray<CodeEnvelope>) => {
  const last = durable(got).at(-1)
  return last === undefined ? null : last.seq
}
const turnEnded = (got: ReadonlyArray<CodeEnvelope>, count = 1) => events(got, "TurnEnded").length >= count

describe("CodeRpcs over the channel", () => {
  const home = path.join(root, "home")
  const dataDir = path.join(home, ".impactd")
  const project = path.join(home, "project")
  const other = path.join(home, "other")
  let booted: Booted
  let ref: Connected
  const keyPair = generateKeyPair()

  beforeAll(async () => {
    for (const dir of [dataDir, project, other]) mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dataDir, "machine.json"), `{"machineToken":"${SECRET}"}\n`, { mode: 0o600 })
    writeFileSync(path.join(project, "README.md"), "# project\n")
    symlinkSync("/etc", path.join(project, "etc-link"))
    booted = await boot({ dataDir, roots: [home], inferenceBaseUrl: v1.url, key: KEY })
    ref = await connect(booted.server, keyPair)
  }, 60_000)
  afterAll(async () => {
    await ref?.close()
    await booted?.close()
  })

  test("Info announces the capabilities, the engine and the default mode", async () => {
    const info = await run(ref.client.Info())
    expect(info.capabilities).toEqual(capabilities(true))
    expect(info.engine).toEqual({ name: "opencode", version: "2.4.3" })
    expect(info.permissionMode).toBe("ask")
    expect(info.daemonVersion).toBe(pkg.version)
  })

  let shellSession: string
  test("prompt → events → the shell asks → once runs it; a retried prompt is the same message", async () => {
    const session = await run(ref.client.SessionsCreate({ directory: project, title: "shell" }))
    shellSession = session.id
    expect(session.permissionMode).toBe("ask")
    expect(session.head).toBe(0)
    const stream = watch(ref.client, session.id, null)
    const first = await run(
      ref.client.SessionPrompt({ sessionId: session.id, clientMessageId: "c-shell-1", text: "[S-shell] do it" }),
    )
    const again = await run(
      ref.client.SessionPrompt({ sessionId: session.id, clientMessageId: "c-shell-1", text: "[S-shell] do it" }),
    )
    expect(again.messageId).toBe(first.messageId)

    await until("permission asked", () => events(stream.got, "PermissionAsked").length === 1)
    const ask = events(stream.got, "PermissionAsked")[0]!.ask
    expect(ask.action).toBe("shell")
    expect(existsSync(path.join(project, "out.txt"))).toBe(false)
    const pending = await run(ref.client.AsksPending())
    expect(pending.permissions.map((open) => open.requestId)).toEqual([ask.requestId])
    const summary = (await run(ref.client.SessionsList({}))).items.find((item) => item.id === session.id)
    expect(summary?.status).toEqual({ _tag: "WaitingForYou", asks: 1 })

    const stale = await runExit(
      ref.client.PermissionReply({
        sessionId: sid(session.id),
        requestId: ask.requestId,
        decision: "once",
        shownHash: "0".repeat(64),
      }),
    )
    expect(failureTag(stale)).toBe("AskChanged")
    await run(
      ref.client.PermissionReply({
        sessionId: sid(session.id),
        requestId: ask.requestId,
        decision: "once",
        shownHash: await run(askHash(ask)),
      }),
    )
    await until("turn ended", () => turnEnded(stream.got))
    expect(events(stream.got, "PermissionResolved")).toEqual([
      { _tag: "PermissionResolved", requestId: ask.requestId, decision: "once" },
    ])
    const tool = events(stream.got, "ToolSucceeded")[0]
    expect(JSON.stringify(tool?.content)).toContain("hi-from-tool")
    expect(readFileSync(path.join(project, "out.txt"), "utf8")).toBe("hi-from-tool\n")
    expect(events(stream.got, "TurnEnded").at(-1)?.outcome).toBe("succeeded")
    expect(events(stream.got, "UserQueued").length).toBe(1)
    const gone = await runExit(
      ref.client.PermissionReply({
        sessionId: sid(session.id),
        requestId: ask.requestId,
        decision: "once",
        shownHash: "x",
      }),
    )
    expect(failureTag(gone)).toBe("AskGone")
    for (const envelope of stream.got) expect(isKnownCodeEvent(envelope.event)).toBe(true)
    recorded.push(...stream.got)
    await stream.stop()
  }, 60_000)

  test("reject refuses the shell command", async () => {
    const session = await run(ref.client.SessionsCreate({ directory: other, title: "reject" }))
    const stream = watch(ref.client, session.id, null)
    await run(ref.client.SessionPrompt({ sessionId: session.id, clientMessageId: "c-reject", text: "[S-shell] do it" }))
    await until("permission asked", () => events(stream.got, "PermissionAsked").length === 1)
    const ask = events(stream.got, "PermissionAsked")[0]!.ask
    await run(
      ref.client.PermissionReply({
        sessionId: sid(session.id),
        requestId: ask.requestId,
        decision: "reject",
        shownHash: await run(askHash(ask)),
      }),
    )
    await until("turn ended", () => turnEnded(stream.got))
    expect(events(stream.got, "PermissionResolved")[0]?.decision).toBe("reject")
    expect(events(stream.got, "ToolSucceeded")).toEqual([])
    expect(existsSync(path.join(other, "out.txt"))).toBe(false)
    recorded.push(...stream.got)
    await stream.stop()
  }, 60_000)

  test("a form is asked and answered", async () => {
    const session = await run(ref.client.SessionsCreate({ directory: project, title: "form" }))
    const stream = watch(ref.client, session.id, null)
    await run(
      ref.client.SessionPrompt({ sessionId: session.id, clientMessageId: "c-form", text: "[S-question] which" }),
    )
    await until("form asked", () => events(stream.got, "FormAsked").length === 1)
    const form = events(stream.got, "FormAsked")[0]!.ask
    expect((await run(ref.client.AsksPending())).forms.map((open) => open.formId)).toEqual([form.formId])
    const field = form.fields[0]!
    await run(ref.client.FormReply({ sessionId: sid(session.id), formId: form.formId, answer: { [field.key]: "Red" } }))
    await until("turn ended", () => turnEnded(stream.got))
    expect(events(stream.got, "FormResolved")[0]?.outcome).toBe("answered")
    expect(events(stream.got, "TurnEnded").at(-1)?.outcome).toBe("succeeded")
    recorded.push(...stream.got)
    await stream.stop()
  }, 60_000)

  test("a break at any event, then SessionEvents(after), gives the same transcript", async () => {
    const full = watch(ref.client, shellSession, null)
    await until("synced", () => events(full.got, "Synced").length === 1)
    const reference = durable(full.got)
    await full.stop()
    expect(reference.length).toBeGreaterThan(10)
    const total = full.got.length
    for (let k = 1; k < total; k += 1) {
      const first = await connect(booted.server, keyPair)
      const before = watch(first.client, shellSession, null)
      await until(`${k} events`, () => before.got.length >= k)
      await first.close()
      const kept = durable(before.got.slice(0, k))
      const second = await connect(booted.server, keyPair)
      const after = watch(second.client, shellSession, lastSeq(kept))
      await until("synced again", () => events(after.got, "Synced").length === 1)
      await second.close()
      const joined = [...kept, ...durable(after.got)]
      expect(joined).toEqual(reference)
    }
  }, 120_000)

  test("a break mid-stream: rejoin from the last durable seq, same transcript as a client that stayed", async () => {
    const session = await run(ref.client.SessionsCreate({ directory: project, title: "long" }))
    const stayed = watch(ref.client, session.id, null)
    let client = await connect(booted.server, keyPair)
    let stream = watch(client.client, session.id, null)
    const kept: Array<(typeof stream.got)[number]> = []
    await run(ref.client.SessionPrompt({ sessionId: session.id, clientMessageId: "c-long", text: "[S-long] stream" }))
    const openTexts: Array<string> = []
    // Deltas come in batches (about one per 100 ms): break twice while the ~4 s answer streams.
    for (const deltas of [5, 5]) {
      await until(`${deltas} deltas`, () => events(stream.got, "TextDelta").length >= deltas)
      await client.close()
      kept.push(...durable(stream.got).filter((envelope) => kept.every((k) => k.seq !== envelope.seq)))
      await Bun.sleep(300)
      client = await connect(booted.server, keyPair)
      stream = watch(client.client, session.id, lastSeq(kept))
      await until("synced", () => events(stream.got, "Synced").length === 1)
      const open = events(stream.got, "Synced")[0]!.open.find((part) => part._tag === "Text")
      openTexts.push(open?._tag === "Text" ? open.text : "")
    }
    await until("turn ended", () => turnEnded(stream.got) && turnEnded(stayed.got))
    kept.push(...durable(stream.got))
    expect(kept).toEqual(durable(stayed.got))
    const finalText = events(stayed.got, "TextEnded").at(-1)!.text
    expect(finalText.startsWith("w0 w1 ")).toBe(true)
    // What a rejoining client was handed as open text is the answer so far.
    for (const text of openTexts) expect(text.length > 0 && finalText.startsWith(text)).toBe(true)
    recorded.push(...stayed.got)
    await stream.stop()
    await client.close()
    await stayed.stop()
  }, 60_000)

  test("web fetch, web search and skills are never offered to the model", async () => {
    const session = await run(ref.client.SessionsCreate({ directory: project }))
    const stream = watch(ref.client, session.id, null)
    await run(ref.client.SessionPrompt({ sessionId: session.id, clientMessageId: "c-tools", text: "[S-tools] list" }))
    await until("turn ended", () => turnEnded(stream.got))
    const offered = v1.requests.filter((request) => (request.tools ?? []).length > 0)
    expect(offered.length).toBeGreaterThan(0)
    for (const request of offered) {
      expect(request.tools).toContain("shell")
      for (const tool of [...UNAVAILABLE_TOOLS, "web_fetch", "web_search"]) expect(request.tools).not.toContain(tool)
    }
    await stream.stop()
  }, 60_000)

  test("the daemon's state directory is out of the agent's reach, by relative and absolute path", async () => {
    // A session is never opened around it (an agent's grep names its folder relative to the session's).
    for (const directory of [home, root, dataDir]) {
      expect(failureTag(await runExit(ref.client.SessionsCreate({ directory })))).toBe("PathRefused")
    }
    const inProject = await run(ref.client.SessionsCreate({ directory: project }))
    for (const [session, file] of [
      [inProject.id, path.join(dataDir, "machine.json")],
      [inProject.id, "../.impactd/machine.json"],
    ] as const) {
      const stream = watch(ref.client, session, null)
      await run(
        ref.client.SessionPrompt({
          sessionId: session,
          clientMessageId: `c-secret-${file.length}`,
          text: `[S-read ${file}]`,
        }),
      )
      await until("turn ended", () => turnEnded(stream.got))
      expect(events(stream.got, "PermissionAsked")).toEqual([])
      expect(events(stream.got, "ToolFailed").length).toBe(1)
      expect(JSON.stringify(stream.got)).not.toContain(SECRET)
      await stream.stop()
    }
    expect(JSON.stringify(v1.requests)).not.toContain(SECRET)
  }, 60_000)

  test("FsRead and FsList stay inside the roots and out of the state directory", async () => {
    const read = await run(ref.client.FsRead({ directory: project, path: "README.md" }))
    expect(read).toMatchObject({ text: "# project\n", binary: false, size: 10, truncated: false })
    for (const [directory, file] of [
      ["/etc", "hostname"],
      [project, "../../../../etc/hostname"],
      [project, "etc-link/hostname"],
      [home, ".impactd/machine.json"],
      [dataDir, "machine.json"],
    ] as const) {
      const exit = await runExit(ref.client.FsRead({ directory, path: file }))
      expect(failureTag(exit)).toBe("PathRefused")
    }
    const listed = await run(ref.client.FsList({ directory: home, path: "." }))
    expect(listed.map((entry) => entry.name).sort()).toEqual(["other", "project"])
    expect(failureTag(await runExit(ref.client.SessionsCreate({ directory: "/etc" })))).toBe("PathRefused")
    expect(failureTag(await runExit(ref.client.VcsStatus({ directory: "/etc" })))).toBe("PathRefused")
    expect(failureTag(await runExit(ref.client.TerminalOpen({ directory: "/etc", cols: 80, rows: 24 })))).toBe(
      "PathRefused",
    )
    const status = await run(ref.client.VcsStatus({ directory: project }))
    expect(Array.isArray(status.files)).toBe(true)
  })

  test("a session's mode: auto-edit is kept, the state directory stays denied", async () => {
    const session = await run(ref.client.SessionsCreate({ directory: other }))
    await run(ref.client.SessionSetMode({ sessionId: sid(session.id), mode: "auto-edit" }))
    const listed = (await run(ref.client.SessionsList({ directory: other }))).items.find(
      (item) => item.id === session.id,
    )
    expect(listed?.permissionMode).toBe("auto-edit")
    const stream = watch(ref.client, session.id, null)
    await run(
      ref.client.SessionPrompt({
        sessionId: session.id,
        clientMessageId: "c-auto",
        text: `[S-read ${path.join(dataDir, "machine.json")}]`,
      }),
    )
    await until("turn ended", () => turnEnded(stream.got))
    expect(events(stream.got, "ToolFailed").length).toBe(1)
    expect(JSON.stringify(stream.got)).not.toContain(SECRET)
    await stream.stop()
    expect(failureTag(await runExit(ref.client.SessionSetMode({ sessionId: sid("ses_missing"), mode: "ask" })))).toBe(
      "SessionNotFound",
    )
  }, 60_000)
})

describe("a restart in the middle of a turn", () => {
  const roots = (name: string) => {
    const home = path.join(root, name)
    const project = path.join(home, "project")
    mkdirSync(project, { recursive: true })
    return { home, project, dataDir: path.join(home, ".impactd") }
  }

  /** Boots again on `dataDir`: no /v1 call by itself; the turn ended interrupted/shutdown; the next prompt works. */
  const afterRestart = async (place: ReturnType<typeof roots>, sessionId: string) => {
    const calls = v1.requests.length
    const again = await boot({ dataDir: place.dataDir, roots: [place.home], inferenceBaseUrl: v1.url, key: KEY })
    try {
      const client = await connect(again.server, generateKeyPair())
      await Bun.sleep(2500)
      expect(v1.requests.length).toBe(calls)
      const stream = watch(client.client, sessionId, null)
      await until("synced", () => events(stream.got, "Synced").length === 1)
      const ends = events(stream.got, "TurnEnded")
      expect(ends.at(-1)).toEqual({ _tag: "TurnEnded", outcome: "interrupted", reason: "shutdown" })
      expect(events(stream.got, "TurnStarted").length).toBe(1)
      expect(events(stream.got, "Synced")[0]!.status).toEqual({ _tag: "Idle" })
      expect(v1.requests.length).toBe(calls)
      await run(
        client.client.SessionPrompt({ sessionId: sid(sessionId), clientMessageId: "c-after", text: "[S-tools] again" }),
      )
      await until("the next turn", () => events(stream.got, "TurnEnded").length === 2)
      expect(events(stream.got, "TurnEnded").at(-1)?.outcome).toBe("succeeded")
      expect(events(stream.got, "Notice")).toEqual([])
      recorded.push(...stream.got)
      await stream.stop()
      await client.close()
    } finally {
      await again.close()
    }
  }

  test("graceful stop: the turn ends interrupted/shutdown, no /v1 call without the user", async () => {
    const place = roots("graceful")
    const first = await boot({ dataDir: place.dataDir, roots: [place.home], inferenceBaseUrl: v1.url, key: KEY })
    const client = await connect(first.server, generateKeyPair())
    const session = await run(client.client.SessionsCreate({ directory: place.project }))
    const stream = watch(client.client, session.id, null)
    await run(client.client.SessionPrompt({ sessionId: session.id, clientMessageId: "c-g", text: "[S-long] stream" }))
    await until("streaming", () => events(stream.got, "TextDelta").length >= 5)
    await stream.stop()
    await client.close()
    await first.close()
    await afterRestart(place, session.id)
  }, 90_000)

  test("crash (SIGKILL): the same, the daemon ends the turn on its next start", async () => {
    const place = roots("crash")
    const host = Bun.spawn(
      [process.execPath, path.join(import.meta.dir, "engine-host.ts"), place.dataDir, place.project, v1.url],
      { stdin: new Blob([`${KEY}\n`]), stdout: "pipe", stderr: "pipe" },
    )
    const reader = host.stdout.getReader()
    let output = ""
    while (!output.includes("\n")) {
      const chunk = await reader.read()
      if (chunk.done) break
      output += new TextDecoder().decode(chunk.value)
    }
    const { sessionId } = JSON.parse(output) as { sessionId: string }
    host.kill("SIGKILL")
    await host.exited
    await afterRestart(place, sessionId)
  }, 90_000)
})

describe("fixtures for the web's thread tests", () => {
  test("every recorded envelope decodes as a known event; written with IMPACTD_RECORD_FIXTURES=1", () => {
    const encode = Schema.encodeSync(CodeEnvelope)
    const decode = Schema.decodeUnknownSync(CodeEnvelope)
    expect(recorded.length).toBeGreaterThan(100)
    const lines = recorded.map((envelope) => JSON.stringify(encode(envelope)))
    for (const line of lines) expect(isKnownCodeEvent(decode(JSON.parse(line)).event)).toBe(true)
    if (process.env.IMPACTD_RECORD_FIXTURES === "1") writeFileSync(FIXTURE, `${lines.join("\n")}\n`)
    expect(existsSync(FIXTURE)).toBe(true)
    const committed = readFileSync(FIXTURE, "utf8").trim().split("\n")
    for (const line of committed) expect(isKnownCodeEvent(decode(JSON.parse(line)).event)).toBe(true)
  })
})
