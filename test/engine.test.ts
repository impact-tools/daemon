import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { ENGINE, hardenedConfig, LOCAL_MODEL_DISCOVERY } from "../src/engine.ts"

const opencode = path.join(import.meta.dir, "..", "node_modules", "@opencode")

test("ENGINE names the installed opencode (it goes into the inference User-Agent)", () => {
  const sdk = JSON.parse(readFileSync(path.join(opencode, "sdk", "package.json"), "utf8")) as { version: string }
  expect({ ...ENGINE }).toEqual({ name: "opencode" as const, version: sdk.version as typeof ENGINE.version })
})

test("the hardened config removes opencode's local model discovery, by ids opencode still has", () => {
  const config = hardenedConfig({ inferenceBaseUrl: "https://api.example.test/v1", model: "m", callTag: "t" })
  expect(config.plugins).toEqual(LOCAL_MODEL_DISCOVERY.map((id) => `-${id}`))
  // A renamed plugin would make "-<id>" a silent no-op after an opencode bump.
  const chunks = path.join(opencode, "core", "dist", "chunks")
  const source = readdirSync(chunks)
    .filter((file) => file.endsWith(".js"))
    .map((file) => readFileSync(path.join(chunks, file), "utf8"))
    .join("\n")
  for (const id of LOCAL_MODEL_DISCOVERY) expect(source).toContain(`id: "${id}"`)
})
