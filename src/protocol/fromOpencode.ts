/**
 * opencode 2.4.3 bus/log events -> CodeEvent envelopes, per session. The daemon runs one Mapper per
 * session it serves; the same Mapper also tracks what is still open (streaming parts, asks, status,
 * usage) so a joining client gets it in `Synced`.
 *
 * The events are those of the contract in `./contract/` (a byte copy of the monorepo's
 * `packages/public-schemas/src/code`, `bun run contract:sync`); this mapper is the daemon's own.
 */
import type { CodeEnvelope, CodeEvent } from "./contract/CodeEvent.ts"

/** The shape both `GET /api/event` (bus) and `GET /api/experimental/session/:id/log` deliver. */
export interface OcEvent {
  readonly type: string
  readonly created?: number
  readonly durable?: { readonly aggregateID: string; readonly seq: number }
  readonly data?: any
}

/**
 * A tool payload as a JSON value, which is what the contract's `Schema.Unknown` tool fields carry (the channel's codec
 * refuses anything else): opencode hands over in-memory objects, with `undefined` members, `Date`s, class instances.
 * A JSON round trip drops the `undefined` members and applies `toJSON`; `undefined` itself becomes `null`, and a value
 * JSON can't write (a `bigint`, a cycle) is sent as its string.
 */
export const toJsonValue = (value: unknown): unknown => {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? null : JSON.parse(text)
  } catch {
    return String(value)
  }
}

const tokens = (t: any) => ({
  input: t?.input ?? 0,
  output: t?.output ?? 0,
  reasoning: t?.reasoning ?? 0,
  cacheRead: t?.cache?.read ?? 0,
  cacheWrite: t?.cache?.write ?? 0,
})
const failure = (e: any) => ({ type: String(e?.type ?? "unknown"), message: String(e?.message ?? "") })
const content = (c: any): any[] =>
  (Array.isArray(c) ? c : []).map((p: any) =>
    p?.type === "text"
      ? { _tag: "Text", text: String(p.text ?? "") }
      : {
          _tag: "Media",
          mime: String(p?.mime ?? p?.mediaType ?? "application/octet-stream"),
          uri: String(p?.uri ?? p?.url ?? ""),
        },
  )
/** An opencode permission request (an event's data or a pending request) as the contract's ask. */
export const permissionAsk = (d: any) => ({
  requestId: d.id,
  ...(d.source?.type === "tool" ? { callId: d.source.id, messageId: d.source.messageID } : {}),
  action: d.action,
  resources: d.resources ?? [],
  wouldSave: d.save ?? [],
})
const formAsk = (f: any) => ({
  formId: f.id,
  ...(f.metadata?.tool ? { callId: f.metadata.tool.id, messageId: f.metadata.tool.messageID } : {}),
  title: f.title ?? "",
  kind: f.metadata?.kind === "question" ? ("question" as const) : ("form" as const),
  fields: (f.fields ?? []).map((x: any) => ({
    key: x.key,
    title: x.title ?? x.key,
    ...(x.description !== undefined ? { description: x.description } : {}),
    kind: x.type === "external" ? "string" : x.type,
    ...(x.options
      ? {
          options: x.options.map((o: any) => ({
            value: String(o.value),
            label: String(o.label ?? o.value),
            ...(o.description !== undefined ? { description: o.description } : {}),
          })),
        }
      : {}),
    ...(x.custom !== undefined ? { custom: x.custom } : {}),
  })),
})

/** opencode type -> CodeEvent, or undefined when it has no place in the transcript. */
export function translate(e: OcEvent, sessionId: string): CodeEvent | undefined {
  const d = e.data ?? {}
  switch (e.type) {
    case "session.created":
      return d.parentID && d.sessionID !== sessionId
        ? undefined
        : ({
            _tag: "SessionCreated",
            title: d.title ?? "",
            directory: d.location?.directory ?? "",
            ...(d.agent ? { agent: d.agent } : {}),
            ...(d.parentID ? { parentId: d.parentID } : {}),
          } as any)
    case "session.renamed":
      return { _tag: "SessionRenamed", title: d.title ?? "" }
    case "session.archived":
      return { _tag: "SessionArchived", archived: true }
    case "session.unarchived":
      return { _tag: "SessionArchived", archived: false }
    case "session.deleted":
      return { _tag: "SessionDeleted" }
    case "session.agent.selected":
      return { _tag: "AgentSelected", agent: d.agent }
    case "session.model.selected":
      return {
        _tag: "ModelSelected",
        provider: d.model?.providerID,
        model: d.model?.id,
        ...(d.model?.variant ? { variant: d.model.variant } : {}),
      } as any
    case "session.inbox.enqueued":
      return d.item?.type === "user"
        ? ({
            _tag: "UserQueued",
            messageId: d.inboxID,
            text: d.item.payload?.text ?? "",
            delivery: d.item.delivery ?? "steer",
          } as any)
        : d.item?.type === "synthetic"
          ? ({
              _tag: "Notice",
              kind: String(d.item.payload?.metadata?.notice ?? d.item.payload?.metadata?.kind ?? "synthetic"),
              text: d.item.payload?.text ?? "",
            } as any)
          : undefined
    case "session.inbox.delivered":
      return { _tag: "UserDelivered", messageId: d.inboxID }
    case "session.inbox.cancelled":
      return { _tag: "UserCancelled", messageId: d.inboxID }
    case "session.synthetic":
      return { _tag: "Notice", kind: String(d.metadata?.notice ?? "synthetic"), text: d.text ?? "" }
    case "session.execution.started":
      return { _tag: "TurnStarted" }
    case "session.execution.succeeded":
      return { _tag: "TurnEnded", outcome: "succeeded" }
    case "session.execution.failed":
      return { _tag: "TurnEnded", outcome: "failed", error: failure(d.error) }
    case "session.execution.interrupted":
      return { _tag: "TurnEnded", outcome: "interrupted", reason: d.reason }
    case "session.step.started":
      return {
        _tag: "StepStarted",
        messageId: d.assistantMessageID,
        agent: d.agent,
        provider: d.model?.providerID,
        model: d.model?.id,
      } as any
    case "session.step.ended":
      return {
        _tag: "StepEnded",
        messageId: d.assistantMessageID,
        finish: d.finish,
        tokens: tokens(d.tokens),
        ...(d.cost !== undefined ? { cost: d.cost } : {}),
        files: (d.files ?? []).map((f: any) => (typeof f === "string" ? f : (f.path ?? f.file))),
      } as any
    case "session.step.failed":
      return {
        _tag: "StepFailed",
        messageId: d.assistantMessageID,
        error: failure(d.error),
        ...(d.tokens ? { tokens: tokens(d.tokens) } : {}),
        ...(d.cost !== undefined ? { cost: d.cost } : {}),
      } as any
    case "session.retry.scheduled":
      return {
        _tag: "RetryScheduled",
        attempt: d.attempt ?? 0,
        at: d.at ?? d.time ?? 0,
        message: String(d.error?.message ?? d.message ?? ""),
      }
    case "session.text.started":
      return { _tag: "TextStarted", messageId: d.assistantMessageID, part: d.ordinal }
    case "session.text.delta":
      return { _tag: "TextDelta", messageId: d.assistantMessageID, part: d.ordinal, delta: d.delta }
    case "session.text.ended":
      return { _tag: "TextEnded", messageId: d.assistantMessageID, part: d.ordinal, text: d.text }
    case "session.reasoning.started":
      return { _tag: "ReasoningStarted", messageId: d.assistantMessageID, part: d.ordinal }
    case "session.reasoning.delta":
      return { _tag: "ReasoningDelta", messageId: d.assistantMessageID, part: d.ordinal, delta: d.delta }
    case "session.reasoning.ended":
      return { _tag: "ReasoningEnded", messageId: d.assistantMessageID, part: d.ordinal, text: d.text }
    case "session.tool.input.started":
      return { _tag: "ToolStarted", messageId: d.assistantMessageID, callId: d.id, name: d.name }
    case "session.tool.input.delta":
      return { _tag: "ToolInputDelta", messageId: d.assistantMessageID, callId: d.id, delta: d.delta ?? d.text ?? "" }
    case "session.tool.called":
      return {
        _tag: "ToolCalled",
        messageId: d.assistantMessageID,
        callId: d.id,
        input: toJsonValue(d.input),
        providerExecuted: d.executed === true,
      }
    case "session.tool.progress":
      return { _tag: "ToolProgress", messageId: d.assistantMessageID, callId: d.id, metadata: toJsonValue(d.metadata) }
    case "session.tool.success":
      return {
        _tag: "ToolSucceeded",
        messageId: d.assistantMessageID,
        callId: d.id,
        content: content(d.content),
        ...(d.metadata !== undefined ? { metadata: toJsonValue(d.metadata) } : {}),
      } as any
    case "session.tool.failed":
      return { _tag: "ToolFailed", messageId: d.assistantMessageID, callId: d.id, error: failure(d.error) }
    case "permission.asked":
      return { _tag: "PermissionAsked", ask: permissionAsk(d) } as any
    case "permission.replied":
      return { _tag: "PermissionResolved", requestId: d.requestID, decision: d.reply }
    case "form.created":
      return { _tag: "FormAsked", ask: formAsk(d.form) } as any
    case "form.replied":
      return { _tag: "FormResolved", formId: d.id, outcome: "answered" }
    case "form.cancelled":
      return { _tag: "FormResolved", formId: d.id, outcome: "dismissed" }
    case "session.usage.updated":
      return { _tag: "Usage", cost: d.cost ?? 0, tokens: tokens(d.tokens) }
    case "session.compaction.started":
      return { _tag: "CompactionStarted" }
    case "session.compaction.ended":
      return { _tag: "CompactionEnded", ok: true }
    case "session.compaction.failed":
      return { _tag: "CompactionEnded", ok: false }
    case "session.revert.staged":
      return {
        _tag: "RevertChanged",
        state: "staged",
        ...(d.revert?.messageID ? { messageId: d.revert.messageID } : {}),
      } as any
    case "session.revert.cleared":
      return { _tag: "RevertChanged", state: "cleared" }
    case "session.revert.committed":
      return { _tag: "RevertChanged", state: "committed" }
    case "experimental.job.updated":
      return d.info ? ({ _tag: "JobUpdated", job: job(d.info) } as any) : undefined
    default:
      return undefined
  }
}

/** An opencode job (`experimental.job.updated`) as the contract's `Job`. */
export const job = (info: any) => ({
  id: String(info.id),
  kind: String(info.kind ?? "unknown"),
  status: String(info.status ?? "running"),
  ...(info.title !== undefined ? { title: String(info.title) } : {}),
  startedAt: Number(info.time?.started ?? 0),
  ...(info.time?.completed !== undefined ? { endedAt: Number(info.time.completed) } : {}),
  ...(info.kind === "shell" && info.command !== undefined ? { command: String(info.command) } : {}),
  ...(info.kind === "subagent" && info.childSessionID !== undefined ? { childId: String(info.childSessionID) } : {}),
})

/** The tool whose calls carry the agent's plan (opencode's opt-in `todowrite`). */
export const TODO_TOOL = "todowrite"

/**
 * Deliberately dropped (no transcript meaning, or internal): step.first-token, step.streamed,
 * instructions.updated, tool.input.ended (ToolCalled carries the parsed input), session.viewed,
 * metadata.updated, permissions, usage.recorded, message.content.updated, inbox.delivery.changed,
 * forked/moved (later), shell.*, experimental.job.updated (ToolProgress/ToolSucceeded cover the tool),
 * and every non-session bus event (*.updated catalogs, project, vcs, pty).
 */
export const DROPPED = new Set([
  "session.step.first-token",
  "session.step.streamed",
  "session.instructions.updated",
  "session.tool.input.ended",
  "session.viewed",
  "session.metadata.updated",
  "session.permissions",
  "session.usage.recorded",
  "session.message.content.updated",
  "session.inbox.delivery.changed",
  "session.compaction.delta",
])

export interface Open {
  readonly parts: Map<string, any>
  readonly permissions: Map<string, any>
  readonly forms: Map<string, any>
  status: any
  usage: { cost: number; tokens: any } | null
  todos?: ReadonlyArray<{ content: string; status: string }>
  readonly jobs: Map<string, any>
  context?: { tokens: number; limit?: number; model?: string }
  revertedTo?: string
}

/**
 * The sessions an opencode event concerns: its own, and for a child's creation also its parent's (where it shows as
 * `ChildSession`). Engine-wide events (catalogs, project, vcs) concern none.
 */
export const sessionsOf = (e: OcEvent): ReadonlyArray<string> => {
  const d = e.data ?? {}
  const own = d.sessionID ?? d.form?.sessionID ?? d.info?.sessionID
  const ids: Array<string> = typeof own === "string" ? [own] : []
  if (e.type === "session.created" && typeof d.parentID === "string") ids.push(d.parentID)
  return ids
}

/** One per session: assigns (seq, live) and keeps what is open for Synced. */
export class Mapper {
  head = -1
  live = 0
  readonly open: Open = {
    parts: new Map(),
    permissions: new Map(),
    forms: new Map(),
    status: { _tag: "Idle" },
    usage: null,
    jobs: new Map(),
  }
  /** tool names by call id (the plan tool is found by its name), and the model of the running step */
  private readonly tools = new Map<string, string>()
  private model: string | undefined
  /** live events derived from the last pushed one (the plan, the context window), handed out by `pushAll` */
  private extras: Array<CodeEvent> = []
  /**
   * `contextLimit` answers a model's context window (Impact's catalogue), for `ContextUsage.limit`.
   */
  constructor(
    readonly sessionId: string,
    private readonly contextLimit: (model: string) => number | undefined = () => undefined,
  ) {}

  /** `push`, followed by the live events derived from it (`TodosUpdated`, `ContextUsage`). */
  pushAll(e: OcEvent, now: number): Array<CodeEnvelope> {
    this.extras = []
    const first = this.push(e, now)
    const derived = this.extras.map((event) => this.wrap(e, event, now, true))
    this.extras = []
    return first === undefined ? derived : [first, ...derived]
  }

  /** Feed one bus event (any session); returns the envelope for this session, if any. */
  push(e: OcEvent, now: number): CodeEnvelope | undefined {
    const d = e.data ?? {}
    // child sessions announce themselves in the parent's stream
    // child sessions announce themselves in the parent's stream; the event is durable in the CHILD's log, so in the
    // parent's stream it is live (it carries the parent's head, never a seq of its own)
    if (e.type === "session.created" && d.parentID === this.sessionId) {
      return this.wrap(
        e,
        {
          _tag: "ChildSession",
          childId: d.sessionID,
          title: d.title ?? "",
          ...(d.agent ? { agent: d.agent } : {}),
        } as any,
        now,
        true,
      )
    }
    const sid = d.sessionID ?? d.form?.sessionID
    if (sid !== this.sessionId) return undefined
    if (e.durable) {
      if (e.durable.seq <= this.head) return undefined // already applied (replay/live overlap)
      this.head = e.durable.seq
      this.live = 0
    }
    const ev = translate(e, this.sessionId)
    if (!ev) return undefined
    this.track(ev, now)
    return this.wrap(e, ev, now)
  }

  private wrap(e: OcEvent, event: CodeEvent, now: number, live = false): CodeEnvelope {
    const durable = e.durable !== undefined && !live
    return {
      sessionId: this.sessionId as any,
      seq: this.head,
      live: durable ? 0 : ++this.live,
      at: e.created ?? now,
      event,
    }
  }

  /**
   * Closes every open ask without the engine (the session was deleted or archived, and the engine dropped its asks
   * or never said so): the live `PermissionResolved` (`cancelled`) and `FormResolved` (`dismissed`) that say it.
   */
  dropAsks(now: number): Array<CodeEnvelope> {
    return this.closeAsks().map((event) => this.wrap({ type: "impactd.asks.dropped", created: now }, event, now, true))
  }

  /** Forgets the open asks; the events that resolve them. */
  private closeAsks(): Array<CodeEvent> {
    const o = this.open
    const events: Array<CodeEvent> = [
      ...[...o.permissions.keys()].map(
        (requestId) => ({ _tag: "PermissionResolved", requestId, decision: "cancelled" }) as CodeEvent,
      ),
      ...[...o.forms.keys()].map((formId) => ({ _tag: "FormResolved", formId, outcome: "dismissed" }) as CodeEvent),
    ]
    o.permissions.clear()
    o.forms.clear()
    return events
  }

  private track(ev: any, now: number) {
    const o = this.open
    const key = (k: string, m: string, p: number | string) => `${k}:${m}:${p}`
    switch (ev._tag) {
      case "TextStarted":
        o.parts.set(key("T", ev.messageId, ev.part), { _tag: "Text", messageId: ev.messageId, part: ev.part, text: "" })
        break
      case "TextDelta": {
        const p = o.parts.get(key("T", ev.messageId, ev.part))
        if (p) p.text += ev.delta
        break
      }
      case "TextEnded":
        o.parts.delete(key("T", ev.messageId, ev.part))
        break
      case "ReasoningStarted":
        o.parts.set(key("R", ev.messageId, ev.part), {
          _tag: "Reasoning",
          messageId: ev.messageId,
          part: ev.part,
          text: "",
        })
        break
      case "ReasoningDelta": {
        const p = o.parts.get(key("R", ev.messageId, ev.part))
        if (p) p.text += ev.delta
        break
      }
      case "ReasoningEnded":
        o.parts.delete(key("R", ev.messageId, ev.part))
        break
      case "ToolStarted":
        this.tools.set(ev.callId, ev.name)
        o.parts.set(key("C", ev.messageId, ev.callId), {
          _tag: "ToolInput",
          messageId: ev.messageId,
          callId: ev.callId,
          name: ev.name,
          text: "",
        })
        break
      case "ToolCalled": {
        const p = o.parts.get(key("C", ev.messageId, ev.callId))
        const todos = (ev.input as any)?.todos
        if (this.tools.get(ev.callId) === TODO_TOOL && Array.isArray(todos)) {
          o.todos = todos.map((t: any) => ({
            content: String(t?.content ?? ""),
            status: String(t?.status ?? "pending"),
          }))
          this.extras.push({ _tag: "TodosUpdated", todos: o.todos } as any)
        }
        o.parts.set(key("C", ev.messageId, ev.callId), {
          _tag: "ToolRunning",
          messageId: ev.messageId,
          callId: ev.callId,
          name: p?.name ?? "?",
        })
        break
      }
      case "ToolProgress": {
        const p = o.parts.get(key("C", ev.messageId, ev.callId))
        if (p) p.progress = ev.metadata
        break
      }
      case "ToolSucceeded":
      case "ToolFailed":
        o.parts.delete(key("C", ev.messageId, ev.callId))
        break
      case "PermissionAsked":
        o.permissions.set(ev.ask.requestId, ev.ask)
        break
      case "PermissionResolved":
        o.permissions.delete(ev.requestId)
        break
      case "FormAsked":
        o.forms.set(ev.ask.formId, ev.ask)
        break
      case "FormResolved":
        o.forms.delete(ev.formId)
        break
      case "Usage":
        o.usage = { cost: ev.cost, tokens: ev.tokens }
        break
      case "StepStarted":
        this.model = ev.model
        break
      case "JobUpdated":
        if (ev.job.status === "running") o.jobs.set(ev.job.id, ev.job)
        else o.jobs.delete(ev.job.id)
        break
      case "RevertChanged":
        o.revertedTo = ev.state === "staged" ? ev.messageId : undefined
        break
      case "StepEnded":
      case "StepFailed": {
        if (ev._tag === "StepEnded") {
          const t = ev.tokens
          const limit = this.model === undefined ? undefined : this.contextLimit(this.model)
          o.context = {
            tokens: t.input + t.cacheRead + t.cacheWrite + t.output,
            ...(limit === undefined ? {} : { limit }),
            ...(this.model === undefined ? {} : { model: this.model }),
          }
          this.extras.push({ _tag: "ContextUsage", context: o.context } as any)
        }
        // durable usage: a client that only replays the log still gets the session totals in Synced
        if (!ev.tokens && ev.cost === undefined) break
        const u = o.usage ?? { cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }
        const t = ev.tokens ?? {}
        o.usage = {
          cost: u.cost + (ev.cost ?? 0),
          tokens: Object.fromEntries(Object.entries(u.tokens).map(([k, v]) => [k, (v as number) + (t[k] ?? 0)])),
        }
        break
      }
      case "TurnStarted":
        o.status = { _tag: "Busy", since: now }
        break
      case "TurnEnded":
        o.status = { _tag: "Idle" }
        // a turn that ends drops whatever it left open (opencode ends parts before the terminal event); an ask it left
        // (a stopped turn: opencode drops it without a reply) is resolved live, `cancelled`/`dismissed`
        o.parts.clear()
        this.extras.push(...this.closeAsks())
        break
    }
  }

  synced(): CodeEnvelope {
    const o = this.open
    const asks = o.permissions.size + o.forms.size
    return {
      sessionId: this.sessionId as any,
      seq: this.head,
      live: ++this.live,
      at: Date.now(),
      event: {
        _tag: "Synced",
        head: this.head >= 0 ? this.head : null,
        open: [...o.parts.values()].map((p) => ({ ...p })),
        permissions: [...o.permissions.values()],
        forms: [...o.forms.values()],
        status: asks > 0 ? { _tag: "WaitingForYou", asks } : o.status,
        usage: o.usage,
        ...(o.todos === undefined ? {} : { todos: o.todos }),
        ...(o.jobs.size === 0 ? {} : { jobs: [...o.jobs.values()] }),
        ...(o.context === undefined ? {} : { context: o.context }),
        ...(o.revertedTo === undefined ? {} : { revertedTo: o.revertedTo }),
      } as any,
    }
  }
}
