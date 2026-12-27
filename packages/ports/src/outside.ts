import type * as c from "@runvo/core";
import type { RunnerRequests } from "@runvo/protocol";

/** The machine that runs steps. Docker now, other machines and Kubernetes later. */
export interface Backend extends RunnerRequests {
  /** Tells when the runner or Docker was lost and is back, so that the engine compares everything again. */
  connected(tell: (now: boolean) => void): () => void;
}

export type DriverFacts = { hosts: { run: string[]; signIn: string[] }; image: string; loginCommand: string[]; sharedLogin: boolean; canBeMainAgent: boolean };
/** The server's half of an agent: what to start and how to read short answers. The conversation itself runs in the shim (agents.ts). */
export interface AgentCatalog {
  list(): c.AgentName[];
  facts(agent: c.AgentName): DriverFacts;
  question(agent: c.AgentName, about: "models" | "account"): { command: string[]; read(output: string): c.Result<unknown> };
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
  verify(raw: { headers: Record<string, string>; body: Uint8Array }, secret: string): c.Result<Incoming> /** What was missed while the app was off. */;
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
/** Where people are reached. Only direct messages. */
export interface Channel {
  name: "telegram" | "slack" | "email" | "push";
  canAnswer: ("question" | "permission" | "approval")[];
  send(to: string, message: { text: string; buttons: { label: string; id: string }[]; link?: string }): Promise<c.Result<{ messageId: string }>>;
  update(messageId: string, text: string): Promise<void>;
  listen(got: (message: { id: string; from: string; text?: string; button?: string; replyTo?: string }) => Promise<void>): { close(): Promise<void> };
}

/** Encrypts and masks. Only the vault ever holds the master key. */
export interface Vault {
  seal(value: string): Uint8Array;
  open(sealed: Uint8Array): string;
  mask(text: string, secrets: c.SecretId[]): string;
  recoveryKey(): string;
}
