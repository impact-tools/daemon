/**
 * Sketch of the Code-mode event protocol (impactd -> browser/TUI). Engine-neutral: nothing here names
 * opencode; `fromOpencode.ts` is the only place that knows its event names.
 *
 * Ordering and replay
 * - Every session is its own ordered stream. `seq` is the engine's durable per-session sequence
 *   (opencode: the aggregate seq of the session's durable log, 0-based, contiguous).
 * - A durable event carries the seq it was committed at. A live event (deltas, usage, asks, progress)
 *   carries the seq of the last durable event before it and `live` = its 1-based index after that seq.
 *   `(seq, live)` is a total order inside one daemon process.
 * - Reconnect: `SessionEvents({ after: lastDurableSeqApplied })` replays durable events with seq > after,
 *   then one `Synced` carrying everything live that is still open (partial text, pending asks, status,
 *   usage), then the live tail. Live events are never replayed: whatever they built is either superseded
 *   by a durable `*Ended` event or carried in `Synced.open`.
 */
import { Schema } from "effect"

export const SessionId = Schema.String.pipe(Schema.brand("Code.SessionId"))
export const MessageId = Schema.String.pipe(Schema.brand("Code.MessageId"))
export const CallId = Schema.String.pipe(Schema.brand("Code.CallId"))
export const RequestId = Schema.String.pipe(Schema.brand("Code.RequestId"))
export const FormId = Schema.String.pipe(Schema.brand("Code.FormId"))

export const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const Tokens = Schema.Struct({
  input: Schema.Int,
  output: Schema.Int,
  reasoning: Schema.Int,
  cacheRead: Schema.Int,
  cacheWrite: Schema.Int,
})

export const Failure = Schema.Struct({
  /** engine error class: "aborted", "permission.rejected", "provider", ... */
  type: Schema.String,
  message: Schema.String,
})

export const Delivery = Schema.Literals(["steer", "queue"])
export const ToolContent = Schema.Array(
  Schema.Union([
    Schema.TaggedStruct("Text", { text: Schema.String }),
    Schema.TaggedStruct("Media", { mime: Schema.String, uri: Schema.String }),
  ]),
)

export const FormField = Schema.Struct({
  key: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  kind: Schema.Literals(["string", "number", "integer", "boolean", "multiselect"]),
  options: Schema.optional(Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String, description: Schema.optional(Schema.String) }))),
  custom: Schema.optional(Schema.Boolean),
})
export const FormAnswer = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Array(Schema.String)]))

export const PermissionAsk = Schema.Struct({
  requestId: RequestId,
  /** tool call that asked, when a tool asked */
  callId: Schema.optional(CallId),
  messageId: Schema.optional(MessageId),
  action: Schema.String,
  resources: Schema.Array(Schema.String),
  /** what "always" would store; shown, never offered remotely (it widens a project-wide rule) */
  wouldSave: Schema.Array(Schema.String),
})

export const FormAsk = Schema.Struct({
  formId: FormId,
  callId: Schema.optional(CallId),
  messageId: Schema.optional(MessageId),
  title: Schema.String,
  kind: Schema.Literals(["question", "form"]),
  fields: Schema.Array(FormField),
})

/** Parts still streaming when a client (re)joins: the text so far, rebuilt by the daemon from deltas. */
export const OpenPart = Schema.TaggedUnion({
  Text: { messageId: MessageId, part: Schema.Int, text: Schema.String },
  Reasoning: { messageId: MessageId, part: Schema.Int, text: Schema.String },
  ToolInput: { messageId: MessageId, callId: CallId, name: Schema.String, text: Schema.String },
  ToolRunning: { messageId: MessageId, callId: CallId, name: Schema.String, progress: Schema.optional(Schema.Unknown) },
})

export const Status = Schema.TaggedUnion({
  Idle: {},
  Busy: { since: Schema.Number },
  Retrying: { attempt: Schema.Int, at: Schema.Number, message: Schema.String },
  WaitingForYou: { asks: Schema.Int },
})

export const CodeEvent = Schema.TaggedUnion({
  // --- session lifecycle (durable)
  SessionCreated: { title: Schema.String, directory: Schema.String, agent: Schema.optional(Schema.String), parentId: Schema.optional(SessionId) },
  SessionRenamed: { title: Schema.String },
  SessionArchived: { archived: Schema.Boolean },
  SessionDeleted: {},
  /** a subagent started: the client opens SessionEvents for `childId` when it shows it */
  ChildSession: { childId: SessionId, title: Schema.String, agent: Schema.optional(Schema.String) },
  AgentSelected: { agent: Schema.String },
  ModelSelected: { provider: Schema.String, model: Schema.String, variant: Schema.optional(Schema.String) },

  // --- user input (durable)
  UserQueued: { messageId: MessageId, text: Schema.String, delivery: Delivery, files: Schema.optional(Schema.Array(Schema.String)) },
  UserDelivered: { messageId: MessageId },
  UserCancelled: { messageId: MessageId },
  /** engine-written notices that read like user turns (restart resume, background results) */
  Notice: { kind: Schema.String, text: Schema.String },

  // --- turn (durable)
  TurnStarted: {},
  TurnEnded: {
    outcome: Schema.Literals(["succeeded", "failed", "interrupted"]),
    /** interrupted: "user" (Stop), "shutdown" (daemon stopped, also a dismissed question) */
    reason: Schema.optional(Schema.String),
    error: Schema.optional(Failure),
  },
  StepStarted: { messageId: MessageId, agent: Schema.String, provider: Schema.String, model: Schema.String },
  StepEnded: { messageId: MessageId, finish: Schema.String, tokens: Tokens, cost: Schema.optional(Schema.Number), files: Schema.Array(Schema.String) },
  StepFailed: { messageId: MessageId, error: Failure, tokens: Schema.optional(Tokens), cost: Schema.optional(Schema.Number) },
  RetryScheduled: { attempt: Schema.Int, at: Schema.Number, message: Schema.String },

  // --- assistant content
  TextStarted: { messageId: MessageId, part: Schema.Int },
  /** live */
  TextDelta: { messageId: MessageId, part: Schema.Int, delta: Schema.String },
  /** durable; `text` is authoritative and replaces whatever the deltas built (also on Stop: partial text) */
  TextEnded: { messageId: MessageId, part: Schema.Int, text: Schema.String },
  ReasoningStarted: { messageId: MessageId, part: Schema.Int },
  ReasoningDelta: { messageId: MessageId, part: Schema.Int, delta: Schema.String },
  ReasoningEnded: { messageId: MessageId, part: Schema.Int, text: Schema.String },

  // --- tools
  ToolStarted: { messageId: MessageId, callId: CallId, name: Schema.String },
  /** live; opencode 2.4.3 never emits it (gap) */
  ToolInputDelta: { messageId: MessageId, callId: CallId, delta: Schema.String },
  ToolCalled: { messageId: MessageId, callId: CallId, input: Schema.Unknown, providerExecuted: Schema.Boolean },
  /** live */
  ToolProgress: { messageId: MessageId, callId: CallId, metadata: Schema.Unknown },
  ToolSucceeded: { messageId: MessageId, callId: CallId, content: ToolContent, metadata: Schema.optional(Schema.Unknown) },
  ToolFailed: { messageId: MessageId, callId: CallId, error: Failure },

  // --- asks (live in opencode; snapshot on (re)join)
  PermissionAsked: { ask: PermissionAsk },
  PermissionResolved: { requestId: RequestId, decision: Schema.Literals(["once", "always", "reject", "cancelled"]) },
  FormAsked: { ask: FormAsk },
  FormResolved: { formId: FormId, outcome: Schema.Literals(["answered", "dismissed"]) },

  // --- accounting and status (live)
  Usage: { cost: Schema.Number, tokens: Tokens },
  StatusChanged: { status: Status },

  // --- compaction and revert (durable)
  CompactionStarted: {},
  CompactionEnded: { ok: Schema.Boolean },
  RevertChanged: { state: Schema.Literals(["staged", "cleared", "committed"]) },

  // --- stream control
  /** end of replay: everything after is live; `open` restores streaming parts and asks */
  Synced: {
    head: Schema.NullOr(Seq),
    open: Schema.Array(OpenPart),
    permissions: Schema.Array(PermissionAsk),
    forms: Schema.Array(FormAsk),
    status: Status,
    usage: Schema.NullOr(Schema.Struct({ cost: Schema.Number, tokens: Tokens })),
  },
  /** the client's cursor is ahead of the daemon's store (store reset or another machine): drop state, rejoin from null */
  Reset: { head: Schema.NullOr(Seq) },
})
export type CodeEvent = typeof CodeEvent.Type

export const CodeEnvelope = Schema.Struct({
  sessionId: SessionId,
  /** durable: the event's seq; live: the last durable seq before it (-1 before the first) */
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  /** 0 for durable events, n for the nth live event after `seq` */
  live: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** engine time, ms since epoch */
  at: Schema.Number,
  event: CodeEvent,
})
export type CodeEnvelope = typeof CodeEnvelope.Type
