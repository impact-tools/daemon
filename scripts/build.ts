/**
 * Builds the impactd single-file binary with `bun build --compile`.
 *
 *   bun scripts/build.ts                     host target -> out/impactd-<os>-<arch>
 *   bun scripts/build.ts bun-darwin-arm64    one target
 *   bun scripts/build.ts --all               the five release targets, then out/SHA256SUMS
 *
 * Asset names are what the CLI downloads (`daemonAsset` in impact-tools/cli `src/daemon/Binary.ts`):
 * `impactd-<linux|darwin|windows>-<x64|arm64>[.exe]`. `--all` (the release workflow) also writes `out/SHA256SUMS` in
 * `sha256sum` format over exactly those five files, which `bun run daemon:pin <version>` in the CLI reads.
 *
 * Cross builds need every platform's native packages: install with `bun install --os='*' --cpu='*'`.
 *
 * The plugin (phase-0 spike, track "embed"):
 * - finds opencode's dist chunks by their `// src/<module>.ts` header, not by content hashes, and FAILS when a header
 *   matches nothing (an opencode bump must be looked at, not silently shipped);
 * - stubs the Claude Agent SDK and the iroh machine link (Impact has its own relay);
 * - pins the target's native libraries (@parcel/watcher, fff, bun-pty), otherwise all 8-9 builds get embedded;
 * - leaves out the persistent-PTY Rust helper (@opencode/pty): shells spawn plain processes, terminals use bun-pty;
 * - embeds the Zero host's files (`src/zero/ZeroAssets.ts`: the PGlite data archive, PGlite's wasm and data; the
 *   target's bedrock SQLite for the `vendor/zero-sqlite3-ffi` shim, `bun run build:zero-native`), loads zero-cache's
 *   in-process workers by name instead of by file URL, and adds its write worker (a `worker_threads` Worker) as a second
 *   entrypoint. Windows has no bedrock SQLite: there the Zero host is a stub (Zero is off).
 */
import type { BunPlugin } from "bun"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { libraryPath, PGDATA_ARCHIVE, ZERO_TARGETS, type ZeroTarget } from "./build-zero-native.ts"

const root = path.resolve(import.meta.dir, "..")
/** The release targets: every OS and CPU the CLI installs impactd on (Windows on arm64 is not one). */
const ALL = ["bun-linux-x64", "bun-linux-arm64", "bun-darwin-x64", "bun-darwin-arm64", "bun-windows-x64"] as const
const args = process.argv.slice(2)
const hostTarget = `bun-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`
const targets = args.includes("--all") ? [...ALL] : args.filter((a) => a.startsWith("bun-"))
if (targets.length === 0) targets.push(hostTarget as (typeof ALL)[number])

/** The file a target builds, `out/impactd-<os>-<arch>[.exe]`. */
const outfileOf = (target: string) => {
  const [, os, arch] = target.split("-") as [string, string, string]
  return path.join(root, "out", `impactd-${os}-${arch}${os === "windows" ? ".exe" : ""}`)
}

const build = async (target: string) => {
  const [, os, arch] = target.split("-") as [string, "linux" | "darwin" | "windows", "x64" | "arm64"]
  const nodeOs = os === "windows" ? "win32" : os
  const outfile = outfileOf(target)
  const watcherPkg = `@parcel/watcher-${nodeOs}-${arch}${nodeOs === "linux" ? "-glibc" : ""}`
  const bunPtyLib =
    nodeOs === "win32"
      ? arch === "arm64"
        ? "rust_pty_arm64.dll"
        : "rust_pty.dll"
      : nodeOs === "darwin"
        ? arch === "arm64"
          ? "librust_pty_arm64.dylib"
          : "librust_pty.dylib"
        : arch === "arm64"
          ? "librust_pty_arm64.so"
          : "librust_pty.so"

  const header = (file: string) =>
    readFileSync(file, "utf8")
      .slice(0, 2000)
      .match(/^\/\/ src\/\S+\.ts$/m)?.[0]
  const replace: Record<string, () => string> = {
    // devDependency of @opencode/core imported by dist; only the Claude Agent provider uses it
    "// src/plugin/provider/claude-agent/claude/agent-sdk.ts": () =>
      "export const query = () => { throw new Error('Claude Agent SDK not bundled') }",
    "// src/filesystem/watcher-binding.ts": () =>
      `export function load7(){ return require(${JSON.stringify(watcherPkg)}) }`,
    // iroh machine link (opencode "machines"): Impact has its own relay
    "// src/machine/iroh-binding.ts": () => "export var iroh_binding_default = async () => undefined",
    // No Rust helper: `available = false` makes Shell spawn plain processes and keeps Pty on bun-pty.
    "// src/persistent-pty/binary.bun.ts": () =>
      "export const available = false; export async function resolveBinary(){ throw new Error('Persistent PTYs are unavailable in impactd') }",
  }
  const seen = new Set<string>()
  const zeroOn = target in ZERO_TARGETS
  const zeroLib = zeroOn ? libraryPath(target as ZeroTarget) : null
  for (const file of zeroLib === null ? [] : [zeroLib, PGDATA_ARCHIVE]) {
    if (!existsSync(file))
      throw new Error(`${target}: ${path.relative(root, file)} is missing: run bun run build:zero-native`)
  }
  const zeroCache = path.join(root, "node_modules/@rocicorp/zero/out/zero-cache/src")
  const pgliteDist = path.join(root, "node_modules/@electric-sql/pglite/dist")

  const plugin: BunPlugin = {
    name: "impactd-opencode",
    setup(b) {
      b.onResolve({ filter: /^@anthropic-ai\/claude-agent-sdk$/ }, () => ({ path: "cas", namespace: "stub" }))
      b.onLoad({ filter: /^cas$/, namespace: "stub" }, () => ({
        loader: "js",
        contents: "export const query = () => { throw new Error('Claude Agent SDK not bundled') }",
      }))
      b.onLoad({ filter: /@opencode[/\\]core[/\\]dist[/\\].*\.js$/ }, (args) => {
        const h = header(args.path)
        const make = h ? replace[h] : undefined
        if (!h || !make) return undefined
        seen.add(h)
        return { loader: "js", contents: make() }
      })
      // fff (file finder) imports `@ff-labs/fff-bin-${platform}-${arch}` by a template: pin the target's library.
      b.onLoad({ filter: /@ff-labs[/\\]fff-bun[/\\]src[/\\]embedded\.ts$/ }, () => {
        const pkg = `@ff-labs/fff-bin-${nodeOs}-${arch}${nodeOs === "linux" ? "-gnu" : ""}`
        const file = nodeOs === "win32" ? "fff_c.dll" : nodeOs === "darwin" ? "libfff_c.dylib" : "libfff_c.so"
        return {
          loader: "ts",
          contents: `import lib from ${JSON.stringify(`${pkg}/${file}`)} with { type: "file" };\nexport const embeddedLibPath: string | null = lib;`,
        }
      })
      // bun-pty requires its native library by a runtime-computed path: pin the target's one.
      b.onLoad({ filter: /bun-pty[/\\]src[/\\]terminal\.ts$/ }, (args) => {
        const src = readFileSync(args.path, "utf8")
        const lib = path.join(root, "node_modules/bun-pty/rust-pty/target/release", bunPtyLib)
        const patched = src.replace(
          /function resolveLibPath\(\): string \{/,
          `import __impactdPtyLib from ${JSON.stringify(lib)} with { type: "file" };\nfunction resolveLibPath(): string {\n\tif (!process.env.BUN_PTY_LIB) return __impactdPtyLib;`,
        )
        if (patched === src) throw new Error("bun-pty resolveLibPath not found")
        return {
          loader: "ts",
          contents: patched.replace(/require\(`\.\.\/rust-pty\/target\/release\/[^`]*`\)/g, "undefined"),
        }
      })
      // --- the Zero host (src/zero/)
      b.onLoad({ filter: /[/\\]src[/\\]zero[/\\]ZeroAssets\.ts$/ }, () => ({
        loader: "ts",
        contents: zeroOn
          ? [
              `import pgdata from ${JSON.stringify(PGDATA_ARCHIVE)} with { type: "file" };`,
              `import wasm from ${JSON.stringify(path.join(pgliteDist, "pglite.wasm"))} with { type: "file" };`,
              `import data from ${JSON.stringify(path.join(pgliteDist, "pglite.data"))} with { type: "file" };`,
              `import bedrock from ${JSON.stringify(zeroLib)} with { type: "file" };`,
              "export const pgdataArchive: string = pgdata;",
              "export const bedrockLibrary: string = bedrock;",
              "export const loadPgliteAssets = async () => ({",
              "  pgliteWasmModule: await WebAssembly.compile(await Bun.file(wasm).arrayBuffer()),",
              "  fsBundle: Bun.file(data),",
              "});",
            ].join("\n")
          : 'export const pgdataArchive = ""; export const bedrockLibrary = ""; export const loadPgliteAssets = async () => ({});',
      }))
      // zero-cache's OpenTelemetry and anonymous telemetry, off by the patch: not in the binary at all (≈ 60 MiB of
      // exporters and auto-instrumentations, and no exporter left to reach the network).
      b.onLoad({ filter: /zero-cache[/\\]src[/\\]server[/\\]otel-start\.js$/ }, () => ({
        loader: "js",
        contents: "export function startOtelAuto() {}",
      }))
      b.onLoad({ filter: /zero-cache[/\\]src[/\\]server[/\\]anonymous-otel-start\.js$/ }, () => ({
        loader: "js",
        contents: [
          "recordConnectionAttempted",
          "recordConnectionSuccess",
          "recordMutation",
          "recordQuery",
          "recordRowsSynced",
          "setActiveClientGroupsGetter",
          "setActiveUsersGetter",
          "startAnonymousTelemetry",
        ]
          .map((name) => `export function ${name}() {}`)
          .join("\n"),
      }))
      // zero-cache's query analysis pretty-prints through oxfmt (a native addon impactd never calls): text as is.
      b.onLoad({ filter: /ast-to-zql[/\\]src[/\\]format\.js$/ }, () => ({
        loader: "js",
        contents: "export async function formatOutput(content) { return content }",
      }))
      if (!zeroOn) {
        b.onLoad({ filter: /[/\\]src[/\\]zero[/\\]ZeroCache\.ts$/ }, () => ({
          loader: "ts",
          contents:
            "export const startZeroCache = async () => { throw new Error('Zero is not available on this platform') }",
        }))
      }
      if (zeroLib !== null) {
        // zero-cache's single-process mode imports each worker by its file URL: by name here.
        b.onLoad({ filter: /zero-cache[/\\]src[/\\]types[/\\]processes\.js$/ }, (args) => {
          const src = readFileSync(args.path, "utf8")
          const workers = [
            "main",
            "change-streamer",
            "replicator",
            "syncer",
            "reaper",
            "mutator",
            "serving-checkpointer",
            "shadow-syncer",
            "slot-keeper",
          ]
          const table = workers
            .map((name) => `${JSON.stringify(name)}: () => import("../server/${name}.js")`)
            .join(",\n")
          const patched = src.replace("import(moduleUrl.href)", "__impactdWorker(moduleUrl.href)")
          if (patched === src) throw new Error("zero-cache childWorker import not found")
          return {
            loader: "js",
            contents: `${patched}\nconst __impactdWorkers = {\n${table}\n};\nfunction __impactdWorker(href) {\n  const name = href.slice(href.lastIndexOf("/") + 1).replace(/\\.(js|ts)$/, "");\n  const load = __impactdWorkers[name];\n  if (load === undefined) throw new Error("zero-cache worker not bundled: " + name);\n  return load();\n}\n`,
          }
        })
        // The write worker is a worker_threads Worker: a second entrypoint, which the binary finds by its path from the
        // build's root (the entrypoints' common directory, the checkout).
        b.onLoad({ filter: /zero-cache[/\\]src[/\\]services[/\\]replicator[/\\]write-worker-client\.js$/ }, (args) => {
          const src = readFileSync(args.path, "utf8")
          const patched = src.replace(
            "new Worker(WRITE_WORKER_URL)",
            `new Worker(${JSON.stringify(`./${path.relative(root, path.join(zeroCache, "services/replicator/write-worker.js")).replaceAll("\\", "/")}`)})`,
          )
          if (patched === src) throw new Error("zero-cache write worker not found")
          return { loader: "js", contents: patched }
        })
      }
    },
  }

  const started = performance.now()
  const result = await Bun.build({
    entrypoints: [
      path.join(root, "src/main.ts"),
      ...(zeroOn ? [path.join(zeroCache, "services/replicator/write-worker.js")] : []),
    ],
    plugins: [plugin],
    format: "esm",
    minify: true,
    // bytecode: ~430 ms faster cold start and ~20 MiB less RSS for ~+39 MiB of binary (spike, [V])
    bytecode: true,
    external: ["node-gyp"],
    define: {
      OPENCODE_LIBC: nodeOs === "linux" ? "'glibc'" : "undefined",
      FFF_LIBC: nodeOs === "linux" ? "'gnu'" : "undefined",
    },
    compile: { target: target as Bun.Build.CompileTarget, outfile, autoloadBunfig: false, autoloadDotenv: false },
  })
  if (!result.success) {
    for (const log of result.logs) console.error(log)
    throw new Error(`build failed for ${target}`)
  }
  const missing = Object.keys(replace).filter((h) => !seen.has(h))
  if (missing.length > 0)
    throw new Error(`${target}: build plugin matched nothing for ${missing.join(", ")} (opencode changed?)`)
  const size = Bun.file(outfile).size / 1048576
  console.log(
    `${path.relative(root, outfile)}  ${size.toFixed(1)} MiB  ${((performance.now() - started) / 1000).toFixed(1)} s`,
  )
}

for (const target of targets) await build(target)

if (args.includes("--all")) {
  // `sha256sum` format: "<hex>  <name>", sorted by name, one line per release asset.
  const lines = targets
    .map((target) => path.basename(outfileOf(target)))
    .sort()
    .map((name) => {
      const hash = createHash("sha256")
        .update(readFileSync(path.join(root, "out", name)))
        .digest("hex")
      return `${hash}  ${name}\n`
    })
  writeFileSync(path.join(root, "out", "SHA256SUMS"), lines.join(""))
  console.log(`out/SHA256SUMS  ${lines.length} files`)
}
