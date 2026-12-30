// What the services need from the outside world. The adapters implement it, tests use @runvo/fakes.
import type { AgentCatalog, Backend, GitLabCodeHost, Push, Telegram, Vault, WebhookHistory, Webhooks } from "./outside";
import type { Clock, Files, LogStore, Store } from "./store";

export {
  type Attachments,
  explainerHosts,
  type KnowledgeReply,
  type KnowledgeRequest,
  RUNNER_PROTOCOL_VERSION,
  type ShimAnswer,
  type ShimCommand,
  type ShimEvent,
  type ShimLine,
  type Terminal,
} from "@runvo/protocol";
export * from "./outside";
export * from "./response";
export * from "./rows";
export * from "./store";
export type Ports = {
  store: Store;
  logs: LogStore;
  files: Files;
  backend: Backend;
  clock: Clock;
  vault?: Vault;
  hooksAddress?: string;
  repositoryRecovery?: boolean;
  webhookHistory?: WebhookHistory;
  publicHooksAddress?: () => string | undefined;
  push?: Push;
  telegram?: Telegram;
  webhooks?: Webhooks;
  gitlab?: GitLabCodeHost;
  agents?: AgentCatalog;
};
