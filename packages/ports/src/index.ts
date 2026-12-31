// What the services need from the outside world. The adapters implement it, tests use @runvo/fakes.

import type { Build, Time } from "@runvo/core";
import type {
  AgentCatalog,
  Backend,
  GitLabCodeHost,
  Push,
  Telegram,
  Vault,
  WebhookHistory,
  Webhooks,
} from "./outside";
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

/** What the server knows about itself. */
export type ServerFacts = {
  build: Build;
  schema: number;
  bun: string;
  sqlite: string;
  system: string;
  processor: string;
  updatedAt?: Time;
};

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
  about?: ServerFacts;
};
