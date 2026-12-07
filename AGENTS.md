# impactd: rules for agents

`impactd` runs a coding agent on a user's own machine and serves it to the Impact web app through Impact's relay.
It runs with the user's privileges, next to their code and credentials: treat every change as security-relevant.

## Effect

- Before writing Effect code, read `node_modules/effect/AGENTS.md` completely. Use its examples and the installed
  `node_modules/effect/src` for API details; documentation for other versions may not match this repository.
- `effect` is pinned **exactly** (4.1.7), the same version as the impact-relay monorepo, and `overrides` keeps ONE copy
  in the tree (opencode's `@effect/*` included). Bump it in lockstep with the monorepo, and check
  `bun pm ls effect` shows one version afterwards.
- Services are `Context.Service` with a static `layer`; errors are `Schema.TaggedError`; functions that return an
  Effect are `Effect.fn` / `Effect.fnUntraced`, never a function that only wraps `Effect.gen`.

## The engine (opencode, embedded)

- `@opencode/sdk` and its `@opencode/*` packages are pinned **exactly** (2.4.3). Only `src/engine.ts` and
  `src/protocol/fromOpencode.ts` may import opencode: the browser and TUI speak `CodeRpcs`, so the engine can be
  replaced (oh-my-pi, our own loop on `effect/ai`) without a contract change.
- An opencode bump is a reviewed change, never a lockfile refresh: `scripts/build.ts` must still match every chunk
  header (it fails otherwise), the six `patches/` must still apply, `bun test` must pass, and the deny-all network
  harness of the phase-0 spike must again show zero egress besides inference. Its event log is experimental
  (`/api/experimental/session/:id/log`): re-run the event-mapping checks too.
- Internal SDK paths (`@opencode/sdk/dist/internal/*`, e.g. `createWithHost` for in-process PTY attach) are allowed
  only behind one function in `src/engine.ts`, with a comment naming why.

## Secrets

- The inference key arrives on **stdin** and lives in one closure (`src/egress.ts`). Never in `process.env`, argv,
  the engine config, a file, a log line or an error message. `src/key.ts` refuses to start when a credential-looking
  variable is in the environment.
  - Why not env: agent shells and PTYs inherit the daemon's environ, and Bun 1.4.4's `Bun.spawn` passes the
    ORIGINAL environ even after `delete process.env.X`.
- The key is added only by the injected fetch, only to requests that carry this process's random call tag (set
  only in the Impact provider's config), and a keyed request never follows a redirect. Untagged requests to the
  same origin (the agent's `webfetch`) go out without it.
- Never `new Request(request, { headers })` to change headers: in Bun 1.4.4 an empty `Headers` there keeps the
  original ones. Rebuild from the URL (`rebuild` in `src/egress.ts`).
- Tests use throwaway keys (`isk_smoke_<random>`) and a local mock. No test, script or CI job calls
  `api.impact-relay.com`.

## Network

- Egress is an allowlist: the inference origin only (later also the relay). Everything else gets a 403 from the
  injected fetch or the `globalThis.fetch` guard, before any socket opens.
- The hardened engine config (`hardenedConfig` in `src/engine.ts`) is what keeps npm installs (pacote, which bypasses
  both fetches) closed: no plugins, no foreign providers, no project or `.claude` config, no web search, no model
  catalogue fetch, no local model discovery (LM Studio, Ollama and vLLM probes removed as plugins). Turning any of
  these on needs a review and a new deny-all run.
- Keyed inference requests carry `user-agent: impactd/<version> opencode/<version> (<os>-<arch>)` (`userAgent` in
  `src/egress.ts`): Impact attributes them to Impact Code by it.
- The daemon never listens on a TCP port. Clients reach it only through the relay (outbound WSS).

## Two releases at once: the `CodeRpcs` contract

The contract (`CodeEvent`, `CodeRpcs`, `MachineHostRpcs`, capabilities) and the end-to-end channel live in the
impact-relay monorepo (`packages/public-schemas/src/code`, `packages/code-channel/src`), their source of truth.
`src/protocol/contract/` and `src/channel/` are byte-for-byte copies: never edit them here. Change the monorepo, then
`bun run contract:sync` (from `$IMPACT_RELAY_DIR`, by default `../impact-relay`); `test/contract-sync.test.ts` compares
them when the monorepo is next to this repository. Formatters skip them (`.oxfmtrc.json`, `.prettierignore`), git
never converts their line endings (`.gitattributes`), and `tsconfig.json` keeps to the monorepo's strictness on them
(no `exactOptionalPropertyTypes`). Only `src/protocol/fromOpencode.ts` is the daemon's own; a tool payload it emits
(`Schema.Unknown` fields) must be a JSON value (`toJsonValue`), or the channel's codec refuses the event.

Daemons in the wild update slowly, so assume MANY daemon versions talk to one web release, and the web app of release
N and N−1 talk to the same daemon.

- Readers before writers: a new `CodeEvent` variant, RPC, field or enum value ships first in a release whose decoders
  accept it (clients ignore unknown event tags), then in the writer.
- New fields are optional, with a default on the reader's side. Never rename or remove an RPC tag, an event tag or a
  field; add a new one and keep the old one until no supported version uses it.
- What a daemon can do is announced in `Info.capabilities`; the web app checks a capability, never a version number.
- `seq` semantics (per-session, durable, contiguous) and the replay order (durable after `after`, then `Synced`, then
  live) never change.

## Builds and tests

- `bun run typecheck`, `bun test` (unit + one real agent turn against `test/mock-v1.ts`, a mock that streams exactly
  like Impact's `/v1`), `bun run smoke:bin` (the same turn from the compiled binary).
- `bun run build:all` builds linux-x64, darwin-arm64 and windows-x64 (install with `bun install --os='*' --cpu='*'`).
- Comments and docs are in English. Keep JSDoc on exported functions.
