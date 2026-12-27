// Layer 3, server side: what the services need from the outside world. The adapters (layer 4) implement it, tests use fakes.
import type * as c from "./core";
import type { RunnerRequests, ShimLine } from "./protocol";

/** Changes and jobs are one transaction. The work must not wait for anything, so a promise isn't accepted. */
export interface Store { change<T>(work: (tx: Tx) => T extends Promise<unknown> ? never : T): T; read<T>(work: (tx: Readonly<Tx>) => T): T; /** A consistent copy for the backup. */ snapshot(to: string): Promise<void> }
export interface Table<Row extends { id: string }> { get(id: Row["id"]): Row | undefined; find(where: Partial<Row>, page?: { next?: string; limit: number }): Row[]; add(row: Row): void; /** False if the row changed meanwhile. */ replace(row: Row, was: Row): boolean; remove(id: Row["id"]): void }
/** Each table has one service that writes it. Others ask that service. */
export interface Tx {
  table<Row extends { id: string }>(name: string): Table<Row>;
  jobs: { add(job: c.Job & { key: string; notBefore?: c.Time }): void; take(now: c.Time, seconds: number): { id: string; lease: string; job: c.Job } | undefined; done(id: string, lease: string): boolean };
  events: { add(event: { about: string; is: string; data: unknown; by: c.Actor }): number };
  /** True once, false for ever after: one event starts one run. */
  claim(startKey: string, run: string): boolean;
  searchKnowledge(words: string, project: c.ProjectId | undefined, limit: number): c.KnowledgeId[];
}

/** The machine that runs steps. Docker now, other machines and Kubernetes later. */
export type Backend = RunnerRequests;

export type DriverFacts = { hosts: { run: string[]; signIn: string[] }; image: string; loginCommand: string[]; sharedLogin: boolean; canBeMainAgent: boolean };
/** The server's half of an agent: what to start and how to read short answers. The conversation itself runs in the shim (agents.ts). */
export interface AgentCatalog {
  list(): c.AgentName[]; facts(agent: c.AgentName): DriverFacts;
  question(agent: c.AgentName, about: "models" | "account"): { command: string[]; read(output: string): c.Result<unknown> };
}

export type Incoming = { source: "http" | "github" | "gitlab" | "gmail"; deliveryId?: string; objectKey?: string; kind: string; at: c.Time; fields: Record<string, unknown>; authors: { id: string; edited?: boolean }[] };
/** Where events come from. */
export interface EventSource { source: Incoming["source"]; verify(raw: { headers: Record<string, string>; body: Uint8Array }, secret: string): c.Result<Incoming>; /** What was missed while the app was off. */ missed(since: string): Promise<c.Result<{ events: Incoming[]; cursor: string }>> }
/** Where code lives. */
export interface CodeHost {
  repository(url: string): Promise<c.Result<{ id: string }>>; commitOf(pr: string): Promise<c.Result<{ commit: string; sourceRepository: string }>>; canWrite(repository: string, author: string): Promise<boolean>;
  /** Carries the run's marker, so a repeat updates instead of adding. */
  comment(on: string, text: string, marker: string): Promise<c.Result<null>>;
}
/** Where people are reached. Only direct messages. */
export interface Channel {
  name: "telegram" | "slack" | "email" | "push"; canAnswer: ("question" | "permission" | "approval")[];
  send(to: string, message: { text: string; buttons: { label: string; id: string }[]; link?: string }): Promise<c.Result<{ messageId: string }>>;
  update(messageId: string, text: string): Promise<void>;
  listen(got: (message: { id: string; from: string; text?: string; button?: string; replyTo?: string }) => Promise<void>): { close(): Promise<void> };
}

/** Encrypts and masks. Only the vault ever holds the master key. */
export interface Vault { seal(value: string): Uint8Array; open(sealed: Uint8Array): string; mask(text: string, secrets: c.SecretId[]): string; recoveryKey(): string }
export interface Files { save(id: c.FileId, data: AsyncIterable<Uint8Array>): Promise<{ hash: string; size: number }>; read(id: c.FileId, from?: number): AsyncIterable<Uint8Array>; append(id: c.FileId, data: Uint8Array): Promise<void>; remove(id: c.FileId): Promise<void> }
export interface Clock { now(): c.Time; newId(): string }
export type Ports = { store: Store; backend: Backend; agents: AgentCatalog; sources: EventSource[]; code: CodeHost[]; channels: Channel[]; vault: Vault; files: Files; clock: Clock; shims: Map<c.ExecutionId, ShimLine> };
