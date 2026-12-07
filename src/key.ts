/**
 * The machine's inference key arrives on stdin (first line), never in the environment: agent shells inherit the
 * daemon's environ, and Bun 1.4.4's `Bun.spawn` hands children the process's ORIGINAL environ even after
 * `delete process.env.X` (spike, track "embed", [V]). A key found in the environment is refused, not used.
 */
import { Effect, Schema } from "effect"

export class KeyMissing extends Schema.TaggedError<KeyMissing>()("KeyMissing", { message: Schema.String }) {}
export class KeyInEnvironment extends Schema.TaggedError<KeyInEnvironment>()("KeyInEnvironment", {
  variables: Schema.Array(Schema.String),
  message: Schema.String,
}) {}

/** Variable names that look like a credential; their values are never read. */
const SECRET_NAME = /^(IMPACT|IMPACTD)_.*(KEY|TOKEN|SECRET)|^OPENAI_API_KEY$|^ANTHROPIC_API_KEY$/

export const refuseKeyInEnvironment = Effect.suspend(() => {
  const variables = Object.keys(process.env).filter((name) => SECRET_NAME.test(name))
  return variables.length === 0 ? Effect.void : Effect.fail(
        new KeyInEnvironment({
          variables,
          message: `refusing to start: ${variables.join(", ")} in the environment would reach every agent shell; pass the key on stdin`,
        }),
      )
})

const firstLine = async (): Promise<string> => {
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

export const readKeyFromStdin = Effect.tryPromise({
  try: firstLine,
  catch: (cause) => new KeyMissing({ message: `stdin unreadable: ${String(cause)}` }),
}).pipe(
  Effect.filterOrFail(
    (key) => key.length > 0,
    () => new KeyMissing({ message: "no key on stdin (first line)" }),
  ),
)
