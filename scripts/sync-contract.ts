/**
 * Copies the Code contract and the end-to-end channel from the impact-relay monorepo, their source of truth, byte for
 * byte:
 *
 *   packages/public-schemas/src/code/**          -> src/protocol/contract/**
 *   packages/code-channel/src/** (+ NOTICE, LICENSE-APACHE-2.0) -> src/channel/**
 *
 *   bun run contract:sync      from $IMPACT_RELAY_DIR, by default ../impact-relay next to this repository
 *
 * Files that are gone from the source are deleted here. Each target gets a `SOURCE` file naming the monorepo commit
 * the copy came from. Never edit a copy: change the monorepo, then sync. `test/contract-sync.test.ts` fails while a
 * copy differs from its source (and skips when no monorepo is next to this repository, as in CI).
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")

/** Directories copied whole, paths relative to the monorepo and to this repository. */
export const TREES = [
  { source: "packages/public-schemas/src/code", target: "src/protocol/contract" },
  { source: "packages/code-channel/src", target: "src/channel" },
] as const

/** Single files copied next to a tree: the channel is derived from Apache-2.0 code, so its notice travels with it. */
export const FILES = [
  { source: "packages/code-channel/NOTICE", target: "src/channel/NOTICE" },
  { source: "packages/code-channel/LICENSE-APACHE-2.0", target: "src/channel/LICENSE-APACHE-2.0" },
] as const

/** Written by the sync into every tree; not part of the copy. */
export const SOURCE_FILE = "SOURCE"

/** The monorepo checkout the copies come from. */
export const monorepoDir = () => path.resolve(root, process.env.IMPACT_RELAY_DIR ?? "../impact-relay")

const filesUnder = (directory: string): Array<string> =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(path.join(directory, entry.name)) : [path.join(directory, entry.name)],
  )

export interface Copy {
  /** Absolute path in the monorepo. */
  readonly source: string
  /** Path relative to this repository. */
  readonly target: string
}

/** Every file the sync copies, from the monorepo at `monorepo`. */
export const plan = (monorepo: string): Array<Copy> => [
  ...TREES.flatMap((tree) =>
    filesUnder(path.join(monorepo, tree.source)).map((source) => ({
      source,
      target: path.join(tree.target, path.relative(path.join(monorepo, tree.source), source)),
    })),
  ),
  ...FILES.map((file) => ({ source: path.join(monorepo, file.source), target: file.target })),
]

/** Files in the copied trees that the plan doesn't produce (left behind by a file the source deleted or renamed). */
export const strays = (copies: ReadonlyArray<Copy>): Array<string> => {
  const wanted = new Set(copies.map((copy) => copy.target))
  return TREES.flatMap((tree) => {
    const directory = path.join(root, tree.target)
    let found: Array<string>
    try {
      found = filesUnder(directory)
    } catch {
      return []
    }
    return found
      .map((file) => path.relative(root, file))
      .filter((file) => !wanted.has(file) && path.basename(file) !== SOURCE_FILE)
  })
}

const git = (monorepo: string, args: ReadonlyArray<string>) => {
  const result = Bun.spawnSync(["git", "-C", monorepo, ...args], { stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed in ${monorepo}: ${result.stderr.toString().trim()}`)
  return result.stdout.toString().trim()
}

if (import.meta.main) {
  const monorepo = monorepoDir()
  const sources = [...TREES.map((tree) => tree.source), ...FILES.map((file) => file.source)]
  const copies = plan(monorepo)
  for (const file of strays(copies)) {
    rmSync(path.join(root, file))
    console.log(`deleted ${file}`)
  }
  let changed = 0
  for (const copy of copies) {
    const bytes = readFileSync(copy.source)
    const target = path.join(root, copy.target)
    let current: Buffer | undefined
    try {
      current = readFileSync(target)
    } catch {
      current = undefined
    }
    if (current?.equals(bytes)) continue
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, bytes)
    changed++
    console.log(`copied ${copy.target}`)
  }
  // The last monorepo commit that touched the copied files, so an unrelated monorepo commit doesn't change SOURCE.
  const commit = git(monorepo, ["log", "-1", "--format=%H", "--", ...sources])
  const dirty = git(monorepo, ["status", "--porcelain", "--", ...sources]) !== ""
  const note = [
    `impact-relay ${commit}${dirty ? " with uncommitted changes" : ""}`,
    "",
    `Copied byte for byte from the impact-relay monorepo by \`bun run contract:sync\` (scripts/sync-contract.ts):`,
    ...[...TREES, ...FILES].map((entry) => `  ${entry.source} -> ${entry.target}`),
    "Do not edit these files here: change the monorepo, then sync.",
    "",
  ].join("\n")
  for (const tree of TREES) writeFileSync(path.join(root, tree.target, SOURCE_FILE), note)
  if (dirty) console.warn("warning: the monorepo has uncommitted changes in the copied files")
  console.log(`${changed} of ${copies.length} files changed, from impact-relay ${commit.slice(0, 8)}`)
}
