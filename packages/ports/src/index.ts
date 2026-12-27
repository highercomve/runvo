// What the services need from the outside world. The adapters implement it, tests use @runvo/fakes.
import type { Backend, Vault } from "./outside";
import type { Clock, Files, LogStore, Store } from "./store";

export { RUNNER_PROTOCOL_VERSION } from "@runvo/protocol";
export * from "./outside";
export * from "./rows";
export * from "./store";
/** What M1a needs. Later milestones add agents, sources, code hosts and channels. */
export type Ports = { store: Store; logs: LogStore; files: Files; backend: Backend; clock: Clock; vault?: Vault };
