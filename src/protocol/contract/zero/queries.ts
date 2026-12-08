/**
 * The named queries of the Code replica (`schema.ts`). The browser opens them by name and the daemon's
 * query endpoint turns each name and its arguments into the same query (Zero's synced queries), so a
 * client can read nothing but what these say. There is one user per machine, its owner: nothing here
 * filters by user.
 *
 * Two releases at once: a query is only ever added, never changed (an older daemon answers an unknown
 * name with an error, which the web reads as "update the computer"). New arguments are optional.
 */
import { defineQueriesWithType, defineQueryWithType } from "@rocicorp/zero";
import { Schema } from "effect";

import { codeZql, type CodeZeroSchema } from "./schema.ts";

const defineQuery = defineQueryWithType<CodeZeroSchema>();
const defineQueries = defineQueriesWithType<CodeZeroSchema>();

const validated = Schema.toStandardSchemaV1;

/** At most this many sessions in one list (the newest first). */
export const CODE_SESSIONS_MAX = 500;

const Id = Schema.String.check(Schema.isMaxLength(200));

const ProjectArgs = validated(Schema.UndefinedOr(Schema.Struct({ archived: Schema.optional(Schema.Boolean) })));

const WorkspacesArgs = validated(
  Schema.UndefinedOr(Schema.Struct({ projectId: Schema.optional(Id), archived: Schema.optional(Schema.Boolean) })),
);

const SessionsArgs = validated(
  Schema.UndefinedOr(
    Schema.Struct({
      workspaceId: Schema.optional(Id),
      archived: Schema.optional(Schema.Boolean),
      /** Subagents' sessions too (left out by default). */
      children: Schema.optional(Schema.Boolean),
      limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: CODE_SESSIONS_MAX }))),
    }),
  ),
);

const ById = validated(Schema.Struct({ id: Id }));
const ByWorkspace = validated(Schema.Struct({ workspaceId: Id }));
const AsksArgs = validated(Schema.UndefinedOr(Schema.Struct({ sessionId: Schema.optional(Id) })));

export const codeQueries = defineQueries({
  projects: {
    /** The projects, by name; removed ones only with `archived: true`. */
    list: defineQuery(ProjectArgs, ({ args }) => {
      const listed = codeZql.project.orderBy("name", "asc").orderBy("id", "asc");
      return args?.archived === true ? listed : listed.where("archivedAt", "IS", null);
    }),
  },
  workspaces: {
    /** A project's workspaces (every project's without `projectId`), with their git status. */
    list: defineQuery(WorkspacesArgs, ({ args }) => {
      let query = codeZql.workspace.related("git").orderBy("createdAt", "asc").orderBy("id", "asc");
      if (args?.projectId !== undefined) query = query.where("projectId", args.projectId);
      return args?.archived === true ? query : query.where("archivedAt", "IS", null);
    }),
  },
  sessions: {
    /** Sessions, the latest first: a workspace's or the machine's, archived or not. */
    list: defineQuery(SessionsArgs, ({ args }) => {
      let query = codeZql.session
        .where("archived", args?.archived ?? false)
        .orderBy("updatedAt", "desc")
        .orderBy("id", "desc")
        .limit(args?.limit ?? CODE_SESSIONS_MAX);
      if (args?.workspaceId !== undefined) query = query.where("workspaceId", args.workspaceId);
      if (args?.children !== true) query = query.where("parentId", "IS", null);
      return query;
    }),
    /** One session with its transcript (messages and parts in order) and its open asks. */
    byId: defineQuery(ById, ({ args }) =>
      codeZql.session
        .where("id", args.id)
        .related("messages", (messages) => messages.orderBy("position", "asc").orderBy("id", "asc"))
        .related("parts", (parts) => parts.orderBy("position", "asc").orderBy("id", "asc"))
        .related("asks", (asks) => asks.orderBy("createdAt", "asc").orderBy("id", "asc"))
        .one(),
    ),
  },
  asks: {
    /** Open asks, the oldest first: a session's or the machine's. */
    list: defineQuery(AsksArgs, ({ args }) => {
      const query = codeZql.ask.orderBy("createdAt", "asc").orderBy("id", "asc");
      return args?.sessionId === undefined ? query : query.where("sessionId", args.sessionId);
    }),
  },
  git: {
    /** A workspace's git status. */
    byWorkspace: defineQuery(ByWorkspace, ({ args }) => codeZql.gitStatus.where("workspaceId", args.workspaceId).one()),
  },
  terminals: {
    /** A workspace's terminals, the oldest first. */
    list: defineQuery(ByWorkspace, ({ args }) =>
      codeZql.terminal.where("workspaceId", args.workspaceId).orderBy("createdAt", "asc").orderBy("id", "asc"),
    ),
  },
});
