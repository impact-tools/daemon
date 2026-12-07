/**
 * The mapper against opencode 2.4.3 traces recorded in the phase-0 spike (`test/fixtures/opencode-2.4.3`, its session,
 * permission and form events): every envelope it makes is an event of the contract in `src/protocol/contract`, survives
 * the channel's codec (SchemaBinary in its default, non-fingerprinted mode, as `RpcSerialization.layerSchemaBinary()`
 * writes it) and decodes as a known event, never as `UnknownEvent`.
 */
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { SchemaBinary } from "effect/encoding"
import { readFileSync } from "node:fs"
import path from "node:path"
import { CODE_EVENT_TAGS, CodeEnvelope, isKnownCodeEvent } from "../src/protocol/contract/CodeEvent.ts"
import { DROPPED, Mapper, type OcEvent, toJsonValue, translate } from "../src/protocol/fromOpencode.ts"

const fixtures = path.join(import.meta.dir, "fixtures", "opencode-2.4.3")
const trace = (name: string): Array<OcEvent> =>
  readFileSync(path.join(fixtures, name), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as OcEvent)

const TRACES = {
  "run 1, live (text, parallel tools, ask once and reject, question, stop, resume, steer)": trace("run1-live.ndjson"),
  "run 1, durable log": trace("run1-durable.ndjson"),
  "run 2, live (steer mid-stream, queue, stop and steer, question dismissed, ask always, 40 turns)": trace("run2-live.ndjson"),
}

const binary = SchemaBinary.toCodec(CodeEnvelope)
const encodeBinary = Schema.encodeUnknownSync(binary)
const decodeBinary = Schema.decodeUnknownSync(binary)
const decode = Schema.decodeUnknownSync(CodeEnvelope)

/** Feeds a whole trace to one session's Mapper; a `Synced` is taken halfway and at the end, as a (re)joining client gets. */
const run = (events: ReadonlyArray<OcEvent>) => {
  const sessionId = events.find((e) => e.type === "session.created")!.data.sessionID as string
  const mapper = new Mapper(sessionId)
  const envelopes: Array<unknown> = []
  events.forEach((event, index) => {
    const envelope = mapper.push(event, 1_796_000_000_000 + index)
    if (envelope) envelopes.push(envelope)
    if (index === Math.floor(events.length / 2)) envelopes.push(mapper.synced())
  })
  envelopes.push(mapper.synced())
  return envelopes
}

describe.each(Object.entries(TRACES))("%s", (_name, events) => {
  const envelopes = run(events)

  test("maps to events of the contract", () => {
    expect(envelopes.length).toBeGreaterThan(50)
    for (const envelope of envelopes) {
      const decoded = decode(envelope)
      expect(isKnownCodeEvent(decoded.event)).toBe(true)
    }
  })

  test("goes through the channel's binary codec and comes back as a known event, unchanged", () => {
    for (const envelope of envelopes) {
      const decoded = decodeBinary(encodeBinary(envelope))
      expect(isKnownCodeEvent(decoded.event)).toBe(true)
      expect(decoded).toEqual(JSON.parse(JSON.stringify(envelope)))
    }
  })

  test("every session event opencode sent is either mapped or dropped on purpose", () => {
    const unmapped = events.filter((e) => e.type.startsWith("session.") && !DROPPED.has(e.type) && translate(e, e.data?.sessionID ?? "") === undefined)
    expect([...new Set(unmapped.map((e) => e.type))]).toEqual([])
  })
})

test("the traces cover the transcript: text, reasoning, tools, asks, forms, usage, turns", () => {
  const tags = new Set(Object.values(TRACES).flatMap((events) => run(events).map((envelope) => (envelope as { event: { _tag: string } }).event._tag)))
  for (const tag of [
    "SessionCreated",
    "UserQueued",
    "UserDelivered",
    "TurnStarted",
    "TurnEnded",
    "StepStarted",
    "StepEnded",
    "StepFailed",
    "TextDelta",
    "TextEnded",
    "ReasoningEnded",
    "ToolStarted",
    "ToolCalled",
    "ToolProgress",
    "ToolSucceeded",
    "ToolFailed",
    "PermissionAsked",
    "PermissionResolved",
    "FormAsked",
    "FormResolved",
    "Usage",
    "Synced",
  ])
    expect(tags).toContain(tag)
  for (const tag of tags) expect(CODE_EVENT_TAGS.has(tag)).toBe(true)
})

describe("tool payloads are JSON values", () => {
  // What opencode can hand over in memory: undefined members, a Date, a class instance with toJSON.
  class Path {
    constructor(readonly value: string) {}
    toJSON() {
      return `path:${this.value}`
    }
  }
  const raw = { file: "a.ts", offset: undefined, at: new Date(0), path: new Path("/x"), nested: [{ gone: undefined, kept: 1 }] }
  const json = { file: "a.ts", at: "1970-01-01T00:00:00.000Z", path: "path:/x", nested: [{ kept: 1 }] }
  const sessionId = "ses_json"
  const at = (type: string, data: Record<string, unknown>, seq?: number): OcEvent => ({
    type,
    created: 1,
    ...(seq === undefined ? {} : { durable: { aggregateID: sessionId, seq } }),
    data: { sessionID: sessionId, assistantMessageID: "msg_1", id: "call_1", ...data },
  })

  test("input, progress metadata and result metadata are normalized before they are emitted", () => {
    const mapper = new Mapper(sessionId)
    mapper.push(at("session.tool.input.started", { name: "read" }, 0), 1)
    const called = mapper.push(at("session.tool.called", { input: raw }, 1), 2)!
    const progress = mapper.push(at("session.tool.progress", { metadata: raw }), 3)!
    const synced = mapper.synced()
    const succeeded = mapper.push(at("session.tool.success", { content: [{ type: "text", text: "ok" }], metadata: raw }, 2), 4)!
    const field = (envelope: { readonly event: object }, key: string) => (envelope.event as Record<string, unknown>)[key]
    expect(field(called, "input")).toEqual(json)
    expect(field(progress, "metadata")).toEqual(json)
    expect(field(succeeded, "metadata")).toEqual(json)
    expect((field(synced, "open") as Array<{ progress?: unknown }>)[0]!.progress).toEqual(json)
    for (const envelope of [called, progress, synced, succeeded]) {
      expect(isKnownCodeEvent(decodeBinary(encodeBinary(envelope)).event)).toBe(true)
    }
  })

  test("the codec refuses an event that was not normalized", () => {
    const envelope = { sessionId, seq: 0, live: 0, at: 1, event: { _tag: "ToolCalled", messageId: "m", callId: "c", input: raw, providerExecuted: false } }
    expect(() => encodeBinary(envelope)).toThrow()
  })

  test("toJsonValue keeps JSON as it is and makes the rest JSON", () => {
    expect(toJsonValue({ a: [1, "b", null, true] })).toEqual({ a: [1, "b", null, true] })
    expect(toJsonValue(undefined)).toBeNull()
    expect(toJsonValue(10n)).toBe("10")
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    expect(toJsonValue(cycle)).toBe("[object Object]")
  })
})
