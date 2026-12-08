/**
 * Git and `gh` for the workspace RPCs (`git.v1`, worktrees of `projects.v1`): the daemon runs the user's own `git` and
 * `gh` as child processes in a folder the client may reach (`Workspace.resolve`), never through a shell, with prompts
 * off (`GIT_TERMINAL_PROMPT=0`, `GH_PROMPT_DISABLED=1`) and a time limit, so a remote asking for a password fails
 * instead of hanging. Network commands (push, pull, `gh`) are what the person asked for from the web; they use the
 * machine's own credentials, as the agent's shell would. Errors are `GitFailed` with the command's error output and a
 * `reason` the web can act on.
 */
import { createHash } from "node:crypto"
import { existsSync, unlinkSync, rmSync, statSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import {
  type GitBranch,
  type GitCommitInfo,
  GitFailed,
  type PullRequest,
  type VcsFile,
} from "../protocol/contract/CodeRpcs.ts"

/** What a command printed and how it ended. */
export interface Ran {
  readonly stdout: string
  readonly stderr: string
  readonly code: number
}

/** Local commands; network ones (push, pull, fetch, `gh`) get {@link NETWORK_TIMEOUT}. */
export const LOCAL_TIMEOUT = 30_000
export const NETWORK_TIMEOUT = 120_000
/** A diff the daemon sends at most; a longer one ends with a note. */
export const MAX_PATCH_BYTES = 4 * 1024 * 1024

const childEnv = () => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GH_PROMPT_DISABLED: "1",
  GIT_PAGER: "cat",
  PAGER: "cat",
  LC_ALL: "C",
})

/**
 * Runs `argv` in `cwd`; never fails on a non-zero exit (the caller decides), only when it cannot start or times out.
 * `env` adds variables to the child's environment.
 */
export const exec = (
  argv: ReadonlyArray<string>,
  cwd: string,
  timeout = LOCAL_TIMEOUT,
  stdin?: string,
  env?: Readonly<Record<string, string>>,
) =>
  Effect.tryPromise({
    try: async (signal) => {
      const proc = Bun.spawn([...argv], {
        cwd,
        env: { ...childEnv(), ...env },
        stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
        stdout: "pipe",
        stderr: "pipe",
        timeout,
        killSignal: "SIGKILL",
        signal,
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      if (proc.signalCode !== null && proc.signalCode !== undefined) {
        throw new GitFailed({ message: `${argv[0]} ${argv[1] ?? ""} took too long`, reason: "timeout" })
      }
      return { stdout, stderr, code } satisfies Ran
    },
    catch: (cause) =>
      cause instanceof GitFailed
        ? cause
        : new GitFailed({
            message: `could not run ${argv[0]}: ${cause instanceof Error ? cause.message : String(cause)}`,
            ...(argv[0] === "gh" ? { reason: "gh-missing" } : {}),
          }),
  })

/** The `reason` a failed command's output points at, if any. */
export const reasonOf = (output: string): string | undefined => {
  const text = output.toLowerCase()
  if (text.includes("not a git repository")) return "not-a-repository"
  if (text.includes("already exists")) return "branch-exists"
  if (text.includes("nothing to commit") || text.includes("nothing added to commit")) return "nothing-to-commit"
  if (text.includes("conflict")) return "conflict"
  if (text.includes("[rejected]") || text.includes("non-fast-forward") || text.includes("failed to push")) {
    return "rejected"
  }
  if (text.includes("would be overwritten") || text.includes("please commit your changes or stash them")) return "dirty"
  if (text.includes("gh auth login") || text.includes("not logged into")) return "gh-unauthenticated"
  if (text.includes("no pull requests found")) return "no-pull-request"
  return undefined
}

const failed = (argv: ReadonlyArray<string>, ran: Ran) => {
  const output = (ran.stderr.trim() || ran.stdout.trim() || `${argv.slice(0, 2).join(" ")} failed (${ran.code})`).slice(
    0,
    2000,
  )
  const reason = reasonOf(`${ran.stderr}\n${ran.stdout}`)
  return new GitFailed({ message: output, ...(reason === undefined ? {} : { reason }) })
}

/** `git <args>` in `cwd`, its standard output, or `GitFailed`. */
export const git = (cwd: string, args: ReadonlyArray<string>, timeout = LOCAL_TIMEOUT) =>
  exec(["git", ...args], cwd, timeout).pipe(
    Effect.flatMap((ran) => (ran.code === 0 ? Effect.succeed(ran.stdout) : Effect.fail(failed(["git", ...args], ran)))),
  )

/** `git <args>` that may exit 1 without failing (`diff --no-index`). */
const gitLoose = (cwd: string, args: ReadonlyArray<string>) =>
  exec(["git", ...args], cwd).pipe(
    Effect.flatMap((ran) => (ran.code <= 1 ? Effect.succeed(ran.stdout) : Effect.fail(failed(["git", ...args], ran)))),
  )

/** Whether `gh` is on the machine's PATH. */
export const hasGh = () => Bun.which("gh") !== null

const gh = (cwd: string, args: ReadonlyArray<string>) =>
  hasGh()
    ? exec(["gh", ...args], cwd, NETWORK_TIMEOUT).pipe(
        Effect.flatMap((ran) =>
          ran.code === 0 ? Effect.succeed(ran.stdout) : Effect.fail(failed(["gh", ...args], ran)),
        ),
      )
    : Effect.fail(new GitFailed({ message: "GitHub's gh is not installed on this computer", reason: "gh-missing" }))

/** A ref name a client sent, refused when git would read it as an option. */
export const refArg = (name: string): Effect.Effect<string, GitFailed> =>
  name.trim() === "" || name.startsWith("-")
    ? Effect.fail(new GitFailed({ message: `not a branch name: ${JSON.stringify(name)}` }))
    : Effect.succeed(name.trim())

/** The checked-out branch, or null when detached or not a repository. */
export const currentBranch = (cwd: string) =>
  git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).pipe(
    Effect.map((out) => out.trim() || null),
    Effect.orElseSucceed(() => null),
  )

/** The repository's top folder, or `GitFailed` (`not-a-repository`). */
export const topLevel = (cwd: string) =>
  git(cwd, ["rev-parse", "--show-toplevel"]).pipe(Effect.map((out) => out.trim()))

export const branchExists = (cwd: string, branch: string) =>
  exec(["git", "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], cwd).pipe(
    Effect.map((ran) => ran.code === 0),
    Effect.orElseSucceed(() => false),
  )

export const branches = Effect.fnUntraced(function* (
  cwd: string,
  options: {
    readonly query?: string | undefined
    readonly remote?: boolean | undefined
    readonly limit?: number | undefined
  },
) {
  const refs = options.remote === false ? ["refs/heads"] : ["refs/heads", "refs/remotes"]
  const format = [
    "%(refname)",
    "%(refname:short)",
    "%(upstream:short)",
    "%(committerdate:unix)",
    "%(HEAD)",
    "%(worktreepath)",
  ]
  const out = yield* git(cwd, ["for-each-ref", "--sort=-committerdate", `--format=${format.join("%00")}`, ...refs])
  const needle = options.query?.trim().toLowerCase() ?? ""
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1000))
  const list: Array<GitBranch> = []
  for (const line of out.split("\n")) {
    if (line === "") continue
    const [full = "", name = "", upstream = "", date = "", head = "", worktree = ""] = line.split("\0")
    if (full.endsWith("/HEAD")) continue
    if (needle !== "" && !name.toLowerCase().includes(needle)) continue
    list.push({
      name,
      remote: full.startsWith("refs/remotes/"),
      current: head === "*",
      ...(worktree === "" ? {} : { worktree }),
      ...(upstream === "" ? {} : { upstream }),
      ...(date === "" ? {} : { committedAt: Number(date) * 1000 }),
    })
    if (list.length >= limit) break
  }
  return { current: yield* currentBranch(cwd), branches: list }
})

/** Paths with uncommitted changes (tracked and untracked), relative to the repository's top. */
export const dirtyFiles = (cwd: string) =>
  git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).pipe(
    Effect.map((out) => {
      const files: Array<string> = []
      const entries = out.split("\0")
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!
        if (entry.length < 4) continue
        files.push(entry.slice(3))
        // a rename's source follows it
        if (entry[0] === "R" || entry[0] === "C") i++
      }
      return files
    }),
  )

/** The changed files as `VcsStatus` lists them, renamed and untracked included (porcelain v2). */
export const statusFiles = Effect.fnUntraced(function* (cwd: string) {
  const out = yield* git(cwd, ["status", "--porcelain=v2", "-z", "--untracked-files=all"])
  const numstat = yield* git(cwd, ["diff", "HEAD", "--numstat", "-z"]).pipe(Effect.orElseSucceed(() => ""))
  const counts = parseNumstat(numstat)
  const files: Array<VcsFile> = []
  const entries = out.split("\0")
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.startsWith("? ")) {
      files.push({ path: entry.slice(2), status: "untracked" })
    } else if (entry.startsWith("1 ")) {
      const xy = entry.slice(2, 4)
      const file = entry.split(" ").slice(8).join(" ")
      const status = xy.includes("A") ? "added" : xy.includes("D") ? "deleted" : "modified"
      files.push({ path: file, status, ...counts.get(file) })
    } else if (entry.startsWith("2 ")) {
      const file = entry.split(" ").slice(9).join(" ")
      i++ // the original path follows
      files.push({ path: file, status: "renamed", ...counts.get(file) })
    } else if (entry.startsWith("u ")) {
      files.push({ path: entry.split(" ").slice(10).join(" "), status: "modified" })
    }
  }
  return files
})

const parseNumstat = (out: string) => {
  const counts = new Map<string, { additions: number; deletions: number }>()
  const parts = out.split("\0")
  for (let i = 0; i < parts.length; i++) {
    const head = parts[i]!
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(head)
    if (match === null) continue
    let file = match[3]!
    // a rename: "a\tb\t" then the old and the new path as their own entries
    if (file === "") {
      i += 2
      file = parts[i] ?? ""
    }
    counts.set(file, {
      additions: match[1] === "-" ? 0 : Number(match[1]),
      deletions: match[2] === "-" ? 0 : Number(match[2]),
    })
  }
  return counts
}

const cap = (patch: string) =>
  Buffer.byteLength(patch) <= MAX_PATCH_BYTES
    ? patch
    : `${Buffer.from(patch).subarray(0, MAX_PATCH_BYTES).toString("utf8")}\n… (diff cut at ${MAX_PATCH_BYTES} bytes)\n`

/** The diffs of untracked files, as additions. */
const untrackedPatch = Effect.fnUntraced(function* (cwd: string, files: ReadonlyArray<string>) {
  const patches: Array<string> = []
  let size = 0
  for (const file of files) {
    if (size > MAX_PATCH_BYTES) break
    const patch = yield* gitLoose(cwd, ["diff", "--no-color", "--no-index", "--", "/dev/null", file]).pipe(
      Effect.orElseSucceed(() => ""),
    )
    size += patch.length
    patches.push(patch)
  }
  return patches.join("")
})

/** The base a branch is compared with: `base`, else `fallback`; its merge base with HEAD, when there is one. */
export const mergeBase = (cwd: string, base: string) =>
  git(cwd, ["merge-base", base, "HEAD"]).pipe(
    Effect.map((out) => out.trim()),
    Effect.orElseSucceed(() => null),
  )

export const diff = Effect.fnUntraced(function* (
  cwd: string,
  mode: "uncommitted" | "base" | "all",
  base: string | null,
  file: string | undefined,
) {
  const only = file === undefined ? [] : ["--", file]
  const status = yield* statusFiles(cwd)
  const untracked = status.filter((entry) => entry.status === "untracked").map((entry) => entry.path)
  const wanted = file === undefined ? untracked : untracked.filter((entry) => entry === file)
  if (mode === "uncommitted" || base === null) {
    const tracked = yield* git(cwd, ["diff", "--no-color", "HEAD", ...only]).pipe(
      Effect.catch(() => git(cwd, ["diff", "--no-color", "--cached", ...only])),
    )
    const patch = tracked + (yield* untrackedPatch(cwd, wanted))
    return {
      patch: cap(patch),
      files: file === undefined ? status : status.filter((entry) => entry.path === file),
      base: mode === "uncommitted" ? null : base,
    }
  }
  const from = (yield* mergeBase(cwd, base)) ?? base
  const range = mode === "base" ? [`${from}..HEAD`] : [from]
  const patch =
    (yield* git(cwd, ["diff", "--no-color", ...range, ...only])) +
    (mode === "all" ? yield* untrackedPatch(cwd, wanted) : "")
  const names = yield* git(cwd, ["diff", "--name-status", "-z", ...range, ...only])
  const counts = parseNumstat(yield* git(cwd, ["diff", "--numstat", "-z", ...range, ...only]))
  const files: Array<VcsFile> = []
  const parts = names.split("\0")
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i]!
    if (code === "") continue
    if (code.startsWith("R") || code.startsWith("C")) {
      const to = parts[i + 2] ?? ""
      files.push({ path: to, status: "renamed", ...counts.get(to) })
      i += 2
    } else {
      const name = parts[i + 1] ?? ""
      files.push({
        path: name,
        status: code === "A" ? "added" : code === "D" ? "deleted" : "modified",
        ...counts.get(name),
      })
      i += 1
    }
  }
  if (mode === "all") {
    for (const entry of status)
      if (entry.status === "untracked" && (file === undefined || entry.path === file)) files.push(entry)
  }
  return { patch: cap(patch), files, base }
})

export const commits = Effect.fnUntraced(function* (cwd: string, base: string | undefined, limit: number | undefined) {
  const max = Math.max(1, Math.min(limit ?? 50, 500))
  const range = base === undefined ? ["HEAD"] : [`${(yield* mergeBase(cwd, base)) ?? base}..HEAD`]
  const out = yield* git(cwd, ["log", `--max-count=${max}`, "--format=%H%x00%s%x00%an%x00%ct", ...range]).pipe(
    // an empty repository has no HEAD
    Effect.catchIf(
      (error) => error.message.includes("does not have any commits"),
      () => Effect.succeed(""),
    ),
  )
  const pushed = yield* git(cwd, ["rev-list", "--max-count=2000", "@{upstream}"]).pipe(
    Effect.map((list) => new Set(list.split("\n").filter((line) => line !== ""))),
    Effect.orElseSucceed(() => new Set<string>()),
  )
  return out
    .split("\n")
    .filter((line) => line !== "")
    .map((line): GitCommitInfo => {
      const [sha = "", subject = "", author = "", time = "0"] = line.split("\0")
      return { sha, subject, author, committedAt: Number(time) * 1000, pushed: pushed.has(sha) }
    })
})

export const commitDiff = (cwd: string, sha: string, file: string | undefined) =>
  refArg(sha).pipe(
    Effect.flatMap((ref) =>
      git(cwd, ["show", "--no-color", "--format=", ref, ...(file === undefined ? [] : ["--", file])]),
    ),
    Effect.map(cap),
  )

/** Throws away the uncommitted changes of `files` (relative to `cwd`, already checked to be inside it). */
export const discard = Effect.fnUntraced(function* (cwd: string, files: ReadonlyArray<string>) {
  if (files.length === 0) return
  const status = yield* statusFiles(cwd)
  const top = yield* topLevel(cwd)
  const relative = files.map((file) => path.relative(top, path.resolve(cwd, file)))
  const untracked = new Set(status.filter((entry) => entry.status === "untracked").map((entry) => entry.path))
  const tracked = relative.filter((file) => !untracked.has(file))
  if (tracked.length > 0) {
    // back to HEAD in both the index and the working tree; a file new in the index goes away
    yield* git(top, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked]).pipe(
      Effect.catch(() => git(top, ["checkout", "HEAD", "--", ...tracked])),
    )
  }
  for (const file of relative.filter((entry) => untracked.has(entry))) {
    const full = path.join(top, file)
    try {
      if (statSync(full).isDirectory()) rmSync(full, { recursive: true, force: true })
      else unlinkSync(full)
    } catch {
      // already gone
    }
  }
})

export const commit = Effect.fnUntraced(function* (
  cwd: string,
  message: string,
  files: ReadonlyArray<string> | undefined,
) {
  if (message.trim() === "") return yield* new GitFailed({ message: "a commit needs a message", reason: "no-message" })
  if (files !== undefined && files.length === 0) {
    return yield* new GitFailed({ message: "no files to commit", reason: "nothing-to-commit" })
  }
  yield* git(cwd, ["add", "-A", ...(files === undefined ? [] : ["--", ...files])])
  const args = ["commit", "-q", "-F", "-", ...(files === undefined ? [] : ["--", ...files])]
  const ran = yield* exec(["git", ...args], cwd, LOCAL_TIMEOUT, message)
  if (ran.code !== 0) return yield* failed(["git", ...args], ran)
  return { commit: (yield* git(cwd, ["rev-parse", "HEAD"])).trim() }
})

/** How long a clone may take: a large repository over a slow line takes minutes, not seconds. */
export const CLONE_TIMEOUT = 30 * 60_000
/**
 * The transports a clone may use (`GIT_ALLOW_PROTOCOL`): the network ones, never `ext::` (runs a command), `fd::` or
 * a local path.
 */
const CLONE_PROTOCOLS = "https:http:ssh:git"
/** A remote as git takes it: `https://…`, `http://…`, `ssh://…`, `git://…` or scp's `user@host:path`. */
const REMOTE = /^(?:https?:\/\/|ssh:\/\/|git:\/\/)\S+$|^[\w.-]+@[\w.-]+:[^\s:]\S*$/

/** The remote a client asked to clone, refused unless it is a network remote git would not read as an option. */
export const cloneUrl = (url: string): Effect.Effect<string, GitFailed> => {
  const trimmed = url.trim()
  return REMOTE.test(trimmed) && !trimmed.startsWith("-")
    ? Effect.succeed(trimmed)
    : Effect.fail(new GitFailed({ message: `not a repository address git can clone: ${JSON.stringify(trimmed)}` }))
}

/**
 * `git clone` of `url` into `directory` (absent or empty), with the machine's own credentials (its credential helper,
 * its ssh keys) and prompts off: a remote that needs a password nobody stored fails instead of waiting.
 */
export const clone = (url: string, directory: string) =>
  exec(["git", "clone", "--quiet", "--", url, directory], path.dirname(directory), CLONE_TIMEOUT, undefined, {
    GIT_ALLOW_PROTOCOL: CLONE_PROTOCOLS,
  }).pipe(
    Effect.flatMap((ran) =>
      ran.code === 0 ? Effect.void : Effect.fail(failed(["git", "clone"], { ...ran, stderr: cloneError(ran.stderr) })),
    ),
  )

/** git's error output of a failed clone without its `Cloning into …` line. */
const cloneError = (stderr: string) =>
  stderr
    .split("\n")
    .filter((line) => !line.startsWith("Cloning into"))
    .join("\n")

export const push = Effect.fnUntraced(function* (cwd: string, force: boolean) {
  const branch = yield* currentBranch(cwd)
  if (branch === null) return yield* new GitFailed({ message: "not on a branch (detached HEAD)" })
  const upstream = yield* git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).pipe(
    Effect.map((out) => out.trim()),
    Effect.orElseSucceed(() => null),
  )
  const args =
    upstream === null
      ? ["push", "--porcelain", ...(force ? ["--force-with-lease"] : []), "--set-upstream", "origin", branch]
      : ["push", "--porcelain", ...(force ? ["--force-with-lease"] : [])]
  const ran = yield* exec(["git", ...args], cwd, NETWORK_TIMEOUT)
  if (ran.code !== 0) return yield* failed(["git", ...args], ran)
  return { output: `${ran.stdout}${ran.stderr}`.trim() }
})

export const pull = Effect.fnUntraced(function* (cwd: string, rebase: boolean) {
  const args = ["pull", "--no-edit", rebase ? "--rebase" : "--no-rebase"]
  const ran = yield* exec(["git", ...args], cwd, NETWORK_TIMEOUT)
  if (ran.code !== 0) return yield* failed(["git", ...args], ran)
  return { output: `${ran.stdout}${ran.stderr}`.trim() }
})

/** `git merge --no-edit <ref>` in `cwd`; a conflict is aborted again, so the folder is left as it was. */
export const merge = Effect.fnUntraced(function* (cwd: string, ref: string) {
  const args = ["merge", "--no-edit", ref]
  const ran = yield* exec(["git", ...args], cwd)
  if (ran.code !== 0) {
    yield* exec(["git", "merge", "--abort"], cwd).pipe(Effect.ignore)
    return yield* failed(["git", ...args], ran)
  }
  return { output: `${ran.stdout}${ran.stderr}`.trim() }
})

export const switchBranch = Effect.fnUntraced(function* (
  cwd: string,
  branch: string,
  create: boolean,
  from: string | undefined,
) {
  const name = yield* refArg(branch)
  if (create) {
    const start = from === undefined ? [] : [yield* refArg(from)]
    yield* git(cwd, ["switch", "-c", name, ...start])
  } else {
    yield* git(cwd, ["switch", name])
  }
})

// --- worktrees

/** `git worktree add`: a new branch from `base`, or the existing `branch` when `base` is null. */
export const addWorktree = (repo: string, directory: string, branch: string, base: string | null) =>
  base === null
    ? git(repo, ["worktree", "add", directory, branch])
    : git(repo, ["worktree", "add", "--no-track", "-b", branch, directory, base])

export const removeWorktree = (repo: string, directory: string) =>
  git(repo, ["worktree", "remove", "--force", directory]).pipe(
    Effect.catchTag("GitFailed", (error) =>
      existsSync(directory)
        ? Effect.fail(error)
        : // already gone from disk: only the bookkeeping is left
          Effect.void,
    ),
    Effect.andThen(git(repo, ["worktree", "prune"]).pipe(Effect.ignore)),
  )

export const deleteBranch = (repo: string, branch: string) => git(repo, ["branch", "-D", branch]).pipe(Effect.asVoid)

/** Commits on HEAD that its upstream (or `base` without one) lacks. */
export const unpushed = (cwd: string, base: string | null) =>
  git(cwd, ["rev-list", "--count", "@{upstream}..HEAD"]).pipe(
    Effect.catch(() => (base === null ? Effect.succeed("0") : git(cwd, ["rev-list", "--count", `${base}..HEAD`]))),
    Effect.map((out) => Number(out.trim()) || 0),
    Effect.orElseSucceed(() => 0),
  )

/** Whether `ref` is reachable from `target` (`git merge-base --is-ancestor`). */
const isAncestor = (repo: string, ref: string, target: string) =>
  exec(["git", "merge-base", "--is-ancestor", ref, target], repo).pipe(
    Effect.map((ran) => ran.code === 0),
    Effect.orElseSucceed(() => false),
  )

/**
 * Whether the local branch `branch` was merged into `base` (as it is here, or its upstream as last fetched): the branch
 * had commits of its own (a commit in its reflog, so one made from the base and never committed to is not "merged")
 * and every one of them is in the base, by history (a merge or a fast-forward) or by patch (a rebase, or the squash of
 * a single commit). Never fetches.
 */
export const mergedInto = Effect.fnUntraced(function* (repo: string, branch: string, base: string) {
  if (branch === base) return false
  const ref = `refs/heads/${branch}`
  const reflog = yield* git(repo, ["reflog", "show", "--format=%gs", ref]).pipe(Effect.orElseSucceed(() => ""))
  if (!reflog.split("\n").some((line) => /^(commit|cherry-pick|revert)\b/.test(line))) return false
  const upstream = yield* git(repo, ["rev-parse", "--abbrev-ref", `refs/heads/${base}@{upstream}`]).pipe(
    Effect.map((out) => out.trim() || null),
    Effect.orElseSucceed(() => null),
  )
  for (const target of upstream === null ? [base] : [base, upstream]) {
    if (yield* isAncestor(repo, ref, target)) return true
    const cherry = yield* git(repo, ["cherry", target, ref]).pipe(Effect.orElseSucceed(() => ""))
    const lines = cherry.split("\n").filter((line) => line.trim() !== "")
    if (lines.length > 0 && lines.every((line) => line.startsWith("-"))) return true
  }
  return false
})

// --- pull requests (gh)

const PR_FIELDS = "number,url,title,state,isDraft,baseRefName,headRefName,mergeable,statusCheckRollup"

const toPullRequest = (raw: any): PullRequest => {
  const checks: Array<any> = Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup : []
  const states = checks.map((check) => String(check.conclusion ?? check.state ?? check.status ?? "").toUpperCase())
  const summary =
    checks.length === 0
      ? undefined
      : states.some((state) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"].includes(state))
        ? "failing"
        : states.every((state) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(state))
          ? "passing"
          : "pending"
  return {
    number: Number(raw.number),
    url: String(raw.url),
    title: String(raw.title ?? ""),
    state: String(raw.state ?? "OPEN"),
    draft: raw.isDraft === true,
    base: String(raw.baseRefName ?? ""),
    head: String(raw.headRefName ?? ""),
    ...(summary === undefined ? {} : { checks: summary }),
    ...(raw.mergeable === undefined ? {} : { mergeable: String(raw.mergeable) }),
  }
}

export const prStatus = (cwd: string) =>
  gh(cwd, ["pr", "view", "--json", PR_FIELDS]).pipe(
    Effect.map((out) => toPullRequest(JSON.parse(out))),
    Effect.map((pr): PullRequest | null => pr),
    Effect.catchIf(
      (error) => error.reason === "no-pull-request",
      () => Effect.succeed(null),
    ),
  )

export const prCreate = Effect.fnUntraced(function* (
  cwd: string,
  input: {
    readonly title?: string | undefined
    readonly body?: string | undefined
    readonly base?: string | undefined
    readonly draft?: boolean | undefined
  },
) {
  if (!hasGh())
    return yield* new GitFailed({ message: "GitHub's gh is not installed on this computer", reason: "gh-missing" })
  yield* push(cwd, false)
  const title =
    input.title?.trim() || (yield* git(cwd, ["log", "-1", "--format=%s"]).pipe(Effect.map((out) => out.trim())))
  const args = [
    "pr",
    "create",
    "--title",
    title,
    "--body",
    input.body ?? "",
    ...(input.base === undefined ? [] : ["--base", yield* refArg(input.base)]),
    ...(input.draft === true ? ["--draft"] : []),
  ]
  yield* gh(cwd, args)
  const pr = yield* prStatus(cwd)
  if (pr === null) return yield* new GitFailed({ message: "the pull request was made but gh does not show it" })
  return pr
})

export const prMerge = (cwd: string, method: "merge" | "squash" | "rebase") =>
  gh(cwd, ["pr", "merge", `--${method}`]).pipe(Effect.asVoid)

/** A short hash of text, for revisions. */
export const revisionOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16)
