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
- **Engine**: opencode embedded as a library (`@opencode/sdk`, MIT), behind our own protocol (the `CodeEvent` /
  `CodeRpcs` contract in `src/protocol/contract`), so it can be replaced.
- **Only outbound connections**: inference and (next) the relay. Nothing listens on a port.
- **The machine key** is fetched from Impact with the machine token at start, lives in memory only, and is added by
  the daemon's fetch to inference requests only. See `AGENTS.md`.

## Status

Skeleton (phase 1 start). What works and is tested:

- `impactd smoke`: the hardened engine boots (≈ 0.2–0.4 s) and runs a real agent turn (read + shell) against an
  Impact-shaped `/v1`, from source and from the compiled binary.
- The egress guard and key injection (`src/egress.ts`), with unit tests.
- The contract (`src/protocol/contract`) and the end-to-end channel (`src/channel`), copied from the impact-relay
  monorepo, and the opencode mapper (`src/protocol/fromOpencode.ts`), tested on the spike's recorded traces.
- Inference requests carry `user-agent: impactd/<version> opencode/<version> (<os>-<arch>)`; opencode's local model
  discovery (LM Studio, Ollama, vLLM) is off.

- Registration (`impactd login`: device flow as client `impact-daemon`, or a join token typed at a prompt) and the
  credentials file `~/.impactd/machine.json` (0600; a corrupted one stops the daemon with exit code 78).
- `impactd run`: the inference key fetched with the machine token into memory, the engine, and the relay connector
  (control socket with ping, jittered backoff, 4401/4409 handling; a data socket per browser connection with Noise
  NK and the admission check). `impactd status` / `stop` over a local control socket. Tested against a mock API, a
  mock relay and, when the monorepo is next to this repository, the real relay in `wrangler dev`.

Not yet: the `CodeRpcs` server (admitted connections are held open, nothing is served), the agent's permission
policies, terminals over the relay (in-process PTY attach), logs to a file, keep-awake, auto-update, signing and
notarization, macOS and Windows runs (built, not executed), a call against production.

## Use

```sh
bun install --os='*' --cpu='*'
bun run typecheck
bun test                  # unit tests + one agent turn against a local mock /v1
bun run build             # out/impactd-<os>-<arch> for this machine
bun run build:all         # linux-x64, darwin-arm64, windows-x64
bun run smoke:bin         # the agent turn from the compiled linux-x64 binary
bun run contract:sync     # copy the contract and the channel from ../impact-relay (or $IMPACT_RELAY_DIR)

# register, then run it (clean environment: every agent shell inherits it)
./out/impactd-linux-x64 login                 # or: login --token (a join token from Settings → Machines)
env -i HOME="$HOME" PATH=/usr/bin:/bin ./out/impactd-linux-x64 run
./out/impactd-linux-x64 status                # or: status --json; stop; logout
```

## Layout

| Path                           | What                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------- |
| `src/main.ts`                  | CLI (`info`, `login`, `logout`, `run`, `status`, `stop`, `smoke`)             |
| `src/run.ts`                   | `run`: credentials → key in memory → egress → engine → relay                  |
| `src/key.ts`                   | the key holder (renewed after a 401); refuses a key in the environment        |
| `src/machine/`                 | `machine.json`, the API client (`MachineHostRpcs`, device flow), `login`      |
| `src/relay/`                   | relay connector, data sockets per browser connection, admission check         |
| `src/control.ts`               | local control socket (`status`, `stop`) and the single-instance lock          |
| `src/egress.ts`                | the injected fetch (allowlist + tagged key) and the `globalThis.fetch` guard  |
| `src/engine.ts`                | the embedded opencode engine and its hardened config                          |
| `src/protocol/contract/`       | `CodeEvent`, `CodeRpcs`, …: byte copy of the monorepo's contract (never edit) |
| `src/protocol/fromOpencode.ts` | opencode events → `CodeEvent` envelopes (the daemon's own)                    |
| `src/channel/`                 | Noise NK channel + Effect RPC bridge: byte copy of `packages/code-channel`    |
| `scripts/sync-contract.ts`     | `bun run contract:sync`: refreshes both copies                                |
| `scripts/build.ts`             | single-file builds for three targets                                          |
| `patches/`                     | patches opencode needs on its dependencies (from opencode's own repo)         |
| `test/`                        | unit tests, the mock `/v1`, the end-to-end smoke test                         |

Proprietary. © Impact.
