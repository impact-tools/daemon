/**
 * Builds the impactd single-file binary with `bun build --compile`.
 *
 *   bun scripts/build.ts                     host target -> out/impactd-<os>-<arch>
 *   bun scripts/build.ts bun-darwin-arm64    one target
 *   bun scripts/build.ts --all               linux-x64, darwin-arm64, windows-x64
 *
 * Cross builds need every platform's native packages: install with `bun install --os='*' --cpu='*'`.
 *
 * The plugin (phase-0 spike, track "embed"):
 * - finds opencode's dist chunks by their `// src/<module>.ts` header, not by content hashes, and FAILS when a header
 *   matches nothing (an opencode bump must be looked at, not silently shipped);
 * - stubs the Claude Agent SDK and the iroh machine link (Impact has its own relay);
 * - pins the target's native libraries (@parcel/watcher, fff, bun-pty), otherwise all 8-9 builds get embedded;
 * - leaves out the persistent-PTY Rust helper (@opencode/pty): shells spawn plain processes, terminals use bun-pty.
 */
import type { BunPlugin } from "bun"
import { readFileSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const ALL = ["bun-linux-x64", "bun-darwin-arm64", "bun-windows-x64"] as const
const args = process.argv.slice(2)
const hostTarget = `bun-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`
const targets = args.includes("--all") ? [...ALL] : args.filter((a) => a.startsWith("bun-"))
if (targets.length === 0) targets.push(hostTarget as (typeof ALL)[number])

const build = async (target: string) => {
  const [, os, arch] = target.split("-") as [string, "linux" | "darwin" | "windows", "x64" | "arm64"]
  const nodeOs = os === "windows" ? "win32" : os
  const outfile = path.join(root, "out", `impactd-${os}-${arch}${os === "windows" ? ".exe" : ""}`)
  const watcherPkg = `@parcel/watcher-${nodeOs}-${arch}${nodeOs === "linux" ? "-glibc" : ""}`
  const bunPtyLib =
    nodeOs === "win32"
      ? arch === "arm64" ? "rust_pty_arm64.dll" : "rust_pty.dll"
      : nodeOs === "darwin"
        ? arch === "arm64" ? "librust_pty_arm64.dylib" : "librust_pty.dylib"
        : arch === "arm64" ? "librust_pty_arm64.so" : "librust_pty.so"

  const header = (file: string) => readFileSync(file, "utf8").slice(0, 2000).match(/^\/\/ src\/\S+\.ts$/m)?.[0]
  const replace: Record<string, () => string> = {
    // devDependency of @opencode/core imported by dist; only the Claude Agent provider uses it
    "// src/plugin/provider/claude-agent/claude/agent-sdk.ts": () =>
      "export const query = () => { throw new Error('Claude Agent SDK not bundled') }",
    "// src/filesystem/watcher-binding.ts": () => `export function load7(){ return require(${JSON.stringify(watcherPkg)}) }`,
    // iroh machine link (opencode "machines"): Impact has its own relay
    "// src/machine/iroh-binding.ts": () => "export var iroh_binding_default = async () => undefined",
    // No Rust helper: `available = false` makes Shell spawn plain processes and keeps Pty on bun-pty.
    "// src/persistent-pty/binary.bun.ts": () =>
      "export const available = false; export async function resolveBinary(){ throw new Error('Persistent PTYs are unavailable in impactd') }",
  }
  const seen = new Set<string>()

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
        return { loader: "ts", contents: patched.replace(/require\(`\.\.\/rust-pty\/target\/release\/[^`]*`\)/g, "undefined") }
      })
    },
  }

  const started = performance.now()
  const result = await Bun.build({
    entrypoints: [path.join(root, "src/main.ts")],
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
  if (missing.length > 0) throw new Error(`${target}: build plugin matched nothing for ${missing.join(", ")} (opencode changed?)`)
  const size = Bun.file(outfile).size / 1048576
  console.log(`${path.relative(root, outfile)}  ${size.toFixed(1)} MiB  ${((performance.now() - started) / 1000).toFixed(1)} s`)
}

for (const target of targets) await build(target)
