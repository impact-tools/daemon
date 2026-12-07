/**
 * The daemon's client of Impact's API: `MachineHostRpcs` (NDJSON over `POST /api/code/rpc`) and better-auth's device
 * flow (`/api/auth/device/*`, `/api/auth/sign-out`), all through one fetch that reaches the API origin only and never
 * follows a redirect (a redirect could carry the machine token elsewhere).
 *
 * Credentials ride in `Authorization` only: `Bearer <session>` for a device session of the daemon's sign-in,
 * `Machine <machineId>.<machineToken>` for a registered machine, none for a join-token registration (the token is in
 * the payload, `Redacted`). Nothing here logs a header, a payload or an answer.
 */
import { Context, Duration, Effect, Layer, Predicate, Redacted, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { RpcClient, RpcSerialization } from "effect/rpc"
import {
  CodeClosed,
  CodeUnavailable,
  HostInternalError,
  JoinTokenInvalid,
  MACHINE_AUTH_SCHEME,
  MACHINE_HOST_RPC_PATH,
  MachineHostRpcs,
  type MachineId,
  MachineLimitReached,
  MachineRevoked,
  MachineUnauthorized,
} from "../protocol/contract/index.ts"

/** better-auth's device client of the daemon (MVP §2.4): its sessions may only register a machine. */
export const DEVICE_CLIENT_ID = "impact-daemon"
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"
/** Every API call gives up after this. */
const CALL_TIMEOUT = Duration.seconds(30)

/** The API did not answer (network, TLS, timeout, an answer that does not decode). Worth retrying. */
export class ApiUnreachable extends Schema.TaggedError<ApiUnreachable>()("ApiUnreachable", {
  message: Schema.String,
}) {}

/** The device flow ended without a session: denied, expired, or refused by the API. */
export class DeviceLoginFailed extends Schema.TaggedError<DeviceLoginFailed>()("DeviceLoginFailed", {
  message: Schema.String,
}) {}

/** Who registers: a device session (`impactd login`) or a join token (`impactd login --token`). */
export type RegisterAuth =
  | { readonly _tag: "Session"; readonly session: Redacted.Redacted<string> }
  | { readonly _tag: "JoinToken"; readonly joinToken: Redacted.Redacted<string> }

/** The machine's own credentials, for every call after registration. */
export interface MachineAuthorization {
  readonly machineId: MachineId
  readonly machineToken: Redacted.Redacted<string>
}

export interface RegisterInput {
  readonly publicKey: string
  readonly hostname: string
  readonly os: "darwin" | "linux" | "windows"
  readonly arch: string
  readonly daemonVersion: string
  readonly engineVersion: string
}

export interface Registered {
  readonly machineId: MachineId
  readonly machineToken: Redacted.Redacted<string>
  readonly name: string
}

export interface HostTokenInput {
  readonly daemonVersion: string
  readonly engineVersion: string
  readonly capabilities: ReadonlyArray<string>
}

export interface HostToken {
  readonly hostJwt: Redacted.Redacted<string>
  /** Unix milliseconds. */
  readonly expiresAt: number
  readonly relayUrl: string
  /** The API's public signing keys (JSON), for admissions. */
  readonly jwks: unknown
  readonly minDaemonVersion: string
}

export interface InferenceKey {
  readonly key: Redacted.Redacted<string>
  readonly baseUrl: string
}

/** A device code to show the person who approves this machine. */
export interface DeviceCode {
  readonly deviceCode: Redacted.Redacted<string>
  readonly userCode: string
  /** On the API's origin (checked). */
  readonly verificationUrl: string
  readonly expiresIn: Duration.Duration
  readonly interval: Duration.Duration
}

/** Errors of the calls a registered machine makes; `MachineRevoked` and `MachineUnauthorized` mean "log in again". */
export type HostCallError =
  | MachineRevoked
  | MachineUnauthorized
  | CodeClosed
  | CodeUnavailable
  | HostInternalError
  | ApiUnreachable
export type RegisterError =
  | MachineLimitReached
  | JoinTokenInvalid
  | CodeClosed
  | CodeUnavailable
  | MachineRevoked
  | MachineUnauthorized
  | HostInternalError
  | ApiUnreachable

const DeviceCodeResponse = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  verification_uri_complete: Schema.optional(Schema.String),
  expires_in: Schema.Finite,
  interval: Schema.optional(Schema.Finite),
})
const TokenResponse = Schema.Struct({ access_token: Schema.String })
const OAuthError = Schema.Struct({ error: Schema.String, error_description: Schema.optional(Schema.String) })

export interface MachineApiShape {
  /** The API origin this client talks to. */
  readonly api: string
  readonly register: (auth: RegisterAuth, input: RegisterInput) => Effect.Effect<Registered, RegisterError>
  readonly hostToken: (auth: MachineAuthorization, input: HostTokenInput) => Effect.Effect<HostToken, HostCallError>
  readonly inferenceKey: (auth: MachineAuthorization) => Effect.Effect<InferenceKey, HostCallError>
  readonly deviceCode: Effect.Effect<DeviceCode, DeviceLoginFailed | ApiUnreachable>
  /** Polls until the code is approved; fails when it is denied or expires. */
  readonly deviceToken: (
    code: DeviceCode,
  ) => Effect.Effect<Redacted.Redacted<string>, DeviceLoginFailed | ApiUnreachable>
  /** Ends a device session (best effort). */
  readonly signOut: (session: Redacted.Redacted<string>) => Effect.Effect<void>
}

export interface MachineApiOptions {
  /** The API origin, e.g. `https://api.impact-relay.com`. */
  readonly api: string
  /** The runtime's own fetch (never the engine's or the global guard). */
  readonly fetch: typeof fetch
  /** `impactd/<version> (<os>-<arch>)`. */
  readonly userAgent: string
}

/**
 * A fetch that reaches `origin` only, refuses to follow redirects, and fails (rather than answering 403) for anything
 * else: the daemon's own calls to the API, never the engine's.
 */
export const originFetch = (origin: string, nativeFetch: typeof fetch): typeof fetch =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin !== origin) throw new TypeError(`impactd refuses ${url.origin}`)
    return nativeFetch(input, { ...init, redirect: "error" })
  }) as typeof fetch

const machineAuthorization = (auth: MachineAuthorization) =>
  `${MACHINE_AUTH_SCHEME} ${auth.machineId}.${Redacted.value(auth.machineToken)}`

/** `RpcClientError` and timeouts become {@link ApiUnreachable}; the contract's errors pass unchanged. */
const transport = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: CALL_TIMEOUT,
      orElse: () => Effect.fail(new ApiUnreachable({ message: "Impact's API did not answer in time" })),
    }),
    Effect.catchIf(
      (error): error is Extract<E, { readonly _tag: "RpcClientError" }> =>
        Predicate.hasProperty(error, "_tag") && error._tag === "RpcClientError",
      (error) => Effect.fail(new ApiUnreachable({ message: `Impact's API is unreachable: ${describe(error)}` })),
    ),
  )

/** The reason of an `RpcClientError`, without anything a request carried. */
const describe = (error: unknown) =>
  Predicate.hasProperty(error, "reason") &&
  Predicate.hasProperty(error.reason, "_tag") &&
  Predicate.isString(error.reason._tag)
    ? error.reason._tag
    : "unknown error"

export class MachineApi extends Context.Service<MachineApi, MachineApiShape>()("impactd/machine/MachineApi") {
  static readonly layer = (options: MachineApiOptions) =>
    Layer.effect(
      MachineApi,
      Effect.gen(function* () {
        const api = new URL(options.api).origin
        const http = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest(HttpClientRequest.setHeader("user-agent", options.userAgent)),
        )
        const client = yield* RpcClient.make(MachineHostRpcs).pipe(
          Effect.provide(
            RpcClient.layerProtocolHttp({ url: `${api}${MACHINE_HOST_RPC_PATH}` }).pipe(
              Layer.provide(RpcSerialization.layerNdjson),
              Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
            ),
          ),
        )

        const register = (auth: RegisterAuth, input: RegisterInput) =>
          transport(
            client.MachinesRegister(
              auth._tag === "JoinToken" ? { ...input, joinToken: auth.joinToken } : input,
              auth._tag === "Session"
                ? { headers: { authorization: `Bearer ${Redacted.value(auth.session)}` } }
                : undefined,
            ),
          )

        const hostToken = (auth: MachineAuthorization, input: HostTokenInput) =>
          transport(client.MachinesHostToken(input, { headers: { authorization: machineAuthorization(auth) } }))

        const inferenceKey = (auth: MachineAuthorization) =>
          transport(client.MachinesInferenceKey(undefined, { headers: { authorization: machineAuthorization(auth) } }))

        const post = (path: string, body: unknown, bearer?: Redacted.Redacted<string>) =>
          HttpClientRequest.post(`${api}/api/auth${path}`).pipe(
            HttpClientRequest.bodyJsonUnsafe(body),
            bearer === undefined ? (request) => request : HttpClientRequest.bearerToken(Redacted.value(bearer)),
            http.execute,
            Effect.timeoutOrElse({
              duration: CALL_TIMEOUT,
              orElse: () => Effect.fail(new ApiUnreachable({ message: "Impact's API did not answer in time" })),
            }),
            Effect.catchTag("HttpClientError", (error) =>
              Effect.fail(new ApiUnreachable({ message: `Impact's API is unreachable: ${error.reason._tag}` })),
            ),
          )

        const oauthError = (response: HttpClientResponse.HttpClientResponse) =>
          HttpClientResponse.schemaBodyJson(OAuthError)(response).pipe(
            Effect.orElseSucceed(() => ({ error: `http_${response.status}`, error_description: undefined })),
          )

        const deviceCode = Effect.gen(function* () {
          const response = yield* post("/device/code", { client_id: DEVICE_CLIENT_ID })
          if (response.status !== 200) {
            const error = yield* oauthError(response)
            return yield* new DeviceLoginFailed({
              message: error.error_description ?? `Impact refused to start the sign-in (${error.error})`,
            })
          }
          const body = yield* HttpClientResponse.schemaBodyJson(DeviceCodeResponse)(response).pipe(
            Effect.mapError(
              () => new ApiUnreachable({ message: "Impact's device sign-in answered something unexpected" }),
            ),
          )
          const verificationUrl = new URL(body.verification_uri_complete || body.verification_uri, api)
          if (verificationUrl.origin !== api) {
            return yield* new DeviceLoginFailed({ message: "Impact returned a verification URL on another origin" })
          }
          return {
            deviceCode: Redacted.make(body.device_code),
            userCode: body.user_code,
            verificationUrl: verificationUrl.href,
            expiresIn: Duration.seconds(body.expires_in),
            interval: Duration.seconds(Math.max(1, body.interval ?? 5)),
          } satisfies DeviceCode
        })

        const deviceToken = Effect.fnUntraced(
          function* (code: DeviceCode) {
            let interval = code.interval
            while (true) {
              yield* Effect.sleep(interval)
              const response = yield* post("/device/token", {
                grant_type: DEVICE_GRANT,
                device_code: Redacted.value(code.deviceCode),
                client_id: DEVICE_CLIENT_ID,
              })
              if (response.status === 200) {
                const body = yield* HttpClientResponse.schemaBodyJson(TokenResponse)(response).pipe(
                  Effect.mapError(
                    () => new ApiUnreachable({ message: "Impact's device sign-in answered something unexpected" }),
                  ),
                )
                return Redacted.make(body.access_token)
              }
              const error = yield* oauthError(response)
              switch (error.error) {
                case "authorization_pending":
                  break
                case "slow_down":
                  interval = Duration.sum(interval, Duration.seconds(5))
                  break
                case "access_denied":
                  return yield* new DeviceLoginFailed({ message: "The sign-in was denied" })
                case "expired_token":
                  return yield* new DeviceLoginFailed({ message: "The code expired: run `impact daemon login` again" })
                default:
                  return yield* new DeviceLoginFailed({
                    message: error.error_description ?? `The sign-in failed (${error.error})`,
                  })
              }
            }
          },
          (effect, code) =>
            Effect.timeoutOrElse(effect, {
              duration: code.expiresIn,
              orElse: () =>
                Effect.fail(new DeviceLoginFailed({ message: "The code expired: run `impact daemon login` again" })),
            }),
        )

        const signOut = (session: Redacted.Redacted<string>) => post("/sign-out", {}, session).pipe(Effect.ignore)

        return MachineApi.of({ api, register, hostToken, inferenceKey, deviceCode, deviceToken, signOut })
      }),
    ).pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, originFetch(new URL(options.api).origin, options.fetch))),
    )
}

/** The contract errors that mean the machine's credentials are dead: only a new `login` helps. */
export const isLoginRequired = (error: { readonly _tag: string }): error is MachineRevoked | MachineUnauthorized =>
  error._tag === "MachineRevoked" || error._tag === "MachineUnauthorized"

export {
  CodeClosed,
  CodeUnavailable,
  HostInternalError,
  JoinTokenInvalid,
  MachineLimitReached,
  MachineRevoked,
  MachineUnauthorized,
}
