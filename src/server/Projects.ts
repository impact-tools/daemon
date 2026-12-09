/**
 * Projects and workspaces (`projects.v1`): the registry of the user's projects on this machine, each project's local
 * checkout as a workspace, and the git worktrees the daemon makes for it under the worktrees folder
 * (`MachineConfig.worktreesRoot`, by default `~/.impact/worktrees/<project>/<slug>`, which must lie inside the roots).
 * Archiving a worktree archives its sessions (and closes their asks), closes its terminals, runs the teardown of `impact.json` and removes the
 * folder (the branch stays); unarchiving makes the folder again on that branch. With `MachineConfig.autoArchiveMerged`
 * the periodic re-read (`refresh`) archives a clean worktree whose branch was merged into its base. A project may also
 * come from a clone (`ProjectClone`, `projects.clone.v1`): the machine's own git clones into a new folder, which is then
 * added as `ProjectAdd` adds one. Removing a project (`ProjectRemove`, the files stay) hides it until its folder is
 * added again: its sessions, still listed, don't bring it back. The rows live in `State.ts`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { Effect, Fiber } from "effect"
import type { CodeEngineShape } from "../engine.ts"
import {
  FileChanged,
  GitFailed,
  type MachineConfig,
  PathRefused,
  type Project,
  type ProjectConfig,
  ProjectNotFound,
  type Workspace as WorkspaceRow,
  type WorkspaceArchiveRisk,
  WorkspaceNotFound,
} from "../protocol/contract/CodeRpcs.ts"
import * as Git from "./Git.ts"
import { type CodeState, folderId, type ProjectRecord, type WorkspaceRecord } from "./State.ts"
import type { Terminals } from "./Terminals.ts"
import { projectId, type Workspace } from "./Workspace.ts"

/** Sessions per page when a workspace's archive lists its sessions. */
const SESSION_PAGE = 200
/** Pages of sessions (live, then archived) searched for a derived project's folder. */
const DERIVED_PAGES = 5

/** The project's config file, at its folder's root. */
export const CONFIG_FILE = "impact.json"
/** How long `impact.json`'s teardown may run before archiving goes on without it. */
const TEARDOWN_TIMEOUT = 60_000
/** Icons: an emoji (a few code points) or a small image data URL. */
const MAX_ICON_BYTES = 64 * 1024
const ICON = /^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/

const ADJECTIVES = [
  "brave",
  "calm",
  "eager",
  "fancy",
  "gentle",
  "happy",
  "jolly",
  "keen",
  "lively",
  "merry",
  "noble",
  "proud",
  "quick",
  "quiet",
  "sunny",
  "swift",
  "tidy",
  "witty",
  "bold",
  "bright",
]
const ANIMALS = [
  "otter",
  "falcon",
  "panda",
  "lynx",
  "heron",
  "koala",
  "badger",
  "marten",
  "robin",
  "tapir",
  "gecko",
  "ibis",
  "yak",
  "wren",
  "orca",
  "puffin",
  "bison",
  "crane",
  "dingo",
  "egret",
]
/** Whether `child` lies inside the folder `parent`. */
const isInside = (parent: string, child: string) => {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}
const pick = (list: ReadonlyArray<string>) => list[Math.floor(Math.random() * list.length)]!
/** A generated branch and folder name: `brave-otter`. */
export const mnemonic = () => `${pick(ADJECTIVES)}-${pick(ANIMALS)}`
/** A name as a folder name. */
export const slugOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "workspace"

export const toProjectRow = (record: ProjectRecord): Project => ({
  id: record.id,
  name: record.customName ?? (path.basename(record.directory) || record.directory),
  directory: record.directory,
  vcs: existsSync(path.join(record.directory, ".git")) ? "git" : null,
  added: true,
  icon: record.icon,
  defaultBranch: record.defaultBranch,
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
})

export const toWorkspaceRow = (record: WorkspaceRecord): WorkspaceRow => ({ ...record })

const readConfigFile = (directory: string) => {
  const file = path.join(directory, CONFIG_FILE)
  if (!existsSync(file)) return { raw: {} as Record<string, any>, text: null as string | null }
  const text = readFileSync(file, "utf8")
  try {
    const raw = JSON.parse(text)
    return { raw: raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {}, text }
  } catch {
    return { raw: {}, text }
  }
}

const commandsOf = (value: unknown): Array<string> =>
  typeof value === "string"
    ? value.trim() === ""
      ? []
      : [value]
    : Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "")
      : []

/** `impact.json` as `ProjectConfig` (unknown or invalid parts left out). */
export const projectConfigOf = (raw: Record<string, any>): ProjectConfig => {
  const scripts: Record<string, { command?: string; port?: number }> = {}
  if (raw.scripts !== null && typeof raw.scripts === "object") {
    for (const [name, entry] of Object.entries(raw.scripts as Record<string, any>)) {
      if (entry === null || typeof entry !== "object") continue
      scripts[name] = {
        ...(typeof entry.command === "string" ? { command: entry.command } : {}),
        ...(Number.isInteger(entry.port) ? { port: entry.port } : {}),
      }
    }
  }
  return {
    worktree: { setup: commandsOf(raw.worktree?.setup), teardown: commandsOf(raw.worktree?.teardown) },
    ...(Object.keys(scripts).length === 0 ? {} : { scripts }),
  }
}

/** Whether `name` names one folder: not blank, no separator, not `.` or `..`, not read as an option. */
const isFolderName = (name: string) =>
  name !== "" && name !== "." && name !== ".." && !/[/\\\0]/.test(name) && !name.startsWith("-")

/** Whether `directory` is there and holds anything (or is not a folder at all). */
const occupied = (directory: string) => {
  if (!existsSync(directory)) return false
  return !statSync(directory).isDirectory() || readdirSync(directory).length > 0
}

export interface Projects {
  readonly add: (directory: string) => Effect.Effect<Project, PathRefused>
  /**
   * `ProjectClone`: `url` cloned into the new folder `name` inside `directory`, then added. A retry with the same
   * `idempotencyKey` answers the project the first call made; a second call for a folder being cloned waits for it.
   */
  readonly clone: (input: {
    readonly url: string
    readonly directory: string
    readonly name: string
    readonly idempotencyKey?: string | undefined
  }) => Effect.Effect<Project, PathRefused | GitFailed>
  readonly remove: (projectId: string) => Effect.Effect<void, ProjectNotFound>
  readonly rename: (projectId: string, name: string | null) => Effect.Effect<Project, ProjectNotFound>
  readonly settings: (
    projectId: string,
    input: { readonly icon?: string | null | undefined; readonly defaultBranch?: string | null | undefined },
  ) => Effect.Effect<Project, ProjectNotFound | PathRefused>
  readonly readConfig: (
    projectId: string,
  ) => Effect.Effect<{ readonly config: ProjectConfig; readonly revision: string | null }, ProjectNotFound>
  readonly writeConfig: (
    projectId: string,
    config: ProjectConfig,
    expectedRevision: string | null | undefined,
  ) => Effect.Effect<{ readonly revision: string }, ProjectNotFound | FileChanged>
  readonly createWorkspace: (input: {
    readonly projectId: string
    readonly kind: "local" | "worktree"
    readonly from?: string | undefined
    readonly branch?: string | undefined
    readonly checkout?: boolean | undefined
    readonly title?: string | undefined
    readonly idempotencyKey?: string | undefined
  }) => Effect.Effect<
    { readonly workspace: WorkspaceRow; readonly setupTerminalId?: string },
    ProjectNotFound | GitFailed | PathRefused
  >
  readonly updateWorkspace: (
    workspaceId: string,
    input: { readonly title?: string | null | undefined; readonly pinned?: boolean | undefined },
  ) => Effect.Effect<WorkspaceRow, WorkspaceNotFound>
  readonly archiveRisk: (workspaceId: string) => Effect.Effect<WorkspaceArchiveRisk, WorkspaceNotFound | GitFailed>
  readonly archive: (workspaceId: string) => Effect.Effect<WorkspaceRow, WorkspaceNotFound | GitFailed>
  readonly unarchive: (workspaceId: string) => Effect.Effect<WorkspaceRow, WorkspaceNotFound | GitFailed>
  /** Reads every workspace's branch again (and finds worktrees made outside the daemon). */
  readonly refresh: Effect.Effect<void>
  /** The project base a workspace's branch is compared with. */
  readonly baseOf: (directory: string) => Effect.Effect<string | null>
  readonly config: () => MachineConfig
  readonly setConfig: (patch: MachineConfig) => Effect.Effect<MachineConfig, PathRefused>
}

export const makeProjects = (options: {
  readonly state: CodeState
  readonly workspace: Workspace
  readonly engine: CodeEngineShape
  readonly terminals: Terminals
  readonly terminalEnabled: () => boolean
  /** where `.impact/worktrees` goes by default */
  readonly home?: string | undefined
  /** Closes the open asks of a session the workspace's archive archived (`Asks.ts`'s `closeAsks`). */
  readonly onSessionArchived?: ((sessionId: string) => Effect.Effect<void>) | undefined
}): Projects => {
  const { state, workspace, engine, terminals } = options

  /**
   * The folder of a project the replica shows only because a session ran there (`ZeroWriter`'s `ensurePlace`, `added:
   * false`, and `Info`'s list): a session's folder whose project id (`projectId`, the id `ProjectAdd` gives it) is `id`.
   * The same id names that folder's derived workspace. A folder of a removed project is none: only `ProjectAdd` brings
   * it back.
   */
  const derivedFolder = Effect.fnUntraced(function* (id: string) {
    for (const archived of [undefined, true]) {
      let cursor: string | undefined
      for (let page = 0; page < DERIVED_PAGES; page++) {
        const listed = yield* engine
          .listSessions({ archived, cursor, limit: SESSION_PAGE })
          .pipe(Effect.orElseSucceed(() => ({ items: [], next: null })))
        const found = listed.items.find(
          (session) =>
            projectId(session.directory) === id &&
            workspace.allows(session.directory) &&
            !state.isRemoved(session.directory),
        )
        if (found !== undefined) return found.directory
        if (listed.next === null) break
        cursor = listed.next
      }
    }
    return undefined
  })

  /** A derived project's folder (`derivedFolder`), added to the registry as `ProjectAdd` adds one. */
  const adoptDerived = (id: string) =>
    derivedFolder(id).pipe(
      Effect.flatMap((directory) =>
        directory === undefined
          ? Effect.succeed(undefined)
          : addProject(directory).pipe(
              Effect.map((added) => state.project(added.id)),
              Effect.orElseSucceed(() => undefined),
            ),
      ),
    )

  /** A project of the registry, or one only derived from a session's folder, which is added first. */
  const findProject = (id: string) =>
    Effect.suspend(() => {
      const record = state.project(id)
      if (record !== undefined) return Effect.succeed(record)
      return adoptDerived(id).pipe(
        Effect.flatMap((adopted) =>
          adopted === undefined ? Effect.fail(new ProjectNotFound({ projectId: id })) : Effect.succeed(adopted),
        ),
      )
    })
  /** A workspace of the registry, or a derived project's own (its id is the project's): the project's local one. */
  const findWorkspace = (id: string) =>
    Effect.suspend(() => {
      const record = state.workspace(id)
      if (record !== undefined) return Effect.succeed(record)
      return adoptDerived(id).pipe(
        Effect.flatMap((adopted) => (adopted === undefined ? Effect.succeed(undefined) : localWorkspace(adopted))),
        Effect.orElseSucceed(() => undefined),
        Effect.flatMap((local) =>
          local === undefined ? Effect.fail(new WorkspaceNotFound({ workspaceId: id })) : Effect.succeed(local),
        ),
      )
    })
  const touchProject = (record: ProjectRecord, patch: Partial<ProjectRecord>) => {
    const next = { ...record, ...patch, updatedAt: Date.now() }
    state.putProject(next)
    return toProjectRow(next)
  }
  const touchWorkspace = (record: WorkspaceRecord, patch: Partial<WorkspaceRecord>) => {
    const next = { ...record, ...patch, updatedAt: Date.now() }
    state.putWorkspace(next)
    return toWorkspaceRow(next)
  }

  const worktreesRoot = () =>
    state.config().worktreesRoot ?? path.join(options.home ?? homedir(), ".impact", "worktrees")

  const baseFor = (project: ProjectRecord) =>
    project.defaultBranch !== null ? Effect.succeed(project.defaultBranch) : Git.currentBranch(project.directory)

  const localWorkspace = Effect.fnUntraced(function* (project: ProjectRecord) {
    const id = folderId("ws_", project.directory)
    const existing = state.workspace(id)
    if (existing !== undefined) return existing
    const now = Date.now()
    const record: WorkspaceRecord = {
      id,
      projectId: project.id,
      directory: project.directory,
      kind: "local",
      title: null,
      branch: yield* Git.currentBranch(project.directory),
      pinnedAt: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    }
    state.putWorkspace(record)
    return record
  })

  /**
   * Every session in `directory`, archived (their asks closed) or brought back. The list is read whole, page by page,
   * before any is changed: archiving one moves it out of the filtered list the cursor walks.
   */
  const archiveSessions = Effect.fnUntraced(function* (directory: string, archived: boolean) {
    const ids: Array<string> = []
    let cursor: string | undefined
    do {
      const page = yield* engine
        .listSessions({ directory, cursor, limit: SESSION_PAGE, archived: !archived })
        .pipe(Effect.orElseSucceed(() => ({ items: [], next: null })))
      ids.push(...page.items.map((session) => session.id))
      cursor = page.next ?? undefined
    } while (cursor !== undefined)
    yield* Effect.forEach(
      ids,
      (id) =>
        engine
          .archiveSession(id, archived)
          .pipe(
            Effect.andThen(archived ? (options.onSessionArchived?.(id) ?? Effect.void) : Effect.void),
            Effect.ignore,
          ),
      { discard: true },
    )
  })

  const runTeardown = (record: WorkspaceRecord) => {
    const commands = projectConfigOf(readConfigFile(record.directory).raw).worktree?.teardown ?? []
    if (commands.length === 0) return Effect.void
    const shell = process.platform === "win32" ? ["cmd", "/c"] : [process.env.SHELL ?? "/bin/sh", "-lc"]
    return Git.exec([...shell, commands.join(" && ")], record.directory, TEARDOWN_TIMEOUT).pipe(Effect.ignore)
  }

  const runSetup = (directory: string, workspaceId: string) => {
    const commands = projectConfigOf(readConfigFile(directory).raw).worktree?.setup ?? []
    if (commands.length === 0 || !options.terminalEnabled()) return Effect.succeed(undefined)
    return terminals
      .open({ directory, workspaceId, cols: 120, rows: 32, command: commands.join(" && "), title: "Setup" })
      .pipe(
        Effect.map((opened) => opened.terminalId),
        Effect.orElseSucceed(() => undefined),
      )
  }

  /** `WorkspaceArchive`: its sessions archived, its terminals closed, and a worktree's teardown run and folder removed. */
  const archiveWorkspace = Effect.fnUntraced(function* (record: WorkspaceRecord) {
    if (record.archivedAt !== null) return toWorkspaceRow(record)
    yield* archiveSessions(record.directory, true)
    yield* terminals.closeIn(record.directory)
    if (record.kind === "worktree") {
      const project = state.project(record.projectId)
      yield* runTeardown(record)
      const branch = yield* Git.currentBranch(record.directory)
      yield* Git.removeWorktree(project?.directory ?? record.directory, record.directory)
      return touchWorkspace(record, { archivedAt: Date.now(), branch: branch ?? record.branch })
    }
    return touchWorkspace(record, { archivedAt: Date.now() })
  })

  /**
   * `MachineConfig.autoArchiveMerged`: a worktree whose branch was merged into the project's base (`Git.mergedInto`)
   * is archived as `WorkspaceArchive` does, only while it has no uncommitted change. Only worktrees in the worktrees
   * folder are: never the project's own checkout, nor a worktree made by hand elsewhere.
   */
  const archiveIfMerged = Effect.fnUntraced(function* (project: ProjectRecord, id: string) {
    const record = state.workspace(id)
    if (record === undefined || record.kind !== "worktree" || record.archivedAt !== null || record.branch === null)
      return
    if (!isInside(worktreesRoot(), record.directory)) return
    const base = yield* baseFor(project)
    if (base === null || !(yield* Git.mergedInto(project.directory, record.branch, base))) return
    if ((yield* Git.dirtyFiles(record.directory)).length > 0) return
    yield* archiveWorkspace(record)
    yield* Effect.logInfo("code: archived a merged workspace").pipe(
      Effect.annotateLogs({ workspaceId: record.id, branch: record.branch, base }),
    )
  })

  const refreshProject = Effect.fnUntraced(function* (project: ProjectRecord) {
    yield* localWorkspace(project)
    const listed = yield* Git.git(project.directory, ["worktree", "list", "--porcelain"]).pipe(
      Effect.orElseSucceed(() => ""),
    )
    const branches = new Map<string, string | null>()
    for (const block of listed.split("\n\n")) {
      const dir = /^worktree (.+)$/m.exec(block)?.[1]
      if (dir === undefined) continue
      const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null
      branches.set(path.resolve(dir), branch)
    }
    for (const record of state.workspaces().filter((row) => row.projectId === project.id && row.archivedAt === null)) {
      const branch = branches.has(path.resolve(record.directory))
        ? branches.get(path.resolve(record.directory))!
        : yield* Git.currentBranch(record.directory)
      if (branch !== record.branch) touchWorkspace(record, { branch })
      if (state.config().autoArchiveMerged === true) yield* archiveIfMerged(project, record.id).pipe(Effect.ignore)
    }
    // worktrees made outside the daemon, inside the roots
    for (const [dir, branch] of branches) {
      if (state.workspace(folderId("ws_", dir)) !== undefined || !workspace.allows(dir)) continue
      const now = Date.now()
      state.putWorkspace({
        id: folderId("ws_", dir),
        projectId: project.id,
        directory: dir,
        kind: "worktree",
        title: null,
        branch,
        pinnedAt: null,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      })
    }
  })

  const addProject = (directory: string) =>
    Effect.gen(function* () {
      const resolved = yield* workspace.projectDirectory(directory)
      const id = projectId(resolved)
      const now = Date.now()
      const record = state.project(id) ?? {
        id,
        directory: resolved,
        customName: null,
        icon: null,
        defaultBranch: null,
        createdAt: now,
        updatedAt: now,
      }
      // a folder the user removed comes back only here
      state.unremove(resolved)
      if (state.project(id) === undefined) state.putProject(record)
      yield* refreshProject(record)
      return toProjectRow(record)
    })

  /**
   * Clones into `target` (absent or empty), then adds it. A failed clone leaves the folder as it found it: gone, or
   * empty. It runs on its own fiber, so a client that drops while it runs doesn't cut it short; a retry finds it.
   */
  const cloneInto = Effect.fnUntraced(function* (url: string, target: string, remember: string | undefined) {
    if (occupied(target)) {
      return yield* new GitFailed({ message: `${target} is already there and isn't empty`, reason: "folder-not-empty" })
    }
    const existed = existsSync(target)
    yield* Git.clone(url, target).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          rmSync(target, { recursive: true, force: true })
          if (existed) mkdirSync(target)
        }),
      ),
    )
    const project = yield* addProject(target)
    if (remember !== undefined) state.rememberIdempotent(remember, project.id)
    return project
  })
  /** The clones running now, by their folder. */
  const cloning = new Map<string, Fiber.Fiber<Project, PathRefused | GitFailed>>()

  return {
    add: addProject,
    clone: (input) =>
      Effect.gen(function* () {
        // the idempotency map holds a workspace id for `WorkspaceCreate`, a project id under `clone:`
        const remember = input.idempotencyKey === undefined ? undefined : `clone:${input.idempotencyKey}`
        const made = remember === undefined ? undefined : state.project(state.idempotent(remember) ?? "")
        if (made !== undefined) return toProjectRow(made)
        const name = input.name.trim()
        if (!isFolderName(name)) return yield* new PathRefused({ path: input.name, reason: "not a folder name" })
        const url = yield* Git.cloneUrl(input.url)
        const parent = yield* workspace.resolve(input.directory)
        if (!statSync(parent).isDirectory())
          return yield* new PathRefused({ path: input.directory, reason: "not a folder" })
        const target = yield* workspace.resolveNew(parent, name)
        const running = cloning.get(target)
        if (running !== undefined) return yield* Fiber.join(running)
        const fiber = yield* cloneInto(url, target, remember).pipe(
          Effect.ensuring(Effect.sync(() => cloning.delete(target))),
          Effect.forkDetach,
        )
        cloning.set(target, fiber)
        return yield* Fiber.join(fiber)
      }),
    // Its folders are marked removed, so its sessions don't bring it back; a derived project is never adopted only to
    // be dropped again: its folder is marked as it is.
    remove: (id) =>
      Effect.suspend(() =>
        state.project(id) !== undefined
          ? Effect.sync(() => state.removeProject(id))
          : derivedFolder(id).pipe(
              Effect.flatMap((directory) =>
                directory === undefined
                  ? Effect.fail(new ProjectNotFound({ projectId: id }))
                  : Effect.sync(() => state.removeFolder(id, directory)),
              ),
            ),
      ),
    rename: (id, name) =>
      findProject(id).pipe(
        Effect.map((record) => touchProject(record, { customName: name?.trim().slice(0, 200) || null })),
      ),
    settings: (id, input) =>
      Effect.gen(function* () {
        const record = yield* findProject(id)
        const patch: { -readonly [K in keyof ProjectRecord]?: ProjectRecord[K] } = {}
        if (input.icon !== undefined) {
          const icon = input.icon?.trim() || null
          if (
            icon !== null &&
            (Buffer.byteLength(icon) > MAX_ICON_BYTES ||
              (icon.startsWith("data:") ? !ICON.test(icon) : [...icon].length > 8))
          ) {
            return yield* new PathRefused({
              path: "icon",
              reason: "an icon is an emoji or a small PNG, JPEG, WebP or SVG",
            })
          }
          patch.icon = icon
        }
        if (input.defaultBranch !== undefined) patch.defaultBranch = input.defaultBranch?.trim() || null
        return touchProject(record, patch)
      }),
    readConfig: (id) =>
      findProject(id).pipe(
        Effect.map((record) => {
          const { raw, text } = readConfigFile(record.directory)
          return { config: projectConfigOf(raw), revision: text === null ? null : Git.revisionOf(text) }
        }),
      ),
    writeConfig: (id, config, expectedRevision) =>
      Effect.gen(function* () {
        const record = yield* findProject(id)
        const { raw, text } = readConfigFile(record.directory)
        const current = text === null ? null : Git.revisionOf(text)
        if (expectedRevision !== undefined && expectedRevision !== current) {
          return yield* new FileChanged({ path: CONFIG_FILE, hash: current })
        }
        const next: Record<string, any> = { ...raw }
        if (config.worktree !== undefined) {
          next.worktree = { ...(raw.worktree ?? {}), ...config.worktree }
        }
        if (config.scripts !== undefined) next.scripts = config.scripts
        const written = `${JSON.stringify(next, null, 2)}\n`
        writeFileSync(path.join(record.directory, CONFIG_FILE), written)
        return { revision: Git.revisionOf(written) }
      }),
    createWorkspace: (input) =>
      Effect.gen(function* () {
        const project = yield* findProject(input.projectId)
        if (input.idempotencyKey !== undefined) {
          const made = state.workspace(state.idempotent(`${project.id}:${input.idempotencyKey}`) ?? "")
          if (made !== undefined) return { workspace: toWorkspaceRow(made) }
        }
        if (input.kind === "local") {
          const local = yield* localWorkspace(project)
          const titled =
            input.title === undefined
              ? toWorkspaceRow(local)
              : touchWorkspace(local, { title: input.title.trim() || null })
          return { workspace: titled }
        }
        const repo = yield* Git.topLevel(project.directory)
        let branch: string
        let base: string | null
        if (input.checkout === true) {
          if (input.from === undefined) return yield* new GitFailed({ message: "name the branch to check out" })
          branch = yield* Git.refArg(input.from)
          base = null
        } else {
          base = input.from === undefined ? yield* baseFor(project) : yield* Git.refArg(input.from)
          if (base === null) base = "HEAD"
          if (input.branch !== undefined) {
            branch = yield* Git.refArg(input.branch)
            if (yield* Git.branchExists(repo, branch)) {
              return yield* new GitFailed({ message: `a branch ${branch} already exists`, reason: "branch-exists" })
            }
          } else {
            branch = mnemonic()
            for (let n = 2; yield* Git.branchExists(repo, branch); n++) branch = `${mnemonic()}-${n}`
          }
        }
        const root = path.join(worktreesRoot(), slugOf(path.basename(project.directory)))
        mkdirSync(root, { recursive: true })
        yield* workspace.resolve(root)
        let directory = path.join(root, slugOf(branch))
        for (let n = 2; existsSync(directory); n++) directory = path.join(root, `${slugOf(branch)}-${n}`)
        yield* Git.addWorktree(repo, directory, branch, base)
        const now = Date.now()
        const record: WorkspaceRecord = {
          id: folderId("ws_", directory),
          projectId: project.id,
          directory,
          kind: "worktree",
          title: input.title?.trim() || null,
          branch,
          pinnedAt: null,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
        }
        state.putWorkspace(record)
        if (input.idempotencyKey !== undefined)
          state.rememberIdempotent(`${project.id}:${input.idempotencyKey}`, record.id)
        const setupTerminalId = yield* runSetup(directory, record.id)
        return { workspace: toWorkspaceRow(record), ...(setupTerminalId === undefined ? {} : { setupTerminalId }) }
      }),
    updateWorkspace: (id, input) =>
      findWorkspace(id).pipe(
        Effect.map((record) =>
          touchWorkspace(record, {
            ...(input.title === undefined ? {} : { title: input.title?.trim().slice(0, 200) || null }),
            ...(input.pinned === undefined ? {} : { pinnedAt: input.pinned ? (record.pinnedAt ?? Date.now()) : null }),
          }),
        ),
      ),
    archiveRisk: (id) =>
      Effect.gen(function* () {
        const record = yield* findWorkspace(id)
        if (record.archivedAt !== null || !existsSync(record.directory)) {
          return { dirtyFiles: [], unpushedCommits: 0, branch: record.branch, removesFolder: false }
        }
        const project = state.project(record.projectId)
        const base = project === undefined ? null : yield* baseFor(project)
        return {
          dirtyFiles: yield* Git.dirtyFiles(record.directory),
          unpushedCommits: yield* Git.unpushed(record.directory, base),
          branch: yield* Git.currentBranch(record.directory),
          removesFolder: record.kind === "worktree",
        }
      }),
    archive: (id) => findWorkspace(id).pipe(Effect.flatMap(archiveWorkspace)),
    unarchive: (id) =>
      Effect.gen(function* () {
        const record = yield* findWorkspace(id)
        if (record.archivedAt === null) return toWorkspaceRow(record)
        if (record.kind === "worktree" && !existsSync(record.directory)) {
          const project = state.project(record.projectId)
          if (project === undefined) return yield* new WorkspaceNotFound({ workspaceId: id })
          if (record.branch === null) return yield* new GitFailed({ message: "the archived worktree had no branch" })
          yield* Git.addWorktree(yield* Git.topLevel(project.directory), record.directory, record.branch, null)
          yield* runSetup(record.directory, record.id)
        }
        yield* archiveSessions(record.directory, false)
        return touchWorkspace(record, { archivedAt: null })
      }),
    refresh: Effect.suspend(() =>
      Effect.forEach(state.projects(), (project) => refreshProject(project).pipe(Effect.ignore), { discard: true }),
    ),
    baseOf: (directory) =>
      Effect.suspend(() => {
        const record = state.workspaceOf(directory)
        const project = record === undefined ? undefined : state.project(record.projectId)
        return project === undefined ? Effect.succeed(null) : baseFor(project)
      }),
    config: () => state.config(),
    setConfig: (patch) =>
      Effect.gen(function* () {
        if (patch.worktreesRoot !== undefined && patch.worktreesRoot.trim() !== "") {
          mkdirSync(patch.worktreesRoot, { recursive: true })
          yield* workspace.resolve(patch.worktreesRoot)
        }
        const next: Record<string, unknown> = { ...state.config() }
        for (const [key, value] of Object.entries(patch)) if (value !== undefined) next[key] = value
        if (next.worktreesRoot === "") delete next.worktreesRoot
        if (typeof next.appendSystemPrompt === "string" && next.appendSystemPrompt.trim() === "")
          delete next.appendSystemPrompt
        state.setConfig(next as MachineConfig)
        return next as MachineConfig
      }),
  }
}
