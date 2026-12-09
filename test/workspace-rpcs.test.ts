/**
 * A smoke of each workspace RPC of 0.2.0 over the real channel (`code-client.ts`) against the booted engine
 * (`code-harness.ts`): projects and `impact.json`, worktrees (create, archive, unarchive), git with a local bare
 * remote (commit, push, pull, diff, discard, merges), files (write with a stale hash, watch), terminals (bytes and
 * exit), session history (fork, revert, delete; a deleted, archived or stopped session's asks closed, in `AsksPending`
 * and the replica's rows), commands, attachments and the machine's settings (the added instructions reaching a turn, a
 * merged worktree archived by itself).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Exit, Scope, Stream } from "effect"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { generateKeyPair } from "../src/channel/index.ts"
import type { SessionId } from "../src/protocol/contract/CodeEvent.ts"
import { capabilities } from "../src/server/CodeServer.ts"
import { openCodeState } from "../src/server/State.ts"
import { type CodeStore, openCodeStore } from "../src/storage/CodeStore.ts"
import { startZeroWriter, type ZeroWriter } from "../src/zero/ZeroWriter.ts"
import { type Connected, connect } from "./code-client.ts"
import { type Booted, boot, until } from "./code-harness.ts"
import { startMockV1 } from "./mock-v1.ts"

const KEY = `isk_ws_${crypto.randomUUID().replaceAll("-", "")}`
const root = mkdtempSync(path.join(tmpdir(), "impactd-ws-"))
const v1 = startMockV1({ key: KEY, file: "SMOKE.md" })
const home = path.join(root, "home")
const dataDir = path.join(home, ".impactd")
const project = path.join(home, "app")
const remote = path.join(root, "remote.git")

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const runExit = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromiseExit(effect)
const failure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? ((exit.cause.reasons[0] as { error?: { _tag?: string; reason?: string } } | undefined)?.error ?? {
        _tag: "defect",
      })
    : { _tag: "success" }
const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  })

describe("workspace RPCs", () => {
  let booted: Booted
  let ref: Connected
  // the Code replica's writer, as `impactd run` wires it (its store only: no zero-cache)
  const replicaScope = Effect.runSync(Scope.make())
  let store: CodeStore
  let writer: ZeroWriter | undefined

  beforeAll(async () => {
    mkdirSync(project, { recursive: true })
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote])
    git(project, "init", "-q", "-b", "main")
    git(project, "config", "user.name", "t")
    git(project, "config", "user.email", "t@t")
    writeFileSync(path.join(project, "README.md"), "# app\n")
    git(project, "add", "-A")
    git(project, "commit", "-q", "-m", "first")
    git(project, "remote", "add", "origin", remote)
    git(project, "push", "-q", "-u", "origin", "main")
    booted = await boot({
      dataDir,
      roots: [home],
      inferenceBaseUrl: v1.url,
      key: KEY,
      onAsksDropped: (sessionId) => writer?.dropAsks(sessionId) ?? Effect.void,
    })
    store = openCodeStore(path.join(root, "replica"))
    writer = await run(
      startZeroWriter({
        engine: booted.engine,
        hub: booted.server.hub,
        store,
        allows: booted.server.workspace.allows,
        state: booted.server.state,
      }).pipe(Scope.provide(replicaScope)),
    )
    ref = await connect(booted.server, generateKeyPair())
  }, 60_000)
  afterAll(async () => {
    await ref?.close()
    await run(Scope.close(replicaScope, Exit.void))
    store?.close()
    await booted?.close()
    v1.stop()
    rmSync(root, { recursive: true, force: true })
  })

  test("Info announces every capability of 0.2.0", async () => {
    const info = await run(ref.client.Info())
    expect(info.capabilities).toEqual(capabilities(true))
    for (const capability of [
      "projects.v1",
      "session.v2",
      "git.v1",
      "fs.v1",
      "fs.write.v1",
      "terminal.v1",
      "jobs.v1",
      "config.v1",
    ]) {
      expect(info.capabilities).toContain(capability)
    }
  })

  let projectId: string
  let worktreeId: string
  let worktree: string

  test("projects: add, rename, settings, impact.json", async () => {
    const added = await run(ref.client.ProjectAdd({ directory: project }))
    projectId = added.id
    expect(added).toMatchObject({ name: "app", added: true, vcs: "git" })
    expect((await run(ref.client.ProjectAdd({ directory: project }))).id).toBe(projectId)
    expect(failure(await runExit(ref.client.ProjectAdd({ directory: "/etc" })))._tag).toBe("PathRefused")
    expect((await run(ref.client.ProjectRename({ projectId, name: "My app" }))).name).toBe("My app")
    expect((await run(ref.client.ProjectRename({ projectId, name: null }))).name).toBe("app")
    const set = await run(ref.client.ProjectSettingsSet({ projectId, icon: "🚀", defaultBranch: "main" }))
    expect(set).toMatchObject({ icon: "🚀", defaultBranch: "main" })
    expect(
      failure(await runExit(ref.client.ProjectSettingsSet({ projectId, icon: "data:text/html;base64,AA" })))._tag,
    ).toBe("PathRefused")
    const empty = await run(ref.client.ProjectConfigRead({ projectId }))
    expect(empty.revision).toBeNull()
    writeFileSync(path.join(project, "impact.json"), `{"mine":1}\n`)
    const read = await run(ref.client.ProjectConfigRead({ projectId }))
    const written = await run(
      ref.client.ProjectConfigWrite({
        projectId,
        config: { worktree: { setup: ["echo setup-ran > setup.txt"], teardown: [] } },
        expectedRevision: read.revision,
      }),
    )
    expect(JSON.parse(readFileSync(path.join(project, "impact.json"), "utf8"))).toMatchObject({
      mine: 1,
      worktree: { setup: ["echo setup-ran > setup.txt"] },
    })
    expect(
      failure(await runExit(ref.client.ProjectConfigWrite({ projectId, config: {}, expectedRevision: "stale" })))._tag,
    ).toBe("FileChanged")
    expect(written.revision).not.toBe(read.revision)
    git(project, "add", "-A")
    git(project, "commit", "-q", "-m", "config")
    git(project, "push", "-q")
  })

  test("workspaces: the local checkout, a worktree (idempotent, with its setup), update", async () => {
    const local = await run(ref.client.WorkspaceCreate({ projectId, kind: "local" }))
    expect(local.workspace).toMatchObject({ kind: "local", directory: project, branch: "main" })
    const made = await run(
      ref.client.WorkspaceCreate({ projectId, kind: "worktree", branch: "feature-x", idempotencyKey: "k1" }),
    )
    worktreeId = made.workspace.id
    worktree = made.workspace.directory
    expect(made.workspace).toMatchObject({ kind: "worktree", branch: "feature-x" })
    expect(worktree.startsWith(path.join(home, ".impact", "worktrees", "app"))).toBe(true)
    expect(existsSync(path.join(worktree, "README.md"))).toBe(true)
    expect(made.setupTerminalId).toBeDefined()
    await until("setup ran", () => existsSync(path.join(worktree, "setup.txt")))
    const again = await run(
      ref.client.WorkspaceCreate({ projectId, kind: "worktree", branch: "feature-x", idempotencyKey: "k1" }),
    )
    expect(again.workspace.id).toBe(worktreeId)
    const generated = await run(ref.client.WorkspaceCreate({ projectId, kind: "worktree" }))
    expect(generated.workspace.branch).toMatch(/^[a-z]+-[a-z]+/)
    expect(
      failure(await runExit(ref.client.WorkspaceCreate({ projectId, kind: "worktree", branch: "feature-x" }))),
    ).toMatchObject({
      _tag: "GitFailed",
      reason: "branch-exists",
    })
    const updated = await run(ref.client.WorkspaceUpdate({ workspaceId: worktreeId, title: "Feature X", pinned: true }))
    expect(updated.title).toBe("Feature X")
    expect(updated.pinnedAt).not.toBeNull()
    expect(booted.server.state.workspaces().map((row) => row.id)).toContain(worktreeId)
  })

  test("files: write with a hash, a stale hash is refused, create/rename/delete, watch", async () => {
    const first = await run(
      ref.client.FsWrite({ directory: worktree, path: "src/a.ts", text: "one\n", expectedHash: null }),
    )
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/)
    const read = await run(ref.client.FsRead({ directory: worktree, path: "src/a.ts" }))
    expect(read.hash).toBe(first.hash!)
    await run(ref.client.FsWrite({ directory: worktree, path: "src/a.ts", text: "two\n", expectedHash: first.hash }))
    expect(
      failure(
        await runExit(
          ref.client.FsWrite({ directory: worktree, path: "src/a.ts", text: "x", expectedHash: first.hash }),
        ),
      )._tag,
    ).toBe("FileChanged")
    expect(
      failure(await runExit(ref.client.FsWrite({ directory: worktree, path: "../../../../.impactd/x", text: "x" })))
        ._tag,
    ).toBe("PathRefused")
    await run(ref.client.FsCreate({ directory: worktree, path: "tmp/new.txt", kind: "file" }))
    await run(ref.client.FsRename({ directory: worktree, path: "tmp/new.txt", to: "tmp/renamed.txt" }))
    expect(existsSync(path.join(worktree, "tmp/renamed.txt"))).toBe(true)
    await run(ref.client.FsDelete({ directory: worktree, path: "tmp" }))
    expect(existsSync(path.join(worktree, "tmp"))).toBe(false)
    const watched = await run(
      Stream.runCollect(ref.client.FsWatch({ directory: worktree, path: "src/a.ts" }).pipe(Stream.take(1))),
    )
    expect(watched[0]!.hash).toBe((await run(ref.client.FsRead({ directory: worktree, path: "src/a.ts" }))).hash!)
  })

  test("git: branches, diff, commit, commits, push to a bare remote, pull, discard, switch, merges, PRs", async () => {
    const branches = await run(ref.client.GitBranches({ directory: worktree }))
    expect(branches.current).toBe("feature-x")
    expect(branches.branches.map((branch) => branch.name)).toEqual(
      expect.arrayContaining(["main", "feature-x", "origin/main"]),
    )
    const diff = await run(ref.client.GitDiff({ directory: worktree, mode: "uncommitted" }))
    expect(diff.files.map((file) => [file.path, file.status])).toEqual(
      expect.arrayContaining([["src/a.ts", "untracked"]]),
    )
    expect(diff.patch).toContain("+two")
    expect(failure(await runExit(ref.client.GitCommit({ directory: worktree, message: "  " })))).toMatchObject({
      _tag: "GitFailed",
      reason: "no-message",
    })
    const committed = await run(ref.client.GitCommit({ directory: worktree, message: "add a", files: ["src/a.ts"] }))
    expect(committed.commit).toMatch(/^[0-9a-f]{40}$/)
    const commits = await run(ref.client.GitCommits({ directory: worktree, base: "main" }))
    expect(commits.map((commit) => commit.subject)).toEqual(["add a"])
    expect(commits[0]!.pushed).toBe(false)
    expect(await run(ref.client.GitCommitDiff({ directory: worktree, sha: committed.commit }))).toContain("+two")
    const base = await run(ref.client.GitDiff({ directory: worktree, mode: "base" }))
    expect(base.base).toBe("main")
    expect(base.files.map((file) => file.path)).toEqual(["src/a.ts"])
    await run(ref.client.GitPush({ directory: worktree }))
    expect(git(remote, "branch", "--list", "feature-x")).toContain("feature-x")
    expect((await run(ref.client.GitCommits({ directory: worktree, limit: 1 })))[0]!.pushed).toBe(true)
    await run(ref.client.GitPull({ directory: worktree }))
    writeFileSync(path.join(worktree, "README.md"), "changed\n")
    await run(ref.client.GitDiscard({ directory: worktree, paths: ["README.md", "setup.txt"] }))
    expect(readFileSync(path.join(worktree, "README.md"), "utf8")).toBe("# app\n")
    expect(existsSync(path.join(worktree, "setup.txt"))).toBe(false)
    await run(ref.client.GitMergeFromBase({ directory: worktree }))
    await run(ref.client.GitMerge({ directory: worktree }))
    expect(git(project, "log", "-1", "--format=%s").trim()).toBe("add a")
    await run(ref.client.GitSwitchBranch({ directory: worktree, branch: "feature-y", create: true }))
    expect((await run(ref.client.GitBranches({ directory: worktree, query: "feature-y" }))).current).toBe("feature-y")
    await run(ref.client.GitSwitchBranch({ directory: worktree, branch: "feature-x" }))
    // a local bare remote is no GitHub repository: a PR fails (gh missing, or gh refusing the remote), never hangs
    expect(failure(await runExit(ref.client.PrStatus({ directory: worktree })))._tag).toMatch(/GitFailed|success/)
  }, 60_000)

  test("terminals: a command's bytes and exit, an interactive shell, attach after a cursor", async () => {
    const opened = await run(
      ref.client.TerminalOpen({ directory: worktree, cols: 80, rows: 24, command: "echo hi-term" }),
    )
    const chunks = await run(Stream.runCollect(ref.client.TerminalAttach({ terminalId: opened.terminalId })))
    const text = chunks.map((chunk) => new TextDecoder().decode(chunk.data)).join("")
    expect(text).toContain("hi-term")
    expect(chunks.at(-1)!.exited).toEqual({ code: 0 })
    const shell = await run(ref.client.TerminalOpen({ directory: worktree, cols: 80, rows: 24, title: "Shell" }))
    await run(ref.client.TerminalRename({ terminalId: shell.terminalId, title: "Mine" }))
    await run(ref.client.TerminalResize({ terminalId: shell.terminalId, cols: 100, rows: 30 }))
    await run(
      ref.client.TerminalWrite({
        terminalId: shell.terminalId,
        data: new TextEncoder().encode("echo abc-$((40+2))\n"),
      }),
    )
    let seen = ""
    let cursor = 0
    await until("the shell answered", async () => {
      const got = await run(
        Stream.runCollect(
          ref.client.TerminalAttach({ terminalId: shell.terminalId, after: cursor }).pipe(Stream.take(1)),
        ),
      )
      seen += new TextDecoder().decode(got[0]!.data)
      cursor = got[0]!.cursor
      return seen.includes("abc-42")
    })
    expect(booted.server.state.terminals().find((row) => row.id === shell.terminalId)?.title).toBe("Mine")
    await run(ref.client.TerminalClose({ terminalId: shell.terminalId }))
    await run(ref.client.TerminalClose({ terminalId: shell.terminalId }))
    expect(
      failure(await runExit(ref.client.TerminalWrite({ terminalId: shell.terminalId, data: new Uint8Array([10]) })))
        ._tag,
    ).toBe("TerminalOff")
  }, 30_000)

  test("archive keeps the branch and removes the folder; unarchive brings it back", async () => {
    const risk = await run(ref.client.WorkspaceArchiveRisk({ workspaceId: worktreeId }))
    expect(risk).toMatchObject({ removesFolder: true, branch: "feature-x" })
    const archived = await run(ref.client.WorkspaceArchive({ workspaceId: worktreeId }))
    expect(archived.archivedAt).not.toBeNull()
    expect(existsSync(worktree)).toBe(false)
    expect(git(project, "branch", "--list", "feature-x")).toContain("feature-x")
    const back = await run(ref.client.WorkspaceUnarchive({ workspaceId: worktreeId }))
    expect(back.archivedAt).toBeNull()
    expect(existsSync(path.join(worktree, "src/a.ts"))).toBe(true)
    expect(failure(await runExit(ref.client.WorkspaceArchive({ workspaceId: "ws_nope" })))._tag).toBe(
      "WorkspaceNotFound",
    )
  })

  test("sessions: variant, fork, revert and unrevert, delete, the archived filter, commands, attachments, jobs", async () => {
    const session = await run(ref.client.SessionsCreate({ directory: worktree, title: "history" }))
    expect(session.workspaceId).toBe(worktreeId)
    expect(session.archived).toBe(false)
    const sent = await run(
      ref.client.SessionPrompt({ sessionId: session.id, clientMessageId: "h-1", text: "hello there" }),
    )
    await run(booted.engine.waitIdle(session.id))
    const forked = await run(ref.client.SessionFork({ sessionId: session.id }))
    expect(forked.id).not.toBe(session.id)
    expect(forked.directory).toBe(worktree)
    await run(ref.client.SessionRevert({ sessionId: session.id, messageId: sent.messageId }))
    await run(ref.client.SessionUnrevert({ sessionId: session.id }))
    await run(ref.client.SessionArchive({ sessionId: forked.id, archived: true }))
    const archived = await run(ref.client.SessionsList({ directory: worktree, archived: true }))
    expect(archived.items.map((item) => item.id)).toContain(forked.id)
    await run(ref.client.SessionDelete({ sessionId: forked.id }))
    expect(failure(await runExit(ref.client.SessionDelete({ sessionId: forked.id as SessionId })))._tag).toBe(
      "SessionNotFound",
    )
    // A session waiting for a permission, deleted, archived or stopped: its ask leaves AsksPending, the engine and the
    // replica (a stop's through the turn's end, so a moment later).
    for (const close of ["delete", "archive", "stop"] as const) {
      const asking = await run(ref.client.SessionsCreate({ directory: worktree, title: `asking, ${close}` }))
      await run(ref.client.SessionPrompt({ sessionId: asking.id, clientMessageId: close, text: "[S-shell] do it" }))
      await until("the ask's row", () => store.where("ask", "sessionId", asking.id).length === 1)
      const requestId = store.where("ask", "sessionId", asking.id)[0]!["id"] as string
      expect((await run(ref.client.AsksPending())).permissions.map((ask): string => ask.requestId)).toContain(requestId)
      if (close === "delete") await run(ref.client.SessionDelete({ sessionId: asking.id }))
      else if (close === "archive") await run(ref.client.SessionArchive({ sessionId: asking.id, archived: true }))
      else {
        expect((await run(ref.client.SessionStop({ sessionId: asking.id }))).stopped).toBe(true)
        await until("the stopped turn's ask row deleted", () => store.where("ask", "sessionId", asking.id).length === 0)
      }
      expect((await run(ref.client.AsksPending())).permissions.map((ask): string => ask.requestId)).not.toContain(
        requestId,
      )
      expect(store.where("ask", "sessionId", asking.id)).toEqual([])
      const engineAsks = await run(booted.engine.pendingPermissions(worktree))
      expect(engineAsks.map((open): string => open.ask.requestId)).not.toContain(requestId)
    }
    expect(Array.isArray(await run(ref.client.CommandsList({ directory: worktree })))).toBe(true)
    const put = await run(
      ref.client.AttachmentPut({ name: "../a b.txt", mime: "text/plain", bytes: new TextEncoder().encode("ab") }),
    )
    await run(
      ref.client.AttachmentPut({
        name: "a",
        mime: "text/plain",
        bytes: new TextEncoder().encode("cd"),
        path: put.path,
      }),
    )
    expect(readFileSync(put.path, "utf8")).toBe("abcd")
    expect(put.path.startsWith(path.join(home, ".impact", "attachments"))).toBe(true)
    expect(failure(await runExit(ref.client.JobCancel({ sessionId: session.id, jobId: "job_nope" })))._tag).toMatch(
      /EngineFailed|success/,
    )
  }, 60_000)

  test("machine settings: set, get, and the terminal switch", async () => {
    const set = await run(
      ref.client.MachineConfigSet({
        config: { defaultMode: "auto-edit", terminalProfiles: [{ name: "Claude", command: "claude" }] },
      }),
    )
    expect(set).toMatchObject({ defaultMode: "auto-edit" })
    expect(await run(ref.client.MachineConfigGet())).toEqual(set)
    expect((await run(ref.client.Info())).permissionMode).toBe("auto-edit")
    await run(ref.client.MachineConfigSet({ config: { terminalEnabled: false } }))
    expect((await run(ref.client.Info())).capabilities).not.toContain("terminal.v1")
    expect(failure(await runExit(ref.client.TerminalOpen({ directory: worktree, cols: 80, rows: 24 })))._tag).toBe(
      "TerminalOff",
    )
    await run(ref.client.MachineConfigSet({ config: { terminalEnabled: true, defaultMode: "ask" } }))
  })

  test("machine settings: appendSystemPrompt reaches the next turns, and leaves them once cleared", async () => {
    const marker = `APPENDED-${crypto.randomUUID().slice(0, 8)}`
    let turns = 0
    /** One turn in a new session: whether any of its model requests carried the marker. */
    const carries = async () => {
      const before = v1.requests.length
      const session = await run(ref.client.SessionsCreate({ directory: project, title: `instructions ${++turns}` }))
      await run(ref.client.SessionPrompt({ sessionId: session.id, clientMessageId: `i-${turns}`, text: "hello" }))
      await run(booted.engine.waitIdle(session.id))
      return v1.requests.slice(before).some((request) => request.context?.includes(marker) === true)
    }
    const set = await run(ref.client.MachineConfigSet({ config: { appendSystemPrompt: `Answer briefly. ${marker}` } }))
    expect(set.appendSystemPrompt).toBe(`Answer briefly. ${marker}`)
    await until("the instructions reached a turn", carries, 20_000)
    const cleared = await run(ref.client.MachineConfigSet({ config: { appendSystemPrompt: "" } }))
    expect(cleared.appendSystemPrompt).toBeUndefined()
    await until("the instructions left the turns", async () => !(await carries()), 20_000)
  }, 60_000)

  test("machine settings: autoArchiveMerged archives a clean worktree whose branch was merged, nothing else", async () => {
    const make = async (branch: string) => {
      const made = await run(ref.client.WorkspaceCreate({ projectId, kind: "worktree", branch }))
      await until("setup ran", () => existsSync(path.join(made.workspace.directory, "setup.txt")))
      return made.workspace
    }
    const merged = await make("feature-merged")
    const dirty = await make("feature-dirty")
    const fresh = await make("feature-fresh")
    for (const workspace of [merged, dirty]) {
      writeFileSync(path.join(workspace.directory, `${workspace.branch}.txt`), "done\n")
      git(workspace.directory, "add", "-A")
      git(workspace.directory, "commit", "-q", "-m", `work on ${workspace.branch}`)
      git(project, "merge", "-q", "--no-edit", workspace.branch!)
    }
    writeFileSync(path.join(dirty.directory, "notes.txt"), "not committed\n")
    rmSync(path.join(fresh.directory, "setup.txt"))
    const archivedAt = (id: string) => booted.server.state.workspace(id)?.archivedAt ?? null
    await run(booted.server.refresh)
    expect(archivedAt(merged.id)).toBeNull()
    await run(ref.client.MachineConfigSet({ config: { autoArchiveMerged: true } }))
    await run(booted.server.refresh)
    expect(archivedAt(merged.id)).not.toBeNull()
    expect(existsSync(merged.directory)).toBe(false)
    expect(git(project, "branch", "--list", "feature-merged")).toContain("feature-merged")
    // uncommitted work, and a branch never committed to (its tip is in the base), stay
    expect(archivedAt(dirty.id)).toBeNull()
    expect(archivedAt(fresh.id)).toBeNull()
    expect(existsSync(fresh.directory)).toBe(true)
    await run(ref.client.MachineConfigSet({ config: { autoArchiveMerged: false } }))
  }, 60_000)

  test("removing a project keeps its files and sessions, and hides it until its folder is added again", async () => {
    const inRemoved = (directory: unknown) =>
      [project, worktree].some((folder) => directory === folder || String(directory).startsWith(`${folder}/`))
    const removedRows = () => [...store.all("project")].filter((row) => inRemoved(row["directory"]))
    const sessions = store.where("session", "directory", project).length
    expect(sessions).toBeGreaterThan(0)
    await run(ref.client.ProjectRemove({ projectId }))
    expect(booted.server.state.projects()).toEqual([])
    expect(existsSync(project)).toBe(true)
    // its sessions (in its folder or a worktree's) bring back no project row, and stay readable in their workspace
    expect(removedRows()).toEqual([])
    expect(store.where("session", "directory", project).length).toBe(sessions)
    expect(store.get("workspace", projectId)).toBeDefined()
    expect((await run(ref.client.Info())).projects.filter((row) => inRemoved(row.directory))).toEqual([])
    // nor does an RPC naming it adopt it again, nor a restart forget it
    expect(failure(await runExit(ref.client.ProjectRemove({ projectId })))._tag).toBe("ProjectNotFound")
    expect(failure(await runExit(ref.client.ProjectRename({ projectId, name: "back" })))._tag).toBe("ProjectNotFound")
    expect(failure(await runExit(ref.client.WorkspaceUpdate({ workspaceId: projectId, pinned: true })))._tag).toBe(
      "WorkspaceNotFound",
    )
    expect(booted.server.state.projects()).toEqual([])
    expect(openCodeState(dataDir).removed()).toEqual(expect.arrayContaining([project, worktree]))
    // adding the folder again brings it back
    expect((await run(ref.client.ProjectAdd({ directory: project }))).id).toBe(projectId)
    expect(store.get("project", projectId)?.["added"]).toBe(true)
    expect(booted.server.state.removed()).not.toContain(project)
    expect(booted.server.state.removed()).toContain(worktree)
    await run(ref.client.ProjectRemove({ projectId }))
    expect(removedRows()).toEqual([])
    // a project known only from a session's folder is removed the same way, without being added first
    const scratch = path.join(home, "scratch")
    mkdirSync(scratch, { recursive: true })
    const made = await run(ref.client.SessionsCreate({ directory: scratch, title: "scratch" }))
    await run(writer!.touch(made.id))
    const derived = (await run(ref.client.Info())).projects.find((row) => row.directory === scratch)!
    expect(store.get("project", derived.id)?.["added"]).toBe(false)
    await run(ref.client.ProjectRemove({ projectId: derived.id }))
    expect(store.get("project", derived.id)).toBeUndefined()
    expect(booted.server.state.projects()).toEqual([])
    expect(failure(await runExit(ref.client.ProjectRemove({ projectId: derived.id })))._tag).toBe("ProjectNotFound")
  })
})
