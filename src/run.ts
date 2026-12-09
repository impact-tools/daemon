/**
 * `impactd run`: the daemon itself.
 *
 *  1. Refuses an Impact credential in the environment, reads `machine.json` (a corrupted one stops it), takes the
 *     single-instance lock and opens the local control socket (`control.ts`).
 *  2. Fetches the machine's inference key with the machine token (`MachinesInferenceKey`) into memory, and installs
 *     the egress guard with it (`egress.ts`): the key is never in the environment, a file or a log.
 *  3. Boots the engine (`engine.ts`) and the `CodeRpcs` server over it (`server/CodeServer.ts`).
 *  4. Connects to the relay (`relay/Connector.ts`) until it is stopped, revoked or replaced, and serves `CodeRpcs` on
 *     every browser connection that passes admission.
 *
 * A revoked machine (the API refuses the token, or the relay closes with 4401 and the API agrees) stops talking to
 * Impact and stays up as `revoked` in `status`, so `impact daemon status` can say why; `impact daemon login` registers
 * it again. Network trouble at start is waited out with backoff.
 */
import { Context, Deferred, Duration, Effect, Layer, Redacted, Result, Schedule, type Scope, SemVer } from "effect"
import { homedir } from "node:os"
import pkg from "../package.json" with { type: "json" }
import { serveControl } from "./control.ts"
import { type EgressRecord, makeEgress, userAgent } from "./egress.ts"
import { Engine, ENGINE } from "./engine.ts"
import { type KeepAwakeMode, makeKeepAwake, platformInhibitor } from "./keepawake.ts"
import { makeModelCatalog, REFRESH_EVERY } from "./models.ts"
import { makeCodeServer } from "./server/CodeServer.ts"
import { makeCommitMessageWriter } from "./server/CommitMessage.ts"
import { startZeroHost, type ZeroHost, type ZeroState } from "./zero/ZeroHost.ts"
import { type KeyHolder, refuseKeyInEnvironment, renewableKey } from "./key.ts"
import {
  type HostCallError,
  type HostToken,
  isLoginRequired,
  MachineApi,
  type MachineApiShape,
  type MachineAuthorization,
} from "./machine/Api.ts"
import { ensureStateDirectory, type Machine, readMachine } from "./machine/Credentials.ts"
import type { AdmittedConnection } from "./relay/Admission.ts"
import {
  backoffDelay,
  type ConnectorSettings,
  DEFAULT_SETTINGS,
  GrantUnavailable,
  type HostGrant,
  LoginRequired,
  makeConnector,
  type RelayState,
  toGrant,
} from "./relay/Connector.ts"

/** The User-Agent of the daemon's own API calls (inference requests carry `egress.userAgent`). */
export const apiUserAgent = (version: string = pkg.version) =>
  `impactd/${version} (${process.platform}-${process.arch})`

const machineAuth = (machine: Machine): MachineAuthorization => ({
  machineId: machine.machineId,
  machineToken: machine.machineToken,
})

/**
 * Runs a host call until it succeeds or the machine needs a new login, waiting out everything else with the relay's
 * backoff. `onRetry` hears about each failure (its tag and message only).
 */
const untilAnswered = <A>(
  call: Effect.Effect<A, HostCallError>,
  onRetry: (error: HostCallError, delayMs: number) => Effect.Effect<void>,
  settings: ConnectorSettings = DEFAULT_SETTINGS,
): Effect.Effect<A, LoginRequired> =>
  Effect.gen(function* () {
    for (let attempt = 1; ; attempt += 1) {
      const result = yield* Effect.result(call)
      if (Result.isSuccess(result)) return result.success
      if (isLoginRequired(result.failure)) return yield* new LoginRequired({ message: loginMessage(result.failure) })
      const delay = backoffDelay(attempt, settings)
      yield* onRetry(result.failure, delay)
      yield* Effect.sleep(Duration.millis(delay))
    }
  })

const loginMessage = (error: { readonly _tag: string }) =>
  error._tag === "MachineRevoked"
    ? "this machine was revoked: run `impact daemon login` to register it again"
    : "Impact no longer knows this machine's token: run `impact daemon login`"

/**
 * The inference key of a registered machine, in a holder that asks Impact again after a 401 from `/v1`
 * (`onLoginRequired` hears when Impact refuses the machine meanwhile). Shared by `run` and `smoke --machine`.
 */
export const machineInference = Effect.fnUntraced(function* (
  api: MachineApiShape,
  machine: Machine,
  onLoginRequired: (error: LoginRequired) => void = () => undefined,
) {
  const auth = machineAuth(machine)
  const initial = yield* untilAnswered(api.inferenceKey(auth), (error, delayMs) =>
    Effect.logWarning("inference key: Impact did not answer").pipe(
      Effect.annotateLogs({ why: error._tag, retryInMs: delayMs }),
    ),
  )
  const holder: KeyHolder = renewableKey(initial.key, () =>
    Effect.runPromise(
      api.inferenceKey(auth).pipe(
        Effect.map((answer) => answer.key as Redacted.Redacted<string> | undefined),
        Effect.catch((error) =>
          Effect.sync(() => {
            if (isLoginRequired(error)) onLoginRequired(new LoginRequired({ message: loginMessage(error) }))
            return undefined
          }),
        ),
      ),
    ),
  )
  return { holder, baseUrl: initial.baseUrl }
})

/**
 * Fresh relay grants of a registered machine (`MachinesHostToken`), checked (`toGrant`). `capabilities` is what
 * `Info` announces (`CodeServer.announced`), read at each grant, so the API records the same list a browser sees.
 */
export const hostGrants = (
  api: MachineApiShape,
  machine: Machine,
  capabilities: () => ReadonlyArray<string> = () => [],
) =>
  Effect.suspend(() =>
    api.hostToken(machineAuth(machine), {
      daemonVersion: pkg.version,
      engineVersion: ENGINE.version,
      capabilities: [...capabilities()],
    }),
  ).pipe(
    Effect.mapError((error): LoginRequired | GrantUnavailable =>
      isLoginRequired(error)
        ? new LoginRequired({ message: loginMessage(error) })
        : new GrantUnavailable({ message: `${error._tag}: ${error.message}` }),
    ),
    Effect.flatMap((token: HostToken) => toGrant(token)),
  )

/** What `impactd status` reports. Never a secret. */
export interface StatusReport {
  readonly pid: number
  readonly version: string
  readonly engine: string
  readonly startedAt: string
  readonly state: "starting" | "online" | "connecting" | "revoked" | "replaced"
  readonly machine: { readonly id: string; readonly name: string; readonly fingerprint: string; readonly api: string }
  readonly relay: RelayState | null
  readonly connections: number
  readonly inference: { readonly baseUrl: string | null; readonly key: "held" | "none" }
  readonly outdated: boolean
  readonly minDaemonVersion: string | null
  /** How many of Impact's models (with tools) the engine offers; 0 before the catalogue was read. */
  readonly models: number
  readonly keepAwake: { readonly mode: KeepAwakeMode; readonly held: boolean }
  /** The Code replica's host (`zero/ZeroHost.ts`); absent before the engine is up. */
  readonly zero?: ZeroState | undefined
  readonly message?: string | undefined
}

export interface RunOptions {
  readonly dataDir: string
  /** The model the engine starts with, until the daemon reads Impact's catalogue. */
  readonly model: string
  readonly settings?: Partial<ConnectorSettings> | undefined
  /** Folders a browser may reach (sessions, files). By default the home directory. */
  readonly roots?: ReadonlyArray<string> | undefined
  /** Serves an admitted browser connection; by default the `CodeRpcs` server (tests swap it). */
  readonly serve?: ((connection: AdmittedConnection) => Effect.Effect<void, never, Scope.Scope>) | undefined
  /** Holding the machine awake (`keepawake.ts`): by default while a turn runs. */
  readonly keepAwake?: KeepAwakeMode | undefined
  /** Where the engine's own log lines go (the daemon's log file); stderr when absent. */
  readonly writeLog?: ((line: string) => void) | undefined
  /** The Code replica synced into the browser (`zero/ZeroHost.ts`): on by default. */
  readonly zero?: boolean | undefined
}

/** How often `busy` keep-awake looks at the sessions. */
const BUSY_POLL = Duration.seconds(2)

/** Whether `minimum` is a newer version than `own` (unparseable versions never are). */
export const isOutdated = (own: string, minimum: string) => {
  const ownVersion = SemVer.parse(own)
  const minimumVersion = SemVer.parse(minimum)
  return Result.isSuccess(ownVersion) && Result.isSuccess(minimumVersion)
    ? SemVer.isGreaterThan(minimumVersion.success, ownVersion.success)
    : false
}

/** `impactd run`. Succeeds when stopped through the control socket (or interrupted by a signal). */
export const runDaemon = Effect.fn("runDaemon")(function* (options: RunOptions) {
  yield* refuseKeyInEnvironment
  const machine = yield* readMachine(options.dataDir)
  ensureStateDirectory(options.dataDir)

  // The runtime's own fetch, captured before the guard replaces `globalThis.fetch`: only the daemon's calls to the
  // API (one origin, no redirects) and, through the egress, inference use it.
  const nativeFetch = globalThis.fetch.bind(globalThis)
  let status: StatusReport = {
    pid: process.pid,
    version: pkg.version,
    engine: `${ENGINE.name}/${ENGINE.version}`,
    startedAt: new Date().toISOString(),
    state: "starting",
    machine: { id: machine.machineId, name: machine.name, fingerprint: machine.fingerprint, api: machine.api },
    relay: null,
    connections: 0,
    inference: { baseUrl: null, key: "none" },
    outdated: false,
    minDaemonVersion: null,
    models: 0,
    keepAwake: { mode: options.keepAwake ?? "busy", held: false },
  }
  const update = (patch: Partial<StatusReport>) => {
    status = { ...status, ...patch }
  }
  let connections: Effect.Effect<number> = Effect.succeed(0)
  let live = () => ({ models: status.models, keepAwake: status.keepAwake })
  const stop = yield* Deferred.make<void>()
  yield* serveControl(options.dataDir, {
    status: () => ({ ...status, connections: Effect.runSync(connections), ...live() }),
    stop: () => Deferred.doneUnsafe(stop, Effect.void),
  })

  // Callbacks (the key holder, the egress, the connector) log through this fiber's services (its logger).
  const runFork = Effect.runForkWith(yield* Effect.context<never>())
  const revoked = (error: LoginRequired) =>
    Effect.gen(function* () {
      update({ state: "revoked", message: error.message, inference: { ...status.inference, key: "none" } })
      yield* Effect.logError(error.message)
    })

  const daemon = Effect.gen(function* () {
    const api = yield* MachineApi
    const inference = yield* machineInference(api, machine, (error) => runFork(revoked(error)))
    update({ inference: { baseUrl: inference.baseUrl, key: "held" } })

    const callTag = crypto.randomUUID()
    const egress = makeEgress(
      {
        inferenceBaseUrl: inference.baseUrl,
        key: inference.holder,
        callTag,
        userAgent: userAgent(pkg.version, ENGINE),
        onRecord: (record: EgressRecord) => {
          if (!record.allowed) runFork(Effect.logDebug("egress denied").pipe(Effect.annotateLogs({ ...record })))
        },
      },
      nativeFetch,
    )
    globalThis.fetch = Object.assign(egress.global, { preconnect: () => undefined }) as typeof fetch

    // Impact's models with tools, read before the engine boots (a failed read leaves only `options.model`), then
    // every few hours and whenever a client names a model the list lacks.
    const catalog = makeModelCatalog({ baseUrl: inference.baseUrl, fetch: egress.injected, callTag })
    yield* catalog.refresh
    yield* catalog.refresh.pipe(Effect.delay(REFRESH_EVERY), Effect.repeat(Schedule.forever), Effect.forkScoped)

    const engineContext = yield* Layer.build(
      Engine.layer({
        appVersion: pkg.version,
        inferenceBaseUrl: inference.baseUrl,
        model: options.model,
        callTag,
        dataDir: options.dataDir,
        egress,
        catalog,
        writeLog: options.writeLog,
      }),
    )
    const engine = Context.get(engineContext, Engine)
    // Impact's models for the daemon's own questions: commit messages and the `auto` mode's reviews.
    const models = {
      baseUrl: inference.baseUrl,
      fetch: egress.injected,
      callTag,
      models: catalog.current,
      fallbackModel: () => options.model,
    }
    // The Zero host needs the server's session hub, and the server announces and notifies the Zero host.
    let zero: ZeroHost | undefined
    const server = yield* makeCodeServer({
      engine,
      daemonVersion: pkg.version,
      roots: options.roots ?? [homedir()],
      dataDir: options.dataDir,
      capabilities: () => zero?.capabilities ?? [],
      onSessionChanged: (sessionId) => zero?.touch(sessionId) ?? Effect.void,
      onAsksDropped: (sessionId) => zero?.dropAsks(sessionId) ?? Effect.void,
      commitMessages: makeCommitMessageWriter(models),
      autoReview: models,
    })
    const zeroHost = yield* startZeroHost({
      enabled: options.zero ?? true,
      dataDir: options.dataDir,
      engine,
      hub: server.hub,
      allows: server.workspace.allows,
      state: server.state,
    })
    zero = zeroHost

    const keepAwakeMode = options.keepAwake ?? "busy"
    const keepAwake = yield* makeKeepAwake(
      keepAwakeMode,
      platformInhibitor((message) => runFork(Effect.logWarning(message))),
    )
    live = () => ({
      models: catalog.current().length,
      keepAwake: { mode: keepAwakeMode, held: keepAwake.held() },
      zero: zeroHost.state(),
    })
    if (keepAwakeMode === "busy") {
      yield* Effect.sync(() =>
        keepAwake.setBusy(server.hub.all().some(([, mapper]) => mapper.status()._tag !== "Idle")),
      ).pipe(Effect.repeat(Schedule.spaced(BUSY_POLL)), Effect.forkScoped)
    }

    const fetchGrant = hostGrants(api, machine, server.announced)
    const connector = yield* makeConnector({
      machineId: machine.machineId,
      keyPair: machine.keyPair,
      fetchGrant,
      serve:
        options.serve ?? ((connection) => zeroHost.serve(connection).pipe(Effect.andThen(server.serve(connection)))),
      settings: options.settings,
      onState: (relay) => {
        if (status.state === "revoked") return update({ relay })
        update({
          relay,
          state:
            relay.state === "online"
              ? "online"
              : relay.state === "revoked" || relay.state === "replaced"
                ? relay.state
                : "connecting",
          ...(relay.state === "revoked" ? { message: relay.reason } : {}),
        })
      },
      onGrant: (grant: HostGrant) => {
        const outdated = isOutdated(pkg.version, grant.minDaemonVersion)
        if (outdated && !status.outdated) {
          runFork(
            Effect.logWarning(
              `impactd ${pkg.version} is older than Impact supports (${grant.minDaemonVersion}): update it`,
            ),
          )
        }
        update({ outdated, minDaemonVersion: grant.minDaemonVersion })
      },
    })
    connections = connector.connections
    yield* Effect.logInfo("impactd is up").pipe(
      Effect.annotateLogs({ machine: machine.machineId, name: machine.name, version: pkg.version }),
    )
    yield* connector.run
    // Revoked or replaced: nothing more to do until someone stops it.
    return yield* Effect.never
  }).pipe(
    Effect.catchTag("LoginRequired", (error) => revoked(error).pipe(Effect.andThen(Effect.never))),
    Effect.provide(MachineApi.layer({ api: machine.api, fetch: nativeFetch, userAgent: apiUserAgent() })),
  )

  yield* daemon.pipe(Effect.raceFirst(Deferred.await(stop)))
  yield* Effect.logInfo("impactd stopped")
}, Effect.scoped)
