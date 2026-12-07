/**
 * `src/protocol/contract` and `src/channel` are copies of the impact-relay monorepo's
 * `packages/public-schemas/src/code` and `packages/code-channel/src` (`bun run contract:sync`). With the monorepo next
 * to this repository (or at $IMPACT_RELAY_DIR) the copies must match their sources byte for byte; without it, as in
 * CI, this is skipped.
 */
import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { FILES, monorepoDir, plan, SOURCE_FILE, strays, TREES } from "../scripts/sync-contract.ts"

const root = path.resolve(import.meta.dir, "..")
const monorepo = monorepoDir()
const present = TREES.every((tree) => existsSync(path.join(monorepo, tree.source)))

test("every copied tree names the monorepo commit it came from", () => {
  for (const tree of TREES) expect(readFileSync(path.join(root, tree.target, SOURCE_FILE), "utf8")).toMatch(/^impact-relay [0-9a-f]{40}\b/)
})

describe.skipIf(!present)(`copies of ${monorepo}`, () => {
  const copies = present ? plan(monorepo) : []

  test("copy the whole contract and channel", () => {
    const targets = copies.map((copy) => copy.target)
    for (const file of ["src/protocol/contract/CodeEvent.ts", "src/protocol/contract/CodeRpcs.ts", "src/channel/index.ts", "src/channel/effect/RpcSocket.ts"])
      expect(targets).toContain(file)
    for (const file of FILES) expect(targets).toContain(file.target)
  })

  test.each(copies.map((copy) => [copy.target, copy.source] as const))("%s matches %s byte for byte", (target, source) => {
    const copy = path.join(root, target)
    expect(existsSync(copy), `${target} is missing: run bun run contract:sync`).toBe(true)
    expect(readFileSync(copy).equals(readFileSync(source)), `${target} differs from ${source}: run bun run contract:sync`).toBe(true)
  })

  test("nothing is left that the monorepo no longer has", () => {
    expect(strays(copies)).toEqual([])
  })
})
