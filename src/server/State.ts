/**
 * The daemon's own Code state, beside the engine's sessions: the project registry, the workspaces (local checkouts and
 * the worktrees the daemon made), the machine's Code settings, and the open terminals (in memory only: a terminal ends
 * with the daemon). Every row has a stable `id` and an `updatedAt`, and every change is announced to the subscribers
 * (`subscribe`): the replication to the web (the machine's Zero tables) mirrors them from here.
 *
 * Persisted as `<dataDir>/code/state.json` (0600 in a 0700 folder, written atomically). A file this release cannot read
 * is set aside (`state.json.unreadable-<time>`) and the state starts empty: it holds no secret and nothing the user
 * can't add again, so the daemon keeps running.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import type { MachineConfig } from "../protocol/contract/CodeRpcs.ts"

export interface ProjectRecord {
  readonly id: string
  readonly directory: string
  /** the name the user gave it, else null (the folder's basename shows) */
  readonly customName: string | null
  readonly icon: string | null
  readonly defaultBranch: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

export interface WorkspaceRecord {
  readonly id: string
  readonly projectId: string
  readonly directory: string
  readonly kind: "local" | "worktree"
  readonly title: string | null
  readonly branch: string | null
  readonly pinnedAt: number | null
  readonly archivedAt: number | null
  readonly createdAt: number
  readonly updatedAt: number
}

export interface TerminalRecord {
  readonly id: string
  readonly directory: string
  readonly workspaceId: string | null
  readonly title: string
  readonly command: string | null
  readonly cols: number
  readonly rows: number
  /** the exit code once the shell ended (null for a signal); undefined while it runs */
  readonly exitCode?: number | null | undefined
  readonly createdAt: number
  readonly updatedAt: number
}

export type StateChange =
  | { readonly table: "projects"; readonly id: string; readonly row: ProjectRecord | null }
  | { readonly table: "workspaces"; readonly id: string; readonly row: WorkspaceRecord | null }
  | { readonly table: "terminals"; readonly id: string; readonly row: TerminalRecord | null }
  | { readonly table: "config"; readonly id: "machine"; readonly row: MachineConfig }

interface StateFile {
  readonly version: 1
  projects: Array<ProjectRecord>
  workspaces: Array<WorkspaceRecord>
  config: MachineConfig
  /** `WorkspaceCreate.idempotencyKey` → the workspace it made */
  idempotency: Record<string, string>
}

/** The opaque id of a folder for one table: a hash of its resolved path. */
export const folderId = (prefix: string, directory: string) =>
  `${prefix}${createHash("sha256").update(path.resolve(directory)).digest("hex").slice(0, 16)}`

export interface CodeState {
  readonly projects: () => ReadonlyArray<ProjectRecord>
  readonly project: (id: string) => ProjectRecord | undefined
  readonly putProject: (row: ProjectRecord) => void
  readonly removeProject: (id: string) => void
  readonly workspaces: () => ReadonlyArray<WorkspaceRecord>
  readonly workspace: (id: string) => WorkspaceRecord | undefined
  /** The workspace whose folder `directory` is, or lies in (the deepest one). */
  readonly workspaceOf: (directory: string) => WorkspaceRecord | undefined
  readonly putWorkspace: (row: WorkspaceRecord) => void
  readonly removeWorkspace: (id: string) => void
  readonly config: () => MachineConfig
  readonly setConfig: (config: MachineConfig) => void
  readonly idempotent: (key: string) => string | undefined
  readonly rememberIdempotent: (key: string, workspaceId: string) => void
  readonly terminals: () => ReadonlyArray<TerminalRecord>
  readonly putTerminal: (row: TerminalRecord) => void
  readonly removeTerminal: (id: string) => void
  /** Calls `listener` after every change; answers the function that stops it. */
  readonly subscribe: (listener: (change: StateChange) => void) => () => void
}

const MAX_IDEMPOTENCY_KEYS = 500

const isWithin = (parent: string, child: string) =>
  child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)

/** Opens (or starts) the state under `dataDir`. */
export const openCodeState = (dataDir: string, log: (message: string) => void = () => undefined): CodeState => {
  const folder = path.join(dataDir, "code")
  const file = path.join(folder, "state.json")
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  let state: StateFile = { version: 1, projects: [], workspaces: [], config: {}, idempotency: {} }
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      if (parsed?.version !== 1) throw new Error(`version ${String(parsed?.version)}`)
      state = {
        version: 1,
        projects: Array.isArray(parsed.projects) ? parsed.projects : [],
        workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
        config: parsed.config !== null && typeof parsed.config === "object" ? parsed.config : {},
        idempotency: parsed.idempotency !== null && typeof parsed.idempotency === "object" ? parsed.idempotency : {},
      }
    } catch (cause) {
      const aside = `${file}.unreadable-${Date.now()}`
      renameSync(file, aside)
      log(`code state: ${file} could not be read (${String(cause)}); set aside as ${aside}`)
    }
  }
  const terminals = new Map<string, TerminalRecord>()
  const listeners = new Set<(change: StateChange) => void>()

  const save = () => {
    const temporary = `${file}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    chmodSync(temporary, 0o600)
    renameSync(temporary, file)
  }
  const announce = (change: StateChange) => {
    for (const listener of listeners) {
      try {
        listener(change)
      } catch (cause) {
        log(`code state: a subscriber failed: ${String(cause)}`)
      }
    }
  }

  return {
    projects: () => state.projects,
    project: (id) => state.projects.find((row) => row.id === id),
    putProject: (row) => {
      state.projects = [...state.projects.filter((other) => other.id !== row.id), row]
      save()
      announce({ table: "projects", id: row.id, row })
    },
    removeProject: (id) => {
      const gone = state.workspaces.filter((row) => row.projectId === id)
      state.projects = state.projects.filter((row) => row.id !== id)
      state.workspaces = state.workspaces.filter((row) => row.projectId !== id)
      save()
      for (const row of gone) announce({ table: "workspaces", id: row.id, row: null })
      announce({ table: "projects", id, row: null })
    },
    workspaces: () => state.workspaces,
    workspace: (id) => state.workspaces.find((row) => row.id === id),
    workspaceOf: (directory) => {
      const target = path.resolve(directory)
      return state.workspaces
        .filter((row) => isWithin(path.resolve(row.directory), target))
        .sort((a, b) => b.directory.length - a.directory.length)[0]
    },
    putWorkspace: (row) => {
      state.workspaces = [...state.workspaces.filter((other) => other.id !== row.id), row]
      save()
      announce({ table: "workspaces", id: row.id, row })
    },
    removeWorkspace: (id) => {
      state.workspaces = state.workspaces.filter((row) => row.id !== id)
      save()
      announce({ table: "workspaces", id, row: null })
    },
    config: () => state.config,
    setConfig: (config) => {
      state.config = config
      save()
      announce({ table: "config", id: "machine", row: config })
    },
    idempotent: (key) => state.idempotency[key],
    rememberIdempotent: (key, workspaceId) => {
      const keys = Object.keys(state.idempotency)
      if (keys.length >= MAX_IDEMPOTENCY_KEYS) delete state.idempotency[keys[0]!]
      state.idempotency[key] = workspaceId
      save()
    },
    terminals: () => [...terminals.values()],
    putTerminal: (row) => {
      terminals.set(row.id, row)
      announce({ table: "terminals", id: row.id, row })
    },
    removeTerminal: (id) => {
      if (terminals.delete(id)) announce({ table: "terminals", id, row: null })
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}
