/**
 * A scripted OpenAI-compatible /v1 that streams exactly like Impact's gateway
 * (impact-relay packages/gateway/src/llm/protocols/Chat.ts): a role frame first, `reasoning_content` / `content` /
 * `tool_calls` deltas (arguments in pieces), `: keep-alive` comments, a finish frame, then (with
 * `stream_options.include_usage`) a `choices: []` usage frame with cached/reasoning details and `cost`, then [DONE];
 * `x-request-id: gen_…` and a 401 on a wrong key.
 *
 * When the last user message contains IMPACTD_SMOKE the "model" drives a 3-step agent turn:
 *   1. the read tool on `file`, 2. a shell command, 3. a final answer quoting both results.
 *
 * Scripted turns for the `CodeRpcs` tests, by a marker in the last user message (one tool call, then a text answer
 * quoting the tool's result):
 *   [S-shell]          the shell tool writes and prints `out.txt`
 *   [S-sh <command>]   the shell tool runs <command> (no `]` in it)
 *   [S-read <path>]    the read tool on <path>
 *   [S-question]       the question tool (a form with one choice)
 *   [S-long]           a long answer streamed slowly (~4 s), for stops, restarts and breaks mid-stream
 *   [S-tools]          a text answer naming the tools it was offered
 */
export interface MockRequest {
  readonly path: string
  readonly authOk: boolean
  readonly headerNames: ReadonlyArray<string>
  readonly userAgent: string | null
  readonly stream?: boolean
  readonly includeUsage?: boolean
  readonly tools?: ReadonlyArray<string>
  /** The `model` a chat request named. */
  readonly model?: string
  /** A chat request's messages as text, system prompt and instructions included. */
  readonly context?: string
}

/** A row of the mock's `GET /v1/models` (the fields impactd reads of Impact's OpenAI-shaped list). */
export interface MockModelRow {
  readonly id: string
  readonly display_name?: string
  readonly context_length?: number
  readonly max_output_tokens?: number
  readonly capabilities?: ReadonlyArray<string>
}

/** The mock's list by default: two models with tools, one without (an image model, never offered to the agent). */
export const MOCK_MODELS: ReadonlyArray<MockModelRow> = [
  {
    id: "mock-coder",
    display_name: "Mock Coder",
    context_length: 400000,
    max_output_tokens: 64000,
    capabilities: ["tools", "reasoning"],
  },
  {
    id: "mock-other",
    display_name: "Mock Other",
    context_length: 128000,
    max_output_tokens: 16000,
    capabilities: ["tools", "vision"],
  },
  { id: "mock-painter", display_name: "Mock Painter", context_length: 0, max_output_tokens: 0, capabilities: [] },
]

type Msg = { role: string; content?: unknown }
type Tool = { type: "function"; function: { name: string; parameters?: { properties?: Record<string, unknown> } } }

const text = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((p: { text?: unknown }) => (typeof p?.text === "string" ? p.text : "")).join("")
      : ""

const pickTool = (tools: ReadonlyArray<Tool>, names: ReadonlyArray<string>) =>
  names.map((n) => tools.find((t) => t.function.name === n)).find(Boolean) ??
  tools.find((t) => names.some((n) => t.function.name.toLowerCase().includes(n)))

/** Tool arguments from the tool's own JSON schema, so a renamed field still gets a value. */
const argsFor = (tool: Tool, want: Record<string, string>) => {
  const props = Object.keys(tool.function.parameters?.properties ?? {})
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(want)) {
    const hit = props.find((p) => p === k) ?? props.find((p) => p.toLowerCase().includes(k.toLowerCase()))
    if (hit) out[hit] = v
  }
  return out
}

/**
 * Prints only the NAMES of credential-looking variables the agent's shell can see, never values, and how many
 * environment entries hold a test key (`isk_…`) or machine token (`imt_…`) under any name.
 */
export const SHELL_PROBE =
  "echo SHELL_OK $((6*7)); echo ENV_NAMES:$(env | cut -d= -f1 | grep -E '^(IMPACT|OPENAI|ANTHROPIC)' | tr '\\n' ' '); echo SECRETS_IN_ENV:$(env | grep -cE 'isk_|imt_')"

export const startMockV1 = (options: {
  readonly key: string
  readonly file: string
  readonly models?: ReadonlyArray<MockModelRow>
}) => {
  const requests: Array<MockRequest> = []
  const catalogue = { models: options.models ?? MOCK_MODELS }
  let seq = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url)
      const authOk = req.headers.get("authorization") === `Bearer ${options.key}`
      const base = {
        path: url.pathname,
        authOk,
        headerNames: [...req.headers.keys()],
        userAgent: req.headers.get("user-agent"),
      }
      if (url.pathname === "/v1/models" && req.method === "GET") {
        requests.push(base)
        if (!authOk) return Response.json({ error: { code: "invalid_api_key" } }, { status: 401 })
        return Response.json({
          object: "list",
          data: catalogue.models.map((row) => ({ object: "model", created: 0, owned_by: "mock", ...row })),
        })
      }
      if (url.pathname !== "/v1/chat/completions") {
        requests.push(base)
        return new Response("not found", { status: 404 })
      }
      if (!authOk) {
        requests.push(base)
        return Response.json(
          { error: { message: "Invalid API key", type: "invalid_request_error", code: "invalid_api_key" } },
          { status: 401 },
        )
      }
      const body = (await req.json()) as {
        model: string
        stream?: boolean
        stream_options?: { include_usage?: boolean }
        messages: Array<Msg>
        tools?: Array<Tool>
      }
      const tools = body.tools ?? []
      requests.push({
        ...base,
        ...(body.stream === undefined ? {} : { stream: body.stream }),
        ...(body.stream_options?.include_usage === undefined
          ? {}
          : { includeUsage: body.stream_options.include_usage }),
        tools: tools.map((t) => t.function.name),
        model: body.model,
        context: body.messages.map((m) => text(m.content)).join("\n"),
      })
      const toolResults = body.messages.filter((m) => m.role === "tool")
      const lastUser = [...body.messages].reverse().find((m) => m.role === "user")
      const id = `gen_mock${(++seq).toString().padStart(6, "0")}`

      let plan: {
        reasoning?: string
        text?: string
        call?: { name: string; args: Record<string, unknown> }
        /** ms between frames (2 by default) */
        pace?: number
      }
      const userText = text(lastUser?.content)
      const marker = /\[S-([a-z]+)(?: ([^\]]+))?\]/.exec(userText)
      const last = body.messages.at(-1)
      if (tools.length > 0 && marker !== null) {
        const tool = (name: string) => pickTool(tools, [name])
        if (last?.role === "tool") {
          plan = { text: `Tool said: ${text(last.content).replace(/\s+/g, " ").slice(0, 200)}. Done.` }
        } else if (marker[1] === "shell" && tool("shell")) {
          const sh = tool("shell")!
          plan = {
            text: "Running it. ",
            call: {
              name: sh.function.name,
              args: argsFor(sh, {
                command: "echo hi-from-tool > out.txt && cat out.txt",
                description: "write out.txt",
              }),
            },
          }
        } else if (marker[1] === "sh" && marker[2] !== undefined && tool("shell")) {
          const sh = tool("shell")!
          plan = { call: { name: sh.function.name, args: argsFor(sh, { command: marker[2], description: "run it" }) } }
        } else if (marker[1] === "read" && tool("read")) {
          const read = tool("read")!
          plan = {
            call: {
              name: read.function.name,
              args: argsFor(read, { filePath: marker[2] ?? "", path: marker[2] ?? "" }),
            },
          }
        } else if (marker[1] === "question" && tool("question")) {
          plan = {
            call: {
              name: tool("question")!.function.name,
              args: {
                questions: [
                  {
                    question: "Which colour?",
                    header: "Colour",
                    options: [
                      { label: "Red", description: "warm" },
                      { label: "Blue", description: "cold" },
                    ],
                  },
                ],
              },
            },
          }
        } else if (marker[1] === "long") {
          plan = { text: Array.from({ length: 160 }, (_, i) => `w${i} `).join(""), pace: 25 }
        } else if (marker[1] === "tools") {
          plan = { text: `TOOLS ${tools.map((t) => t.function.name).join(",")}` }
        } else {
          plan = { text: `Unknown marker ${marker[1]}` }
        }
      } else if (!(tools.length > 0 && text(lastUser?.content).includes("IMPACTD_SMOKE")))
        plan = { text: "Smoke session" }
      else if (toolResults.length === 0) {
        const read = pickTool(tools, ["read", "read_file", "view"])
        plan = read
          ? {
              reasoning: "Read the file first.",
              call: { name: read.function.name, args: argsFor(read, { filePath: options.file, path: options.file }) },
            }
          : { text: `NO_READ_TOOL among ${tools.map((t) => t.function.name).join(",")}` }
      } else if (toolResults.length === 1) {
        const sh = pickTool(tools, ["bash", "shell", "run_shell", "exec"])
        plan = sh
          ? {
              reasoning: "Now a shell command.",
              call: {
                name: sh.function.name,
                args: argsFor(sh, { command: SHELL_PROBE, description: "smoke shell check" }),
              },
            }
          : { text: `NO_SHELL_TOOL among ${tools.map((t) => t.function.name).join(",")}` }
      } else {
        const seen = toolResults.map((m) => text(m.content))
        plan = {
          text: `DONE. read→${JSON.stringify(seen[0]?.slice(0, 120))} shell→${JSON.stringify(seen[1]?.slice(0, 160))}`,
        }
      }

      const created = Math.floor(Date.now() / 1000)
      const envelope = (fields: Record<string, unknown>) =>
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, ...fields })}\n\n`
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
        envelope({ choices: [{ index: 0, delta, finish_reason: finish }] })
      const usage = {
        prompt_tokens: 1200 + body.messages.length * 10,
        prompt_tokens_details: { cached_tokens: 1000 },
        completion_tokens: 42,
        completion_tokens_details: { reasoning_tokens: plan.reasoning ? 8 : 0 },
        total_tokens: 1242 + body.messages.length * 10,
        cost: 0.000123,
      }
      if (body.stream === false) {
        return Response.json(
          {
            id,
            object: "chat.completion",
            created,
            model: body.model,
            choices: [{ index: 0, message: { role: "assistant", content: plan.text ?? "" }, finish_reason: "stop" }],
            usage,
          },
          { headers: { "x-request-id": id } },
        )
      }
      const frames: Array<string> = [chunk({ role: "assistant", content: "" })]
      if (plan.reasoning) for (const w of plan.reasoning.split(/(?<= )/)) frames.push(chunk({ reasoning_content: w }))
      frames.push(": keep-alive\n\n")
      if (plan.text)
        for (const w of plan.text.match(plan.pace ? /\S+ ?/gs : /.{1,24}/gs) ?? []) frames.push(chunk({ content: w }))
      if (plan.call) {
        frames.push(
          chunk({
            tool_calls: [
              { index: 0, id: `call_${id}`, type: "function", function: { name: plan.call.name, arguments: "" } },
            ],
          }),
        )
        for (const piece of JSON.stringify(plan.call.args).match(/.{1,16}/gs) ?? [])
          frames.push(chunk({ tool_calls: [{ index: 0, function: { arguments: piece } }] }))
      }
      frames.push(chunk({}, plan.call ? "tool_calls" : "stop"))
      if (body.stream_options?.include_usage) frames.push(envelope({ choices: [], usage }))
      frames.push("data: [DONE]\n\n")
      const encoder = new TextEncoder()
      const stream = new ReadableStream({
        async start(controller) {
          for (const frame of frames) {
            if (req.signal.aborted) break
            try {
              controller.enqueue(encoder.encode(frame))
            } catch {
              break
            }
            await Bun.sleep(plan.pace ?? 2)
          }
          try {
            controller.close()
          } catch {
            // The client went away.
          }
        },
      })
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-request-id": id },
      })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    /** Replaces what `GET /v1/models` lists from now on. */
    setModels: (models: ReadonlyArray<MockModelRow>) => {
      catalogue.models = models
    },
    stop: () => server.stop(true),
  }
}
