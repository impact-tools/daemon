// @effect-diagnostics unstableApiUsage:off — the host token carries its key set as effect/jose Jwks.KeySet, which refuses private members.
/**
 * What impactd calls on Impact's API: `POST /api/code/rpc`, NDJSON over HTTP, behind {@link MachineAuth}.
 * It registers the machine, then, on every start, fetches the inference key it keeps in memory and the
 * short-lived host token it presents to the relay.
 *
 * Daemons in the wild update slowly and the API runs two releases at once, so a payload or success only
 * ever gains optional fields; anything beyond that is a new RPC beside the old one.
 */
import { Context, Schema } from "effect";
import { Jwks } from "effect/jose";
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";

/** Where the API serves {@link MachineHostRpcs}. Under `/api/`, which the edge forwards to the API. */
export const MACHINE_HOST_RPC_PATH = "/api/code/rpc";

/**
 * The `Authorization` scheme of a registered machine: `Machine <machineId>.<machineToken>`. A device
 * session of the daemon's sign-in sends `Bearer <session token>` instead.
 */
export const MACHINE_AUTH_SCHEME = "Machine";

/** How many machines one account may have registered and not revoked at once. */
export const MACHINES_PER_USER = 10;

/** The longest name a machine may have; registration takes the hostname, cut to this length. */
export const MACHINE_NAME_MAX = 64;

/** A machine's id: `mch_` and 24 lowercase base32 characters. */
export const MachineId = Schema.String.check(Schema.isPattern(/^mch_[0-9a-z]{24}$/)).pipe(
  Schema.brand("Code.MachineId"),
);
export type MachineId = typeof MachineId.Type;

/** The operating systems the daemon runs on, as `code.machine.os` stores them. */
export const MACHINE_OSES = ["darwin", "linux", "windows"] as const;
export const MachineOs = Schema.Literals(MACHINE_OSES);
export type MachineOs = typeof MachineOs.Type;

/** The daemon's X25519 public key (32 bytes), base64url without padding. */
export const MachinePublicKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/));

const Label = (max: number) => Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(max));

/** Unix milliseconds. */
const Instant = Schema.Finite;

/** The credentials don't name a live session of the daemon's sign-in, a join token's call or a machine. */
export class MachineUnauthorized extends Schema.TaggedError<MachineUnauthorized, { readonly brand: unique symbol }>()(
  "MachineUnauthorized",
  {
    message: Schema.String,
  },
) {}

/** The machine was revoked: the daemon stops and asks for `impact daemon login`. */
export class MachineRevoked extends Schema.TaggedError<MachineRevoked, { readonly brand: unique symbol }>()(
  "MachineRevoked",
  {
    machineId: MachineId,
  },
) {}

/** No machine with that id in the caller's reach. */
export class MachineNotFound extends Schema.TaggedError<MachineNotFound, { readonly brand: unique symbol }>()(
  "MachineNotFound",
  {
    machineId: Schema.String,
  },
) {}

/** The account already has {@link MACHINES_PER_USER} machines: one has to be revoked first. */
export class MachineLimitReached extends Schema.TaggedError<MachineLimitReached, { readonly brand: unique symbol }>()(
  "MachineLimitReached",
  {
    limit: Schema.Int,
  },
) {}

/** The join token is unknown, used or expired (they are single-use and live ten minutes). */
export class JoinTokenInvalid extends Schema.TaggedError<JoinTokenInvalid, { readonly brand: unique symbol }>()(
  "JoinTokenInvalid",
  {
    message: Schema.String,
  },
) {}

/** Code mode isn't open to this account yet. */
export class CodeClosed extends Schema.TaggedError<CodeClosed, { readonly brand: unique symbol }>()("CodeClosed", {
  message: Schema.String,
}) {}

/** This API isn't set up to serve Code (no relay or signing keys configured). */
export class CodeUnavailable extends Schema.TaggedError<CodeUnavailable, { readonly brand: unique symbol }>()(
  "CodeUnavailable",
  {
    message: Schema.String,
  },
) {}

/**
 * The server failed in a way the daemon can't fix; what happened stays in the server's log. The call may
 * be repeated.
 */
export class HostInternalError extends Schema.TaggedError<HostInternalError, { readonly brand: unique symbol }>()(
  "HostInternalError",
  {
    message: Schema.String,
  },
) {}

/**
 * Who called, as {@link MachineAuth} found out: a device session of the daemon's sign-in (`Person`), a
 * registered machine (`Machine`), or nobody (`Anonymous`, which only `MachinesRegister` with a join token
 * accepts).
 */
export type MachineCallerShape =
  | { readonly _tag: "Person"; readonly userId: string }
  | { readonly _tag: "Machine"; readonly userId: string; readonly machineId: MachineId }
  | { readonly _tag: "Anonymous" };

/** The caller of the current {@link MachineHostRpcs} call, provided by {@link MachineAuth}. */
export class MachineCaller extends Context.Service<MachineCaller, MachineCallerShape>()(
  "@impact-relay/public-schemas/code/MachineCaller",
) {}

/**
 * RPC middleware contract of {@link MachineHostRpcs}: reads `Authorization` (`Bearer` of a `daemon-login`
 * device session, `Machine <id>.<token>`, or none) and provides {@link MachineCaller}. Bad credentials
 * fail before any handler runs; a defect in a handler is logged on the server and answered as
 * {@link HostInternalError}. The daemon sends its credentials as a header and provides nothing.
 */
export class MachineAuth extends RpcMiddleware.Service<MachineAuth, { provides: MachineCaller }>()(
  "@impact-relay/public-schemas/code/MachineAuth",
  { error: Schema.Union([MachineUnauthorized, MachineRevoked, HostInternalError]) },
) {}

export class MachineHostRpcs extends RpcGroup.make(
  /**
   * Registers this machine for the caller (a `daemon-login` session) or for the owner of `joinToken`
   * (no session). The same account registering the same `publicKey` again gets the machine's row back
   * with a new token and key. The token is shown once, here; the API keeps only its hash.
   */
  Rpc.make("MachinesRegister", {
    payload: {
      publicKey: MachinePublicKey,
      hostname: Label(255),
      os: MachineOs,
      arch: Label(32),
      daemonVersion: Label(64),
      engineVersion: Label(64),
      joinToken: Schema.optional(Schema.Redacted(Schema.String)),
    },
    success: Schema.Struct({
      machineId: MachineId,
      machineToken: Schema.Redacted(Schema.String),
      name: Schema.String,
    }),
    error: Schema.Union([MachineLimitReached, JoinTokenInvalid, CodeClosed, CodeUnavailable]),
  }),
  /**
   * A host token for the relay (EdDSA, minutes long: renew it at half its life) and what the daemon
   * checks browsers' admission tokens with. Records the versions and capabilities the daemon runs.
   * `minDaemonVersion` above the daemon's own marks it outdated: it keeps working, the web asks for an
   * update.
   */
  Rpc.make("MachinesHostToken", {
    payload: {
      daemonVersion: Label(64),
      engineVersion: Label(64),
      capabilities: Schema.Array(Schema.String),
    },
    success: Schema.Struct({
      hostJwt: Schema.Redacted(Schema.String),
      expiresAt: Instant,
      relayUrl: Schema.String,
      jwks: Jwks.KeySet,
      minDaemonVersion: Schema.String,
    }),
    error: Schema.Union([CodeClosed, CodeUnavailable]),
  }),
  /**
   * The machine's own inference key for `/v1` at `baseUrl`. The daemon keeps it in memory only and asks
   * again on start and after a 401.
   */
  Rpc.make("MachinesInferenceKey", {
    success: Schema.Struct({ key: Schema.Redacted(Schema.String), baseUrl: Schema.String }),
    error: Schema.Union([CodeClosed, CodeUnavailable]),
  }),
).middleware(MachineAuth) {}
