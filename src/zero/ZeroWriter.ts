/**
 * Keeps the Code replica (`storage/CodeStore.ts`) in step with the engine:
 *
 * 1. At start (the hub's subscription already open, so nothing published meanwhile is lost): every session the engine
 *    lists gets its row, and the durable log after its stored head is replayed into it (a fresh mapper over
 *    `engine.log`); asks are taken from the engine (`pendingPermissions`), statuses start idle (a restart ends turns).
 * 2. Then every envelope the hub publishes (`Sessions.ts`), in order (`Projection.ts`). A durable seq at or below the
 *    session's head is skipped; a gap is filled from the log first.
 * 3. Around it: the machine's registry (`server/State.ts`: projects, workspaces, terminals) mirrored as it changes, a
 *    session's workspace and project rows derived from its folder where the registry has none
 *    ({@link WorkspaceResolver}; a folder of a project the user removed keeps its workspace row, never its project
 *    row: the web's tree shows projects, History its sessions), each workspace's status and session count, and its
 *    git status after a step or turn ended, at start and every {@link GIT_POLL}.
 *
 * Everything that waits runs in one fiber, so the store sees one writer; the registry's changes are single
 * synchronous transactions between them.
 */
import { Duration, Effect, Option, type Scope, Stream } from "effect"
import path from "node:path"
import type { CodeEngineShape, EngineSession } from "../engine.ts"
import type { CodeEnvelope } from "../protocol/contract/CodeEvent.ts"
import type { WorkspaceStatus } from "../protocol/contract/zero/schema.ts"
import type { SessionHub } from "../server/Sessions.ts"
import type { CodeState, ProjectRecord, StateChange, TerminalRecord, WorkspaceRecord } from "../server/State.ts"
import { projectId, toProject } from "../server/Workspace.ts"
import type { CodeStore, Row } from "../storage/CodeStore.ts"
import { applyEnvelope, clearTranscript, removeSession } from "./Projection.ts"

/** How often the git status of recently active workspaces is read again. */
const GIT_POLL = Duration.minutes(2)
/** Workspaces the poll reads: the most recently active ones. */
const GIT_POLL_WORKSPACES = 20
/** Sessions per page when listing the engine's. */
const PAGE = 200

/** Where a session's folder belongs. */
export interface WorkspacePlace {
  readonly projectId: string
  readonly workspaceId: string
}

/**
 * The project and workspace of a folder. By default a folder is its own project and that project's `local`
 * workspace (the ids `Workspace.ts`'s `projectId` gives); the machine's project registry replaces it.
 */
export type WorkspaceResolver = (directory: string) => WorkspacePlace

/** The default {@link WorkspaceResolver}: one project per folder, one local workspace per project. */
export const folderWorkspace: WorkspaceResolver = (directory) => {
  const id = projectId(directory)
  return { projectId: id, workspaceId: id }
}

/** The registry's workspace holding a folder (the deepest one), else {@link folderWorkspace}. */
export const registryWorkspace =
  (state: CodeState): WorkspaceResolver =>
  (directory) => {
    const record = state.workspaceOf(directory)
    return record === undefined ? folderWorkspace(directory) : { projectId: record.projectId, workspaceId: record.id }
  }

export interface ZeroWriterOptions {
  readonly engine: CodeEngineShape
  readonly hub: SessionHub
  readonly store: CodeStore
  /** Folders a client may reach: sessions elsewhere stay out of the replica. */
  readonly allows: (directory: string) => boolean
  /** The machine's registry: its projects, workspaces and terminals become rows, and it places sessions. */
  readonly state?: CodeState | undefined
  /** Where a session's folder belongs; by default the registry's workspace, else the folder's own. */
  readonly resolve?: WorkspaceResolver | undefined
}

export interface ZeroWriter {
  /** Reads a session's title, mode and archived flag from the engine again (after an RPC changed one). */
  readonly touch: (sessionId: string) => Effect.Effect<void>
  /** Deletes a session's ask rows (it was deleted or archived) and recounts their workspaces. */
  readonly dropAsks: (sessionId: string) => Effect.Effect<void>
}

const STATUS_RANK: Record<WorkspaceStatus, number> = { waiting: 3, working: 2, failed: 1, idle: 0 }

/** Starts the writer in the current scope; see the module comment. */
export const startZeroWriter = Effect.fnUntraced(function* (
  options: ZeroWriterOptions,
): Effect.fn.Return<ZeroWriter, never, Scope.Scope> {
  const { engine, hub, store } = options
  const state = options.state
  const resolve = options.resolve ?? (state === undefined ? folderWorkspace : registryWorkspace(state))
  const envelopes = yield* hub.subscribe

  /** A folder of a project the user removed: its sessions keep their workspace, never bring back a project row. */
  const removed = (directory: string) => state?.isRemoved(directory) === true

  const ensurePlace = (directory: string, at: number): WorkspacePlace => {
    const place = resolve(directory)
    if (store.get("project", place.projectId) === undefined && !removed(directory)) {
      const project = toProject(directory)
      store.put("project", {
        id: place.projectId,
        name: project.name,
        directory,
        vcs: project.vcs,
        added: false,
        createdAt: at,
        updatedAt: at,
      })
    }
    if (store.get("workspace", place.workspaceId) === undefined) {
      store.put("workspace", {
        id: place.workspaceId,
        projectId: place.projectId,
        directory,
        kind: place.workspaceId === place.projectId ? "local" : "worktree",
        name: path.basename(directory) || directory,
        status: "idle",
        sessionCount: 0,
        createdAt: at,
        updatedAt: at,
      })
    }
    return place
  }

  /** The session's row, made from the engine's summary when it has none. */
  const ensureSession = (session: EngineSession) => {
    const existing = store.get("session", session.id)
    const place = ensurePlace(session.directory, session.updatedAt)
    const fields: Row = {
      title: session.title,
      archived: session.archived,
      permissionMode: session.permissionMode,
      parentId: session.parentId ?? null,
    }
    if (existing !== undefined) return void store.patch("session", session.id, fields)
    store.put("session", {
      ...fields,
      id: session.id,
      workspaceId: place.workspaceId,
      projectId: place.projectId,
      directory: session.directory,
      agent: session.agent ?? null,
      status: { _tag: "Idle" },
      createdAt: session.updatedAt,
      updatedAt: session.updatedAt,
      cost: session.cost,
      tokens: session.tokens,
      turnOpen: false,
    })
  }

  const recountWorkspace = (workspaceId: string) => {
    const sessions = store.where("session", "workspaceId", workspaceId)
    const asks = store.where("ask", "workspaceId", workspaceId)
    let status: WorkspaceStatus = asks.length > 0 ? "waiting" : "idle"
    let lastActivityAt: number | null = null
    let count = 0
    for (const session of sessions) {
      if (session["archived"] === true) continue
      if (session["parentId"] === null) count += 1
      const updatedAt = session["updatedAt"] as number
      if (lastActivityAt === null || updatedAt > lastActivityAt) lastActivityAt = updatedAt
      const busy = session["turnOpen"] === true || (session["status"] as { _tag: string })._tag !== "Idle"
      if (busy && STATUS_RANK[status] < STATUS_RANK.working) status = "working"
    }
    store.patch("workspace", workspaceId, { status, sessionCount: count, lastActivityAt })
  }

  // --- the machine's registry
  const putProject = (record: ProjectRecord) => {
    const folder = toProject(record.directory)
    store.put("project", {
      id: record.id,
      name: record.customName ?? folder.name,
      directory: record.directory,
      vcs: folder.vcs,
      added: true,
      icon: record.icon,
      defaultBranch: record.defaultBranch,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    })
  }
  const putWorkspace = (record: WorkspaceRecord) => {
    const existing = store.get("workspace", record.id)
    store.put("workspace", {
      // What the writer keeps up to date itself survives the registry's update.
      status: "idle",
      sessionCount: 0,
      ...(existing === undefined
        ? {}
        : {
            status: existing["status"],
            sessionCount: existing["sessionCount"],
            lastActivityAt: existing["lastActivityAt"],
            pr: existing["pr"],
          }),
      id: record.id,
      projectId: record.projectId,
      directory: record.directory,
      kind: record.kind,
      name: record.title ?? (path.basename(record.directory) || record.directory),
      title: record.title,
      branch: record.branch ?? existing?.["branch"] ?? null,
      pinnedAt: record.pinnedAt,
      archivedAt: record.archivedAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    })
  }
  const putTerminal = (record: TerminalRecord) =>
    store.put("terminal", {
      id: record.id,
      workspaceId: record.workspaceId ?? resolve(record.directory).workspaceId,
      directory: record.directory,
      title: record.title,
      command: record.command,
      exitCode: record.exitCode ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    })
  /**
   * Moves sessions (and their asks) to the workspace the resolver now names, recounts both ends and drops the derived
   * rows nobody uses any more (a folder's own workspace and project the registry has replaced).
   */
  const rehome = () => {
    const touched = new Set<string>()
    for (const row of [...store.all("session")]) {
      const place = ensurePlace(row["directory"] as string, row["updatedAt"] as number)
      if (place.workspaceId === row["workspaceId"] && place.projectId === row["projectId"]) continue
      touched.add(row["workspaceId"] as string).add(place.workspaceId)
      store.patch("session", row["id"] as string, { workspaceId: place.workspaceId, projectId: place.projectId })
      for (const ask of store.where("ask", "sessionId", row["id"] as string))
        store.patch("ask", ask["id"] as string, { workspaceId: place.workspaceId })
    }
    const registered = new Set(state?.workspaces().map((record) => record.id) ?? [])
    const projects = new Set(state?.projects().map((record) => record.id) ?? [])
    for (const workspace of [...store.all("workspace")]) {
      const id = workspace["id"] as string
      if (registered.has(id) || store.where("session", "workspaceId", id).length > 0) continue
      if (state !== undefined) {
        store.remove("workspace", id)
        store.remove("gitStatus", id)
        touched.delete(id)
      }
    }
    for (const project of [...store.all("project")]) {
      const id = project["id"] as string
      if (projects.has(id)) continue
      if (!removed(project["directory"] as string) && store.where("workspace", "projectId", id).length > 0) continue
      if (state !== undefined) store.remove("project", id)
    }
    for (const id of touched) if (store.get("workspace", id) !== undefined) recountWorkspace(id)
  }
  const mirror = (change: StateChange) => {
    switch (change.table) {
      case "projects":
        if (change.row === null) store.remove("project", change.id)
        else putProject(change.row)
        return rehome()
      case "workspaces":
        if (change.row === null) store.remove("workspace", change.id)
        else putWorkspace(change.row)
        return rehome()
      case "terminals":
        if (change.row === null) return void store.remove("terminal", change.id)
        return putTerminal(change.row)
      case "config":
        return
    }
  }
  if (state !== undefined) {
    store.transaction(() => {
      for (const record of state.projects()) putProject(record)
      for (const record of state.workspaces()) putWorkspace(record)
      // Terminals end with the daemon: the registry's are the live ones.
      for (const row of [...store.all("terminal")]) store.remove("terminal", row["id"] as string)
      for (const record of state.terminals()) putTerminal(record)
    })
    const runFork = Effect.runForkWith(yield* Effect.context<never>())
    const unsubscribe = state.subscribe((change) => {
      try {
        store.transaction(() => mirror(change))
      } catch (error) {
        runFork(Effect.logWarning("zero: could not mirror a registry change", String(error)))
      }
    })
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))
  }

  // --- git status
  const refreshGit = Effect.fnUntraced(function* (workspaceId: string) {
    const workspace = store.get("workspace", workspaceId)
    if (workspace === undefined || workspace["archivedAt"] !== null) return
    const directory = workspace["directory"] as string
    const status = yield* engine.vcsStatus(directory).pipe(Effect.option)
    if (Option.isNone(status)) return
    const files = status.value.files
    store.put("gitStatus", {
      workspaceId,
      directory,
      branch: status.value.branch,
      files: JSON.parse(JSON.stringify(files)),
      additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
      deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
      filesChanged: files.length,
      updatedAt: Date.now(),
    })
    store.patch("workspace", workspaceId, { branch: status.value.branch })
  })
  const gitDue = new Set<string>()

  // --- catching a session up from its durable log
  const catchUp = Effect.fnUntraced(function* (sessionId: string) {
    const row = store.get("session", sessionId)
    if (row === undefined) return
    let after = row["head"] as number | null
    const head = yield* engine.head(sessionId).pipe(Effect.orElseSucceed(() => null))
    if (head !== null && after !== null && after > head) {
      // The engine's log is shorter than the rows (its store was reset): start over.
      store.transaction(() => {
        clearTranscript(store, sessionId)
        store.patch("session", sessionId, { head: null })
      })
      after = null
    }
    if (head === null || (after !== null && after >= head)) return
    const mapper = engine.mapper(sessionId)
    const batch: Array<CodeEnvelope> = []
    const flush = () =>
      store.transaction(() => {
        for (const envelope of batch.splice(0)) {
          if (envelope.live === 0) applyEnvelope(store, envelope)
        }
      })
    yield* engine.log(sessionId, after).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          const envelope = mapper.push(event, event.created ?? Date.now())
          if (envelope === undefined) return
          batch.push(envelope)
          if (batch.length >= 500) flush()
        }),
      ),
      Effect.catchCause((cause) => Effect.logWarning("zero: could not read a session's log", cause)),
    )
    flush()
  })

  const known = (sessionId: string) =>
    store.get("session", sessionId) !== undefined
      ? Effect.succeed(true)
      : engine.getSession(sessionId).pipe(
          Effect.map((session) => {
            if (!options.allows(session.directory)) return false
            store.transaction(() => ensureSession(session))
            return true
          }),
          Effect.orElseSucceed(() => false),
        )

  const onEnvelope = Effect.fnUntraced(function* (envelope: CodeEnvelope) {
    if (!(yield* known(envelope.sessionId))) return
    const row = store.get("session", envelope.sessionId)!
    const head = row["head"] as number | null
    if (envelope.live === 0 && envelope.event._tag !== "Reset") {
      if (head !== null && envelope.seq <= head) return
      if (envelope.seq > (head ?? -1) + 1) {
        yield* catchUp(envelope.sessionId)
        const caught = store.get("session", envelope.sessionId)?.["head"] as number | null
        if (caught !== null && envelope.seq <= caught) return
      }
    }
    const workspaceId = row["workspaceId"] as string
    const applied = store.transaction(() => {
      const result = applyEnvelope(store, envelope)
      if (result.deleted) removeSession(store, envelope.sessionId)
      if (result.statusChanged) recountWorkspace(workspaceId)
      return result
    })
    if (applied.filesMayHaveChanged) gitDue.add(workspaceId)
  })

  // --- start
  const backfill = Effect.gen(function* () {
    const started = Date.now()
    const sessions: Array<EngineSession> = []
    let cursor: string | undefined
    do {
      const page = yield* engine
        .listSessions({ cursor, limit: PAGE })
        .pipe(Effect.orElseSucceed(() => ({ items: [] as ReadonlyArray<EngineSession>, next: null })))
      sessions.push(...page.items.filter((session) => options.allows(session.directory)))
      cursor = page.next ?? undefined
    } while (cursor !== undefined)
    store.transaction(() => {
      for (const ask of [...store.all("ask")]) store.remove("ask", ask["id"] as string)
      for (const session of sessions) ensureSession(session)
      // A restart ended every turn; a session the list lacks (archived, older) keeps its rows until it is deleted.
      for (const row of [...store.all("session")])
        store.patch("session", row["id"] as string, { status: { _tag: "Idle" } })
      rehome()
    })
    for (const session of sessions) yield* catchUp(session.id)
    const directories = [...new Set(sessions.map((session) => session.directory))]
    for (const directory of directories) {
      const pending = yield* engine.pendingPermissions(directory).pipe(Effect.orElseSucceed(() => []))
      store.transaction(() => {
        for (const open of pending) {
          const row = store.get("session", open.sessionId)
          if (row === undefined) continue
          store.put("ask", {
            id: open.ask.requestId,
            sessionId: open.sessionId,
            workspaceId: row["workspaceId"],
            kind: "permission",
            ask: JSON.parse(JSON.stringify(open.ask)),
            createdAt: Date.now(),
          })
        }
      })
    }
    store.transaction(() => {
      for (const workspace of [...store.all("workspace")]) recountWorkspace(workspace["id"] as string)
    })
    for (const workspace of recentWorkspaces()) gitDue.add(workspace)
    yield* Effect.logInfo("zero: replica caught up").pipe(
      Effect.annotateLogs({ sessions: sessions.length, ms: Date.now() - started }),
    )
  })

  const recentWorkspaces = () =>
    [...store.all("workspace")]
      .filter((workspace) => workspace["archivedAt"] === null)
      .sort((a, b) => ((b["lastActivityAt"] as number) ?? 0) - ((a["lastActivityAt"] as number) ?? 0))
      .slice(0, GIT_POLL_WORKSPACES)
      .map((workspace) => workspace["id"] as string)

  const drainGit = Effect.suspend(() => {
    const due = [...gitDue]
    gitDue.clear()
    return Effect.forEach(due, refreshGit, { discard: true })
  })

  yield* Effect.gen(function* () {
    yield* backfill
    yield* drainGit
    yield* envelopes.pipe(
      Stream.runForEach((envelope) =>
        onEnvelope(envelope).pipe(
          Effect.andThen(drainGit),
          Effect.catchCause((cause) => Effect.logWarning("zero: could not write an event", cause)),
        ),
      ),
    )
  }).pipe(
    Effect.catchCause((cause) => Effect.logError("zero: the replica's writer stopped", cause)),
    Effect.forkScoped,
  )
  yield* Effect.sync(() => {
    for (const workspace of recentWorkspaces()) gitDue.add(workspace)
  }).pipe(Effect.andThen(drainGit), Effect.delay(GIT_POLL), Effect.forever, Effect.forkScoped)

  return {
    touch: (sessionId) =>
      engine.getSession(sessionId).pipe(
        Effect.map((session) => {
          if (options.allows(session.directory)) store.transaction(() => ensureSession(session))
        }),
        Effect.ignore,
      ),
    dropAsks: (sessionId) =>
      Effect.sync(() =>
        store.transaction(() => {
          const asks = store.where("ask", "sessionId", sessionId)
          for (const ask of asks) store.remove("ask", ask["id"] as string)
          for (const workspaceId of new Set(asks.map((ask) => ask["workspaceId"] as string)))
            if (store.get("workspace", workspaceId) !== undefined) recountWorkspace(workspaceId)
        }),
      ),
  }
})
