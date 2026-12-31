import type * as c from "@runvo/core";
import type { RunnerRequests } from "@runvo/protocol";

/** The machine that runs steps. Docker now, other machines and Kubernetes later. */
export interface Backend extends RunnerRequests {
  /**
   * Tells when the runner or Docker was lost and is back, so that the engine compares everything
   * again.
   */
  connected(tell: (now: boolean) => void): () => void;
}

/** `sharedLogin`: several steps may use one login at the same time. */
export type DriverFacts = {
  name: string;
  hosts: { run: string[]; signIn: string[] };
  loginCommand: string[];
  sharedLogin: boolean;
};

/** Models and effort levels in the CLI's own words. */
export type ModelChoice = {
  id: string;
  name: string;
  description?: string;
  efforts?: string[];
  default?: true;
  defaultEffort?: string;
};

export type AccountFacts = { signedIn: boolean; account?: string };

/**
 * The server's half of an agent: what to start and how to read short answers. The conversation
 * itself runs in the shim (agents.ts).
 */
export interface AgentCatalog {
  list(): c.AgentName[];
  facts(agent: c.AgentName): DriverFacts;
  models(agent: c.AgentName): { command: string[]; read(output: string): c.Result<ModelChoice[]> };
  usage(agent: c.AgentName): {
    command: string[];
    read(output: string, now?: c.Time): c.Result<c.UsageWindow[]>;
  };
  account(agent: c.AgentName): { command: string[]; read(output: string): c.Result<AccountFacts> };
}

export type Incoming = {
  source: "http" | "github" | "gitlab" | "gmail";
  deliveryId?: string;
  objectKey?: string;
  kind: string;
  at: c.Time;
  fields: Record<string, unknown>;
  authors: { id: string; edited?: boolean }[];
};

/** Where events come from. */
export interface EventSource {
  source: Incoming["source"];
  verify(
    raw: { headers: Record<string, string>; body: Uint8Array },
    secret: string,
  ): c.Result<Incoming> /** What was missed while the app was off. */;
  missed(since: string): Promise<c.Result<{ events: Incoming[]; cursor: string }>>;
}

/** Where code lives. */
export interface CodeHost {
  repository(url: string): Promise<c.Result<{ id: string }>>;
  commitOf(pr: string): Promise<c.Result<{ commit: string; sourceRepository: string }>>;
  canWrite(repository: string, author: string): Promise<boolean>;
  /** Carries the run's marker, so a repeat updates instead of adding. */
  comment(on: string, text: string, marker: string): Promise<c.Result<null>>;
}

export type WebhookHistory = (
  provider: c.EventProvider,
  url: string,
  token: string,
  method: "GET" | "POST",
) => Promise<Response>;

export type GitLabApi = {
  get(path: string): Promise<{ status: number; data: Record<string, unknown> }>;
  graphql(query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>>;
};

export interface GitLabCodeHost {
  connect(address: string, token?: string, unavailable?: () => void): GitLabApi;
}

/** Where people are reached. Only direct messages. */
export interface Channel {
  name: "telegram" | "slack" | "email" | "push";
  canAnswer: ("question" | "permission" | "approval")[];
  send(
    to: string,
    message: { text: string; buttons: { label: string; id: string }[]; link?: string },
  ): Promise<c.Result<{ messageId: string }>>;
  update(messageId: string, text: string): Promise<void>;
  listen(
    got: (message: {
      id: string;
      from: string;
      text?: string;
      button?: string;
      replyTo?: string;
    }) => Promise<void>,
  ): { close(): Promise<void> };
}

/** Hides secrets in what is saved or shown. */
export interface Mask {
  text(whole: string): string;
  stream(): MaskStream;
}

/** The same for a text that comes in pieces, so that a secret cut in two is hidden as well. */
export interface MaskStream {
  add(piece: string, lineEnd?: boolean): void;
  /**
   * The next piece, hidden. Undefined while a secret may have begun in it, or when there is none.
   */
  take(): string | undefined;
  /** Doesn't wait any longer: what may be the beginning of a secret is hidden. */
  hide(): void;
  /** Nothing comes any more. */
  end(): void;
}

/** Encrypts and masks. Only the vault ever holds the master key. */
export interface Vault {
  seal(value: string, id: string, version: number): string;
  open(sealed: string, id: string, version: number): string;
  mask(values: string[]): Mask;
  makeRecovery(): {
    key: string;
    publicKey: string;
    sealed: { from: string; nonce: string; box: string };
  };
  stageRecovery(
    sealed: { from: string; nonce: string; box: string },
    key: string,
  ): c.Result<string>;
  activateRecovery(hash: string): void;
}

/**
 * Browser push transport. The private key is passed only to the sender and never returned by an
 * action.
 */
export interface Push {
  makeKey(): { publicKey: string; privateKey: string };
  valid(subscription: c.PushSubscription): boolean;
  send(
    subscription: c.PushSubscription,
    message: c.PushMessage,
    key: { publicKey: string; privateKey: string },
    now: c.Time,
  ): Promise<"sent" | "gone" | "retry">;
}

export interface Webhooks {
  valid(address: URL, ownNetwork: boolean): Promise<boolean>;
  send(
    address: URL,
    ownNetwork: boolean,
    message: c.WebhookMessage,
    project: c.ProjectId,
    secret: string | undefined,
    allowed: () => boolean,
    failures?: number,
  ): Promise<c.WebhookResult["status"] | "cancelled">;
}

/** Telegram's update cursor and callback acknowledgements need a durable consumer. */
export type TelegramUpdate = {
  id: number;
  direct?: {
    account: string;
    name: string;
    text?: string;
    replyTo?: number;
    secretReply?: true;
    replyRef?: string;
    callback?: { id: string; data: string; message: number };
  };
};

export type TelegramResult<T> =
  { ok: true; value: T } | { ok: false; status: number; retryAfter?: number; unchanged?: true };

export type TelegramButton = { label: string; id: string };

export interface TelegramChannel {
  getMe(): Promise<TelegramResult<string>>;
  deleteWebhook(): Promise<TelegramResult<true>>;
  updates(offset?: number): Promise<TelegramResult<TelegramUpdate[]>>;
  send(
    to: string,
    text: string,
    buttons: TelegramButton[],
    protect: boolean,
  ): Promise<TelegramResult<number>>;
  update(
    to: string,
    message: number,
    text: string,
    buttons: TelegramButton[],
  ): Promise<TelegramResult<true>>;
  acknowledge(callback: string, text: string): Promise<TelegramResult<true>>;
}

export type Telegram = {
  connect(token: string, signal?: AbortSignal): TelegramChannel;
  address?: string;
  development?: boolean;
};
