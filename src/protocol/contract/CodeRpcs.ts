/**
 * The RPC surface impactd serves over the E2E channel (browser and TUI are both clients): Effect RPC
 * over the relay's encrypted frames. A terminal's bytes travel through the `TerminalAttach` stream.
 *
 * Which of these a daemon serves is announced in `Info.capabilities` (`Capabilities.ts`): a client
 * checks the capability of an RPC before calling it, never a version number. Payloads and successes
 * only ever gain optional fields; an RPC is never renamed or removed (`CodeEvent.ts`, "Two releases").
 * That holds only with `RpcSerialization.layerSchemaBinary()` in its default mode: with `fingerprintPayloads`
 * a reader refuses a payload that gained even an absent optional field, so the channel never turns it on.
 *
 * Reads that a client keeps (projects, workspaces, sessions, asks, git status, terminals) reach the web by
 * replication from the daemon (the machine's Zero tables); the RPCs here are commands, and the reads a client asks for
 * once (a diff, a file, a branch list).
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

/**
 * The terminal is off on this machine (`MachineConfig.terminalEnabled` false; `terminal.v1` is then not announced), or
 * the terminal named is not open.
 */
export class TerminalOff extends Schema.TaggedError<TerminalOff, { readonly brand: unique symbol }>()("TerminalOff", {
  message: Schema.String,
}) {}

/** This daemon does not serve the call (its capability is not announced). */
export class NotSupported extends Schema.TaggedError<NotSupported, { readonly brand: unique symbol }>()(
  "NotSupported",
  {
    message: Schema.String,
  },
) {}

export class ProjectNotFound extends Schema.TaggedError<ProjectNotFound, { readonly brand: unique symbol }>()(
  "ProjectNotFound",
  { projectId: Schema.String },
) {}

export class WorkspaceNotFound extends Schema.TaggedError<WorkspaceNotFound, { readonly brand: unique symbol }>()(
  "WorkspaceNotFound",
  { workspaceId: Schema.String },
) {}

/**
 * A git or `gh` command failed; `message` is its error output, trimmed. `reason`, when the daemon knows it:
 * `not-a-repository`, `local-workspace` (the project's own checkout can't be archived), `branch-exists`,
 * `no-message` (v1 commits need a typed message), `nothing-to-commit`, `conflict`, `rejected` (the remote refused a
 * push), `dirty` (uncommitted changes in the way), `gh-missing` (no `gh` on the machine: PRs are unavailable),
 * `gh-unauthenticated`, `no-pull-request`, `timeout`, `folder-not-empty` (a clone's folder is there and holds files).
 * A reader treats other values as unknown.
 */
export class GitFailed extends Schema.TaggedError<GitFailed, { readonly brand: unique symbol }>()("GitFailed", {
  message: Schema.String,
  reason: Schema.optional(Schema.String),
}) {}

/** A write whose expected version no longer matches the file on disk: nothing was written. */
export class FileChanged extends Schema.TaggedError<FileChanged, { readonly brand: unique symbol }>()("FileChanged", {
  path: Schema.String,
  /** the file's hash now (`FsRead.hash`); null when it does not exist */
  hash: Schema.NullOr(Schema.String),
}) {}

/** The agents a session runs as: `build` changes the project, `plan` only reads and proposes. */
export const CODE_AGENTS = ["build", "plan"] as const;
export const CodeAgent = Schema.Literals(CODE_AGENTS);
export type CodeAgent = typeof CodeAgent.Type;

/**
 * What the agent may do without asking. `ask`: it asks before editing or running anything beyond reading
 * the project; `auto-edit`: it edits the project by itself and still asks before a shell command. With
 * `session.modes.v2` (`Capabilities.ts`) also `auto`: it edits the project by itself and a model reviews
 * each other ask, allowing what is safe and leaving the rest to the person (never anything destructive);
 * `bypass`: it asks nothing. A client sends `auto` or `bypass` only to a daemon announcing that capability.
 */
export const PERMISSION_MODES = ["ask", "auto-edit", "auto", "bypass"] as const;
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
  /** absent from older daemons: read as false */
  archived: Schema.optional(Schema.Boolean),
  /** the workspace whose folder the session runs in, when the daemon knows one */
  workspaceId: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  /** the Impact model id the session uses */
  model: Schema.optional(Schema.String),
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
  /** the custom name when one is set (`ProjectRename`), else the folder's basename */
  name: Schema.String,
  directory: Schema.String,
  vcs: Schema.NullOr(Schema.String),
  /** in the machine's project registry (`ProjectAdd`), not only seen as a session's folder; absent: false */
  added: Schema.optional(Schema.Boolean),
  /** an emoji, or a `data:image/(png|jpeg|webp|svg+xml);base64,…` URL of at most 64 KiB */
  icon: Schema.optional(Schema.NullOr(Schema.String)),
  /** the branch new worktrees start from; null: the checkout's current branch */
  defaultBranch: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.optional(Schema.Finite),
  updatedAt: Schema.optional(Schema.Finite),
});
export type Project = typeof Project.Type;

/**
 * A folder of a project that sessions run in: the project's own checkout (`kind` `local`) or a git worktree the daemon
 * made (`worktree`, under `~/.impact/worktrees`). Sessions belong to it by their `directory`. `id` is opaque and
 * stable; an archived worktree keeps its id and branch, and `WorkspaceUnarchive` brings its folder back.
 */
export const Workspace = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  directory: Schema.String,
  /** `local` or `worktree` today; a reader treats other values as `worktree` */
  kind: Schema.String,
  /** the custom title (`WorkspaceUpdate`), else null: show the branch */
  title: Schema.NullOr(Schema.String),
  /** the checked-out branch; null when detached or not a repository */
  branch: Schema.NullOr(Schema.String),
  pinnedAt: Schema.NullOr(Schema.Finite),
  archivedAt: Schema.NullOr(Schema.Finite),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
});
export type Workspace = typeof Workspace.Type;

/** What archiving a workspace would lose: changes not committed and commits not pushed. */
export const WorkspaceArchiveRisk = Schema.Struct({
  dirtyFiles: Schema.Array(Schema.String),
  /** commits on the branch that its upstream (or, without one, the project's base) lacks */
  unpushedCommits: Schema.Int,
  branch: Schema.NullOr(Schema.String),
  /** false: archiving keeps the folder (a local workspace) */
  removesFolder: Schema.Boolean,
});
export type WorkspaceArchiveRisk = typeof WorkspaceArchiveRisk.Type;

/**
 * The project's `impact.json` (at the repository root), as far as Code reads it. Rewriting it keeps every key not
 * named here. `worktree.setup` runs in a new worktree's terminal, `worktree.teardown` before one is archived.
 */
export const ProjectConfig = Schema.Struct({
  worktree: Schema.optional(
    Schema.Struct({
      setup: Schema.optional(Schema.Array(Schema.String)),
      teardown: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  scripts: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({ command: Schema.optional(Schema.String), port: Schema.optional(Schema.Int) }),
    ),
  ),
});
export type ProjectConfig = typeof ProjectConfig.Type;

export const TerminalProfile = Schema.Struct({ name: Schema.String, command: Schema.String });
export type TerminalProfile = typeof TerminalProfile.Type;

/** The machine's Code settings (`MachineConfigGet/Set`). Every field is optional; absent means the default. */
export const MachineConfig = Schema.Struct({
  /** the mode a new session starts in (default `auto` on a daemon announcing `session.modes.v2`, else `ask`) */
  defaultMode: Schema.optional(PermissionMode),
  defaultAgent: Schema.optional(CodeAgent),
  /** an Impact model id */
  defaultModel: Schema.optional(Schema.String),
  /** default true */
  terminalEnabled: Schema.optional(Schema.Boolean),
  terminalProfiles: Schema.optional(Schema.Array(TerminalProfile)),
  /** text added to every session's system prompt */
  appendSystemPrompt: Schema.optional(Schema.String),
  /** where new worktrees go (inside the roots); default `~/.impact/worktrees` */
  worktreesRoot: Schema.optional(Schema.String),
  autoArchiveMerged: Schema.optional(Schema.Boolean),
});
export type MachineConfig = typeof MachineConfig.Type;

export const CommandInfo = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  /** where it comes from: `builtin`, `project`, `user`, … */
  source: Schema.optional(Schema.String),
});
export type CommandInfo = typeof CommandInfo.Type;

export const GitBranch = Schema.Struct({
  /** `main`, or `origin/main` for a remote one */
  name: Schema.String,
  remote: Schema.Boolean,
  current: Schema.Boolean,
  /** the folder of a worktree that has it checked out */
  worktree: Schema.optional(Schema.String),
  upstream: Schema.optional(Schema.String),
  /** the last commit's time, ms since epoch */
  committedAt: Schema.optional(Schema.Finite),
});
export type GitBranch = typeof GitBranch.Type;

export const GitCommitInfo = Schema.Struct({
  sha: Schema.String,
  subject: Schema.String,
  author: Schema.String,
  committedAt: Schema.Finite,
  /** on the upstream already; false when there is none */
  pushed: Schema.Boolean,
});
export type GitCommitInfo = typeof GitCommitInfo.Type;

/** A pull request, as `gh` reports it. */
export const PullRequest = Schema.Struct({
  number: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  /** `OPEN`, `CLOSED`, `MERGED` */
  state: Schema.String,
  draft: Schema.Boolean,
  base: Schema.String,
  head: Schema.String,
  /** `pending`, `passing`, `failing`; absent without checks */
  checks: Schema.optional(Schema.String),
  /** `MERGEABLE`, `CONFLICTING`, `UNKNOWN` */
  mergeable: Schema.optional(Schema.String),
});
export type PullRequest = typeof PullRequest.Type;

/**
 * A chunk of a terminal's output. `cursor` counts the terminal's output bytes through the end of `data`, so a client
 * that reattaches asks for what follows the last cursor it applied. `exited` comes once, on the last chunk.
 */
export const TerminalChunk = Schema.Struct({
  cursor: Schema.Int,
  data: Schema.Uint8Array,
  exited: Schema.optional(Schema.Struct({ code: Schema.NullOr(Schema.Int) })),
});
export type TerminalChunk = typeof TerminalChunk.Type;

/** A file's version: `hash` is lowercase hex SHA-256 of its bytes; both null when it does not exist. */
export const FileVersion = Schema.Struct({
  hash: Schema.NullOr(Schema.String),
  modifiedAt: Schema.NullOr(Schema.Finite),
  size: Schema.optional(Schema.Int),
});
export type FileVersion = typeof FileVersion.Type;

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
      /** true: archived sessions only; false: the others; absent: both */
      archived: Schema.optional(Schema.Boolean),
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
      /** the model's reasoning variant (`ModelSelected.variant`), `session.v2` */
      variant: Schema.optional(Schema.String),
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
      /** the model's reasoning variant from this message on, `session.v2` */
      variant: Schema.optional(Schema.String),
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
  /** Deletes the session, its transcript and its subagents' sessions for good. */
  Rpc.make("SessionDelete", {
    payload: { sessionId: SessionId },
    error: Schema.Union([SessionNotFound, NotSupported]),
  }),
  /**
   * A new session with this one's transcript through `messageId` (included; all of it when absent), in `directory`
   * (another workspace of the project; by default the same folder).
   */
  Rpc.make("SessionFork", {
    payload: {
      sessionId: SessionId,
      messageId: Schema.optional(Schema.String),
      directory: Schema.optional(Schema.String),
    },
    success: SessionSummary,
    error: Schema.Union([SessionNotFound, PathRefused, NotSupported]),
  }),
  /**
   * Rewinds the session to just before the user message `messageId`: the conversation from it on and the files the
   * agent changed since are restored together (`RevertChanged` staged). The next prompt makes it final;
   * `SessionUnrevert` undoes it until then.
   */
  Rpc.make("SessionRevert", {
    payload: { sessionId: SessionId, messageId: Schema.String },
    error: Schema.Union([SessionNotFound, EngineFailed, NotSupported]),
  }),
  Rpc.make("SessionUnrevert", {
    payload: { sessionId: SessionId },
    error: Schema.Union([SessionNotFound, EngineFailed, NotSupported]),
  }),
  /** The slash commands a session in `directory` can run. */
  Rpc.make("CommandsList", {
    payload: { directory: Schema.String },
    success: Schema.Array(CommandInfo),
    error: Schema.Union([PathRefused, NotSupported]),
  }),
  /** Runs `/command args` in the session, as a turn (idempotent by `clientMessageId` like `SessionPrompt`). */
  Rpc.make("SessionCommand", {
    payload: {
      sessionId: SessionId,
      command: Schema.String,
      args: Schema.optional(Schema.String),
      clientMessageId: Schema.optional(Schema.String),
    },
    error: Schema.Union([SessionNotFound, EngineFailed, NotSupported]),
  }),
  /**
   * Stores an attachment on the machine and answers its path for `SessionPrompt.files`. One call carries at most
   * 192 KiB: a larger file goes in parts, each later part naming the `path` the first one answered (10 MiB at most).
   */
  Rpc.make("AttachmentPut", {
    payload: {
      name: Schema.String,
      mime: Schema.String,
      bytes: Schema.Uint8Array,
      path: Schema.optional(Schema.String),
    },
    success: Schema.Struct({ path: Schema.String }),
    error: Schema.Union([PathRefused, NotSupported]),
  }),
  /** Stops a background job of the session (`JobUpdated`), `jobs.v1`. */
  Rpc.make("JobCancel", {
    payload: { sessionId: SessionId, jobId: Schema.String },
    error: Schema.Union([SessionNotFound, EngineFailed, NotSupported]),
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
      /** the file's version, for `FsWrite.expectedHash`; absent from older daemons */
      hash: Schema.optional(Schema.String),
      modifiedAt: Schema.optional(Schema.Finite),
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

  // --- files (`fs.v1`, `fs.write.v1`), inside the roots, never the daemon's state folder
  Rpc.make("FsCreate", {
    payload: { directory: Schema.String, path: Schema.String, kind: Schema.Literals(["file", "dir"]) },
    error: Schema.Union([PathRefused, NotSupported]),
  }),
  /** Renames or moves `path` to `to` (both relative to `directory`). */
  Rpc.make("FsRename", {
    payload: { directory: Schema.String, path: Schema.String, to: Schema.String },
    error: Schema.Union([PathRefused, NotSupported]),
  }),
  /** Deletes a file or a folder with everything in it. */
  Rpc.make("FsDelete", {
    payload: { directory: Schema.String, path: Schema.String },
    error: Schema.Union([PathRefused, NotSupported]),
  }),
  /**
   * Writes a text file (UTF-8). `expectedHash` is the `FsRead.hash` the edit started from (null: the file must not
   * exist yet); when the file differs now, nothing is written (`FileChanged`). Absent, it overwrites. Folders are made.
   */
  Rpc.make("FsWrite", {
    payload: {
      directory: Schema.String,
      path: Schema.String,
      text: Schema.String,
      expectedHash: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: FileVersion,
    error: Schema.Union([PathRefused, FileChanged, NotSupported]),
  }),
  /** The file's version now, then each time it changes (written, replaced or deleted), until the client stops. */
  Rpc.make("FsWatch", {
    payload: { directory: Schema.String, path: Schema.String },
    success: FileVersion,
    error: Schema.Union([PathRefused, NotSupported]),
    stream: true,
  }),

  // --- projects and workspaces (`projects.v1`). Their lists reach the web by replication.
  /** Adds a folder inside the roots to the registry (its checkout becomes its local workspace); again: no change. */
  Rpc.make("ProjectAdd", {
    payload: { directory: Schema.String },
    success: Project,
    error: Schema.Union([PathRefused, NotSupported]),
  }),
  /** Forgets the project and its workspaces' records; nothing on disk is touched. */
  Rpc.make("ProjectRemove", {
    payload: { projectId: Schema.String },
    error: Schema.Union([ProjectNotFound, NotSupported]),
  }),
  /** A null or blank `name` clears the custom name. */
  Rpc.make("ProjectRename", {
    payload: { projectId: Schema.String, name: Schema.NullOr(Schema.String) },
    success: Project,
    error: Schema.Union([ProjectNotFound, NotSupported]),
  }),
  /** Sets the fields given; null clears one. */
  Rpc.make("ProjectSettingsSet", {
    payload: {
      projectId: Schema.String,
      icon: Schema.optional(Schema.NullOr(Schema.String)),
      defaultBranch: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: Project,
    error: Schema.Union([ProjectNotFound, PathRefused, NotSupported]),
  }),
  /** `revision` names the file's version for `ProjectConfigWrite`; null when there is no `impact.json`. */
  Rpc.make("ProjectConfigRead", {
    payload: { projectId: Schema.String },
    success: Schema.Struct({ config: ProjectConfig, revision: Schema.NullOr(Schema.String) }),
    error: Schema.Union([ProjectNotFound, NotSupported]),
  }),
  /**
   * Clones `url` (any remote the machine's git reaches, with the machine's own credentials: none travel through Impact)
   * into the new folder `name` inside `directory`, then adds it as `ProjectAdd` does (`projects.clone.v1`). A folder
   * `name` that is there and not empty is refused (`GitFailed` `folder-not-empty`). The answer comes when the clone is
   * done; `idempotencyKey` makes a retry answer the project the first call made, or wait for its clone still running.
   */
  Rpc.make("ProjectClone", {
    payload: {
      url: Schema.String,
      directory: Schema.String,
      name: Schema.String,
      idempotencyKey: Schema.optional(Schema.String),
    },
    success: Project,
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /** Writes the sections given, keeping the file's other keys. A stale `expectedRevision` writes nothing. */
  Rpc.make("ProjectConfigWrite", {
    payload: {
      projectId: Schema.String,
      config: ProjectConfig,
      expectedRevision: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: Schema.Struct({ revision: Schema.String }),
    error: Schema.Union([ProjectNotFound, FileChanged, NotSupported]),
  }),
  /**
   * `local`: the project's own checkout as a workspace (one per project; asking again answers it). `worktree`: a new git
   * worktree under the worktrees folder, on a new branch (`branch`, else a generated name) started from `from` (a
   * branch; by default `defaultBranch`, else the current branch), or on the existing branch `from` with `checkout`.
   * The setup commands of `impact.json` run in a new terminal of it (`setupTerminalId`, when the terminal is on).
   * `idempotencyKey` makes a retry answer the workspace the first call made.
   */
  Rpc.make("WorkspaceCreate", {
    payload: {
      projectId: Schema.String,
      kind: Schema.Literals(["local", "worktree"]),
      from: Schema.optional(Schema.String),
      branch: Schema.optional(Schema.String),
      checkout: Schema.optional(Schema.Boolean),
      title: Schema.optional(Schema.String),
      idempotencyKey: Schema.optional(Schema.String),
    },
    success: Schema.Struct({ workspace: Workspace, setupTerminalId: Schema.optional(Schema.String) }),
    error: Schema.Union([ProjectNotFound, GitFailed, PathRefused, NotSupported]),
  }),
  /** Sets the fields given: a null or blank `title` clears it. */
  Rpc.make("WorkspaceUpdate", {
    payload: {
      workspaceId: Schema.String,
      title: Schema.optional(Schema.NullOr(Schema.String)),
      pinned: Schema.optional(Schema.Boolean),
    },
    success: Workspace,
    error: Schema.Union([WorkspaceNotFound, NotSupported]),
  }),
  Rpc.make("WorkspaceArchiveRisk", {
    payload: { workspaceId: Schema.String },
    success: WorkspaceArchiveRisk,
    error: Schema.Union([WorkspaceNotFound, GitFailed, NotSupported]),
  }),
  /**
   * Archives the workspace: its sessions are archived and its terminals closed; a worktree's teardown runs, then its
   * folder is removed (`git worktree remove --force`) and the branch kept. A local workspace keeps its folder.
   */
  Rpc.make("WorkspaceArchive", {
    payload: { workspaceId: Schema.String },
    success: Workspace,
    error: Schema.Union([WorkspaceNotFound, GitFailed, NotSupported]),
  }),
  /** Brings an archived worktree back on its branch (the folder made again) and unarchives its sessions. */
  Rpc.make("WorkspaceUnarchive", {
    payload: { workspaceId: Schema.String },
    success: Workspace,
    error: Schema.Union([WorkspaceNotFound, GitFailed, NotSupported]),
  }),

  // --- the machine's settings (`config.v1`)
  Rpc.make("MachineConfigGet", { success: MachineConfig, error: NotSupported }),
  /** Sets the fields given; the answer is the whole config. */
  Rpc.make("MachineConfigSet", {
    payload: { config: MachineConfig },
    success: MachineConfig,
    error: Schema.Union([PathRefused, NotSupported]),
  }),

  // --- git, in a workspace's folder (`git.v1`). PRs use the machine's `gh` (`GitFailed` `gh-missing` without it).
  Rpc.make("GitBranches", {
    payload: {
      directory: Schema.String,
      query: Schema.optional(Schema.String),
      remote: Schema.optional(Schema.Boolean),
      limit: Schema.optional(Schema.Int),
    },
    success: Schema.Struct({ current: Schema.NullOr(Schema.String), branches: Schema.Array(GitBranch) }),
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /**
   * A unified diff: `uncommitted` (working tree and index against HEAD, new files included), `base` (the branch's
   * commits since it left `base`, by default the project's base), `all` (both).
   */
  Rpc.make("GitDiff", {
    payload: {
      directory: Schema.String,
      mode: Schema.Literals(["uncommitted", "base", "all"]),
      base: Schema.optional(Schema.String),
      path: Schema.optional(Schema.String),
    },
    success: Schema.Struct({ patch: Schema.String, files: Schema.Array(VcsFile), base: Schema.NullOr(Schema.String) }),
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /** The branch's commits, newest first: those since `base` when given, else the last `limit` (default 50). */
  Rpc.make("GitCommits", {
    payload: { directory: Schema.String, base: Schema.optional(Schema.String), limit: Schema.optional(Schema.Int) },
    success: Schema.Array(GitCommitInfo),
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  Rpc.make("GitCommitDiff", {
    payload: { directory: Schema.String, sha: Schema.String, path: Schema.optional(Schema.String) },
    success: Schema.String,
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /** Throws away the uncommitted changes of `paths` (new files are deleted). */
  Rpc.make("GitDiscard", {
    payload: { directory: Schema.String, paths: Schema.Array(Schema.String) },
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /** Commits `files` (relative to `directory`, new ones included), or every change when absent. A blank message fails. */
  Rpc.make("GitCommit", {
    payload: { directory: Schema.String, message: Schema.String, files: Schema.optional(Schema.Array(Schema.String)) },
    success: Schema.Struct({ commit: Schema.String }),
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /**
   * A commit message for what `GitCommit` with the same `files` would commit (every change when absent, new files
   * included), written by a model of the machine's Impact account from the diff (`git.message.v1`). Nothing is
   * committed. No change: `GitFailed` `nothing-to-commit`; the model failed or answered nothing: `EngineFailed`.
   */
  Rpc.make("GitCommitMessage", {
    payload: { directory: Schema.String, files: Schema.optional(Schema.Array(Schema.String)) },
    success: Schema.Struct({ message: Schema.String }),
    error: Schema.Union([PathRefused, GitFailed, EngineFailed, NotSupported]),
  }),
  /** Pushes the current branch, setting its upstream on `origin` the first time. `force` is `--force-with-lease`. */
  Rpc.make("GitPush", {
    payload: { directory: Schema.String, force: Schema.optional(Schema.Boolean) },
    success: Schema.Struct({ output: Schema.String }),
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  Rpc.make("GitPull", {
    payload: { directory: Schema.String, rebase: Schema.optional(Schema.Boolean) },
    success: Schema.Struct({ output: Schema.String }),
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /** Merges the workspace's branch into `baseRef` (default: the project's base) in the project's own checkout. */
  Rpc.make("GitMerge", {
    payload: { directory: Schema.String, baseRef: Schema.optional(Schema.String) },
    success: Schema.Struct({ output: Schema.String }),
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /** Merges `base` (default: the project's base, from its upstream when there is one) into the workspace's branch. */
  Rpc.make("GitMergeFromBase", {
    payload: { directory: Schema.String, base: Schema.optional(Schema.String) },
    success: Schema.Struct({ output: Schema.String }),
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /** Switches the folder to `branch`; with `create`, a new branch from `from` (default HEAD). */
  Rpc.make("GitSwitchBranch", {
    payload: {
      directory: Schema.String,
      branch: Schema.String,
      create: Schema.optional(Schema.Boolean),
      from: Schema.optional(Schema.String),
    },
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /** Opens a pull request of the current branch (pushed first); `title` defaults to the last commit's subject. */
  Rpc.make("PrCreate", {
    payload: {
      directory: Schema.String,
      title: Schema.optional(Schema.String),
      body: Schema.optional(Schema.String),
      base: Schema.optional(Schema.String),
      draft: Schema.optional(Schema.Boolean),
    },
    success: PullRequest,
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /** The current branch's pull request, or null. */
  Rpc.make("PrStatus", {
    payload: { directory: Schema.String },
    success: Schema.NullOr(PullRequest),
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),
  /** `method`: `merge`, `squash` or `rebase`. */
  Rpc.make("PrMerge", {
    payload: { directory: Schema.String, method: Schema.Literals(["merge", "squash", "rebase"]) },
    error: Schema.Union([PathRefused, GitFailed, NotSupported]),
  }),

  // --- terminals (`terminal.v1`): a shell in a folder inside the roots; its bytes through `TerminalAttach`
  Rpc.make("TerminalOpen", {
    payload: {
      directory: Schema.String,
      cols: Schema.Int,
      rows: Schema.Int,
      cursor: Schema.optional(Schema.Int),
      /** run this (through the user's shell) instead of an interactive shell; the terminal ends with it */
      command: Schema.optional(Schema.String),
      title: Schema.optional(Schema.String),
    },
    success: Schema.Struct({ terminalId: Schema.String, cursor: Schema.Int }),
    error: Schema.Union([PathRefused, TerminalOff]),
  }),
  Rpc.make("TerminalWrite", { payload: { terminalId: Schema.String, data: Schema.Uint8Array }, error: TerminalOff }),
  Rpc.make("TerminalResize", {
    payload: { terminalId: Schema.String, cols: Schema.Int, rows: Schema.Int },
    error: TerminalOff,
  }),
  /** Ends the shell; an unknown or ended terminal succeeds. */
  Rpc.make("TerminalClose", { payload: { terminalId: Schema.String }, error: TerminalOff }),
  /**
   * The terminal's output after `after` (a `TerminalChunk.cursor`; from the oldest byte kept when absent or older): what
   * is kept first (the last 512 KiB), then live, until the shell exits (the last chunk has `exited`).
   */
  Rpc.make("TerminalAttach", {
    payload: { terminalId: Schema.String, after: Schema.optional(Schema.Int) },
    success: TerminalChunk,
    error: TerminalOff,
    stream: true,
  }),
  Rpc.make("TerminalRename", { payload: { terminalId: Schema.String, title: Schema.String }, error: TerminalOff }),
) {}

/** The tag of an RPC in {@link CodeRpcs}. */
export type CodeRpcTag = RpcGroup.Rpcs<typeof CodeRpcs>["_tag"];
