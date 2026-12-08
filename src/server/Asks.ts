/**
 * Replies to the engine's asks. A permission reply names the hash of the ask as the client showed it (`askHash` in
 * `Capabilities.ts`); the daemon recomputes it over the ask it holds and refuses a reply whose hash differs
 * (`AskChanged`), so a decision never applies to something other than what the person saw. Only `once` and `reject`
 * exist remotely: opencode's "always" writes a project-wide rule.
 *
 * A session deleted or archived (by itself or with its workspace) has its asks closed (`closeAsks`): the engine may drop
 * them without an event, and nothing would ever resolve them in `AsksPending` or the replica.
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

/**
 * Closes a session's open asks once it was deleted or archived: each permission the hub or the engine still holds is
 * rejected and each form dismissed in the engine (one the engine no longer has is skipped), then the hub forgets
 * whatever is left and publishes its resolution (`SessionHub.dropAsks`). Never fails.
 */
export const closeAsks = Effect.fnUntraced(function* (engine: CodeEngineShape, hub: SessionHub, sessionId: string) {
  const mapper = hub.known(sessionId)
  const session = yield* engine.getSession(sessionId).pipe(Effect.option)
  const fromEngine =
    session._tag === "Some"
      ? (yield* engine.pendingPermissions(session.value.directory).pipe(Effect.orElseSucceed(() => [])))
          .filter((open) => open.sessionId === sessionId)
          .map((open) => open.ask.requestId)
      : []
  const requests = new Set([...(mapper?.permissions() ?? []).map((ask) => ask.requestId), ...fromEngine])
  yield* Effect.forEach(
    requests,
    (requestId) => engine.replyPermission({ sessionId, requestId, decision: "reject" }).pipe(Effect.ignore),
    { discard: true },
  )
  yield* Effect.forEach(
    mapper?.forms() ?? [],
    (form) => engine.dismissForm(sessionId, form.formId).pipe(Effect.ignore),
    { discard: true },
  )
  yield* hub.dropAsks(sessionId)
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
