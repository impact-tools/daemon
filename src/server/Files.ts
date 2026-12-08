/**
 * File changes a client asks for (`fs.v1` create/rename/delete, `fs.write.v1` write and watch), inside the machine's
 * roots only and never in the daemon's state directory (`Workspace.resolve` / `resolveNew`). A write names the version
 * it started from (`expectedHash`) so it never overwrites a change made meanwhile (`FileChanged`).
 */
import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { Effect, Schedule, Stream } from "effect"
import { FileChanged, type FileVersion, PathRefused } from "../protocol/contract/CodeRpcs.ts"
import { hashBytes, type Workspace } from "./Workspace.ts"

/** The largest file `FsWrite` writes and `FsWatch` hashes. */
export const MAX_WRITE_BYTES = 8 * 1024 * 1024
/** How often `FsWatch` looks at the file. */
const WATCH_EVERY = "1 second"

const versionOf = (file: string): FileVersion => {
  try {
    const stat = statSync(file)
    if (!stat.isFile()) return { hash: null, modifiedAt: null }
    if (stat.size > MAX_WRITE_BYTES)
      return { hash: `size:${stat.size}:${stat.mtimeMs}`, modifiedAt: stat.mtimeMs, size: stat.size }
    return { hash: hashBytes(readFileSync(file)), modifiedAt: stat.mtimeMs, size: stat.size }
  } catch {
    return { hash: null, modifiedAt: null }
  }
}

const refused = (file: string, reason: string) => () => new PathRefused({ path: file, reason })

export interface Files {
  readonly create: (directory: string, file: string, kind: "file" | "dir") => Effect.Effect<void, PathRefused>
  readonly rename: (directory: string, file: string, to: string) => Effect.Effect<void, PathRefused>
  readonly remove: (directory: string, file: string) => Effect.Effect<void, PathRefused>
  readonly write: (
    directory: string,
    file: string,
    text: string,
    expectedHash: string | null | undefined,
  ) => Effect.Effect<FileVersion, PathRefused | FileChanged>
  readonly watch: (directory: string, file: string) => Stream.Stream<FileVersion, PathRefused>
}

export const makeFiles = (workspace: Workspace): Files => ({
  create: (directory, file, kind) =>
    workspace.resolveNew(directory, file).pipe(
      Effect.flatMap((target) =>
        existsSync(target)
          ? Effect.fail(new PathRefused({ path: file, reason: "it already exists" }))
          : Effect.try({
              try: () => {
                if (kind === "dir") mkdirSync(target, { recursive: true })
                else {
                  mkdirSync(path.dirname(target), { recursive: true })
                  writeFileSync(target, "", { flag: "wx" })
                }
              },
              catch: refused(file, "could not be created"),
            }),
      ),
    ),
  rename: (directory, file, to) =>
    Effect.gen(function* () {
      const source = yield* workspace.resolve(directory, file)
      const base = yield* workspace.resolve(directory)
      if (source === base) return yield* new PathRefused({ path: file, reason: "the workspace's own folder" })
      const target = yield* workspace.resolveNew(directory, to)
      if (existsSync(target)) return yield* new PathRefused({ path: to, reason: "it already exists" })
      yield* Effect.try({
        try: () => {
          mkdirSync(path.dirname(target), { recursive: true })
          renameSync(source, target)
        },
        catch: refused(file, "could not be renamed"),
      })
    }),
  remove: (directory, file) =>
    Effect.gen(function* () {
      const target = yield* workspace.resolve(directory, file)
      const base = yield* workspace.resolve(directory)
      if (target === base) return yield* new PathRefused({ path: file, reason: "the workspace's own folder" })
      yield* Effect.try({
        try: () => rmSync(target, { recursive: true, force: true }),
        catch: refused(file, "could not be deleted"),
      })
    }),
  write: (directory, file, text, expectedHash) =>
    Effect.gen(function* () {
      const target = yield* workspace.resolveNew(directory, file)
      const bytes = Buffer.from(text, "utf8")
      if (bytes.byteLength > MAX_WRITE_BYTES)
        return yield* new PathRefused({ path: file, reason: "too large to write" })
      if (expectedHash !== undefined) {
        const current = versionOf(target)
        if (current.hash !== expectedHash) return yield* new FileChanged({ path: file, hash: current.hash })
      }
      yield* Effect.try({
        try: () => {
          mkdirSync(path.dirname(target), { recursive: true })
          // atomic: a reader never sees half a file; the file keeps its mode
          const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o644
          const temporary = path.join(path.dirname(target), `.${path.basename(target)}.impactd-${process.pid}.tmp`)
          writeFileSync(temporary, bytes, { mode })
          renameSync(temporary, target)
        },
        catch: refused(file, "could not be written"),
      })
      return versionOf(target)
    }),
  watch: (directory, file) =>
    Stream.unwrap(
      workspace.resolveNew(directory, file).pipe(
        Effect.map((target) =>
          Stream.fromEffectSchedule(
            Effect.sync(() => versionOf(target)),
            Schedule.spaced(WATCH_EVERY),
          ).pipe(Stream.changesWith((a, b) => a.hash === b.hash && a.modifiedAt === b.modifiedAt)),
        ),
      ),
    ),
})

/** An attachment is at most this large, in parts of `AttachmentPut`. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
/** Attachments older than this are deleted when the next one comes. */
const ATTACHMENT_DAYS = 7

/**
 * Attachments the web uploads for a prompt (`AttachmentPut`): files under `~/.impact/attachments/<random>/<name>`
 * (inside the roots, so the agent may read them), appended to in parts, removed after {@link ATTACHMENT_DAYS} days.
 */
export const makeAttachments = (workspace: Workspace, folder: string) => {
  const sweep = () => {
    try {
      const cutoff = Date.now() - ATTACHMENT_DAYS * 24 * 3600 * 1000
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name)
        if (entry.isDirectory() && statSync(full).mtimeMs < cutoff) rmSync(full, { recursive: true, force: true })
      }
    } catch {
      // nothing to sweep
    }
  }
  return {
    put: (input: { readonly name: string; readonly bytes: Uint8Array; readonly path?: string | undefined }) =>
      Effect.gen(function* () {
        if (input.path !== undefined) {
          const target = yield* workspace.resolve(input.path)
          if (path.dirname(path.dirname(target)) !== (yield* workspace.resolve(folder))) {
            return yield* new PathRefused({ path: input.path, reason: "not an attachment" })
          }
          if (statSync(target).size + input.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
            return yield* new PathRefused({ path: input.path, reason: "attachments are 10 MiB at most" })
          }
          appendFileSync(target, input.bytes)
          return { path: target }
        }
        if (input.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
          return yield* new PathRefused({ path: input.name, reason: "attachments are 10 MiB at most" })
        }
        mkdirSync(folder, { recursive: true, mode: 0o700 })
        sweep()
        const base = yield* workspace.resolve(folder)
        const name =
          path
            .basename(input.name)
            .replace(/[^\w.\- ]+/g, "_")
            .slice(0, 120) || "attachment"
        const dir = path.join(base, randomBytes(8).toString("hex"))
        mkdirSync(dir, { mode: 0o700 })
        const target = path.join(dir, name)
        writeFileSync(target, input.bytes, { mode: 0o600 })
        return { path: target }
      }),
  }
}
