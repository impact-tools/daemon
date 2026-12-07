import { describe, expect, test } from "bun:test"
import { CALL_TAG_HEADER, type EgressRecord, makeEgress, userAgent } from "../src/egress.ts"

const KEY = "isk_test_0123456789abcdef"
const TAG = "tag-1234"
const UA = userAgent("0.1.0", { name: "opencode", version: "2.4.3" }, "darwin", "arm64")

/** A fake native fetch that records what would have left the process. */
const capture = () => {
  const sent: Array<{ url: string; headers: Headers; redirect: RequestRedirect }> = []
  const native = (async (input: RequestInfo | URL) => {
    const request = input as Request
    sent.push({ url: request.url, headers: new Headers(request.headers), redirect: request.redirect })
    return new Response("ok")
  }) as typeof fetch
  return { sent, native }
}

const setup = () => {
  const { sent, native } = capture()
  const records: Array<EgressRecord> = []
  const egress = makeEgress(
    { inferenceBaseUrl: "https://api.example.test/v1", key: KEY, callTag: TAG, userAgent: UA, onRecord: (r) => records.push(r) },
    native,
  )
  return { egress, sent, records }
}

describe("injected fetch", () => {
  test("adds the key only to tagged requests for the inference origin, and strips the tag", async () => {
    const { egress, sent } = setup()
    await egress.injected("https://api.example.test/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer placeholder", [CALL_TAG_HEADER]: TAG },
      body: "{}",
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`)
    expect(sent[0]!.headers.has(CALL_TAG_HEADER)).toBe(false)
    expect(sent[0]!.redirect).toBe("manual")
  })

  test("a keyed request carries impactd's user-agent; an untagged one keeps its own", async () => {
    expect(UA).toBe("impactd/0.1.0 opencode/2.4.3 (darwin-arm64)")
    const { egress, sent } = setup()
    await egress.injected("https://api.example.test/v1/chat/completions", {
      method: "POST",
      headers: { "user-agent": "opencode/unknown/0.0.1/impactd", [CALL_TAG_HEADER]: TAG },
      body: "{}",
    })
    await egress.injected("https://api.example.test/v1/echo", { headers: { "user-agent": "agent-webfetch" } })
    expect(sent[0]!.headers.get("user-agent")).toBe(UA)
    expect(sent[1]!.headers.get("user-agent")).toBe("agent-webfetch")
  })

  test("an untagged request to the same origin (the agent's webfetch) goes out without any key", async () => {
    const { egress, sent } = setup()
    await egress.injected("https://api.example.test/v1/echo", { headers: { authorization: "Bearer placeholder" } })
    expect(sent[0]!.headers.has("authorization")).toBe(false)
  })

  test("a wrong tag is treated as untagged", async () => {
    const { egress, sent } = setup()
    await egress.injected("https://api.example.test/v1/echo", { headers: { [CALL_TAG_HEADER]: "guess" } })
    expect(sent[0]!.headers.has("authorization")).toBe(false)
  })

  test("other origins are refused with 403 and never reach the network", async () => {
    const { egress, sent, records } = setup()
    for (const url of ["https://models.opencode.ai/api.json", "http://127.0.0.1:11434/api/tags", "https://api.example.test.evil/v1"]) {
      const response = await egress.injected(url, { headers: { [CALL_TAG_HEADER]: TAG } })
      expect(response.status).toBe(403)
    }
    expect(sent).toHaveLength(0)
    expect(records.every((r) => !r.allowed && !r.keyed)).toBe(true)
  })

  test("the key is stripped from any header of an unkeyed request", async () => {
    const { egress, sent } = setup()
    await egress.injected("https://api.example.test/v1/x", { headers: { "x-leak": `k=${KEY}` } })
    expect(sent[0]!.headers.has("x-leak")).toBe(false)
  })
})

describe("global fetch guard", () => {
  test("refuses other origins and never forwards an authorization header", async () => {
    const { egress, sent } = setup()
    expect((await egress.global("https://codemode-canary.example/")).status).toBe(403)
    await egress.global("https://api.example.test/v1/models", { headers: { authorization: "Bearer x" } })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.headers.has("authorization")).toBe(false)
  })
})
