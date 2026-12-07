// @effect-diagnostics unstableApiUsage:off — askHash runs on effect/crypto Digest (WebCrypto SHA-256 in the browser, Bun and workerd).
/**
 * What a daemon can do, as it announces it in `Info.capabilities`, and the hash a permission reply
 * names. The web checks a capability before it calls an RPC, never a daemon version: a capability is
 * a promise that the RPCs under it are served with the semantics of its version. Changed semantics
 * are a new string (`asks.v2`), announced beside the old one while clients still use it.
 */
import { Effect, Predicate } from "effect";
import { Digest } from "effect/crypto";

import type { PermissionAsk } from "./CodeEvent.ts";
import type { CodeRpcTag } from "./CodeRpcs.ts";

/** The capability strings this release knows. A daemon may announce others (a newer release's). */
export const Capability = {
  /** `Info`, sessions and their event stream (`events` of `CodeEvent.ts`), `FsList` inside the roots. */
  events: "events.v1",
  /** `AsksPending` and the replies, with `shownHash` = {@link askHash} over its v1 projection. */
  asks: "asks.v1",
  /** `VcsStatus` and `VcsDiff`: the Changes tab. */
  vcsDiff: "vcs.diff.v1",
  /** `FsRead` and `FsFind`: the Files tab (after the MVP). */
  fs: "fs.v1",
  /** `Terminal*` and the terminal's binary frames (after the MVP, and only once turned on on the machine). */
  terminal: "terminal.v1",
} as const;
export type Capability = (typeof Capability)[keyof typeof Capability];

/** What an MVP daemon announces. */
export const MVP_CAPABILITIES: ReadonlyArray<Capability> = [Capability.events, Capability.asks, Capability.vcsDiff];

/** The capability each RPC of `CodeRpcs` needs: a client calls it only when `Info` announced that one. */
export const RPC_CAPABILITY: { readonly [Tag in CodeRpcTag]: Capability } = {
  Info: Capability.events,
  SessionsList: Capability.events,
  SessionsCreate: Capability.events,
  SessionRename: Capability.events,
  SessionArchive: Capability.events,
  SessionSetMode: Capability.events,
  SessionPrompt: Capability.events,
  SessionStop: Capability.events,
  SessionCancelMessage: Capability.events,
  SessionEvents: Capability.events,
  FsList: Capability.events,
  AsksPending: Capability.asks,
  PermissionReply: Capability.asks,
  FormReply: Capability.asks,
  FormDismiss: Capability.asks,
  VcsStatus: Capability.vcsDiff,
  VcsDiff: Capability.vcsDiff,
  FsRead: Capability.fs,
  FsFind: Capability.fs,
  TerminalOpen: Capability.terminal,
  TerminalWrite: Capability.terminal,
  TerminalResize: Capability.terminal,
  TerminalClose: Capability.terminal,
};

/** Whether a daemon that announced `announced` serves `capability`. */
export const hasCapability = (announced: ReadonlyArray<string>, capability: Capability): boolean =>
  announced.includes(capability);

/** Whether a daemon that announced `announced` serves the RPC `tag`. */
export const canCall = (announced: ReadonlyArray<string>, tag: CodeRpcTag): boolean =>
  hasCapability(announced, RPC_CAPABILITY[tag]);

/**
 * JSON with every object's keys in code-unit order and no whitespace, so equal values give equal text
 * whatever order their keys were built in. Arrays keep their order. Only JSON values: `undefined`
 * members are left out and `undefined` items read as `null`, as `JSON.stringify` does.
 */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`;
  if (Predicate.isObject(value)) {
    const members = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

/**
 * The hash a `PermissionReply` names as `shownHash`: lowercase hex SHA-256 of the canonical JSON of the
 * ask's v1 projection, `{ requestId, action, resources, wouldSave }` (what the client shows). The daemon
 * computes it over the ask it holds and refuses a reply whose hash differs (`AskChanged`), so a decision
 * never applies to something other than what the person saw.
 *
 * The projection is frozen with `asks.v1`: a field added to `PermissionAsk` later stays out of it, so a
 * client that drops the field when decoding still agrees with the daemon. A hash over more fields is a
 * new capability.
 */
export const askHash: (ask: PermissionAsk) => Effect.Effect<string> = Effect.fnUntraced(function* (ask: PermissionAsk) {
  const digest = yield* Digest.Digest;
  const shown = { requestId: ask.requestId, action: ask.action, resources: ask.resources, wouldSave: ask.wouldSave };
  return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(canonicalJson(shown)));
}, Effect.provide(Digest.layerWebCrypto));
