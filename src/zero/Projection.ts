/**
 * How a session's envelopes become rows of the Code replica (`protocol/contract/zero/schema.ts`), the same way the
 * web's thread reducer reads them (`applyCodeEvent`, `packages/web/src/features/code/thread/code-thread.ts` of the
 * monorepo), but from the durable log only: the rows of a session are exactly what a replay up to `session.head` would
 * draw, and a page paints them before `SessionEvents({ after: head })` brings what streams (text deltas, a tool's
 * progress, `Synced.open`).
 *
 * - Parts: one row per transcript piece, keyed like the thread's (`u:<messageId>`, `t:`/`r:<messageId>:<n>`,
 *   `c:<messageId>:<callId>`, `n:`/`k:`/`e:<seq>`), `position` the seq that created it, `data` the piece's fields but
 *   `kind` and `key`. Text and thoughts carry `streaming: true` from their start until their durable end; a turn's end
 *   drops what it left streaming and marks tools it left running `interrupted`.
 * - Messages: the user's (`UserQueued`) and each model call (`StepStarted` … `StepEnded`/`StepFailed`).
 * - Live events touch only what lists show: the asks (`PermissionAsked`/`Resolved`, `FormAsked`/`Resolved`), the
 *   status (`StatusChanged`) and the totals (`Usage`). Deltas and progress never reach the replica. A turn's end
 *   deletes the asks it left (a stopped turn's: the engine drops them without a reply).
 *
 * Durable envelopes apply once, in order: the caller skips a seq at or below `session.head` and fills a gap from the
 * log first (`ZeroWriter.ts`).
 */
import type { CodeEnvelope, CodeEvent, Tokens } from "../protocol/contract/CodeEvent.ts"
import { isKnownCodeEvent } from "../protocol/contract/CodeEvent.ts"
import type { CodeStore, Row } from "../storage/CodeStore.ts"

const ZERO_TOKENS: Tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }

const addTokens = (a: Tokens, b: Tokens | undefined): Tokens => {
  const add = b ?? ZERO_TOKENS
  return {
    input: a.input + add.input,
    output: a.output + add.output,
    reasoning: a.reasoning + add.reasoning,
    cacheRead: a.cacheRead + add.cacheRead,
    cacheWrite: a.cacheWrite + add.cacheWrite,
  }
}

/** The tokens the context held after a step (the web's `stepContextTokens`). */
const contextTokensOf = (tokens: Tokens) =>
  tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output + tokens.reasoning

export const partId = (sessionId: string, key: string) => `${sessionId}/${key}`

const textKey = (kind: "text" | "reasoning", messageId: string, part: number) =>
  `${kind === "text" ? "t" : "r"}:${messageId}:${part}`
const toolKey = (messageId: string, callId: string) => `c:${messageId}:${callId}`

/** JSON-safe: `undefined` members dropped (the store keeps JSON). */
const json = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)))

/** What applying an envelope changed, for the caller's follow-ups. */
export interface Applied {
  /** The workspace's status may have changed. */
  readonly statusChanged: boolean
  /** A step or turn ended: the files may have changed. */
  readonly filesMayHaveChanged: boolean
  readonly deleted: boolean
}

const NOTHING: Applied = { statusChanged: false, filesMayHaveChanged: false, deleted: false }

/**
 * Applies one envelope to the rows of session `envelope.sessionId`, whose row must exist. Returns what changed. A
 * durable envelope also moves `session.head`.
 */
export const applyEnvelope = (store: CodeStore, envelope: CodeEnvelope): Applied => {
  const { sessionId, seq, live, at } = envelope
  const session = store.get("session", sessionId)
  if (session === undefined) return NOTHING
  const current: Row = session
  const durable = live === 0
  const fields: Row = {}
  let result: Applied = NOTHING

  const getPart = (key: string) => store.get("part", partId(sessionId, key))
  const putPart = (key: string, kind: string, messageId: string | null, data: Row) => {
    const existing = getPart(key)
    store.put("part", {
      id: partId(sessionId, key),
      sessionId,
      key,
      kind,
      messageId,
      position: (existing?.["position"] as number | undefined) ?? seq,
      data: json(data),
    })
  }
  const changePart = (key: string, change: (data: Row) => Row) => {
    const existing = getPart(key)
    if (existing === undefined) return
    store.patch("part", existing["id"] as string, { data: json(change(existing["data"] as Row)) })
  }
  const startText = (kind: "text" | "reasoning", event: { messageId: string; part: number }) => {
    const key = textKey(kind, event.messageId, event.part)
    if (getPart(key) !== undefined) return
    putPart(key, kind, event.messageId, {
      messageId: event.messageId,
      part: event.part,
      text: "",
      streaming: true,
      startedAt: at,
      endedAt: null,
    })
  }
  const endText = (kind: "text" | "reasoning", event: { messageId: string; part: number; text: string }) => {
    const key = textKey(kind, event.messageId, event.part)
    const startedAt = (getPart(key)?.["data"] as Row | undefined)?.["startedAt"] ?? at
    putPart(key, kind, event.messageId, {
      messageId: event.messageId,
      part: event.part,
      text: event.text,
      streaming: false,
      startedAt,
      endedAt: at,
    })
  }
  const startTool = (event: { messageId: string; callId: string; name: string }) => {
    const key = toolKey(event.messageId, event.callId)
    if (getPart(key) !== undefined) return
    putPart(key, "tool", event.messageId, {
      messageId: event.messageId,
      callId: event.callId,
      name: event.name,
      input: null,
      inputText: "",
      status: "input",
      content: [],
      metadata: null,
      progress: null,
      error: null,
      startedAt: at,
      endedAt: null,
    })
  }
  const changeTool = (event: { messageId: string; callId: string }, change: (data: Row) => Row) =>
    changePart(toolKey(event.messageId, event.callId), change)
  const closeTurn = () => {
    for (const part of store.where("part", "sessionId", sessionId)) {
      const data = part["data"] as Row
      const kind = part["kind"]
      if ((kind === "text" || kind === "reasoning") && data["streaming"] === true) {
        store.remove("part", part["id"] as string)
      } else if (kind === "tool" && (data["status"] === "input" || data["status"] === "running")) {
        store.patch("part", part["id"] as string, { data: { ...data, status: "interrupted", progress: null } })
      } else if (kind === "compaction" && data["status"] === "running") {
        store.patch("part", part["id"] as string, { data: { ...data, status: "error" } })
      }
    }
  }
  const usage = (tokens: Tokens | undefined, cost: number | undefined) => {
    fields["tokens"] = addTokens((fields["tokens"] ?? current["tokens"] ?? ZERO_TOKENS) as Tokens, tokens)
    fields["cost"] = ((fields["cost"] ?? current["cost"] ?? 0) as number) + (cost ?? 0)
  }
  const removeAsk = (id: string) => {
    if (store.get("ask", id) === undefined) return
    store.remove("ask", id)
    result = { ...result, statusChanged: true }
  }

  const event = envelope.event
  if (!isKnownCodeEvent(event)) {
    if (durable) putPart(`x:${seq}`, "unknown", null, { tag: event._tag })
  } else {
    applyKnown(event as CodeEvent)
  }

  function applyKnown(event: CodeEvent) {
    switch (event._tag) {
      case "SessionCreated":
        fields["title"] = event.title
        fields["directory"] = event.directory
        if (event.agent !== undefined) fields["agent"] = event.agent
        if (event.parentId !== undefined) fields["parentId"] = event.parentId
        fields["createdAt"] = at
        result = { ...result, statusChanged: true }
        return
      case "SessionRenamed":
        fields["title"] = event.title
        return
      case "SessionArchived":
        fields["archived"] = event.archived
        result = { ...result, statusChanged: true }
        return
      case "SessionDeleted":
        result = { ...result, deleted: true, statusChanged: true }
        return
      case "AgentSelected":
        fields["agent"] = event.agent
        return
      case "ModelSelected":
        fields["provider"] = event.provider
        fields["model"] = event.model
        fields["variant"] = event.variant ?? null
        return
      case "UserQueued":
        store.put("message", {
          id: event.messageId,
          sessionId,
          role: "user",
          position: seq,
          createdAt: at,
        })
        putPart(`u:${event.messageId}`, "user", event.messageId, {
          messageId: event.messageId,
          text: event.text,
          delivery: event.delivery,
          files: event.files ?? [],
          state: "queued",
          midTurn: current["turnOpen"] === true,
          sentAt: at,
          deliveredAt: null,
        })
        fields["lastUserMessageAt"] = at
        return
      case "UserDelivered":
        changePart(`u:${event.messageId}`, (data) => ({ ...data, state: "delivered", deliveredAt: at }))
        return
      case "UserCancelled":
        changePart(`u:${event.messageId}`, (data) => ({ ...data, state: "cancelled" }))
        return
      case "Notice":
        putPart(`n:${seq}`, "notice", null, { noticeKind: event.kind, text: event.text })
        return
      case "TurnStarted":
        fields["turnOpen"] = true
        fields["turnStartedAt"] = at
        result = { ...result, statusChanged: true }
        return
      case "TurnEnded":
        closeTurn()
        store.removeWhere("ask", "sessionId", sessionId)
        fields["turnOpen"] = false
        fields["turnStartedAt"] = null
        fields["retry"] = null
        fields["stepSeq"] = seq
        if (event.outcome !== "succeeded") {
          putPart(`e:${seq}`, "turnEnd", null, {
            outcome: event.outcome,
            reason: event.reason ?? null,
            error: event.error ?? null,
          })
        }
        result = { ...result, statusChanged: true, filesMayHaveChanged: true }
        return
      case "StepStarted":
        store.put("message", {
          id: event.messageId,
          sessionId,
          role: "assistant",
          position: (store.get("message", event.messageId)?.["position"] as number | undefined) ?? seq,
          agent: event.agent,
          provider: event.provider,
          model: event.model,
          createdAt: at,
        })
        fields["retry"] = null
        fields["agent"] = event.agent
        if (current["provider"] !== event.provider || current["model"] !== event.model) {
          fields["provider"] = event.provider
          fields["model"] = event.model
          fields["variant"] = null
        }
        return
      case "StepEnded":
        store.patch("message", event.messageId, {
          finish: event.finish,
          tokens: event.tokens,
          cost: event.cost ?? null,
          endedAt: at,
        })
        usage(event.tokens, event.cost)
        fields["contextTokens"] = contextTokensOf(event.tokens)
        fields["stepSeq"] = seq
        result = { ...result, filesMayHaveChanged: true }
        return
      case "StepFailed":
        store.patch("message", event.messageId, {
          finish: "failed",
          error: { type: event.error.type, message: event.error.message },
          tokens: event.tokens ?? null,
          cost: event.cost ?? null,
          endedAt: at,
        })
        if (event.tokens !== undefined || event.cost !== undefined) usage(event.tokens, event.cost)
        return
      case "RetryScheduled":
        fields["retry"] = { attempt: event.attempt, message: event.message }
        return
      case "TextStarted":
        return startText("text", event)
      case "TextEnded":
        return endText("text", event)
      case "ReasoningStarted":
        return startText("reasoning", event)
      case "ReasoningEnded":
        return endText("reasoning", event)
      case "ToolStarted":
        return startTool(event)
      case "ToolCalled":
        startTool({ ...event, name: "" })
        return changeTool(event, (data) => ({
          ...data,
          input: json(event.input),
          inputText: "",
          status: data["status"] === "input" ? "running" : data["status"],
        }))
      case "ToolSucceeded":
        return changeTool(event, (data) => ({
          ...data,
          status: "done",
          content: json(event.content),
          metadata: json(event.metadata),
          progress: null,
          endedAt: at,
        }))
      case "ToolFailed":
        return changeTool(event, (data) => ({
          ...data,
          status: "error",
          error: json(event.error),
          progress: null,
          endedAt: at,
        }))
      case "PermissionAsked":
        store.put("ask", {
          id: event.ask.requestId,
          sessionId,
          workspaceId: current["workspaceId"],
          kind: "permission",
          ask: json(event.ask),
          createdAt: at,
        })
        result = { ...result, statusChanged: true }
        return
      case "PermissionResolved":
        return removeAsk(event.requestId)
      case "FormAsked":
        store.put("ask", {
          id: event.ask.formId,
          sessionId,
          workspaceId: current["workspaceId"],
          kind: "form",
          ask: json(event.ask),
          createdAt: at,
        })
        result = { ...result, statusChanged: true }
        return
      case "FormResolved":
        return removeAsk(event.formId)
      case "Usage":
        fields["cost"] = event.cost
        fields["tokens"] = event.tokens
        return
      case "StatusChanged":
        fields["status"] = event.status
        result = { ...result, statusChanged: true }
        return
      case "CompactionStarted":
        putPart(`k:${seq}`, "compaction", null, { status: "running", startedAt: at, endedAt: null })
        return
      case "CompactionEnded": {
        const running = store
          .where("part", "sessionId", sessionId)
          .filter((part) => part["kind"] === "compaction" && (part["data"] as Row)["status"] === "running")
          .sort((a, b) => (b["position"] as number) - (a["position"] as number))[0]
        if (running !== undefined) {
          store.patch("part", running["id"] as string, {
            data: { ...(running["data"] as Row), status: event.ok ? "done" : "error", endedAt: at },
          })
        }
        return
      }
      case "ContextUsage":
        fields["contextTokens"] = event.context.tokens
        return
      case "Reset":
        clearTranscript(store, sessionId)
        fields["head"] = null
        return
      default:
        // ChildSession, RevertChanged, TodosUpdated, JobUpdated, Synced, the deltas and progress: not in the replica.
        return
    }
  }

  if (durable && envelope.event._tag !== "Reset") {
    fields["head"] = seq
    fields["updatedAt"] = Math.max((current["updatedAt"] as number | null) ?? 0, at)
  }
  if (Object.keys(fields).length > 0) store.patch("session", sessionId, fields)
  return result
}

/** Drops a session's transcript rows (before it is replayed from the start). */
export const clearTranscript = (store: CodeStore, sessionId: string) => {
  store.removeWhere("part", "sessionId", sessionId)
  store.removeWhere("message", "sessionId", sessionId)
}

/** Drops a session and everything of it. */
export const removeSession = (store: CodeStore, sessionId: string) => {
  clearTranscript(store, sessionId)
  store.removeWhere("ask", "sessionId", sessionId)
  store.remove("session", sessionId)
}
