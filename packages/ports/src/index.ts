// What the services need from the outside world. The adapters implement it, tests use @runvo/fakes.
import type { AgentCatalog, Backend, Push, Vault, Webhooks } from "./outside";
import type { Clock, Files, LogStore, Store } from "./store";

export { explainerHosts, type KnowledgeReply, type KnowledgeRequest, RUNNER_PROTOCOL_VERSION, type ShimAnswer, type ShimCommand, type ShimEvent, type ShimLine, type Terminal } from "@runvo/protocol";
export * from "./outside";
export * from "./rows";
export * from "./store";
/** Later milestones add sources, code hosts and channels. */
export type Ports = {
  store: Store;
  logs: LogStore;
  files: Files;
  backend: Backend;
  clock: Clock;
  vault?: Vault;
  hooksAddress?: string;
  publicHooksAddress?: () => string | undefined;
  push?: Push;
  webhooks?: Webhooks;
  agents?: AgentCatalog;
};
