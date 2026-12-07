/**
 * Sketch of the RPC surface impactd serves over the E2E channel (browser and TUI are both clients).
 * Effect RPC over the relay's encrypted frames; terminal bytes travel in their own binary frames later.
 */
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { CodeEnvelope, Delivery, FormAnswer, FormAsk, FormId, PermissionAsk, RequestId, Seq, SessionId, Status, Tokens } from "./CodeEvent.ts"

export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()("SessionNotFound", { sessionId: SessionId }) {}
export class AskGone extends Schema.TaggedError<AskGone>()("AskGone", { id: Schema.String }) {}
export class PathRefused extends Schema.TaggedError<PathRefused>()("PathRefused", { path: Schema.String, reason: Schema.String }) {}
export class EngineFailed extends Schema.TaggedError<EngineFailed>()("EngineFailed", { message: Schema.String }) {}

export const SessionSummary = Schema.Struct({
  id: SessionId,
  title: Schema.String,
  directory: Schema.String,
  parentId: Schema.optional(SessionId),
  status: Status,
  updatedAt: Schema.Number,
  cost: Schema.Number,
  tokens: Tokens,
  /** durable head, so a list view knows whether its cached transcript is current */
  head: Schema.NullOr(Seq),
})

export const Page = <A extends Schema.Top>(item: A) => Schema.Struct({ items: Schema.Array(item), next: Schema.NullOr(Schema.String) })

export const FsEntry = Schema.Struct({ name: Schema.String, path: Schema.String, kind: Schema.Literals(["file", "dir", "symlink"]), size: Schema.optional(Schema.Int) })
export const VcsFile = Schema.Struct({ path: Schema.String, status: Schema.Literals(["added", "modified", "deleted", "renamed", "untracked"]), additions: Schema.optional(Schema.Int), deletions: Schema.optional(Schema.Int) })

export class CodeRpcs extends RpcGroup.make(
  Rpc.make("Info", {
    success: Schema.Struct({
      daemonVersion: Schema.String,
      engine: Schema.Struct({ name: Schema.String, version: Schema.String }),
      capabilities: Schema.Array(Schema.String),
      projects: Schema.Array(Schema.Struct({ directory: Schema.String, vcs: Schema.NullOr(Schema.String) })),
    }),
  }),

  // --- sessions
  Rpc.make("SessionsList", {
    payload: { directory: Schema.optional(Schema.String), cursor: Schema.optional(Schema.String), limit: Schema.optional(Schema.Int) },
    success: Page(SessionSummary),
  }),
  Rpc.make("SessionsCreate", {
    payload: { directory: Schema.String, title: Schema.optional(Schema.String), agent: Schema.optional(Schema.String), model: Schema.optional(Schema.String) },
    success: SessionSummary,
    error: PathRefused,
  }),
  Rpc.make("SessionRename", { payload: { sessionId: SessionId, title: Schema.String }, error: SessionNotFound }),
  Rpc.make("SessionArchive", { payload: { sessionId: SessionId, archived: Schema.Boolean }, error: SessionNotFound }),
  /**
   * Send a message. `clientMessageId` makes retries after a reconnect safe (opencode's prompt `id`:
   * the same id returns the original item). steer = before the agent's next model call (a running
   * text-only step is not cut short); queue = after the current work.
   */
  Rpc.make("SessionPrompt", {
    payload: {
      sessionId: SessionId,
      clientMessageId: Schema.String,
      text: Schema.String,
      files: Schema.optional(Schema.Array(Schema.String)),
      delivery: Schema.optional(Delivery),
    },
    success: Schema.Struct({ messageId: Schema.String }),
    error: Schema.Union([SessionNotFound, EngineFailed]),
  }),
  /** Stop. `thenSteer` (opencode interrupt?resume=true) runs pending steer messages right away; queued ones keep waiting. */
  Rpc.make("SessionStop", {
    payload: { sessionId: SessionId, thenSteer: Schema.optional(Schema.Boolean) },
    success: Schema.Struct({ stopped: Schema.Boolean }),
    error: SessionNotFound,
  }),
  Rpc.make("SessionCancelMessage", { payload: { sessionId: SessionId, messageId: Schema.String }, error: SessionNotFound }),
  /** The transcript stream: replay after `after`, then Synced, then live. */
  Rpc.make("SessionEvents", {
    payload: { sessionId: SessionId, after: Schema.NullOr(Seq) },
    success: CodeEnvelope,
    error: SessionNotFound,
    stream: true,
  }),
  /** All open asks across sessions, for the "needs you" badge without opening every stream. */
  Rpc.make("AsksPending", {
    success: Schema.Struct({ permissions: Schema.Array(PermissionAsk), forms: Schema.Array(FormAsk) }),
  }),

  // --- asks. No "always" from a remote client: in opencode it writes a project-wide saved rule.
  Rpc.make("PermissionReply", {
    payload: { sessionId: SessionId, requestId: RequestId, decision: Schema.Literals(["once", "reject"]), message: Schema.optional(Schema.String), shownHash: Schema.String },
    error: Schema.Union([SessionNotFound, AskGone]),
  }),
  Rpc.make("FormReply", { payload: { sessionId: SessionId, formId: FormId, answer: FormAnswer }, error: Schema.Union([SessionNotFound, AskGone]) }),
  Rpc.make("FormDismiss", { payload: { sessionId: SessionId, formId: FormId, message: Schema.optional(Schema.String) }, error: Schema.Union([SessionNotFound, AskGone]) }),

  // --- read-only workspace
  Rpc.make("FsList", { payload: { directory: Schema.String, path: Schema.String }, success: Schema.Array(FsEntry), error: PathRefused }),
  Rpc.make("FsRead", {
    payload: { directory: Schema.String, path: Schema.String, offset: Schema.optional(Schema.Int), limit: Schema.optional(Schema.Int) },
    success: Schema.Struct({ text: Schema.NullOr(Schema.String), binary: Schema.Boolean, size: Schema.Int, truncated: Schema.Boolean }),
    error: PathRefused,
  }),
  Rpc.make("FsFind", { payload: { directory: Schema.String, query: Schema.String, limit: Schema.optional(Schema.Int) }, success: Schema.Array(Schema.String), error: PathRefused }),
  Rpc.make("VcsStatus", {
    payload: { directory: Schema.String },
    success: Schema.Struct({ branch: Schema.NullOr(Schema.String), files: Schema.Array(VcsFile) }),
    error: PathRefused,
  }),
  Rpc.make("VcsDiff", { payload: { directory: Schema.String, path: Schema.optional(Schema.String) }, success: Schema.String, error: PathRefused }),

  // --- terminal (phase 2; bytes go in binary frames keyed by terminalId, not through these RPCs)
  Rpc.make("TerminalOpen", {
    payload: { directory: Schema.String, cols: Schema.Int, rows: Schema.Int, cursor: Schema.optional(Schema.Int) },
    success: Schema.Struct({ terminalId: Schema.String, cursor: Schema.Int }),
    error: PathRefused,
  }),
  Rpc.make("TerminalWrite", { payload: { terminalId: Schema.String, data: Schema.Uint8Array } }),
  Rpc.make("TerminalResize", { payload: { terminalId: Schema.String, cols: Schema.Int, rows: Schema.Int } }),
  Rpc.make("TerminalClose", { payload: { terminalId: Schema.String } }),
) {}
