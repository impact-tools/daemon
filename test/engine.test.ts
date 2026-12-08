import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import {
  ENGINE,
  hardenedConfig,
  impactRules,
  LOCAL_MODEL_DISCOVERY,
  protectRules,
  UNAVAILABLE_TOOLS,
} from "../src/engine.ts"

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

test("the state directory's rules come last in every mode, in absolute and session-relative form", () => {
  const home = "/home/dev"
  const data = "/home/dev/.impactd"
  for (const mode of ["ask", "auto-edit"] as const) {
    const rules = impactRules(mode, data, home)
    const protect = protectRules(data, home)
    expect(rules.slice(-protect.length)).toEqual(protect)
    expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "ask" })
    for (const tool of UNAVAILABLE_TOOLS) expect(rules).toContainEqual({ action: tool, resource: "*", effect: "deny" })
  }
  const protect = protectRules(data, home)
  for (const action of ["read", "edit", "external_directory"]) {
    for (const resource of [data, `${data}/*`, ".impactd", ".impactd/*"]) {
      expect(protect).toContainEqual({ action, resource, effect: "deny" })
    }
  }
  expect(protect).toContainEqual({ action: "shell", resource: "*.impactd*", effect: "deny" })
  // A session outside the directory gets the absolute form only.
  expect(protectRules(data, "/srv/app").some((rule) => rule.resource.startsWith(".impactd"))).toBe(false)
  // auto-edit allows edits, ask leaves them asking.
  expect(impactRules("auto-edit", data)).toContainEqual({ action: "edit", resource: "*", effect: "allow" })
  expect(impactRules("ask", data)).not.toContainEqual({ action: "edit", resource: "*", effect: "allow" })
})
