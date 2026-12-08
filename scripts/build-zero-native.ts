/**
 * Builds the two native inputs of the daemon's Zero host (`src/zero/`, AGENTS.md "Zero"); both are gitignored and the
 * script is idempotent (an output whose inputs hash the same is kept):
 *
 * 1. `vendor/zero-sqlite3-ffi/native/<os>-<arch>/libsqlite3-bedrock.<so|dylib>`: the bedrock-branch SQLite (BEGIN
 *    CONCURRENT, wal2) zero-cache's replica needs, which `vendor/zero-sqlite3-ffi` loads over bun:ffi. The amalgamation
 *    comes from the `@rocicorp/zero-sqlite3` tarball (fetched from the npm registry and checked against the integrity
 *    pinned below; the package itself is never installed), the flags from `native/defines.txt`. Every target is
 *    compiled with `zig cc` (`ZIG`, or `zig` on PATH; CI pins it), the host's alone falls back to `cc` without zig.
 *    Windows has none: Zero is off there.
 * 2. `assets/zero/pgdata.tar.gz`: a PGlite data directory dumped right after initdb, so the daemon never runs initdb
 *    itself (it peaks at about 1 GB).
 *
 *   bun scripts/build-zero-native.ts                    the host's target
 *   bun scripts/build-zero-native.ts bun-darwin-arm64   given targets (the build's names)
 *   bun scripts/build-zero-native.ts --all              every target of `scripts/build.ts` that has one
 *   --force                                             rebuild even when the inputs match
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
/** Bump when the compile command or the dump changes in a way the hashed inputs miss. */
const RECIPE = 2
/** The `@rocicorp/zero-sqlite3` zero 1.12.0 depends on, and its registry integrity. */
const SQLITE_PACKAGE = {
  version: "1.2.0",
  url: "https://registry.npmjs.org/@rocicorp/zero-sqlite3/-/zero-sqlite3-1.2.0.tgz",
  integrity: "sha512-Drwcuc+hLJrKL7tBoAGTLsbB8cQ/oVs/JM3T4uhblFZPJQeV/nTl715AKzIMNfDMT8XzCldJb92+M9gitCww7g==",
} as const

/** The build targets that get a library, with zig's name for each. */
export const ZERO_TARGETS = {
  "bun-linux-x64": { os: "linux", arch: "x64", zig: "x86_64-linux-gnu.2.28" },
  "bun-linux-arm64": { os: "linux", arch: "arm64", zig: "aarch64-linux-gnu.2.28" },
  "bun-darwin-x64": { os: "darwin", arch: "x64", zig: "x86_64-macos.11.0" },
  "bun-darwin-arm64": { os: "darwin", arch: "arm64", zig: "aarch64-macos.11.0" },
} as const
export type ZeroTarget = keyof typeof ZERO_TARGETS

/** Where the library of `target` lands. */
export const libraryPath = (target: ZeroTarget) => {
  const { os, arch } = ZERO_TARGETS[target]
  return path.join(
    root,
    "vendor/zero-sqlite3-ffi/native",
    `${os}-${arch}`,
    os === "darwin" ? "libsqlite3-bedrock.dylib" : "libsqlite3-bedrock.so",
  )
}

/** The PGlite data directory archive. */
export const PGDATA_ARCHIVE = path.join(root, "assets/zero/pgdata.tar.gz")

const hashOf = (...parts: ReadonlyArray<string | number>) => {
  const hash = createHash("sha256")
  for (const part of parts) hash.update(String(part)).update("\0")
  return hash.digest("hex")
}

const upToDate = (output: string, hash: string, force: boolean) =>
  !force &&
  existsSync(output) &&
  existsSync(`${output}.inputs-hash`) &&
  readFileSync(`${output}.inputs-hash`, "utf8").trim() === hash

const run = (cmd: ReadonlyArray<string>, cwd?: string) => {
  const result = Bun.spawnSync([...cmd], { cwd, stdout: "inherit", stderr: "inherit" })
  if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")} exited with ${result.exitCode}`)
}

/** `sqlite3.c` of the pinned package, extracted under `work`. */
const fetchAmalgamation = async (work: string) => {
  const response = await fetch(SQLITE_PACKAGE.url)
  if (!response.ok) throw new Error(`${SQLITE_PACKAGE.url}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`
  if (integrity !== SQLITE_PACKAGE.integrity) throw new Error(`@rocicorp/zero-sqlite3 integrity mismatch: ${integrity}`)
  const tarball = path.join(work, "zero-sqlite3.tgz")
  writeFileSync(tarball, bytes)
  run(["tar", "-xzf", tarball, "-C", work, "package/deps/sqlite3/sqlite3.c", "package/deps/sqlite3/sqlite3.h"])
  return path.join(work, "package/deps/sqlite3/sqlite3.c")
}

const hostTarget = (): ZeroTarget | undefined => {
  const name = `bun-${process.platform}-${process.arch}`
  return name in ZERO_TARGETS ? (name as ZeroTarget) : undefined
}

const zigBinary = () => process.env["ZIG"] || (Bun.which("zig") ? "zig" : undefined)

/**
 * The compile command for `target`: `zig cc` for the target when zig is there (CI and releases: Linux builds then need
 * only glibc 2.28), else the host's `cc` for the host's own target.
 */
const compiler = (target: ZeroTarget): ReadonlyArray<string> => {
  const { os } = ZERO_TARGETS[target]
  const zig = zigBinary()
  if (zig !== undefined)
    return [zig, "cc", "-target", ZERO_TARGETS[target].zig, os === "darwin" ? "-dynamiclib" : "-shared", "-fPIC"]
  if (target === hostTarget() && process.platform === "linux") return ["cc", "-shared", "-fPIC"]
  if (target === hostTarget() && process.platform === "darwin") return ["cc", "-dynamiclib"]
  throw new Error(`${target}: cross-compiling needs zig (set ZIG or put zig on PATH)`)
}

const buildLibrary = async (target: ZeroTarget, force: boolean) => {
  const output = libraryPath(target)
  const defines = readFileSync(path.join(root, "vendor/zero-sqlite3-ffi/native/defines.txt"), "utf8")
  const command = compiler(target)
  const hash = hashOf(RECIPE, SQLITE_PACKAGE.version, SQLITE_PACKAGE.integrity, defines, target, command[0]!)
  if (upToDate(output, hash, force)) return console.log(`${path.relative(root, output)} is up to date`)
  const work = mkdtempSync(path.join(tmpdir(), "impactd-zero-native-"))
  try {
    const source = await fetchAmalgamation(work)
    const flags = defines
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"))
    const built = path.join(work, path.basename(output))
    const extra = ZERO_TARGETS[target].os === "linux" ? ["-lm", "-lpthread"] : []
    console.log(`compiling bedrock SQLite for ${target} with ${command.slice(0, 2).join(" ")}`)
    run([...command, "-O2", "-g0", ...flags, "-o", built, source, ...extra], path.dirname(source))
    mkdirSync(path.dirname(output), { recursive: true })
    writeFileSync(output, readFileSync(built))
    writeFileSync(`${output}.inputs-hash`, `${hash}\n`)
    console.log(`wrote ${path.relative(root, output)}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

const buildPgdata = (force: boolean) => {
  const version = JSON.parse(readFileSync(path.join(root, "node_modules/@electric-sql/pglite/package.json"), "utf8"))
    .version as string
  const hash = hashOf(RECIPE, "pglite", version)
  if (upToDate(PGDATA_ARCHIVE, hash, force)) return console.log(`${path.relative(root, PGDATA_ARCHIVE)} is up to date`)
  mkdirSync(path.dirname(PGDATA_ARCHIVE), { recursive: true })
  const temporary = `${PGDATA_ARCHIVE}.tmp`
  const dump = [
    'import { PGlite } from "@electric-sql/pglite"',
    'const pg = await PGlite.create("memory://")',
    'await Bun.write(process.env.PGDATA_OUT, await pg.dumpDataDir("gzip"))',
    "await pg.close()",
    "process.exit(0)",
  ].join("\n")
  console.log(`dumping a PGlite ${version} data directory`)
  const result = Bun.spawnSync(["bun", "-e", dump], {
    cwd: root,
    env: { ...process.env, PGDATA_OUT: temporary },
    stdout: "inherit",
    stderr: "inherit",
  })
  if (result.exitCode !== 0 || !existsSync(temporary)) throw new Error("the PGlite dump failed")
  writeFileSync(PGDATA_ARCHIVE, readFileSync(temporary))
  rmSync(temporary, { force: true })
  writeFileSync(`${PGDATA_ARCHIVE}.inputs-hash`, `${hash}\n`)
  console.log(`wrote ${path.relative(root, PGDATA_ARCHIVE)}`)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const force = args.includes("--force")
  const named = args.filter((arg) => arg.startsWith("bun-"))
  const targets: ReadonlyArray<string> = args.includes("--all")
    ? Object.keys(ZERO_TARGETS)
    : named.length > 0
      ? named
      : [hostTarget() ?? ""]
  for (const target of targets) {
    if (!(target in ZERO_TARGETS)) {
      console.log(`${target || process.platform}: no bedrock SQLite (Zero is off on this platform)`)
      continue
    }
    await buildLibrary(target as ZeroTarget, force)
  }
  buildPgdata(force)
}
