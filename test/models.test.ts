/**
 * Impact's model catalogue (`src/models.ts`) and the engine offering it (`catalogPlugin` in `src/engine.ts`):
 *
 * - only models with tools are kept, rows the daemon can't read are skipped, limits default when absent;
 * - the list is read through the egress like inference (key, impactd's user-agent), a failed read keeps the last one,
 *   and an unknown model asks again at most once a minute;
 * - a session may use any model of the list, not only the one the daemon started with, and a model Impact added
 *   after the boot is usable once a client names it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import pkg from "../package.json" with { type: "json" }
import { generateKeyPair } from "../src/channel/index.ts"
import { CALL_TAG_HEADER, makeEgress, userAgent } from "../src/egress.ts"
import { ENGINE } from "../src/engine.ts"
import { makeModelCatalog, toolModels } from "../src/models.ts"
import { type Connected, connect } from "./code-client.ts"
import { type Booted, boot, events, until, watch } from "./code-harness.ts"
import { MOCK_MODELS, startMockV1 } from "./mock-v1.ts"

const KEY = `isk_models_${crypto.randomUUID().replaceAll("-", "")}`
const root = mkdtempSync(path.join(tmpdir(), "impactd-models-"))
const v1 = startMockV1({ key: KEY, file: "SMOKE.md" })

afterAll(() => {
  v1.stop()
  rmSync(root, { recursive: true, force: true })
})

describe("toolModels", () => {
  test("keeps the models with tools, in order, once each, with defaults for missing limits", () => {
    const models = Effect.runSync(
      toolModels({
        object: "list",
        data: [
          {
            id: "a",
            display_name: "A",
            context_length: 1000,
            max_output_tokens: 100,
            capabilities: ["tools", "vision"],
          },
          { id: "img", display_name: "Image", capabilities: [] },
          { id: "b", capabilities: ["tools"] },
          { id: "a", display_name: "A again", capabilities: ["tools"] },
          { id: 42, capabilities: ["tools"] },
          "not a row",
          {
            id: "c",
            display_name: "",
            context_length: -1,
            max_output_tokens: 1.5,
            capabilities: ["reasoning", "tools"],
          },
        ],
      }),
    )
    expect(models).toEqual([
      { id: "a", name: "A", contextTokens: 1000, outputTokens: 100, vision: true },
      { id: "b", name: "b", contextTokens: 200000, outputTokens: 32000, vision: false },
      { id: "c", name: "c", contextTokens: 200000, outputTokens: 32000, vision: false },
    ])
  })

  test("a body that is not a list fails", () => {
    expect(Exit.isFailure(Effect.runSyncExit(toolModels({ error: "nope" })))).toBe(true)
  })
})

describe("the catalogue", () => {
  const callTag = crypto.randomUUID()
  const egress = makeEgress({ inferenceBaseUrl: v1.url, key: KEY, callTag, userAgent: userAgent(pkg.version, ENGINE) })

  test("is read through the egress with the key and impactd's user-agent; models without tools are left out", async () => {
    const catalog = makeModelCatalog({ baseUrl: v1.url, fetch: egress.injected, callTag })
    const before = v1.requests.length
    await Effect.runPromise(catalog.refresh)
    const reads = v1.requests.slice(before).filter((request) => request.path === "/v1/models")
    expect(reads).toHaveLength(1)
    expect(reads[0]!.authOk).toBe(true)
    expect(reads[0]!.userAgent).toBe(userAgent(pkg.version, ENGINE))
    expect(reads[0]!.headerNames).not.toContain(CALL_TAG_HEADER)
    expect(catalog.current().map((model) => model.id)).toEqual(["mock-coder", "mock-other"])
    expect(catalog.current()[1]).toEqual({
      id: "mock-other",
      name: "Mock Other",
      contextTokens: 128000,
      outputTokens: 16000,
      vision: true,
    })
  })

  test("a failed read keeps the last list; an unknown model asks again at most once a minute", async () => {
    const catalog = makeModelCatalog({ baseUrl: v1.url, fetch: egress.injected, callTag })
    await Effect.runPromise(catalog.refresh)

    // A failed read (wrong key) changes nothing.
    const refused = makeModelCatalog({
      baseUrl: v1.url,
      fetch: makeEgress({ inferenceBaseUrl: v1.url, key: "isk_wrong", callTag }).injected,
      callTag,
      initial: catalog.current(),
    })
    await Effect.runPromise(refused.refresh)
    expect(refused.current().map((model) => model.id)).toEqual(["mock-coder", "mock-other"])

    const count = () => v1.requests.filter((request) => request.path === "/v1/models").length
    const before = count()
    await Effect.runPromise(catalog.ensure("mock-coder"))
    expect(count()).toBe(before)
    await Effect.runPromise(catalog.ensure("mock-unknown"))
    await Effect.runPromise(catalog.ensure("mock-unknown-2"))
    expect(count()).toBe(before + 1)
  })

  test("a change reaches every subscriber before refresh returns; an unchanged list reloads nothing", async () => {
    const catalog = makeModelCatalog({ baseUrl: v1.url, fetch: egress.injected, callTag })
    const seen: Array<ReadonlyArray<string>> = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* catalog.subscribe(Effect.sync(() => void seen.push(catalog.current().map((model) => model.id))))
          yield* catalog.refresh
          yield* catalog.refresh
          v1.setModels([...MOCK_MODELS, { id: "mock-new", display_name: "Mock New", capabilities: ["tools"] }])
          yield* catalog.refresh
          v1.setModels(MOCK_MODELS)
        }),
      ),
    )
    expect(seen).toEqual([
      ["mock-coder", "mock-other"],
      ["mock-coder", "mock-other", "mock-new"],
    ])
  })
})

describe("sessions on any catalogue model", () => {
  const home = path.join(root, "home")
  const dataDir = path.join(home, ".impactd")
  const project = path.join(home, "project")
  let booted: Booted
  let ref: Connected

  beforeAll(async () => {
    for (const dir of [dataDir, project]) mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(project, "README.md"), "# project\n")
    booted = await boot({ dataDir, roots: [home], inferenceBaseUrl: v1.url, key: KEY, catalog: true })
    ref = await connect(booted.server, generateKeyPair())
  }, 60_000)
  afterAll(async () => {
    v1.setModels(MOCK_MODELS)
    await ref?.close()
    await booted?.close()
  })

  const turn = async (sessionId: string, id: string, model?: string) => {
    const stream = watch(ref.client, sessionId, null)
    const before = v1.requests.length
    await Effect.runPromise(
      ref.client.SessionPrompt({
        sessionId: sessionId as never,
        clientMessageId: id,
        text: "[S-tools] list",
        ...(model === undefined ? {} : { model }),
      }),
    )
    await until("turn ended", () => events(stream.got, "TurnEnded").length >= 1)
    await stream.stop()
    return v1.requests
      .slice(before)
      .filter((request) => request.path === "/v1/chat/completions")
      .map((request) => request.model)
  }

  test("a session created on another model of the list calls it; a prompt switches it", async () => {
    const session = await Effect.runPromise(ref.client.SessionsCreate({ directory: project, model: "mock-other" }))
    const first = await turn(session.id, "m-1")
    expect(first.length).toBeGreaterThan(0)
    expect(new Set(first)).toEqual(new Set(["mock-other"]))
    const second = await turn(session.id, "m-2", "mock-coder")
    expect(new Set(second)).toEqual(new Set(["mock-coder"]))
  }, 60_000)

  test("a model Impact added after the boot is read on first use", async () => {
    v1.setModels([...MOCK_MODELS, { id: "mock-late", display_name: "Mock Late", capabilities: ["tools"] }])
    const session = await Effect.runPromise(ref.client.SessionsCreate({ directory: project }))
    const calls = await turn(session.id, "m-late", "mock-late")
    expect(new Set(calls)).toEqual(new Set(["mock-late"]))
    expect(booted.catalog?.has("mock-late")).toBe(true)
  }, 60_000)
})
