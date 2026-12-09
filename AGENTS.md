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
  header (it fails otherwise), the six `patches/` must still apply, `bun test` must pass, and the deny-all check
  (`bun run egress`, CI job `egress`: `test/egress-harness/`) must again show no connection attempt besides the mocked
  `/v1`, API and relay. Its event log is experimental
  (`/api/experimental/session/:id/log`): re-run the event-mapping checks too.
- Internal SDK paths (`@opencode/sdk/dist/internal/*`, e.g. `createWithHost` for in-process PTY attach) are allowed
  only behind one function in `src/engine.ts`, with a comment naming why. The same holds for `@opencode/core/*` and
  `@opencode/util/*`: today only `stopInterruptedTurns`, which replaces opencode's `SessionRestart` (an interrupted
  turn is never resumed by itself: it ends `interrupted`/`shutdown`, and no `/v1` call happens until the user writes;
  the owner's decision). Re-check it on every bump (`test/code-server.test.ts`, "a restart in the middle of a turn").
- The rest of the daemon sees the engine as `Engine` (`CodeEngineShape` in `src/engine.ts`), in the contract's terms;
  `src/server/` (the `CodeRpcs` server: `CodeServer`, `Sessions`, `Asks`, `Workspace`) never touches opencode's API.
- What the agent may do is the session's own permission rules (`impactRules` in `src/engine.ts`; opencode evaluates
  them last and children inherit them): Ask by default, web fetch/search, skills and image/video generation never
  offered, and the daemon's state directory (`~/.impactd`) denied to every file action and to shell commands that name
  it, in every mode. A new mode or rule keeps that directory's rules last. `bypass` allows everything else; `auto`
  allows edits and hands every other ask to `src/server/AutoReview.ts`: a hard-coded list (outside the folder but for
  reading, recursive deletes, force pushes, network scripts into an interpreter, credentials, `sudo`…) always leaves it
  to the person, before any model is asked; only a strict JSON `allow` within 15 s answers it, once.
- Workspace RPCs (`src/server/{Projects,Git,Files,Terminals,State}.ts`): `git`/`gh` run as child processes without a
  shell, with prompts off and a time limit, only in folders `Workspace.resolve` allows; a client's ref name never
  starts with `-` (`refArg`). New paths go through `Workspace.resolveNew` (nearest existing folder resolved, never the
  state directory). Worktrees and attachments live under `<first root>/.impact`, never in `~/.impactd`. Terminals
  inherit the daemon's environment (no Impact credential: `refuseKeyInEnvironment`). Every row of `State.ts` has a
  stable id and `updatedAt`, and every change goes through it (`subscribe`), since the web's replica mirrors it.
- Clients reach files only inside the machine's roots (by default the home directory), never the state directory
  (`src/server/Workspace.ts`, paths compared after resolving symlinks); anything else is `PathRefused`.

## Secrets

- `impactd run` fetches the machine's inference key from Impact with the machine token (`MachinesInferenceKey`) and
  holds it in memory only, in a `KeyHolder` (`src/key.ts`) that only the injected fetch (`src/egress.ts`) reads; after
  a 401 from `/v1` it asks again. `impactd smoke` alone takes a key on stdin. Never in `process.env`, argv, the
  engine config, a file, a log line or an error message. `src/key.ts` refuses to start when an Impact credential
  variable (`IMPACT_*`/`IMPACTD_*` …`KEY|TOKEN|SECRET`) is in the environment and warns about other vendors' keys.
- `~/.impactd/machine.json` (`src/machine/Credentials.ts`) holds the machine token and the X25519 key pair: 0600 in a
  0700 directory, written atomically, refused when others can read it, and never recreated silently when corrupted
  (the daemon exits 78 and asks for `impact daemon login`, which sets the old file aside). Log and error messages
  name the file, never its contents; values from it stay `Redacted`.
- The daemon's own calls to the API (`src/machine/Api.ts`) use the runtime's fetch captured before the guard is
  installed, restricted to the API origin, with redirects refused (a redirect could carry the machine token away).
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
  catalogue fetch (models.dev), no local model discovery (LM Studio, Ollama and vLLM probes removed as plugins).
  Turning any of these on needs a review and a new deny-all run (`bun run egress`).
- The models the agent may use are Impact's own list (`src/models.ts`): the daemon reads `GET /v1/models` through the
  injected fetch with the call tag (keyed like inference, never `globalThis.fetch`), keeps the models with tools, and
  `catalogPlugin` (an SDK plugin, the only one) adds them to the Impact provider. It reads at start, every 6 h and on
  an unknown model; it is no model call, so it is the one `/v1` request made without the user.
- `GitCommitMessage` (`src/server/CommitMessage.ts`) asks `/v1/chat/completions` once per model it tries, through the
  same injected fetch with the call tag, only when a client asks for a message. The diff and the message never reach a
  log line. The `auto` mode's reviews (`src/server/AutoReview.ts`) take the same path (`makeChat`), one per permission
  ask of a session in `auto` that the hard-coded list lets through; the ask, its context and the verdict never reach a
  log line either.
- Keyed inference requests carry `user-agent: impactd/<version> opencode/<version> (<os>-<arch>)` (`userAgent` in
  `src/egress.ts`): Impact attributes them to Impact Code by it.
- The daemon never listens on a TCP port. Clients reach it only through the relay (outbound WSS, `src/relay/`); the
  local control socket (`src/control.ts`: `status`, `stop`) is a 0600 Unix socket in the state directory (a named
  pipe on Windows) and doubles as the single-instance lock.
- Only the CONTROL socket's close codes speak for the machine (4401 → fresh host token, then `revoked`; 4409 →
  `replaced`): on a data socket a code may come from the browser and ends that one connection only. Every browser
  connection must pass the admission check (`src/relay/Admission.ts`) before anything is served on it.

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

## Zero: the Code replica (`src/zero/`, `src/storage/`)

The daemon replicates its Code data (projects, workspaces, sessions, messages and parts, pending asks, git status,
terminals) into the browser with Zero, a port of Impact Desktop's host (Apache-2.0, `NOTICE`). The web keeps an
IndexedDB replica per machine and paints from it at once; the Zero schema and named queries are the contract's
(`src/protocol/contract/zero/`, a byte copy like the rest).

- **Writes**: `CodeStore` (`src/storage/CodeStore.ts`, bun:sqlite at `<data>/zero/code.db`, 0700) holds the rows and
  a changelog its triggers fill. `ZeroWriter` projects every `CodeEnvelope` into it (`Projection.ts`, the durable
  half of the web's thread reducer), mirrors the registry (`server/State.ts`'s `subscribe`: projects, workspaces,
  terminals; a session sits in the registry's workspace holding its folder, else in its folder's own), backfills
  from the engine's log at start and polls git. Nothing else writes it.
- **Serving**: `ZeroCache.ts` runs zero-cache in this process (`SINGLE_PROCESS`), its CVR and change databases in
  PGlite behind pglite-socket, upstream a custom change source fed by the changelog (`ZeroChangeSource.ts`), named
  queries answered in process (`ZeroHttp.ts`). `ZeroBridge.ts` carries each browser's Zero websocket over the Noise
  channel (`ZeroFrames.ts` frames 0x20–0x23, text and binary messages): only `/sync/v*/connect`, at most 16 streams.
- **No TCP, no egress**: zero-cache's listeners, PGlite, the change source and the bridge use Unix sockets only (a
  socket directory in `<data>/zero/run`, or a short one in `/tmp` when that path is too long); the query endpoint is
  an in-process `fetch` of `http://zero-query.impactd.invalid`. `patches/@rocicorp%2Fzero@1.12.0.patch` (each hunk
  marked `PATCH(impact)`) turns off its telemetry, OpenTelemetry and `.env` loading, keeps it off the daemon's
  command line and `process.exit`, and adds the Unix-socket paths. A Zero upgrade re-checks every hunk and runs
  `bun run egress`.
- **Native parts**: zero-cache's SQLite is the bedrock branch over bun:ffi (`vendor/zero-sqlite3-ffi`, an override of
  `@rocicorp/zero-sqlite3`; its README lists the API it covers). `bun run build:zero-native` builds the library per
  target with a pinned zig (`scripts/install-zig.sh`) and the initdb'd PGlite data directory; `scripts/build.ts`
  embeds both, PGlite's wasm and data, the write worker (a second entrypoint) and zero-cache's workers.
- **On by default** (`impactd run --zero off` turns it off); off on Windows. A failure never stops the daemon: the
  host restarts zero-cache three times, then stays `failed` (`impactd status`); meanwhile the bridge closes Zero
  streams with 1013 (try again later) and RPCs serve as before. The replica is derived data: a changed store (`replica.fingerprint`)
  or a gap in the changelog makes zero-cache resync from scratch.
- **Two releases at once**: the replica's tables and columns follow the contract's rule, additions only; the
  web's client reads an older daemon's rows (new columns optional). A new table or column is added to the contract's
  schema, then written here.

## Builds and tests

- `bun run typecheck`, `bun test` (unit + one real agent turn against `test/mock-v1.ts`, a mock that streams exactly
  like Impact's `/v1`), `bun run smoke:bin` (the same turn from the compiled binary).
- `bun run egress` (CI job `egress`, on the compiled binary): `test/egress-harness/scenario.ts` (login, run, a session
  with a shell command and a PTY, the terminal, 330 s idle, stop) under `observe.py`, in an `unshare -rn` namespace
  where every address is local (AnyIP on `lo`): a packet log, a DNS sink and TCP sinks record every attempt, without
  root or tools the runner lacks. Any attempt besides the mocks fails it, and so does a self-test the observer did not
  see. A new network path of the daemon (a relay feature, a terminal) gets a step in the scenario.
- `test/mock-api.ts` fakes the API (device flow, `MachineHostRpcs` on effect's real `RpcServer`, host tokens and
  admissions signed with a run key); `test/mock-relay.ts` fakes the relay. `test/relay-wrangler.test.ts` runs the
  real relay (`packages/code-relay` of the monorepo next to this repository) in local `wrangler dev`, and skips
  without it (CI) or with `IMPACTD_SKIP_WRANGLER=1`.
- `test/code-server.test.ts` drives `CodeRpcs` end to end over the real channel on an in-memory socket pair
  (`test/code-client.ts`): asks, breaks and `SessionEvents(after)`, the agent's limits, roots, and restarts (graceful,
  and a SIGKILLed `test/engine-host.ts`). With `IMPACTD_RECORD_FIXTURES=1` it rewrites
  `test/fixtures/envelopes-<version>.ndjson`, the envelopes the web's thread tests decode (copy it to the monorepo's
  `packages/public-schemas/test/fixtures/code/`; a recorded version is never deleted there).
- `bun run build:all` builds the five release targets (linux-x64, linux-arm64, darwin-x64, darwin-arm64, windows-x64;
  install with `bun install --os='*' --cpu='*'`) and `out/SHA256SUMS`. Asset names are what the CLI downloads
  (`impactd-<linux|darwin|windows>-<x64|arm64>[.exe]`, `daemonAsset` in impact-tools/cli): never rename one.
- Releases: `release.yml`, on the push of tag `v<package.json version>` (README, "Releases"). A published release is
  never changed (the CLI pins its hashes): a fix is a new version. Neither workflow ever runs on a pull request.

## Logs and keep-awake

- `impactd run` logs JSON lines to `~/.impactd/logs/impactd.log` only (`src/logs.ts`, rotated by size), never also
  to stderr: the CLI's launcher keeps stderr as `impactd.console.log` for what the daemon prints when it cannot
  start (`Console.error`, exit 78). The engine's own warnings go to the same file (`writeLog`). A log line names
  tags, ids and messages, never a key, a token or a file's contents.
- Keep-awake (`src/keepawake.ts`) holds the machine only while a turn runs, by default: `caffeinate -w <pid>` and
  `systemd-inhibit` around a shell watching the daemon's pid both end with the daemon, so a crash leaves no lock.
- Comments and docs are in English. Keep JSDoc on exported functions.
