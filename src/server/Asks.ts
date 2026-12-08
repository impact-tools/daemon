/**
 * Replies to the engine's asks. A permission reply names the hash of the ask as the client showed it (`askHash` in
 * `Capabilities.ts`); the daemon recomputes it over the ask it holds and refuses a reply whose hash differs
 * (`AskChanged`), so a decision never applies to something other than what the person saw. Only `once` and `reject`
 * exist remotely: opencode's "always" writes a project-wide rule.
 */
import { Effect } from "effect"
import type { CodeEngineShape } from "../engine.ts"
import { askHash } from "../protocol/contract/Capabilities.ts"
import type { FormAnswer, FormAsk, PermissionAsk } from "../protocol/contract/CodeEvent.ts"
import { AskChanged, AskGone } from "../protocol/contract/CodeRpcs.ts"
import type { SessionHub } from "./Sessions.ts"

export interface AsksPending {
  readonly permissions: ReadonlyArray<PermissionAsk>
  readonly forms: ReadonlyArray<FormAsk>
}

/** Every open ask this process knows, across sessions. */
export const pendingAsks = (hub: SessionHub): AsksPending => {
  const permissions: Array<PermissionAsk> = []
  const forms: Array<FormAsk> = []
  for (const [, mapper] of hub.all()) {
    permissions.push(...mapper.permissions())
    forms.push(...mapper.forms())
  }
  return { permissions, forms }
}

export const replyPermission = Effect.fnUntraced(function* (
  engine: CodeEngineShape,
  hub: SessionHub,
  input: {
    readonly sessionId: string
    readonly requestId: string
    readonly decision: "once" | "reject"
    readonly message?: string | undefined
    readonly shownHash: string
  },
) {
  const mapper = yield* hub.mapper(input.sessionId)
  const ask = mapper.permissions().find((open) => open.requestId === input.requestId)
  if (ask === undefined) return yield* new AskGone({ id: input.requestId })
  if ((yield* askHash(ask)) !== input.shownHash) return yield* new AskChanged({ id: input.requestId })
  yield* engine.replyPermission(input)
})

const openForm = Effect.fnUntraced(function* (hub: SessionHub, sessionId: string, formId: string) {
  const mapper = yield* hub.mapper(sessionId)
  if (!mapper.forms().some((form) => form.formId === formId)) return yield* new AskGone({ id: formId })
})

export const replyForm = (
  engine: CodeEngineShape,
  hub: SessionHub,
  input: { readonly sessionId: string; readonly formId: string; readonly answer: FormAnswer },
) =>
  openForm(hub, input.sessionId, input.formId).pipe(
    Effect.andThen(engine.replyForm(input.sessionId, input.formId, input.answer)),
  )

export const dismissForm = (
  engine: CodeEngineShape,
  hub: SessionHub,
  input: { readonly sessionId: string; readonly formId: string; readonly message?: string | undefined },
) =>
  openForm(hub, input.sessionId, input.formId).pipe(
    Effect.andThen(engine.dismissForm(input.sessionId, input.formId, input.message)),
  )
