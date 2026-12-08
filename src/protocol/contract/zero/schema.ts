/**
 * The Code replica: what impactd keeps in its own Zero host (zero-cache inside the daemon) and every
 * browser that reaches the machine keeps a copy of in IndexedDB, so a Code page paints at once from the
 * local copy and stays live. A separate schema from the site's (`../../zero/`): its rows never touch
 * Impact's servers, they travel inside the end-to-end channel (`ZeroFrames.ts`).
 *
 * Only the daemon writes. The browser reads through the named queries of `queries.ts`; every change is
 * a `CodeRpcs` call, and the daemon's rows follow.
 *
 * Two releases at once (`../CodeEvent.ts`): the daemon's tables must hold every table and column a web
 * release reads, so a table or column ships first in a daemon release (the replica is a superset) and is
 * read by the web after; a column is never renamed, retyped or removed. A web release that reads a column
 * an older daemon lacks gets Zero's `SchemaVersionNotSupported` and falls back to the RPCs. A change that
 * cannot be an addition is a new table. The daemon announces the replica with `zero.v1`
 * (`../Capabilities.ts`).
 *
 * Kept small on purpose: what a list shows and what paints a transcript before its stream catches up.
 * The transcript itself (`part`) holds only what the durable log says (`CodeEvent.ts`, "Ordering and
 * replay"): text that is still streaming arrives through `SessionEvents({ after: session.head })`.
 */
import {
  boolean,
  createBuilder,
  createSchema,
  json,
  number,
  type ReadonlyJSONObject,
  relationships,
  string,
  table,
} from "@rocicorp/zero";

import type { FormAsk, PermissionAsk, Status, Tokens } from "../CodeEvent.ts";
import type { PermissionMode, VcsFile } from "../CodeRpcs.ts";

/**
 * Bumped when the replica's shape changes in a way old rows can't be read in (never for an addition):
 * the daemon then rebuilds its replica from the engine, and the browser starts a new local copy.
 */
export const CODE_ZERO_SCHEMA_VERSION = "1";

/** A project the machine knows: a folder the user works in (a git repository or not). */
export const project = table("project")
  .columns({
    /** An opaque hash of its folder (`Project.id` of `CodeRpcs.ts`): what an address names, never the path. */
    id: string(),
    /** The folder's name, or the name the user gave it. */
    name: string(),
    directory: string(),
    /** `git` for a repository, absent otherwise. */
    vcs: string().optional(),
    /** In the machine's project registry (`ProjectAdd`), not only seen as a session's folder. */
    added: boolean().optional(),
    /** An emoji or a small `data:` image URL (`Project.icon`). */
    icon: string().optional(),
    /** The branch new worktrees start from; absent: the checkout's current branch. */
    defaultBranch: string().optional(),
    createdAt: number(),
    updatedAt: number(),
    /** When the user removed it from the list (its files stay); absent while listed. */
    archivedAt: number().optional(),
  })
  .primaryKey("id");

/** Where sessions run: a project's own folder (`local`) or a git worktree of it (`worktree`). */
export const WORKSPACE_KINDS = ["local", "worktree"] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

/**
 * What a workspace's sessions are doing, the most pressing first: one waits for an answer
 * (`waiting`), one is at work (`working`), the last turn failed (`failed`), or nothing (`idle`). The
 * daemon computes it from its sessions; a value this release doesn't know reads as `idle`.
 */
export const WORKSPACE_STATUSES = ["waiting", "working", "failed", "idle"] as const;
export type WorkspaceStatus = (typeof WORKSPACE_STATUSES)[number];

export const workspace = table("workspace")
  .columns({
    /** An opaque hash of its folder. */
    id: string(),
    projectId: string(),
    directory: string(),
    kind: string<WorkspaceKind>(),
    /** The folder's name (a worktree's slug). */
    name: string(),
    /** The title the user gave it; absent while it has none. */
    title: string().optional(),
    /** The checked-out branch, as last seen. */
    branch: string().optional(),
    status: string<WorkspaceStatus>(),
    /** How many sessions (top-level, not archived) it has. */
    sessionCount: number(),
    pinnedAt: number().optional(),
    archivedAt: number().optional(),
    createdAt: number(),
    updatedAt: number(),
    /** The latest event of any of its sessions. */
    lastActivityAt: number().optional(),
    /** The branch's pull request as last seen (`PrStatus`); absent without one. */
    pr: json<ReadonlyJSONObject>().optional(),
  })
  .primaryKey("id");

export const session = table("session")
  .columns({
    id: string(),
    workspaceId: string(),
    projectId: string(),
    directory: string(),
    /** The parent of a subagent's session. */
    parentId: string().optional(),
    title: string(),
    agent: string().optional(),
    provider: string().optional(),
    model: string().optional(),
    variant: string().optional(),
    permissionMode: string<PermissionMode>(),
    /** The daemon's word on the session (`StatusChanged`); a list's badge. */
    status: json<Status>(),
    archived: boolean(),
    createdAt: number(),
    updatedAt: number(),
    /** When the user last wrote. */
    lastUserMessageAt: number().optional(),
    cost: number(),
    tokens: json<Tokens>(),
    /** Tokens in the context after the latest step. */
    contextTokens: number().optional(),
    /**
     * The last durable seq the rows of this session include: a page paints them, then reads
     * `SessionEvents({ after: head })` for the rest. Absent before the first event.
     */
    head: number().optional(),
    /** A turn is at work, as the durable log says. */
    turnOpen: boolean(),
    turnStartedAt: number().optional(),
    /** The open turn's model call failed and is tried again. */
    retry: json<{ readonly attempt: number; readonly message: string }>().optional(),
    /** The seq of the latest durable step or turn end (the files may have changed after it). */
    stepSeq: number().optional(),
  })
  .primaryKey("id");

/** One message of a session: the user's, or one model call of the agent (a step). */
export const message = table("message")
  .columns({
    id: string(),
    sessionId: string(),
    role: string<"user" | "assistant">(),
    /** The durable seq that started it: messages sort by it. */
    position: number(),
    agent: string().optional(),
    provider: string().optional(),
    model: string().optional(),
    /** How the step ended (`StepEnded.finish`), or `failed`. */
    finish: string().optional(),
    tokens: json<Tokens>().optional(),
    cost: number().optional(),
    error: json<{ readonly type: string; readonly message: string }>().optional(),
    createdAt: number(),
    endedAt: number().optional(),
  })
  .primaryKey("id");

/**
 * The kinds of a transcript piece, as the web's thread draws them (`CodePart` in
 * `features/code/thread/code-thread.ts`): a kind this release doesn't know is skipped.
 */
export const PART_KINDS = ["user", "notice", "text", "reasoning", "tool", "compaction", "turnEnd", "unknown"] as const;
export type PartKind = (typeof PART_KINDS)[number];

/**
 * One piece of a transcript, in the order the session made it. `data` holds the piece's own fields as the
 * web's `CodePart` of the same `kind` names them, without `kind` and `key` (they are columns): new fields
 * go there, readers ignore what they don't know.
 */
export const part = table("part")
  .columns({
    /** `<sessionId>/<key>`. */
    id: string(),
    sessionId: string(),
    /** The piece's key in the thread (`u:<messageId>`, `t:<messageId>:<n>`, `c:<messageId>:<callId>`, …). */
    key: string(),
    kind: string<PartKind>(),
    messageId: string().optional(),
    /** The durable seq that created it: pieces sort by it. */
    position: number(),
    data: json<ReadonlyJSONObject>(),
  })
  .primaryKey("id");

/** A question to the user that is still open: a permission ask or a form. Gone once answered. */
export const ask = table("ask")
  .columns({
    /** The ask's `requestId` or `formId`. */
    id: string(),
    sessionId: string(),
    workspaceId: string(),
    kind: string<"permission" | "form">(),
    ask: json<PermissionAsk | FormAsk>(),
    createdAt: number(),
  })
  .primaryKey("id");

/** A workspace's working tree as git last reported it. */
export const gitStatus = table("gitStatus")
  .columns({
    workspaceId: string(),
    directory: string(),
    branch: string().optional(),
    files: json<ReadonlyArray<VcsFile>>(),
    /** Lines added and removed over `files`, and how many files changed. */
    additions: number(),
    deletions: number(),
    filesChanged: number(),
    updatedAt: number(),
  })
  .primaryKey("workspaceId");

/** A terminal open on the machine (its bytes travel in the channel's terminal frames, never here). */
export const terminal = table("terminal")
  .columns({
    id: string(),
    workspaceId: string(),
    directory: string(),
    title: string(),
    /** What it runs, when it was opened with a command. */
    command: string().optional(),
    /** Set once its process ended. */
    exitCode: number().optional(),
    createdAt: number(),
    updatedAt: number(),
  })
  .primaryKey("id");

export const codeZeroSchema = createSchema({
  tables: [project, workspace, session, message, part, ask, gitStatus, terminal],
  relationships: [
    relationships(project, ({ many }) => ({
      workspaces: many({ sourceField: ["id"], destField: ["projectId"], destSchema: workspace }),
    })),
    relationships(workspace, ({ one, many }) => ({
      project: one({ sourceField: ["projectId"], destField: ["id"], destSchema: project }),
      git: one({ sourceField: ["id"], destField: ["workspaceId"], destSchema: gitStatus }),
      sessions: many({ sourceField: ["id"], destField: ["workspaceId"], destSchema: session }),
    })),
    relationships(session, ({ many }) => ({
      messages: many({ sourceField: ["id"], destField: ["sessionId"], destSchema: message }),
      parts: many({ sourceField: ["id"], destField: ["sessionId"], destSchema: part }),
      asks: many({ sourceField: ["id"], destField: ["sessionId"], destSchema: ask }),
    })),
  ],
});
export type CodeZeroSchema = typeof codeZeroSchema;

/** The query builder over {@link codeZeroSchema}. */
export const codeZql = createBuilder(codeZeroSchema);

/** The Code replica's table names. */
export type CodeZeroTable = keyof CodeZeroSchema["tables"] & string;
export const CODE_ZERO_TABLES = [
  "project",
  "workspace",
  "session",
  "message",
  "part",
  "ask",
  "gitStatus",
  "terminal",
] as const satisfies ReadonlyArray<CodeZeroTable>;
