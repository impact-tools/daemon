/**
 * The machine's inference key: where it may come from, and the one place it is held.
 *
 * - `impactd run` fetches it from Impact with the machine token (`MachinesInferenceKey`) and holds it in a
 *   {@link KeyHolder}, in memory only. After a 401 from `/v1` the holder asks Impact again.
 * - `impactd smoke` (tests, the CLI's smoke job) reads it from the first line of stdin.
 *
 * Never in the environment: agent shells inherit the daemon's environ, and Bun 1.4.4's `Bun.spawn` hands children the
 * process's ORIGINAL environ even after `delete process.env.X` (spike, track "embed", [V]). An Impact credential found
 * in the environment is refused, not used; another vendor's key there is the user's own business and only warned
 * about.
 */
import { Effect, Redacted, Schema } from "effect"

export class KeyMissing extends Schema.TaggedError<KeyMissing>()("KeyMissing", { message: Schema.String }) {}
export class KeyInEnvironment extends Schema.TaggedError<KeyInEnvironment>()("KeyInEnvironment", {
  variables: Schema.Array(Schema.String),
  message: Schema.String,
}) {}

/** Impact credentials by name; their values are never read. */
const IMPACT_SECRET = /^(IMPACT|IMPACTD)_.*(KEY|TOKEN|SECRET)/
/** Other vendors' keys: an agent shell sees them, which the user may want, so they are only warned about. */
const VENDOR_SECRET = /^(OPENAI_API_KEY|ANTHROPIC_API_KEY)$/

/**
 * Fails with {@link KeyInEnvironment} when an Impact credential variable is set; logs a warning for other vendors'
 * keys. Only variable names are ever printed.
 */
export const refuseKeyInEnvironment = Effect.suspend(() => {
  const names = Object.keys(process.env)
  const refused = names.filter((name) => IMPACT_SECRET.test(name))
  if (refused.length > 0) {
    return Effect.fail(
      new KeyInEnvironment({
        variables: refused,
        message: `refusing to start: ${refused.join(", ")} in the environment would reach every agent shell; impactd gets its key from Impact`,
      }),
    )
  }
  const warned = names.filter((name) => VENDOR_SECRET.test(name))
  return warned.length === 0
    ? Effect.void
    : Effect.logWarning(`${warned.join(", ")} is set: every agent shell on this machine can read it`)
})

/** The first line of stdin, trimmed. */
export const firstLine = async (): Promise<string> => {
  const reader = Bun.stdin.stream().getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  while (!buffer.includes("\n")) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
  }
  reader.releaseLock()
  return (buffer.split("\n")[0] ?? "").trim()
}

/**
 * A secret typed at the terminal without echo (`impactd login --token`), or the first line of stdin when it is not a
 * terminal. `prompt` goes to stderr. Ctrl-C cancels.
 */
export const readSecretLine = (prompt: string): Promise<string> => {
  const stdin = process.stdin
  if (!stdin.isTTY) return firstLine()
  return new Promise((resolve, reject) => {
    process.stderr.write(prompt)
    let value = ""
    const done = (error?: Error) => {
      stdin.off("data", onData)
      stdin.setRawMode(false)
      stdin.pause()
      process.stderr.write("\n")
      if (error === undefined) resolve(value.trim())
      else reject(error)
    }
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n" || char === "\u0004") return done()
        if (char === "\u0003") return done(new Error("cancelled"))
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1)
        else value += char
      }
    }
    stdin.setEncoding("utf8")
    stdin.setRawMode(true)
    stdin.resume()
    stdin.on("data", onData)
  })
}

/** The first line of stdin (`impactd smoke`). */
export const readKeyFromStdin = Effect.tryPromise({
  try: firstLine,
  catch: (cause) => new KeyMissing({ message: `stdin unreadable: ${String(cause)}` }),
}).pipe(
  Effect.filterOrFail(
    (key) => key.length > 0,
    () => new KeyMissing({ message: "no key on stdin (first line)" }),
  ),
)

/**
 * Holds the inference key for `egress.ts`, the only reader of {@link KeyHolder.current}.
 */
export interface KeyHolder {
  /** The key now, or `""` when none is held. Only the injected fetch calls this. */
  readonly current: () => string
  /**
   * Called after `/v1` refused `rejected` with a 401: fetches a new key unless one already replaced it. Resolves with
   * whether a different key is now held. Concurrent calls share one fetch, and a fetch happens at most once per
   * `minInterval`.
   */
  readonly renew: (rejected: string) => Promise<boolean>
}

/** A holder of a fixed key that never renews (`impactd smoke`, tests). */
export const fixedKey = (key: string): KeyHolder => ({ current: () => key, renew: async () => false })

/**
 * A holder that starts with `initial` and asks `fetchKey` for a new one after a 401. A failed fetch keeps the old key
 * (the caller reports the failure, e.g. a revoked machine).
 */
export const renewableKey = (
  initial: Redacted.Redacted<string>,
  fetchKey: () => Promise<Redacted.Redacted<string> | undefined>,
  options: { readonly minIntervalMs?: number } = {},
): KeyHolder => {
  let key = initial
  let renewing: Promise<boolean> | undefined
  let lastFetch = Number.NEGATIVE_INFINITY
  const minInterval = options.minIntervalMs ?? 10_000
  return {
    current: () => Redacted.value(key),
    renew: (rejected) => {
      if (Redacted.value(key) !== rejected) return Promise.resolve(true)
      if (renewing !== undefined) return renewing
      if (performance.now() - lastFetch < minInterval) return Promise.resolve(false)
      lastFetch = performance.now()
      renewing = fetchKey()
        .then((fresh) => {
          if (fresh === undefined || Redacted.value(fresh) === rejected) return false
          key = fresh
          return true
        })
        .catch(() => false)
        .finally(() => {
          renewing = undefined
        })
      return renewing
    },
  }
}
