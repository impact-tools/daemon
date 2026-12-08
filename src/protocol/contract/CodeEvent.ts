/**
 * The Code-mode event protocol (impactd -> browser/TUI). Engine-neutral: nothing here names
 * opencode; the daemon's `fromOpencode.ts` is the only place that knows its event names.
 *
 * This directory is the contract's source of truth. impactd keeps a byte-for-byte copy
 * (`src/protocol/contract/`, `bun run contract:sync` there), so these files import nothing but
 * `effect` and each other.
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
 *
 * Two releases at once: daemons in the wild update slowly, so one web release reads events of many
 * daemon versions. A new event variant, field or enum value ships first in a release whose decoders
 * accept it, then in the daemon; fields only ever gain optional siblings, and no tag or field is
 * renamed or removed. An event whose tag this release doesn't know decodes as {@link UnknownEvent}
 * instead of failing the stream.
 */
import { Schema, SchemaTransformation } from "effect";

export const SessionId = Schema.String.pipe(Schema.brand("Code.SessionId"));
export type SessionId = typeof SessionId.Type;
export const MessageId = Schema.String.pipe(Schema.brand("Code.MessageId"));
export type MessageId = typeof MessageId.Type;
export const CallId = Schema.String.pipe(Schema.brand("Code.CallId"));
export type CallId = typeof CallId.Type;
export const RequestId = Schema.String.pipe(Schema.brand("Code.RequestId"));
export type RequestId = typeof RequestId.Type;
export const FormId = Schema.String.pipe(Schema.brand("Code.FormId"));
export type FormId = typeof FormId.Type;

export const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Tokens = Schema.Struct({
  input: Schema.Int,
  output: Schema.Int,
  reasoning: Schema.Int,
  cacheRead: Schema.Int,
  cacheWrite: Schema.Int,
});
export type Tokens = typeof Tokens.Type;

export const Failure = Schema.Struct({
  /** engine error class: "aborted", "permission.rejected", "provider", ... */
  type: Schema.String,
  message: Schema.String,
});
export type Failure = typeof Failure.Type;

/** steer = before the agent's next model call; queue = after the current work. */
export const Delivery = Schema.Literals(["steer", "queue"]);
export type Delivery = typeof Delivery.Type;

export const ToolContent = Schema.Array(
  Schema.Union([
    Schema.TaggedStruct("Text", { text: Schema.String }),
    Schema.TaggedStruct("Media", { mime: Schema.String, uri: Schema.String }),
  ]),
);

export const FormField = Schema.Struct({
  key: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  kind: Schema.Literals(["string", "number", "integer", "boolean", "multiselect"]),
  options: Schema.optional(
    Schema.Array(
      Schema.Struct({ value: Schema.String, label: Schema.String, description: Schema.optional(Schema.String) }),
    ),
  ),
  custom: Schema.optional(Schema.Boolean),
});

export const FormAnswer = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Array(Schema.String)]),
);
export type FormAnswer = typeof FormAnswer.Type;

/**
 * A tool or the engine asks to do something the session's permission mode doesn't allow by itself.
 * A reply names the hash of what was shown (`askHash` in `Capabilities.ts`).
 */
export const PermissionAsk = Schema.Struct({
  requestId: RequestId,
  /** tool call that asked, when a tool asked */
  callId: Schema.optional(CallId),
  messageId: Schema.optional(MessageId),
  action: Schema.String,
  resources: Schema.Array(Schema.String),
  /** what "always" would store; shown, never offered remotely (it widens a project-wide rule) */
  wouldSave: Schema.Array(Schema.String),
});
export type PermissionAsk = typeof PermissionAsk.Type;

export const FormAsk = Schema.Struct({
  formId: FormId,
  callId: Schema.optional(CallId),
  messageId: Schema.optional(MessageId),
  title: Schema.String,
  kind: Schema.Literals(["question", "form"]),
  fields: Schema.Array(FormField),
});
export type FormAsk = typeof FormAsk.Type;

/** Parts still streaming when a client (re)joins: the text so far, rebuilt by the daemon from deltas. */
export const OpenPart = Schema.TaggedUnion({
  Text: { messageId: MessageId, part: Schema.Int, text: Schema.String },
  Reasoning: { messageId: MessageId, part: Schema.Int, text: Schema.String },
  ToolInput: { messageId: MessageId, callId: CallId, name: Schema.String, text: Schema.String },
  ToolRunning: { messageId: MessageId, callId: CallId, name: Schema.String, progress: Schema.optional(Schema.Unknown) },
});
export type OpenPart = typeof OpenPart.Type;

export const Status = Schema.TaggedUnion({
  Idle: {},
  Busy: { since: Schema.Finite },
  Retrying: { attempt: Schema.Int, at: Schema.Finite, message: Schema.String },
  WaitingForYou: { asks: Schema.Int },
});
export type Status = typeof Status.Type;

/**
 * One item of the agent's working plan (opencode's `todowrite`). `status` is `pending`, `in_progress`, `completed` or
 * `cancelled` today; a reader shows any other value as it is.
 */
export const Todo = Schema.Struct({ content: Schema.String, status: Schema.String });
export type Todo = typeof Todo.Type;

/**
 * Work a session runs in the background (a shell, a subagent): `kind` is `shell`, `subagent`, … and `status` is
 * `running`, `completed`, `error` or `cancelled` today; a reader shows other values as they are.
 */
export const Job = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  title: Schema.optional(Schema.String),
  startedAt: Schema.Finite,
  endedAt: Schema.optional(Schema.Finite),
  /** a shell job's command */
  command: Schema.optional(Schema.String),
  /** a subagent job's session (open its `SessionEvents` to follow it) */
  childId: Schema.optional(SessionId),
});
export type Job = typeof Job.Type;

/** How full the model's context window is: `tokens` the last step sent and kept, `limit` the model's window. */
export const ContextWindow = Schema.Struct({
  tokens: Schema.Int,
  limit: Schema.optional(Schema.Int),
  model: Schema.optional(Schema.String),
});
export type ContextWindow = typeof ContextWindow.Type;

export const CodeEvent = Schema.TaggedUnion({
  // --- session lifecycle (durable)
  SessionCreated: {
    title: Schema.String,
    directory: Schema.String,
    agent: Schema.optional(Schema.String),
    parentId: Schema.optional(SessionId),
  },
  SessionRenamed: { title: Schema.String },
  SessionArchived: { archived: Schema.Boolean },
  SessionDeleted: {},
  /** a subagent started: the client opens SessionEvents for `childId` when it shows it */
  ChildSession: { childId: SessionId, title: Schema.String, agent: Schema.optional(Schema.String) },
  AgentSelected: { agent: Schema.String },
  ModelSelected: { provider: Schema.String, model: Schema.String, variant: Schema.optional(Schema.String) },

  // --- user input (durable)
  UserQueued: {
    messageId: MessageId,
    text: Schema.String,
    delivery: Delivery,
    files: Schema.optional(Schema.Array(Schema.String)),
  },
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
  StepEnded: {
    messageId: MessageId,
    finish: Schema.String,
    tokens: Tokens,
    cost: Schema.optional(Schema.Finite),
    files: Schema.Array(Schema.String),
  },
  StepFailed: {
    messageId: MessageId,
    error: Failure,
    tokens: Schema.optional(Tokens),
    cost: Schema.optional(Schema.Finite),
  },
  RetryScheduled: { attempt: Schema.Int, at: Schema.Finite, message: Schema.String },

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
  /**
   * `input`, like every `Schema.Unknown` of a tool event (`ToolProgress.metadata`, `ToolSucceeded.metadata`,
   * `ToolRunning.progress`), is a JSON value: no `undefined` members. The daemon normalizes it (a JSON round
   * trip) before it emits, or the channel's codec refuses the event.
   */
  ToolCalled: { messageId: MessageId, callId: CallId, input: Schema.Unknown, providerExecuted: Schema.Boolean },
  /** live */
  ToolProgress: { messageId: MessageId, callId: CallId, metadata: Schema.Unknown },
  ToolSucceeded: {
    messageId: MessageId,
    callId: CallId,
    content: ToolContent,
    metadata: Schema.optional(Schema.Unknown),
  },
  ToolFailed: { messageId: MessageId, callId: CallId, error: Failure },

  // --- asks (live in opencode; snapshot on (re)join)
  PermissionAsked: { ask: PermissionAsk },
  PermissionResolved: {
    requestId: RequestId,
    decision: Schema.Literals(["once", "always", "reject", "cancelled"]),
  },
  FormAsked: { ask: FormAsk },
  FormResolved: { formId: FormId, outcome: Schema.Literals(["answered", "dismissed"]) },

  // --- accounting and status (live)
  Usage: { cost: Schema.Finite, tokens: Tokens },
  StatusChanged: { status: Status },

  // --- compaction and revert (durable)
  CompactionStarted: {},
  CompactionEnded: { ok: Schema.Boolean },
  /** `messageId`: the message the session was rewound to (staged), absent on older daemons */
  RevertChanged: { state: Schema.Literals(["staged", "cleared", "committed"]), messageId: Schema.optional(MessageId) },

  // --- the agent's plan, background work and context window (live; the latest of each is in `Synced`)
  /** the whole list, replacing the previous one */
  TodosUpdated: { todos: Schema.Array(Todo) },
  JobUpdated: { job: Job },
  ContextUsage: { context: ContextWindow },

  // --- stream control
  /** end of replay: everything after is live; `open` restores streaming parts and asks */
  Synced: {
    head: Schema.NullOr(Seq),
    open: Schema.Array(OpenPart),
    permissions: Schema.Array(PermissionAsk),
    forms: Schema.Array(FormAsk),
    status: Status,
    usage: Schema.NullOr(Schema.Struct({ cost: Schema.Finite, tokens: Tokens })),
    /** the latest `TodosUpdated` (absent from older daemons, or before the agent made a plan) */
    todos: Schema.optional(Schema.Array(Todo)),
    /** background jobs still running */
    jobs: Schema.optional(Schema.Array(Job)),
    /** the latest `ContextUsage` */
    context: Schema.optional(ContextWindow),
    /** the message the session is rewound to, while a revert is staged */
    revertedTo: Schema.optional(MessageId),
  },
  /** the client's cursor is ahead of the daemon's store (store reset or another machine): drop state, rejoin from null */
  Reset: { head: Schema.NullOr(Seq) },
});
export type CodeEvent = typeof CodeEvent.Type;

/** Every event tag this release knows. */
export const CODE_EVENT_TAGS: ReadonlySet<string> = new Set(Object.keys(CodeEvent.cases));

/**
 * An event this release can't read: a tag a newer daemon added, or a known tag whose shape changed (a
 * new member of a nested union or literal, from a daemon newer than this tab's bundle or after the web
 * was rolled back). Its fields are kept as they came, undecoded. The web shows it as a removed-content
 * notice and the stream goes on, so one unreadable event never ends a transcript. An event without a
 * tag still fails.
 */
export const UnknownEvent = Schema.StructWithRest(Schema.Struct({ _tag: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
export type UnknownEvent = typeof UnknownEvent.Type;

const isCodeEvent = Schema.is(CodeEvent);

/**
 * Narrows an envelope's event to the variants this release reads: false for an {@link UnknownEvent}, a
 * known tag with a shape this release can't read included.
 */
export const isKnownCodeEvent = (event: CodeEvent | UnknownEvent): event is CodeEvent =>
  CODE_EVENT_TAGS.has(event._tag) && isCodeEvent(event);

/**
 * An envelope's event: a {@link CodeEvent}, or an {@link UnknownEvent} from a newer daemon. On the wire
 * it is one JSON value in every serialization. The channel's binary codec writes a union by its
 * layout, so an older reader would fail on a variant it lacks; as JSON, the reader decodes what it
 * gets with its own union, and a new variant lands in `UnknownEvent`.
 */
export const EnvelopeEvent = Schema.Json.pipe(
  Schema.decodeTo(
    Schema.toCodecJson(Schema.Union([CodeEvent, UnknownEvent])),
    SchemaTransformation.passthrough({ strict: false }),
  ),
);

export const CodeEnvelope = Schema.Struct({
  sessionId: SessionId,
  /** durable: the event's seq; live: the last durable seq before it (-1 before the first) */
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  /** 0 for durable events, n for the nth live event after `seq` */
  live: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** engine time, ms since epoch */
  at: Schema.Finite,
  /** a known event, or an {@link UnknownEvent} from a newer daemon (check with {@link isKnownCodeEvent}) */
  event: EnvelopeEvent,
});
export type CodeEnvelope = typeof CodeEnvelope.Type;
