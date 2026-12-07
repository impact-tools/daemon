/**
 * The RPC surface impactd serves over the E2E channel (browser and TUI are both clients): Effect RPC
 * over the relay's encrypted frames. Terminal bytes travel in their own binary frames later.
 *
 * Which of these a daemon serves is announced in `Info.capabilities` (`Capabilities.ts`): a client
 * checks the capability of an RPC before calling it, never a version number. Payloads and successes
 * only ever gain optional fields; an RPC is never renamed or removed (`CodeEvent.ts`, "Two releases").
 * That holds only with `RpcSerialization.layerSchemaBinary()` in its default mode: with `fingerprintPayloads`
 * a reader refuses a payload that gained even an absent optional field, so the channel never turns it on.
 */
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

import {
  CodeEnvelope,
  Delivery,
  FormAnswer,
  FormAsk,
  FormId,
  PermissionAsk,
  RequestId,
  Seq,
  SessionId,
  Status,
  Tokens,
} from "./CodeEvent.ts";

export class SessionNotFound extends Schema.TaggedError<SessionNotFound, { readonly brand: unique symbol }>()(
  "SessionNotFound",
  {
    sessionId: SessionId,
  },
) {}

/** The ask was answered, dismissed or cancelled before this reply arrived. */
export class AskGone extends Schema.TaggedError<AskGone, { readonly brand: unique symbol }>()("AskGone", {
  id: Schema.String,
}) {}

/**
 * The ask is still open, but `shownHash` isn't the hash of what the daemon asked: the reply answered
 * something else (a stale or tampered view), so nothing was decided. Show the ask again.
 */
export class AskChanged extends Schema.TaggedError<AskChanged, { readonly brand: unique symbol }>()("AskChanged", {
  id: Schema.String,
}) {}

/** A path outside the machine's allowed roots (`config.roots`, by default the home directory). */
export class PathRefused extends Schema.TaggedError<PathRefused, { readonly brand: unique symbol }>()("PathRefused", {
  path: Schema.String,
  reason: Schema.String,
}) {}

export class EngineFailed extends Schema.TaggedError<EngineFailed, { readonly brand: unique symbol }>()(
  "EngineFailed",
  { message: Schema.String },
) {}

/** The terminal is off on this machine (the MVP never turns it on; `terminal.v1` is then not announced). */
export class TerminalOff extends Schema.TaggedError<TerminalOff, { readonly brand: unique symbol }>()("TerminalOff", {
  message: Schema.String,
}) {}

/** The agents a session runs as: `build` changes the project, `plan` only reads and proposes. */
export const CODE_AGENTS = ["build", "plan"] as const;
export const CodeAgent = Schema.Literals(CODE_AGENTS);
export type CodeAgent = typeof CodeAgent.Type;

/**
 * What the agent may do without asking. `ask` (the default): it asks before editing or running anything
 * beyond reading the project; `auto-edit`: it edits the project by itself and still asks before a shell
 * command. Full access is not in the protocol yet: it ships reader-first, as a new value.
 */
export const PERMISSION_MODES = ["ask", "auto-edit"] as const;
export const PermissionMode = Schema.Literals(PERMISSION_MODES);
export type PermissionMode = typeof PermissionMode.Type;

export const SessionSummary = Schema.Struct({
  id: SessionId,
  title: Schema.String,
  directory: Schema.String,
  parentId: Schema.optional(SessionId),
  status: Status,
  /** the session's mode, set with `SessionSetMode`; new sessions start in `Info.permissionMode` */
  permissionMode: PermissionMode,
  updatedAt: Schema.Finite,
  cost: Schema.Finite,
  tokens: Tokens,
  /** durable head, so a list view knows whether its cached transcript is current */
  head: Schema.NullOr(Seq),
});
export type SessionSummary = typeof SessionSummary.Type;

/** A page of a list, with the cursor of the next one (`null` on the last page). */
export const Page = <A extends Schema.Top>(item: A) =>
  Schema.Struct({ items: Schema.Array(item), next: Schema.NullOr(Schema.String) });

/**
 * A project the daemon knows. `id` is an opaque hash of its path and `name` its folder's basename: the
 * web puts only `id` in an address, never the path.
 */
export const Project = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  directory: Schema.String,
  vcs: Schema.NullOr(Schema.String),
});
export type Project = typeof Project.Type;

export const DaemonInfo = Schema.Struct({
  daemonVersion: Schema.String,
  engine: Schema.Struct({ name: Schema.String, version: Schema.String }),
  /** what this daemon serves (`Capabilities.ts`); unknown strings are another release's and are ignored */
  capabilities: Schema.Array(Schema.String),
  projects: Schema.Array(Project),
  /** the mode a new session starts in, the machine's setting */
  permissionMode: PermissionMode,
});
export type DaemonInfo = typeof DaemonInfo.Type;

export const FsEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  kind: Schema.Literals(["file", "dir", "symlink"]),
  size: Schema.optional(Schema.Int),
});
export type FsEntry = typeof FsEntry.Type;

export const VcsFile = Schema.Struct({
  path: Schema.String,
  status: Schema.Literals(["added", "modified", "deleted", "renamed", "untracked"]),
  additions: Schema.optional(Schema.Int),
  deletions: Schema.optional(Schema.Int),
});
export type VcsFile = typeof VcsFile.Type;

export class CodeRpcs extends RpcGroup.make(
  Rpc.make("Info", { success: DaemonInfo }),

  // --- sessions
  Rpc.make("SessionsList", {
    payload: {
      directory: Schema.optional(Schema.String),
      cursor: Schema.optional(Schema.String),
      limit: Schema.optional(Schema.Int),
    },
    success: Page(SessionSummary),
  }),
  /** `model` is an Impact model id (as `/v1/models` lists it); the daemon picks the engine's provider. */
  Rpc.make("SessionsCreate", {
    payload: {
      directory: Schema.String,
      title: Schema.optional(Schema.String),
      agent: Schema.optional(CodeAgent),
      model: Schema.optional(Schema.String),
    },
    success: SessionSummary,
    error: PathRefused,
  }),
  Rpc.make("SessionRename", { payload: { sessionId: SessionId, title: Schema.String }, error: SessionNotFound }),
  Rpc.make("SessionArchive", { payload: { sessionId: SessionId, archived: Schema.Boolean }, error: SessionNotFound }),
  /** The session's permission mode from now on; asks already open keep waiting for an answer. */
  Rpc.make("SessionSetMode", { payload: { sessionId: SessionId, mode: PermissionMode }, error: SessionNotFound }),
  /**
   * Send a message. `clientMessageId` makes retries after a reconnect safe (opencode's prompt `id`:
   * the same id returns the original item). steer = before the agent's next model call (a running
   * text-only step is not cut short); queue = after the current work. `model` (an Impact model id) and
   * `agent` switch the session from this message on; left out, the session keeps its own.
   */
  Rpc.make("SessionPrompt", {
    payload: {
      sessionId: SessionId,
      clientMessageId: Schema.String,
      text: Schema.String,
      files: Schema.optional(Schema.Array(Schema.String)),
      delivery: Schema.optional(Delivery),
      model: Schema.optional(Schema.String),
      agent: Schema.optional(CodeAgent),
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
  Rpc.make("SessionCancelMessage", {
    payload: { sessionId: SessionId, messageId: Schema.String },
    error: SessionNotFound,
  }),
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
  /** `shownHash` is `askHash` (`Capabilities.ts`) of the ask as the client showed it. */
  Rpc.make("PermissionReply", {
    payload: {
      sessionId: SessionId,
      requestId: RequestId,
      decision: Schema.Literals(["once", "reject"]),
      message: Schema.optional(Schema.String),
      shownHash: Schema.String,
    },
    error: Schema.Union([SessionNotFound, AskGone, AskChanged]),
  }),
  Rpc.make("FormReply", {
    payload: { sessionId: SessionId, formId: FormId, answer: FormAnswer },
    error: Schema.Union([SessionNotFound, AskGone]),
  }),
  Rpc.make("FormDismiss", {
    payload: { sessionId: SessionId, formId: FormId, message: Schema.optional(Schema.String) },
    error: Schema.Union([SessionNotFound, AskGone]),
  }),

  // --- read-only workspace, inside the machine's allowed roots
  Rpc.make("FsList", {
    payload: { directory: Schema.String, path: Schema.String },
    success: Schema.Array(FsEntry),
    error: PathRefused,
  }),
  Rpc.make("FsRead", {
    payload: {
      directory: Schema.String,
      path: Schema.String,
      offset: Schema.optional(Schema.Int),
      limit: Schema.optional(Schema.Int),
    },
    success: Schema.Struct({
      text: Schema.NullOr(Schema.String),
      binary: Schema.Boolean,
      size: Schema.Int,
      truncated: Schema.Boolean,
    }),
    error: PathRefused,
  }),
  Rpc.make("FsFind", {
    payload: { directory: Schema.String, query: Schema.String, limit: Schema.optional(Schema.Int) },
    success: Schema.Array(Schema.String),
    error: PathRefused,
  }),
  Rpc.make("VcsStatus", {
    payload: { directory: Schema.String },
    success: Schema.Struct({ branch: Schema.NullOr(Schema.String), files: Schema.Array(VcsFile) }),
    error: PathRefused,
  }),
  Rpc.make("VcsDiff", {
    payload: { directory: Schema.String, path: Schema.optional(Schema.String) },
    success: Schema.String,
    error: PathRefused,
  }),

  // --- terminal (after the MVP; bytes go in binary frames keyed by terminalId, not through these RPCs)
  Rpc.make("TerminalOpen", {
    payload: { directory: Schema.String, cols: Schema.Int, rows: Schema.Int, cursor: Schema.optional(Schema.Int) },
    success: Schema.Struct({ terminalId: Schema.String, cursor: Schema.Int }),
    error: Schema.Union([PathRefused, TerminalOff]),
  }),
  Rpc.make("TerminalWrite", { payload: { terminalId: Schema.String, data: Schema.Uint8Array }, error: TerminalOff }),
  Rpc.make("TerminalResize", {
    payload: { terminalId: Schema.String, cols: Schema.Int, rows: Schema.Int },
    error: TerminalOff,
  }),
  Rpc.make("TerminalClose", { payload: { terminalId: Schema.String }, error: TerminalOff }),
) {}

/** The tag of an RPC in {@link CodeRpcs}. */
export type CodeRpcTag = RpcGroup.Rpcs<typeof CodeRpcs>["_tag"];
