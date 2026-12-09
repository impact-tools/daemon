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

- **One binary** (`bun build --compile`): Bun, Effect 4.1.7, the engine and the Zero host, for linux-x64, linux-arm64,
  darwin-x64, darwin-arm64 and windows-x64 (155–185 MiB each before the Zero host, which adds about 60 MiB; Windows
  has no Zero host).
- **Engine**: opencode embedded as a library (`@opencode/sdk`, MIT), behind our own protocol (the `CodeEvent` /
  `CodeRpcs` contract in `src/protocol/contract`), so it can be replaced.
- **Only outbound connections**: inference (and the model list) and the relay. Nothing listens on a port: the
  embedded zero-cache and PGlite talk over Unix sockets in the state directory.
- **The Code replica**: sessions, transcripts, asks and git status are synced into the browser with Zero
  (rocicorp), over the same end-to-end channel, so the web app paints a machine's sessions at once from its own
  replica (`AGENTS.md`, "Zero"; `--zero off` turns it off).
- **The machine key** is fetched from Impact with the machine token at start, lives in memory only, and is added by
  the daemon's fetch to inference requests only. See `AGENTS.md`.

## Status

0.6.1. What works and is tested:

- `impactd login` (device flow as client `impact-daemon`, or a join token typed at a prompt) and the credentials file
  `~/.impactd/machine.json` (0600; a corrupted one stops the daemon with exit code 78).
- `impactd run`: the inference key fetched with the machine token into memory, the engine, and the relay connector
  (control socket with ping, jittered backoff, 4401/4409 handling; a data socket per browser connection with Noise NK
  and the admission check), serving `CodeRpcs` to admitted browsers: sessions, prompts, the event stream with replay,
  permission asks, files and diffs inside the machine's roots. `impactd status` / `stop` over a local control socket.
- The workspace RPCs of Impact Code (0.2.0): a project registry and `impact.json` settings; workspaces as git worktrees
  under `~/.impact/worktrees` (create from a base or an existing branch, archive with the branch kept, unarchive);
  session delete, fork, revert/unrevert, slash commands and attachments; git (branches, diffs, commits, push, pull,
  discard, merges) and PRs through the machine's `gh`; file create/rename/delete/write (with a version check) and
  watch; terminals (a PTY per terminal, output through `TerminalAttach`, off with `MachineConfig.terminalEnabled`);
  the agent's plan, background jobs and context window as events. State in `~/.impactd/code/state.json`.
- The machine's Code settings (0.4.0): `appendSystemPrompt` reaches every session's next turn as instructions (the
  engine's global `AGENTS.md` in `~/.impactd/config`), and `autoArchiveMerged` archives a clean worktree once its branch
  is merged into the project's base (found in the 15 s re-read of the workspaces' branches).
- Clone and commit messages (0.5.0): `ProjectClone` (`projects.clone.v1`) clones a repository with the machine's own
  git and credentials (network transports only, prompts off, 30 minutes at most) into a new or empty folder and adds
  it as a project; `GitCommitMessage` (`git.message.v1`) writes a commit message from the working tree's diff with a
  cheap model of the machine's catalogue, through the same keyed `/v1` as inference (the diff and the message are
  never logged).
- Auto and Bypass (0.6.0, `session.modes.v2`): `auto`, the default mode of a new session unless the machine names
  another, edits by itself and has a cheap model of the catalogue review each other permission ask (through the same
  keyed `/v1`, 15 s at most; never logged): `allow` answers it once, anything else leaves it to the person, and a
  hard-coded list (anything outside the session's folder but reading, recursive deletes, force pushes, network scripts
  piped into an interpreter, credentials, `sudo`) never reaches the model. `bypass` asks nothing. A project the web
  knows only from a session's folder is added to the registry by the first project or workspace RPC that names it.
- A removed project stays removed (0.6.1): `ProjectRemove` marks its folder and its workspaces' in `state.json`, so
  their sessions (still listed, and in the replica) no longer bring it back as a project, nor does an RPC naming it;
  `ProjectAdd` of the folder brings it back. A project known only from a session's folder is removed the same way.
- Every model of Impact's catalogue with tools (`GET /v1/models` with the machine key, read at start, every 6 h and
  when a client names a model the list lacks): the web's model picker works for all of them.
- Keep-awake (`--keep-awake busy|always|off`, default `busy`: only while a turn runs) and the log file
  `~/.impactd/logs/impactd.log` (rotated at 10 MiB, three old files kept; `--log stderr` for development).
- `impactd smoke`: one real agent turn (read + shell) against an Impact-shaped `/v1`, from source and from the compiled
  binary. The egress guard and key injection (`src/egress.ts`).
- The deny-all check (`bun run egress`, CI job `egress`): the compiled binary logs in, starts, serves a session whose
  agent runs a shell command with a PTY, opens a terminal and reads its output, idles 5.5 minutes and stops, in a network namespace that
  records every connection attempt (DNS, TCP, UDP, ICMP, listening sockets). It passes only with none besides the mocked
  `/v1`, API and relay, and only when its self-test shows the observer sees each kind of attempt.
- The Code replica (`--zero on|off`, on by default): zero-cache with PGlite inside the daemon, fed by the session
  events and the project registry, read by the browser's Zero client through the relay (`test/zero-smoke.test.ts`,
  and the deny-all check's `replica` phase). It costs about 160–180 MiB of RSS and is ready 1.3 s (2.1 s on the first
  start) after launch.

Not yet: auto-update (a new version comes with a new CLI), signing and notarization, macOS
and Windows runs (built, not executed in CI), a keychain for the machine token.

## Releases

Binaries are GitHub Release assets of this repository: `impactd-<linux|darwin|windows>-<x64|arm64>[.exe]` and
`SHA256SUMS`, under tag `v<version>`. The Impact CLI (`impact daemon install`) downloads the version it pins and refuses
a file whose SHA-256 differs from the one in its source.

1. Bump `version` in `package.json`, commit, push to main and wait for `ci` to pass.
2. Push the tag `v<version>`: `release.yml` (on impact-runners-daemon) tests, builds the five targets, writes
   `SHA256SUMS` and publishes the release. A tag that already has a release is refused; a fix is a new version.
3. Pin it in the CLI: `bun run daemon:pin <version>` in impact-tools/cli, review the diff, test, commit.

## Use

```sh
bun install --os='*' --cpu='*'
bun run typecheck
bun test                  # unit tests + one agent turn against a local mock /v1
bun run build             # out/impactd-<os>-<arch> for this machine
bun run build:all         # the five release targets and out/SHA256SUMS
bun run smoke:bin         # the agent turn from the compiled linux-x64 binary
bun run egress            # the deny-all check (Linux, unprivileged user namespaces, python3; IMPACTD_BIN=out/… for
                          # the binary, EGRESS_IDLE_SECONDS for a shorter idle phase while working on it)
bun run contract:sync     # copy the contract and the channel from ../impact-relay (or $IMPACT_RELAY_DIR)

# register, then run it (clean environment: every agent shell inherits it)
./out/impactd-linux-x64 login                 # or: login --token (a join token from Settings → Machines)
env -i HOME="$HOME" PATH=/usr/bin:/bin ./out/impactd-linux-x64 run   # logs to ~/.impactd/logs/impactd.log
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
| `src/models.ts`                | Impact's models with tools (`/v1/models`), offered by the engine              |
| `src/keepawake.ts`             | keep-awake: caffeinate / systemd-inhibit / SetThreadExecutionState            |
| `src/logs.ts`                  | `~/.impactd/logs/impactd.log`, rotated by size                                |
| `src/zero/`, `src/storage/`    | the Code replica: store, projection, zero-cache, the channel's Zero bridge    |
| `vendor/zero-sqlite3-ffi/`     | zero-cache's SQLite (bedrock) over bun:ffi; `bun run build:zero-native`       |
| `src/protocol/contract/`       | `CodeEvent`, `CodeRpcs`, …: byte copy of the monorepo's contract (never edit) |
| `src/protocol/fromOpencode.ts` | opencode events → `CodeEvent` envelopes (the daemon's own)                    |
| `src/channel/`                 | Noise NK channel + Effect RPC bridge: byte copy of `packages/code-channel`    |
| `scripts/sync-contract.ts`     | `bun run contract:sync`: refreshes both copies                                |
| `scripts/build.ts`             | single-file builds for the five targets, `SHA256SUMS`                         |
| `.github/workflows/`           | `ci.yml` (push to main), `release.yml` (tag `v*`)                             |
| `patches/`                     | patches opencode needs on its dependencies (from opencode's own repo)         |
| `test/`                        | unit tests, the mock `/v1`, the end-to-end smoke test                         |
| `test/egress-harness/`         | the deny-all check (`bun run egress`): `observe.py`, `scenario.ts`            |

Proprietary. © Impact.
