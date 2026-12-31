import type { AskId, ConversationId, ProjectId, ProposalId, RunId, Time } from "./base";

export type AskKind =
  | "approval"
  | "question"
  | "permission"
  | "work_limit"
  | "finish"
  | "knowledge"
  | "start"
  | "sign_in"
  | "quota_switch"
  | "model_pick"
  | "tool_busy"
  | "unclear";

export const SECRET_INBOX_NOTICE = "A program needs a secret.";
export const SECRET_CHAT_NOTICE = "The main agent needs a secret.";
export type PushSubscription = { endpoint: string; p256dh: string; auth: string };
export type PushMessage = { title: string; body: string; path: string; tag: string };

export type PushNotice =
  | { kind: AskKind | "quota"; ask: AskId }
  | { kind: "failed"; run: RunId; why?: string }
  | { kind: "ending"; ending: WebhookEnding; run: RunId; why?: string }
  | { kind: "test" }
  | { kind: "backup"; text: string }
  | { kind: "chat"; conversation: ConversationId; secret?: true }
  | { kind: "secret_inbox" };

export type PushItem =
  | { ask: AskId }
  | { failed: RunId }
  | { ended: RunId; ending: WebhookEnding }
  | { test: string }
  | { backup: string }
  | { chat: ProposalId }
  | { secretRequest: string };

export type PushDelivery = { tag: string; items: PushItem[]; devices: string[]; failures: number };
export type PushQueue = { pending: PushItem[]; nextAt: Time; active?: PushDelivery };

export const webhookEndings = [
  "succeeded",
  "failed",
  "stopped",
  "unclear",
  "couldnt_check",
] as const;
export type WebhookEnding = (typeof webhookEndings)[number];
export type WebhookResult = { at: Time; status: number | "no_answer" | "blocked"; retryAt?: Time };

export type WebhookView = {
  id: string;
  name: string;
  host: string;
  lastFour: string;
  ownNetwork: boolean;
  sign: boolean;
  waits: boolean;
  chatSecrets?: boolean;
  pipelines: import("./base").PipelineId[] | "all";
  endings: WebhookEnding[];
  on: boolean;
  last?: WebhookResult;
};

export type WebhookMessage =
  | {
      id: string;
      event: "run_ended" | "run_waits" | "test";
      run: RunId | null;
      pipeline: string | null;
      project: string;
      state: WebhookEnding | "waiting" | "test";
      at: Time;
      reason?: string;
    }
  | {
      id: string;
      event: "chat_needs_secret";
      path: string;
      text: string;
      at: Time;
      state: "waiting";
    };

export const telegramNotices = [
  "failed",
  "unclear",
  "waiting",
  "succeeded",
  "couldnt_check",
] as const;
export type TelegramNotice = (typeof telegramNotices)[number];

export type TelegramPreferences = {
  projects: "all" | ProjectId[];
  notices: TelegramNotice[];
  /** Telegram blocks screenshots, copying and forwarding of these messages. Missing means yes. */
  protect?: boolean;
};

export type TelegramSettings = TelegramPreferences & {
  saved: boolean;
  on: boolean;
  standby: boolean;
  development: boolean;
  account?: { id: string; name: string };
  problem?: string;
  delivery?: string;
};
