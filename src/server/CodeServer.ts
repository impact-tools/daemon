/**
 * The `CodeRpcs` server: what a browser (or the TUI) reaches through the relay once its connection passed admission
 * (`relay/Admission.ts`). One `RpcServer` per connection, over the channel's RPC socket (`0x40` frames,
 * `RpcSerialization.layerSchemaBinary` via `CodeRpcSerialization`); every connection shares one engine and one
 * {@link SessionHub}.
 *
 * - Sessions: list, create (inside the allowed roots), rename, archive, mode, prompt (idempotent by
 *   `clientMessageId`), stop, cancel a queued message, and the event stream (`Sessions.ts`). With a way to Impact's
 *   models, the modes `auto` (a model reviews the agent's asks, `AutoReview.ts`) and `bypass` (`session.modes.v2`),
 *   and new sessions start in `auto` unless the machine says otherwise.
 * - Asks: permission replies (`once`/`reject`, checked against `shownHash`) and forms (`Asks.ts`); a session deleted or
 *   archived (alone or with its workspace) has its asks closed (`closeAsks`), in the hub and the replica.
 * - Workspace: `FsList`/`FsRead`/`FsFind` and `VcsStatus`/`VcsDiff`, inside the machine's roots only
 *   (`Workspace.ts`), else `PathRefused`.
 * - Session history (`session.v2`): delete, fork, revert/unrevert, commands, attachments (`Files.ts`).
 * - Projects and workspaces (`projects.v1`, `Projects.ts`): the registry and the git worktrees, in `State.ts`; a project
 *   cloned with the machine's git (`projects.clone.v1`).
 * - Git and PRs (`git.v1`, `Git.ts`), a commit message written by a model (`git.message.v1`, `CommitMessage.ts`, when
 *   the daemon has a way to Impact's models), file changes (`fs.v1`, `fs.write.v1`, `Files.ts`), jobs, machine settings
 *   (`appendSystemPrompt` goes to the engine's instructions, `autoArchiveMerged` acts in the workspaces' re-read).
 * - Terminals (`terminal.v1`, `Terminals.ts`): on unless `MachineConfig.terminalEnabled` is false.
 * - `Info` announces what this daemon serves (`capabilities`).
 */
import { Effect, Layer, Schedule, type Scope } from "effect"
import { RpcServer } from "effect/rpc"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import path from "node:path"
import { CodeRpcSerialization, layerServerProtocol } from "../channel/effect.ts"
import type { CodeEngineShape, EngineSession } from "../engine.ts"
import { Capability, MVP_CAPABILITIES } from "../protocol/contract/Capabilities.ts"
import type { SessionId } from "../protocol/contract/CodeEvent.ts"
import {
  CodeRpcs,
  EngineFailed,
  GitFailed,
  NotSupported,
  PathRefused,
  type PermissionMode,
  type SessionSummary,
  TerminalOff,
} from "../protocol/contract/CodeRpcs.ts"
import type { AdmittedConnection } from "../relay/Admission.ts"
import { closeAsks, dismissForm, pendingAsks, replyForm, replyPermission } from "./Asks.ts"
import { startAutoReview } from "./AutoReview.ts"
import type { CommitMessageOptions, CommitMessageWriter } from "./CommitMessage.ts"
import { makeSessionHub, type SessionHub } from "./Sessions.ts"
import { makeAttachments, makeFiles } from "./Files.ts"
import * as Git from "./Git.ts"
import { makeProjects, toProjectRow } from "./Projects.ts"
import { type CodeState, openCodeState } from "./State.ts"
import { makeTerminals } from "./Terminals.ts"
import { makeWorkspace, projectId, toProject, type Workspace } from "./Workspace.ts"

export interface CodeServerOptions {
  readonly engine: CodeEngineShape
  readonly daemonVersion: string
  /** Folders a client may reach (by default the home directory). */
  readonly roots: ReadonlyArray<string>
  /** The daemon's state directory: never shown, never given to the agent. */
  readonly dataDir: string
  /** The mode a new session starts in (the machine's setting). */
  readonly permissionMode?: PermissionMode | undefined
  /** The daemon's Code state (projects, workspaces, settings, terminals); opened under `dataDir` when absent. */
  readonly state?: CodeState | undefined
  /** What else `Info` announces (the Zero host's `zero.v1`, `zero/ZeroHost.ts`). */
  readonly capabilities?: (() => ReadonlyArray<string>) | undefined
  /** Hears a session's title, mode or archived flag changed by an RPC (the Code replica reads it again). */
  readonly onSessionChanged?: ((sessionId: string) => Effect.Effect<void>) | undefined
  /** Hears a deleted or archived session's asks were closed (the Code replica deletes its rows). */
  readonly onAsksDropped?: ((sessionId: string) => Effect.Effect<void>) | undefined
  /** Writes commit messages with a model through Impact (`git.message.v1`, announced only with it). */
  readonly commitMessages?: CommitMessageWriter | undefined
  /**
   * The way to Impact's models the `auto` mode's reviews take (`AutoReview.ts`): with it the daemon announces
   * `session.modes.v2` and new sessions start in `auto`.
   */
  readonly autoReview?: CommitMessageOptions | undefined
}

/** Sessions per `SessionsList` page when the client names no limit, and at most. */
export const DEFAULT_PAGE = 50
export const MAX_PAGE = 200
/** How many recent sessions `Info` looks at for its project list. */
const PROJECT_SCAN = 200

const TERMINAL_OFF = "the terminal is off on this machine"
/** How often the workspaces' branches are read again. */
const REFRESH_EVERY = "15 seconds"

/** What this daemon serves; the terminal only while it is on. */
export const capabilities = (terminal: boolean): Array<string> => [
  ...MVP_CAPABILITIES,
  Capability.fs,
  Capability.fsWrite,
  Capability.projects,
  Capability.projectsClone,
  Capability.sessionV2,
  Capability.git,
  Capability.jobs,
  Capability.config,
  ...(terminal ? [Capability.terminal] : []),
]

/**
 * The engine's id for a client's message: opencode's message ids start with `msg_`, so a client id becomes
 * `msg_<id>` (kept as it is when it already has the prefix), and one with other characters its hash. The same client
 * id always gives the same engine id, which is what makes a retried `SessionPrompt` return the original message.
 */
export const engineMessageId = (clientMessageId: string) => {
  if (/^msg_[A-Za-z0-9_-]{1,120}$/.test(clientMessageId)) return clientMessageId
  if (/^[A-Za-z0-9_-]{1,120}$/.test(clientMessageId)) return `msg_${clientMessageId}`
  return `msg_${createHash("sha256").update(clientMessageId).digest("hex").slice(0, 40)}`
}

export interface CodeServer {
  /** Serves `CodeRpcs` on an admitted connection until its scope closes. */
  readonly serve: (connection: AdmittedConnection) => Effect.Effect<void, never, Scope.Scope>
  readonly hub: SessionHub
  readonly workspace: Workspace
  /** Projects, workspaces, settings and terminals: what the replication to the web mirrors (`state.subscribe`). */
  readonly state: CodeState
  /** What `Info` announces right now: the one list the API is told too (`hostGrants` in `run.ts`). */
  readonly announced: () => ReadonlyArray<string>
  /** Reads the workspaces' branches again now (as every {@link REFRESH_EVERY}), archiving merged ones when set to. */
  readonly refresh: Effect.Effect<void>
}

/** Builds the server (and its session hub, whose reader runs with the scope). */
export const makeCodeServer = Effect.fnUntraced(function* (options: CodeServerOptions) {
  const { engine } = options
  const hub = yield* makeSessionHub(engine)
  const workspace = makeWorkspace({ roots: options.roots, hidden: [options.dataDir] })
  const state = options.state ?? openCodeState(options.dataDir)
  const terminalEnabled = () => state.config().terminalEnabled !== false
  const reviewer =
    options.autoReview === undefined
      ? undefined
      : yield* startAutoReview({ ...options.autoReview, engine, hub, defaultModel: () => state.config().defaultModel })
  const announced = () => [
    ...capabilities(terminalEnabled()),
    ...(options.commitMessages === undefined ? [] : [Capability.gitMessage]),
    ...(reviewer === undefined ? [] : [Capability.modesV2]),
    ...(options.capabilities?.() ?? []),
  ]
  const terminals = makeTerminals(state, terminalEnabled)
  yield* Effect.addFinalizer(() => Effect.sync(() => terminals.closeAll()))
  // `~/.impact` (worktrees, attachments) under the first root: the home directory unless the machine says otherwise
  const home = options.roots[0] ?? homedir()
  /** A deleted or archived session's asks: closed in the engine and the hub, their rows deleted from the replica. */
  const closeSessionAsks = (sessionId: string) =>
    closeAsks(engine, hub, sessionId).pipe(Effect.andThen(options.onAsksDropped?.(sessionId) ?? Effect.void))
  const projects = makeProjects({
    state,
    workspace,
    engine,
    terminals,
    terminalEnabled,
    home,
    onSessionArchived: closeSessionAsks,
  })
  const files = makeFiles(workspace)
  const attachments = makeAttachments(workspace, path.join(home, ".impact", "attachments"))
  // the machine's added instructions, as the settings say now (they may have changed while the daemon was off)
  yield* engine.setInstructions(state.config().appendSystemPrompt)
  // workspaces' branches (and worktrees made outside the daemon), for the replicated rows; merged ones archived when
  // the machine says so (`autoArchiveMerged`)
  yield* projects.refresh.pipe(Effect.repeat(Schedule.spaced(REFRESH_EVERY)), Effect.forkScoped)
  const defaultMode = (): PermissionMode =>
    state.config().defaultMode ?? options.permissionMode ?? (reviewer === undefined ? "ask" : "auto")
  /** A workspace folder a git RPC names, resolved inside the roots. */
  const repo = (directory: string) => workspace.resolve(directory)

  const workspaceIdOf = (directory: string) => state.workspaceOf(directory)?.id

  const summary = Effect.fnUntraced(function* (session: EngineSession) {
    const known = hub.known(session.id)
    const head =
      known !== undefined
        ? known.head >= 0
          ? known.head
          : null
        : yield* engine.head(session.id).pipe(Effect.orElseSucceed(() => null))
    return {
      id: session.id as SessionId,
      title: session.title,
      directory: session.directory,
      ...(session.parentId === undefined ? {} : { parentId: session.parentId as SessionId }),
      status: known?.status() ?? { _tag: "Idle" },
      permissionMode: session.permissionMode,
      updatedAt: session.updatedAt,
      cost: session.cost,
      tokens: session.tokens,
      head,
      archived: session.archived,
      ...(workspaceIdOf(session.directory) === undefined ? {} : { workspaceId: workspaceIdOf(session.directory)! }),
      ...(session.agent === undefined ? {} : { agent: session.agent }),
      ...(session.model === undefined ? {} : { model: session.model }),
    } satisfies SessionSummary
  })

  const changed = (sessionId: string) => () => options.onSessionChanged?.(sessionId) ?? Effect.void

  const handlers = CodeRpcs.of({
    Info: () =>
      Effect.gen(function* () {
        const recent = yield* engine
          .listSessions({ limit: PROJECT_SCAN })
          .pipe(Effect.orElseSucceed(() => ({ items: [], next: null })))
        const directories = [...new Set(recent.items.filter((s) => s.parentId === undefined).map((s) => s.directory))]
        return {
          daemonVersion: options.daemonVersion,
          engine: { name: engine.name, version: engine.version },
          capabilities: announced(),
          projects: [
            ...state.projects().map(toProjectRow),
            ...directories
              .filter(
                (directory) =>
                  workspace.allows(directory) &&
                  state.project(projectId(directory)) === undefined &&
                  !state.isRemoved(directory),
              )
              .map(toProject),
          ],
          permissionMode: defaultMode(),
        }
      }),
    SessionsList: ({ directory, archived, cursor, limit }) =>
      Effect.gen(function* () {
        const page = yield* engine
          .listSessions({ directory, archived, cursor, limit: Math.max(1, Math.min(limit ?? DEFAULT_PAGE, MAX_PAGE)) })
          .pipe(Effect.orElseSucceed(() => ({ items: [], next: null })))
        const items = yield* Effect.forEach(
          page.items.filter((session) => workspace.allows(session.directory)),
          summary,
        )
        return { items, next: page.next }
      }),
    SessionsCreate: ({ directory, title, agent, model, variant }) =>
      Effect.gen(function* () {
        const resolved = yield* workspace.projectDirectory(directory)
        const config = state.config()
        const session = yield* engine
          .createSession({
            directory: resolved,
            title,
            agent: agent ?? config.defaultAgent,
            model: model ?? config.defaultModel,
            variant,
            mode: defaultMode(),
          })
          .pipe(Effect.mapError((error) => new PathRefused({ path: directory, reason: error.message })))
        yield* hub.mapper(session.id)
        return yield* summary(session)
      }),
    SessionRename: ({ sessionId, title }) =>
      engine.renameSession(sessionId, title).pipe(Effect.tap(changed(sessionId))),
    SessionArchive: ({ sessionId, archived }) =>
      engine.archiveSession(sessionId, archived).pipe(
        Effect.tap(changed(sessionId)),
        Effect.tap(() => (archived ? closeSessionAsks(sessionId) : Effect.void)),
      ),
    SessionSetMode: ({ sessionId, mode }) =>
      engine.setMode(sessionId, mode).pipe(
        Effect.tap(changed(sessionId)),
        // asks already open when the session turns to `auto` or `bypass` are reviewed as new ones would be
        Effect.tap(() =>
          mode === "auto" || mode === "bypass" ? (reviewer?.sweep(sessionId) ?? Effect.void) : Effect.void,
        ),
      ),
    SessionPrompt: ({ sessionId, clientMessageId, text, files, delivery, model, agent, variant }) =>
      Effect.gen(function* () {
        const session = yield* engine.getSession(sessionId)
        const attached = yield* Effect.forEach(files ?? [], (file) =>
          workspace
            .resolve(session.directory, file)
            .pipe(Effect.mapError((refused) => new EngineFailed({ message: `${refused.path}: ${refused.reason}` }))),
        )
        return yield* engine.prompt({
          sessionId,
          messageId: engineMessageId(clientMessageId),
          text,
          files: attached,
          delivery,
          model,
          variant,
          agent,
        })
      }),
    SessionStop: ({ sessionId, thenSteer }) =>
      engine.interrupt(sessionId, thenSteer === true).pipe(Effect.map((stopped) => ({ stopped }))),
    SessionCancelMessage: ({ sessionId, messageId }) => engine.cancelMessage(sessionId, messageId),
    SessionEvents: ({ sessionId, after }) => hub.events(sessionId, after),
    AsksPending: () => Effect.sync(() => pendingAsks(hub)),
    PermissionReply: ({ sessionId, requestId, decision, message, shownHash }) =>
      engine
        .getSession(sessionId)
        .pipe(Effect.andThen(replyPermission(engine, hub, { sessionId, requestId, decision, message, shownHash }))),
    FormReply: ({ sessionId, formId, answer }) =>
      engine.getSession(sessionId).pipe(Effect.andThen(replyForm(engine, hub, { sessionId, formId, answer }))),
    FormDismiss: ({ sessionId, formId, message }) =>
      engine.getSession(sessionId).pipe(Effect.andThen(dismissForm(engine, hub, { sessionId, formId, message }))),
    FsList: ({ directory, path }) => workspace.list(directory, path),
    FsRead: ({ directory, path, offset, limit }) => workspace.read(directory, path, offset, limit),
    FsFind: ({ directory, query, limit }) => workspace.find(directory, query, limit),
    VcsStatus: ({ directory }) =>
      workspace.resolve(directory).pipe(
        Effect.flatMap((resolved) => engine.vcsStatus(resolved)),
        Effect.catchTag("EngineFailed", () => Effect.succeed({ branch: null, files: [] })),
      ),
    VcsDiff: ({ directory, path }) =>
      Effect.gen(function* () {
        const resolved = yield* workspace.resolve(directory)
        if (path !== undefined) yield* workspace.resolve(resolved, path)
        return yield* engine.vcsDiff(resolved, path).pipe(Effect.orElseSucceed(() => ""))
      }),
    TerminalOpen: ({ directory, cols, rows, command, title }) =>
      workspace.projectDirectory(directory).pipe(
        Effect.flatMap((resolved) =>
          terminals.open({
            directory: resolved,
            workspaceId: workspaceIdOf(resolved) ?? null,
            cols,
            rows,
            command,
            title,
          }),
        ),
      ),
    TerminalWrite: ({ terminalId, data }) => terminals.write(terminalId, data),
    TerminalResize: ({ terminalId, cols, rows }) => terminals.resize(terminalId, cols, rows),
    TerminalClose: ({ terminalId }) => terminals.close(terminalId),
    TerminalAttach: ({ terminalId, after }) => terminals.attach(terminalId, after),
    TerminalRename: ({ terminalId, title }) => terminals.rename(terminalId, title),
    FsCreate: ({ directory, path, kind }) => files.create(directory, path, kind),
    FsRename: ({ directory, path, to }) => files.rename(directory, path, to),
    FsDelete: ({ directory, path }) => files.remove(directory, path),
    FsWrite: ({ directory, path, text, expectedHash }) => files.write(directory, path, text, expectedHash),
    FsWatch: ({ directory, path }) => files.watch(directory, path),
    SessionDelete: ({ sessionId }) =>
      engine.deleteSession(sessionId).pipe(Effect.tap(() => closeSessionAsks(sessionId))),
    SessionFork: ({ sessionId, messageId, directory }) =>
      Effect.gen(function* () {
        const target = directory === undefined ? undefined : yield* workspace.projectDirectory(directory)
        const session = yield* engine
          .forkSession({ sessionId, messageId, directory: target })
          .pipe(
            Effect.catchTag("EngineFailed", (error) =>
              Effect.fail(new PathRefused({ path: directory ?? "", reason: error.message })),
            ),
          )
        yield* hub.mapper(session.id)
        return yield* summary(session)
      }),
    SessionRevert: ({ sessionId, messageId }) => engine.revert(sessionId, messageId),
    SessionUnrevert: ({ sessionId }) => engine.unrevert(sessionId),
    CommandsList: ({ directory }) =>
      workspace.resolve(directory).pipe(
        Effect.flatMap((resolved) => engine.commands(resolved).pipe(Effect.orElseSucceed(() => []))),
        Effect.map((list) => list.map((command) => ({ ...command, source: "engine" }))),
      ),
    SessionCommand: ({ sessionId, command, args }) =>
      engine.command({ sessionId, name: command.replace(/^\//, ""), args: args ?? "" }),
    AttachmentPut: ({ name, bytes, path }) => attachments.put({ name, bytes, path }),
    JobCancel: ({ sessionId, jobId }) => engine.cancelJob(sessionId, jobId),
    ProjectAdd: ({ directory }) => projects.add(directory),
    ProjectClone: ({ url, directory, name, idempotencyKey }) =>
      projects.clone({ url, directory, name, idempotencyKey }),
    ProjectRemove: ({ projectId }) => projects.remove(projectId),
    ProjectRename: ({ projectId, name }) => projects.rename(projectId, name),
    ProjectSettingsSet: ({ projectId, icon, defaultBranch }) => projects.settings(projectId, { icon, defaultBranch }),
    ProjectConfigRead: ({ projectId }) => projects.readConfig(projectId),
    ProjectConfigWrite: ({ projectId, config, expectedRevision }) =>
      projects.writeConfig(projectId, config, expectedRevision),
    WorkspaceCreate: (input) => projects.createWorkspace(input),
    WorkspaceUpdate: ({ workspaceId, title, pinned }) => projects.updateWorkspace(workspaceId, { title, pinned }),
    WorkspaceArchiveRisk: ({ workspaceId }) => projects.archiveRisk(workspaceId),
    WorkspaceArchive: ({ workspaceId }) => projects.archive(workspaceId),
    WorkspaceUnarchive: ({ workspaceId }) => projects.unarchive(workspaceId),
    MachineConfigGet: () => Effect.sync(() => projects.config()),
    MachineConfigSet: ({ config }) =>
      projects.setConfig(config).pipe(Effect.tap((next) => engine.setInstructions(next.appendSystemPrompt))),
    GitBranches: ({ directory, query, remote, limit }) =>
      repo(directory).pipe(Effect.flatMap((cwd) => Git.branches(cwd, { query, remote, limit }))),
    GitDiff: ({ directory, mode, base, path }) =>
      Effect.gen(function* () {
        const cwd = yield* repo(directory)
        if (path !== undefined) yield* workspace.resolveNew(cwd, path)
        const against = base ?? (yield* projects.baseOf(cwd))
        return yield* Git.diff(cwd, mode, against, path)
      }),
    GitCommits: ({ directory, base, limit }) =>
      repo(directory).pipe(Effect.flatMap((cwd) => Git.commits(cwd, base, limit))),
    GitCommitDiff: ({ directory, sha, path }) =>
      repo(directory).pipe(Effect.flatMap((cwd) => Git.commitDiff(cwd, sha, path))),
    GitDiscard: ({ directory, paths }) =>
      Effect.gen(function* () {
        const cwd = yield* repo(directory)
        for (const file of paths) yield* workspace.resolveNew(cwd, file)
        yield* Git.discard(cwd, paths)
      }),
    GitCommit: ({ directory, message, files: selected }) =>
      Effect.gen(function* () {
        const cwd = yield* repo(directory)
        for (const file of selected ?? []) yield* workspace.resolveNew(cwd, file)
        return yield* Git.commit(cwd, message, selected)
      }),
    GitCommitMessage: ({ directory, files: selected }) =>
      Effect.gen(function* () {
        const writer = options.commitMessages
        if (writer === undefined) return yield* new NotSupported({ message: "this daemon writes no commit messages" })
        const cwd = yield* repo(directory)
        for (const file of selected ?? []) yield* workspace.resolveNew(cwd, file)
        return { message: yield* writer.write(cwd, selected, state.config().defaultModel) }
      }),
    GitPush: ({ directory, force }) => repo(directory).pipe(Effect.flatMap((cwd) => Git.push(cwd, force === true))),
    GitPull: ({ directory, rebase }) => repo(directory).pipe(Effect.flatMap((cwd) => Git.pull(cwd, rebase === true))),
    GitMerge: ({ directory, baseRef }) =>
      Effect.gen(function* () {
        const cwd = yield* repo(directory)
        const record = state.workspaceOf(cwd)
        const project = record === undefined ? undefined : state.project(record.projectId)
        if (project === undefined)
          return yield* new GitFailed({ message: "this folder is not a workspace of a project" })
        const branch = yield* Git.currentBranch(cwd)
        if (branch === null) return yield* new GitFailed({ message: "not on a branch (detached HEAD)" })
        const target = baseRef ?? (yield* projects.baseOf(cwd))
        if (target === null) return yield* new GitFailed({ message: "the project has no base branch" })
        const checkedOut = yield* Git.currentBranch(project.directory)
        if (checkedOut !== target) {
          return yield* new GitFailed({
            message: `the project's checkout is on ${checkedOut ?? "no branch"}, not ${target}`,
            reason: "dirty",
          })
        }
        return yield* Git.merge(project.directory, branch)
      }),
    GitMergeFromBase: ({ directory, base }) =>
      Effect.gen(function* () {
        const cwd = yield* repo(directory)
        const target = base ?? (yield* projects.baseOf(cwd))
        if (target === null) return yield* new GitFailed({ message: "the project has no base branch" })
        // the base's upstream when there is one (fetched first), else the local branch
        const upstream = yield* Git.git(cwd, ["rev-parse", "--abbrev-ref", `${target}@{upstream}`]).pipe(
          Effect.map((out) => out.trim()),
          Effect.orElseSucceed(() => null),
        )
        if (upstream !== null) {
          yield* Git.git(cwd, ["fetch", "--quiet", upstream.split("/")[0]!], Git.NETWORK_TIMEOUT).pipe(Effect.ignore)
        }
        return yield* Git.merge(cwd, upstream ?? target)
      }),
    GitSwitchBranch: ({ directory, branch, create, from }) =>
      repo(directory).pipe(Effect.flatMap((cwd) => Git.switchBranch(cwd, branch, create === true, from))),
    PrCreate: ({ directory, title, body, base, draft }) =>
      repo(directory).pipe(Effect.flatMap((cwd) => Git.prCreate(cwd, { title, body, base, draft }))),
    PrStatus: ({ directory }) => repo(directory).pipe(Effect.flatMap((cwd) => Git.prStatus(cwd))),
    PrMerge: ({ directory, method }) => repo(directory).pipe(Effect.flatMap((cwd) => Git.prMerge(cwd, method))),
  })

  const handlersLayer = CodeRpcs.toLayer(handlers)

  const serve = (connection: AdmittedConnection): Effect.Effect<void, never, Scope.Scope> =>
    Layer.build(
      RpcServer.layer(CodeRpcs).pipe(
        Layer.provide(handlersLayer),
        Layer.provide(layerServerProtocol(connection.socket, connection.connectionId)),
        Layer.provide(CodeRpcSerialization),
      ),
    ).pipe(
      Effect.andThen(
        Effect.logInfo("code: serving a connection").pipe(Effect.annotateLogs({ cid: connection.connectionId })),
      ),
      Effect.andThen(Effect.never),
    )

  return { serve, hub, workspace, state, announced, refresh: projects.refresh } satisfies CodeServer
})
