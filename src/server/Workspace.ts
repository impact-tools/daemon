/**
 * What a client may see of the machine's files: only what lies inside the machine's allowed roots (`config.roots`, by
 * default the home directory), never the daemon's own state directory (`~/.impactd`: the machine token and key pair),
 * and only read. Paths are compared after resolving symlinks, so a link inside a root cannot lead out of it. Everything
 * else is `PathRefused`, with a reason that names no file contents.
 */
import { createHash } from "node:crypto"
import { existsSync, type Dirent, openSync, readSync, closeSync, readdirSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { type FsEntry, PathRefused, type Project } from "../protocol/contract/CodeRpcs.ts"

export interface WorkspaceOptions {
  /** Directories the client may reach, and everything under them. */
  readonly roots: ReadonlyArray<string>
  /** Directories never shown, even inside a root (the daemon's state directory). */
  readonly hidden: ReadonlyArray<string>
}

/** Bytes `FsRead` sends at most: one RPC frame of the channel is 256 KiB (`MAX_RPC_FRAME_BYTES`). */
export const MAX_READ_BYTES = 192 * 1024
/** Lines `FsRead` sends when the client names no limit. */
export const DEFAULT_READ_LINES = 2000
/** `FsFind` answers at most this many paths, and looks at this many entries at most. */
export const MAX_FIND_RESULTS = 200
export const MAX_FIND_VISITS = 20_000
/** Folders `FsFind` never descends into. */
const SKIPPED = new Set([".git", "node_modules", ".hg", ".svn"])

const isWithin = (parent: string, child: string) =>
  child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)

const real = (file: string) => {
  try {
    return realpathSync(file)
  } catch {
    return undefined
  }
}

/** A file's version hash (`FsRead.hash`, `FsWrite.expectedHash`): lowercase hex SHA-256 of its bytes. */
export const hashBytes = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/** The opaque id of a project directory: a hash of its path, so the web never puts the path in an address. */
export const projectId = (directory: string) =>
  createHash("sha256").update(path.resolve(directory)).digest("hex").slice(0, 16)

/** A project the client can start sessions in. */
export const toProject = (directory: string): Project => ({
  id: projectId(directory),
  name: path.basename(directory) || directory,
  directory,
  vcs: existsSync(path.join(directory, ".git")) ? "git" : null,
})

export interface Workspace {
  /** `file` (relative to `directory`, or absolute) resolved inside the roots, or `PathRefused`. */
  readonly resolve: (directory: string, file?: string) => Effect.Effect<string, PathRefused>
  /**
   * `file` (relative to `directory`) as a path that may not exist yet: its nearest existing folder is resolved inside
   * the roots, and the rest may not climb out (`..`) nor name the state directory.
   */
  readonly resolveNew: (directory: string, file: string) => Effect.Effect<string, PathRefused>
  /** Whether `directory` is a folder the client may reach. */
  readonly allows: (directory: string) => boolean
  /**
   * `directory` resolved as a folder an agent may work in: inside the roots, and not around the daemon's state
   * directory. An agent's searches (grep, glob) name their folder relative to the session's and check no file rule
   * inside it, so a session at `~` could search `~/.impactd`; a session is therefore never opened around it.
   */
  readonly projectDirectory: (directory: string) => Effect.Effect<string, PathRefused>
  readonly list: (directory: string, file: string) => Effect.Effect<ReadonlyArray<FsEntry>, PathRefused>
  readonly read: (
    directory: string,
    file: string,
    offset?: number,
    limit?: number,
  ) => Effect.Effect<
    { text: string | null; binary: boolean; size: number; truncated: boolean; hash?: string; modifiedAt?: number },
    PathRefused
  >
  readonly find: (directory: string, query: string, limit?: number) => Effect.Effect<ReadonlyArray<string>, PathRefused>
}

export const makeWorkspace = (options: WorkspaceOptions): Workspace => {
  const roots = () => options.roots.map((root) => real(root)).filter((root): root is string => root !== undefined)
  const hidden = () => options.hidden.map((dir) => real(dir) ?? path.resolve(dir))
  const isHidden = (file: string) => hidden().some((dir) => isWithin(dir, file))
  const allowsReal = (file: string) => !isHidden(file) && roots().some((root) => isWithin(root, file))

  const resolve = (directory: string, file?: string) =>
    Effect.suspend(() => {
      const requested = path.resolve(directory, file ?? ".")
      const resolved = real(requested)
      if (resolved === undefined)
        return Effect.fail(new PathRefused({ path: requested, reason: "no such file or directory" }))
      if (!allowsReal(resolved)) {
        return Effect.fail(new PathRefused({ path: requested, reason: "outside this machine's allowed folders" }))
      }
      return Effect.succeed(resolved)
    })

  const entryOf = (directory: string, dirent: Dirent): FsEntry | undefined => {
    const full = path.join(dirent.parentPath, dirent.name)
    if (isHidden(full)) return undefined
    const kind = dirent.isSymbolicLink() ? "symlink" : dirent.isDirectory() ? "dir" : "file"
    let size: number | undefined
    if (kind === "file") {
      try {
        size = statSync(full).size
      } catch {
        size = undefined
      }
    }
    return { name: dirent.name, path: path.relative(directory, full), kind, ...(size === undefined ? {} : { size }) }
  }

  const resolveNew = (directory: string, file: string) =>
    Effect.gen(function* () {
      const base = yield* resolve(directory)
      const requested = path.resolve(base, file)
      if (!isWithin(base, requested) && !roots().some((root) => isWithin(root, requested))) {
        return yield* new PathRefused({ path: file, reason: "outside this machine's allowed folders" })
      }
      // the nearest folder that exists, resolved (a link inside a root may not lead out of it)
      let existing = requested
      const rest: Array<string> = []
      while (real(existing) === undefined) {
        const parent = path.dirname(existing)
        if (parent === existing) return yield* new PathRefused({ path: file, reason: "no such folder" })
        rest.unshift(path.basename(existing))
        existing = parent
      }
      const resolved = path.join(real(existing)!, ...rest)
      if (!allowsReal(real(existing)!) || isHidden(resolved)) {
        return yield* new PathRefused({ path: file, reason: "outside this machine's allowed folders" })
      }
      return resolved
    })

  return {
    resolve,
    resolveNew,
    allows: (directory) => {
      const resolved = real(directory)
      return resolved !== undefined && allowsReal(resolved)
    },
    projectDirectory: (directory) =>
      resolve(directory).pipe(
        Effect.filterOrFail(
          (resolved) => !hidden().some((dir) => isWithin(resolved, dir)),
          () =>
            new PathRefused({
              path: directory,
              reason: "it contains impactd's own state folder: open a project folder inside it instead",
            }),
        ),
        Effect.filterOrFail(
          (resolved) => statSync(resolved).isDirectory(),
          () => new PathRefused({ path: directory, reason: "not a folder" }),
        ),
      ),
    list: (directory, file) =>
      Effect.gen(function* () {
        const base = yield* resolve(directory)
        const target = yield* resolve(directory, file)
        const dirents = yield* Effect.try({
          try: () => readdirSync(target, { withFileTypes: true }),
          catch: () => new PathRefused({ path: file, reason: "not a readable folder" }),
        })
        return dirents
          .map((dirent) => entryOf(base, dirent))
          .filter((entry): entry is FsEntry => entry !== undefined)
          .sort((a, b) =>
            (a.kind === "dir") !== (b.kind === "dir") ? (a.kind === "dir" ? -1 : 1) : a.name.localeCompare(b.name),
          )
      }),
    read: (directory, file, offset = 0, limit = DEFAULT_READ_LINES) =>
      Effect.gen(function* () {
        const target = yield* resolve(directory, file)
        const stat = yield* Effect.try({
          try: () => statSync(target),
          catch: () => new PathRefused({ path: file, reason: "not readable" }),
        })
        if (!stat.isFile()) return yield* new PathRefused({ path: file, reason: "not a file" })
        // Reads at most a little more than one answer's worth: a large file is never loaded whole.
        const window = Math.min(stat.size, 8 * MAX_READ_BYTES)
        const bytes = Buffer.alloc(window)
        yield* Effect.try({
          try: () => {
            const fd = openSync(target, "r")
            try {
              readSync(fd, bytes, 0, window, 0)
            } finally {
              closeSync(fd)
            }
          },
          catch: () => new PathRefused({ path: file, reason: "not readable" }),
        })
        const version =
          stat.size <= 8 * MAX_READ_BYTES
            ? { hash: hashBytes(bytes), modifiedAt: stat.mtimeMs }
            : { modifiedAt: stat.mtimeMs }
        if (bytes.subarray(0, 8192).includes(0)) {
          return { text: null, binary: true, size: stat.size, truncated: false, ...version }
        }
        const lines = bytes.toString("utf8").split("\n")
        const first = Math.max(0, offset)
        const count = Math.max(0, Math.min(limit, DEFAULT_READ_LINES * 10))
        let text = lines.slice(first, first + count).join("\n")
        let truncated = window < stat.size || first + count < lines.length
        if (Buffer.byteLength(text) > MAX_READ_BYTES) {
          text = Buffer.from(text).subarray(0, MAX_READ_BYTES).toString("utf8")
          truncated = true
        }
        return { text, binary: false, size: stat.size, truncated, ...version }
      }),
    find: (directory, query, limit = 50) =>
      Effect.gen(function* () {
        const base = yield* resolve(directory)
        const needle = query.toLowerCase()
        const max = Math.max(1, Math.min(limit, MAX_FIND_RESULTS))
        const found: Array<string> = []
        const queue = [base]
        let visits = 0
        while (queue.length > 0 && found.length < max && visits < MAX_FIND_VISITS) {
          const dir = queue.shift()!
          let dirents: Array<Dirent>
          try {
            dirents = readdirSync(dir, { withFileTypes: true })
          } catch {
            continue
          }
          for (const dirent of dirents) {
            visits += 1
            const full = path.join(dir, dirent.name)
            if (isHidden(full)) continue
            if (dirent.name.toLowerCase().includes(needle)) found.push(path.relative(base, full))
            if (found.length >= max) break
            if (dirent.isDirectory() && !SKIPPED.has(dirent.name)) queue.push(full)
          }
        }
        return found
      }),
  }
}
