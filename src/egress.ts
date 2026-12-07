/**
 * The daemon's only network policy, proven in the phase-0 spike (track "egress", 0 outbound connections in 373 s of
 * session, tools, PTY and idle in a deny-all netns).
 *
 * - The inference key lives in this closure only (through a `KeyHolder`, `key.ts`): never in the environment, the
 *   config, argv or a file.
 * - `injected` is the fetch handed to the engine (opencode's `AppOptions.fetch`). It is an allowlist: the inference
 *   origin passes, everything else (models.opencode.ai, local-model probes on :1234/:11434/:8000, webfetch, MCP)
 *   gets a 403 without touching a socket.
 * - The key is added only to requests that carry this process's random call tag, which only the inference provider's
 *   config sets. The agent's own webfetch to the same origin goes out without it (a prompt injection cannot spend the
 *   machine key on other Impact endpoints).
 * - A keyed request never follows a redirect by itself. One refused with a 401 asks the holder for a new key (the
 *   machine's key was rotated or revoked) and, when one came, is sent once more with it.
 * - `global` replaces `globalThis.fetch` for everything that bypasses `AppOptions.fetch` (Code Mode's `execute`,
 *   provider OAuth plugins).
 *
 * What this does NOT cover (spike, [V]): npm installs through pacote/node https bypass both fetches. They are
 * closed by config (no plugins, no foreign providers, no project config), see `engine.ts`.
 */
import { Predicate } from "effect"
import { fixedKey, type KeyHolder } from "./key.ts"

export const CALL_TAG_HEADER = "x-impactd-call"

export interface EgressRecord {
  readonly via: "injected" | "global"
  readonly method: string
  readonly origin: string
  readonly path: string
  readonly keyed: boolean
  readonly allowed: boolean
}

export interface EgressOptions {
  /** The OpenAI-compatible base URL, e.g. `https://api.impact-relay.com/v1`. */
  readonly inferenceBaseUrl: string
  /** The key, or its holder (`run`: renewed after a 401). */
  readonly key: string | KeyHolder
  /** Random per process; see `callTag` in the engine's provider config. */
  readonly callTag: string
  /** Sent as `user-agent` on keyed (inference) requests, so Impact attributes them to impactd: see {@link userAgent}. */
  readonly userAgent?: string
  readonly onRecord?: (record: EgressRecord) => void
}

export interface Egress {
  readonly inferenceOrigin: string
  readonly injected: typeof fetch
  readonly global: typeof fetch
}

/**
 * A fresh request with exactly `headers`. Never `new Request(request, { headers })`: in Bun 1.4.4 an EMPTY `Headers`
 * there keeps the original request's headers (verified while building this repo), so stripping the last header
 * (`authorization`) would silently do nothing.
 */
const rebuild = (request: Request, headers: Headers, redirect: RequestRedirect) =>
  new Request(request.url, {
    method: request.method,
    headers,
    body: request.body,
    redirect,
    signal: request.signal,
    duplex: "half",
  } as RequestInit)

const denied = () =>
  new Response(JSON.stringify({ error: "egress denied by impactd" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  })

/**
 * The inference User-Agent, `impactd/<version> <engine>/<version> (<os>-<arch>)`, e.g.
 * `impactd/0.1.0 opencode/2.4.3 (darwin-arm64)`: Impact's client detection files these requests under Impact Code.
 */
export const userAgent = (
  app: string,
  engine: { readonly name: string; readonly version: string },
  platform: string = process.platform,
  arch: string = process.arch,
) => `impactd/${app} ${engine.name}/${engine.version} (${platform}-${arch})`

/** Builds the fetches; `nativeFetch` is the runtime's fetch captured before `global` is installed. */
export const makeEgress = (
  options: EgressOptions,
  nativeFetch: typeof fetch = globalThis.fetch.bind(globalThis),
): Egress => {
  const inferenceOrigin = new URL(options.inferenceBaseUrl).origin
  const { callTag } = options
  const holder = Predicate.isString(options.key) ? fixedKey(options.key) : options.key
  const record = options.onRecord ?? (() => undefined)

  /** Sends a keyed request with the key held now; after a 401 and a renewed key, once more with the new one. */
  const sendKeyed = async (request: Request, headers: Headers) => {
    // Buffered, so the request can be sent twice (inference bodies are JSON).
    const body = request.body === null ? null : await request.arrayBuffer()
    const send = (key: string) => {
      const keyed = new Headers(headers)
      keyed.set("authorization", `Bearer ${key}`)
      return nativeFetch(
        new Request(request.url, {
          method: request.method,
          headers: keyed,
          body,
          redirect: "manual",
          signal: request.signal,
        }),
      )
    }
    const key = holder.current()
    const response = await send(key)
    if (response.status !== 401 || !(await holder.renew(key))) return response
    await response.body?.cancel()
    return send(holder.current())
  }

  const injected = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const headers = new Headers(request.headers)
    const tagged = headers.get(CALL_TAG_HEADER) === callTag
    headers.delete(CALL_TAG_HEADER)
    const key = holder.current()
    const allowed = url.origin === inferenceOrigin
    const keyed = allowed && tagged && key !== ""
    headers.delete("authorization")
    if (keyed) {
      headers.delete("x-api-key")
      if (options.userAgent !== undefined) headers.set("user-agent", options.userAgent)
    } else {
      // Never let the key out under any other header, whatever put it there.
      for (const [name, value] of [...headers.entries()]) if (key !== "" && value.includes(key)) headers.delete(name)
    }
    record({ via: "injected", method: request.method, origin: url.origin, path: url.pathname, keyed, allowed })
    if (!allowed) return denied()
    if (keyed) return sendKeyed(request, headers)
    return nativeFetch(rebuild(request, headers, request.redirect))
  }) as typeof fetch

  const global = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(Predicate.isString(input) ? input : input instanceof URL ? input.href : input.url)
    const allowed = url.origin === inferenceOrigin
    record({
      via: "global",
      method: init?.method ?? "GET",
      origin: url.origin,
      path: url.pathname,
      keyed: false,
      allowed,
    })
    if (!allowed) return denied()
    const request = new Request(input, init)
    const headers = new Headers(request.headers)
    headers.delete("authorization")
    return nativeFetch(rebuild(request, headers, request.redirect))
  }) as typeof fetch

  return { inferenceOrigin, injected, global }
}
