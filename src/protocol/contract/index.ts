/**
 * The Code-mode contract: the events and RPCs impactd serves to the browser over the E2E channel, what
 * impactd calls on the API, and the capabilities a daemon announces. impactd keeps a byte-for-byte copy
 * of this directory, so nothing here imports from outside it but `effect`, and `zero/` (the Code
 * replica's Zero schema and queries, not in this barrel) `@rocicorp/zero` too.
 */
export * from "./Capabilities.ts";
export * from "./CodeEvent.ts";
export * from "./CodeRpcs.ts";
export * from "./MachineHostRpcs.ts";
export * from "./ZeroFrames.ts";
