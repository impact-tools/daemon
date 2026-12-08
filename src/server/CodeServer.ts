/**
 * The `CodeRpcs` server: what a browser (or the TUI) reaches through the relay once its connection passed admission
 * (`relay/Admission.ts`). One `RpcServer` per connection, over the channel's RPC socket (`0x40` frames,
 * `RpcSerialization.layerSchemaBinary` via `CodeRpcSerialization`); every connection shares one engine and one
 * {@link SessionHub}.
 *
 * - Sessions: list, create (inside the allowed roots), rename, archive, mode, prompt (idempotent by
 *   `clientMessageId`), stop, cancel a queued message, and the event stream (`Sessions.ts`).
 * - Asks: permission replies (`once`/`reject`, checked against `shownHash`) and forms (`Asks.ts`).
 * - Workspace: `FsList`/`FsRead`/`FsFind` and `VcsStatus`/`VcsDiff`, inside the machine's roots only
 *   (`Workspace.ts`), else `PathRefused`.
 * - Terminal: off on every machine in the MVP (`TerminalOff`), and `terminal.v1` is not announced.
 * - `Info` announces what this daemon serves (`MVP_CAPABILITIES`).
 */
import { Effect, Layer, type Scope, Stream } from "effect"
import { RpcServer } from "effect/rpc"
import { createHash } from "node:crypto"
import { CodeRpcSerialization, layerServerProtocol } from "../channel/effect.ts"
import type { CodeEngineShape, EngineSession } from "../engine.ts"
import { MVP_CAPABILITIES } from "../protocol/contract/Capabilities.ts"
import type { SessionId } from "../protocol/contract/CodeEvent.ts"
import {
  CodeRpcs,
  EngineFailed,
  NotSupported,
  PathRefused,
  type PermissionMode,
  type SessionSummary,
  TerminalOff,
} from "../protocol/contract/CodeRpcs.ts"
import type { AdmittedConnection } from "../relay/Admission.ts"
import { dismissForm, pendingAsks, replyForm, replyPermission } from "./Asks.ts"
import { makeSessionHub, type SessionHub } from "./Sessions.ts"
import { makeWorkspace, toProject, type Workspace } from "./Workspace.ts"

export interface CodeServerOptions {
  readonly engine: CodeEngineShape
  readonly daemonVersion: string
  /** Folders a client may reach (by default the home directory). */
  readonly roots: ReadonlyArray<string>
  /** The daemon's state directory: never shown, never given to the agent. */
  readonly dataDir: string
  /** The mode a new session starts in (the machine's setting). */
  readonly permissionMode?: PermissionMode | undefined
}

/** Sessions per `SessionsList` page when the client names no limit, and at most. */
export const DEFAULT_PAGE = 50
export const MAX_PAGE = 200
/** How many recent sessions `Info` looks at for its project list. */
const PROJECT_SCAN = 200

const TERMINAL_OFF = "the terminal is off on this machine"
const NOT_SUPPORTED = "this impactd does not serve it yet"
const notSupported = () => Effect.fail(new NotSupported({ message: NOT_SUPPORTED }))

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
}

/** Builds the server (and its session hub, whose reader runs with the scope). */
export const makeCodeServer = Effect.fnUntraced(function* (options: CodeServerOptions) {
  const { engine } = options
  const hub = yield* makeSessionHub(engine)
  const workspace = makeWorkspace({ roots: options.roots, hidden: [options.dataDir] })
  const defaultMode = options.permissionMode ?? "ask"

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
    } satisfies SessionSummary
  })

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
          capabilities: [...MVP_CAPABILITIES],
          projects: directories.filter((directory) => workspace.allows(directory)).map(toProject),
          permissionMode: defaultMode,
        }
      }),
    SessionsList: ({ directory, cursor, limit }) =>
      Effect.gen(function* () {
        const page = yield* engine
          .listSessions({ directory, cursor, limit: Math.max(1, Math.min(limit ?? DEFAULT_PAGE, MAX_PAGE)) })
          .pipe(Effect.orElseSucceed(() => ({ items: [], next: null })))
        const items = yield* Effect.forEach(
          page.items.filter((session) => workspace.allows(session.directory)),
          summary,
        )
        return { items, next: page.next }
      }),
    SessionsCreate: ({ directory, title, agent, model }) =>
      Effect.gen(function* () {
        const resolved = yield* workspace.projectDirectory(directory)
        const session = yield* engine
          .createSession({ directory: resolved, title, agent, model, mode: defaultMode })
          .pipe(Effect.mapError((error) => new PathRefused({ path: directory, reason: error.message })))
        yield* hub.mapper(session.id)
        return yield* summary(session)
      }),
    SessionRename: ({ sessionId, title }) => engine.renameSession(sessionId, title),
    SessionArchive: ({ sessionId, archived }) => engine.archiveSession(sessionId, archived),
    SessionSetMode: ({ sessionId, mode }) => engine.setMode(sessionId, mode),
    SessionPrompt: ({ sessionId, clientMessageId, text, files, delivery, model, agent }) =>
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
    TerminalOpen: () => Effect.fail(new TerminalOff({ message: TERMINAL_OFF })),
    TerminalWrite: () => Effect.fail(new TerminalOff({ message: TERMINAL_OFF })),
    TerminalResize: () => Effect.fail(new TerminalOff({ message: TERMINAL_OFF })),
    TerminalClose: () => Effect.fail(new TerminalOff({ message: TERMINAL_OFF })),
    TerminalAttach: () => Stream.fail(new TerminalOff({ message: TERMINAL_OFF })),
    TerminalRename: () => Effect.fail(new TerminalOff({ message: TERMINAL_OFF })),
    FsWatch: () => Stream.fail(new NotSupported({ message: NOT_SUPPORTED })),
    SessionDelete: notSupported,
    SessionFork: notSupported,
    SessionRevert: notSupported,
    SessionUnrevert: notSupported,
    CommandsList: notSupported,
    SessionCommand: notSupported,
    AttachmentPut: notSupported,
    JobCancel: notSupported,
    FsCreate: notSupported,
    FsRename: notSupported,
    FsDelete: notSupported,
    FsWrite: notSupported,
    ProjectAdd: notSupported,
    ProjectRemove: notSupported,
    ProjectRename: notSupported,
    ProjectSettingsSet: notSupported,
    ProjectConfigRead: notSupported,
    ProjectConfigWrite: notSupported,
    WorkspaceCreate: notSupported,
    WorkspaceUpdate: notSupported,
    WorkspaceArchiveRisk: notSupported,
    WorkspaceArchive: notSupported,
    WorkspaceUnarchive: notSupported,
    MachineConfigGet: notSupported,
    MachineConfigSet: notSupported,
    GitBranches: notSupported,
    GitDiff: notSupported,
    GitCommits: notSupported,
    GitCommitDiff: notSupported,
    GitDiscard: notSupported,
    GitCommit: notSupported,
    GitPush: notSupported,
    GitPull: notSupported,
    GitMerge: notSupported,
    GitMergeFromBase: notSupported,
    GitSwitchBranch: notSupported,
    PrCreate: notSupported,
    PrStatus: notSupported,
    PrMerge: notSupported,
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

  return { serve, hub, workspace } satisfies CodeServer
})
