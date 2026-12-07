# impactd

The daemon behind Impact's **Code** mode. A user runs it on their own machine (laptop, workstation, server). The
Impact web app (Chat | Code) and later the `impact code` TUI drive coding sessions on that machine: an agent reads and
edits the user's code, runs commands, asks for permission, and streams everything back. Impact builds no cloud
environments: the code and the tools stay on the user's machine.

```
browser (impact-relay.com/code) ──WSS──▶ relay (Cloudflare Worker + Durable Object per machine) ◀──WSS── impactd
                                                                                                    │
                                              Impact /v1 (inference, machine key) ◀── HTTPS ───────┤
                                                                                                    ▼
                                                                                  embedded engine (opencode 2.4.3)
```

- **One binary** (`bun build --compile`): Bun, Effect 4.1.7 and the engine. About 176 MiB on linux-x64, 155 MiB on
  darwin-arm64, 183 MiB on windows-x64 (≈ 47–60 MiB zstd).
- **Engine**: opencode embedded as a library (`@opencode/sdk`, MIT), behind our own protocol (`src/protocol`:
  `CodeEvent`, `CodeRpcs`), so it can be replaced.
- **Only outbound connections**: inference and (next) the relay. Nothing listens on a port.
- **The machine key** comes on stdin, lives in memory only, and is added by the daemon's fetch to inference requests
  only. See `AGENTS.md`.

## Status

Skeleton (phase 1 start). What works and is tested:

- `impactd smoke`: the hardened engine boots (≈ 0.2–0.4 s) and runs a real agent turn (read + shell) against an
  Impact-shaped `/v1`, from source and from the compiled binary.
- The egress guard and key injection (`src/egress.ts`), with unit tests.
- The protocol sketch (`src/protocol`) from the phase-0 spike: 44 event variants, the RPC group, the opencode mapper.

Not yet: the relay connector and pairing, the `CodeRpcs` server, terminals over the relay (in-process PTY attach),
auto-update, signing and notarization, macOS and Windows runs (built, not executed), a call against production.

## Use

```sh
bun install --os='*' --cpu='*'
bun run typecheck
bun test                  # unit tests + one agent turn against a local mock /v1
bun run build             # out/impactd-<os>-<arch> for this machine
bun run build:all         # linux-x64, darwin-arm64, windows-x64
bun run smoke:bin         # the agent turn from the compiled linux-x64 binary

# run it (clean environment; the key is the first line of stdin)
env -i HOME="$HOME" PATH=/usr/bin:/bin ./out/impactd-linux-x64 serve --model <model-id> < keyfile
```

## Layout

| Path                         | What                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------- |
| `src/main.ts`                | CLI (`info`, `serve`, `smoke`), wires key → egress → engine                   |
| `src/key.ts`                 | key from stdin; refuses a key in the environment                              |
| `src/egress.ts`              | the injected fetch (allowlist + tagged key) and the `globalThis.fetch` guard  |
| `src/engine.ts`              | the embedded opencode engine and its hardened config                          |
| `src/protocol/`              | `CodeEvent`, `CodeRpcs` (shared with the monorepo), `fromOpencode` mapper     |
| `scripts/build.ts`           | single-file builds for three targets                                          |
| `patches/`                   | patches opencode needs on its dependencies (from opencode's own repo)         |
| `test/`                      | unit tests, the mock `/v1`, the end-to-end smoke test                         |

Proprietary. © Impact.
