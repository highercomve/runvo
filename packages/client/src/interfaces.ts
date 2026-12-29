// The library that talks to the server. Knows no React and no browser. How requests travel: packages/api/src/web.ts
import type { LiveEvent, Operations, Topic } from "@runvo/api";
import type * as c from "@runvo/core";

/** What differs between a browser, a phone and a terminal. Each program brings its own small version. */
export interface Platform {
  request(path: string, options: { method: "GET" | "POST"; body?: string; headers?: Record<string, string> }): Promise<{ status: number; body: string }>;
  /** A file. Throws if the server refuses it; ending the loop stops the transfer. */
  download(path: string, headers: Record<string, string>): Promise<AsyncIterable<Uint8Array>>;
  /** The first item has empty `data` and says that the line is open. Ending the loop closes it. */
  stream(path: string, after: number | undefined): AsyncIterable<{ number: number; data: string }>;
  socket(path: string): Promise<{ send(data: Uint8Array | string): void; received: AsyncIterable<Uint8Array>; close(): void }>;
  /** Browser: the sign-in cookie, nothing is kept here. CLI: a file only its user can read. Phone: the key store. */
  keep: { get(name: string): Promise<string | undefined>; set(name: string, value: string | undefined): Promise<void> };
  online: { now(): boolean; changed(tell: (online: boolean) => void): () => void };
  newId(): string;
  now(): c.Time;
  after(milliseconds: number, work: () => void): () => void;
}

/** Something that has a value now and tells when it changes. React, a terminal or anything else can draw it. */
export interface Watched<T> {
  now(): T;
  changed(tell: () => void): () => void;
}
export type Loaded<T> = { is: "loading" } | { is: "ready"; value: T; old: boolean } | { is: "failed"; problems: c.Problem[] };

/** Ask once. A write is sent again after a lost connection with the same id, so it counts once. */
export interface Calls {
  call<A extends c.Action>(action: A, input: Operations[A]["in"], request?: string): Promise<c.Result<Operations[A]["out"]>>;
}
/** Ask and stay up to date. Two places that look at the same thing share one request. */
export interface Views {
  watch<A extends c.Action>(action: A, input: Operations[A]["in"]): Watched<Loaded<Operations[A]["out"]>> & { close(): void };
}
/** The live line: connects again, asks for what was missed, and renews the views after `start_over`. */
export interface LiveLine {
  follow(topics: Topic[], got: (event: LiveEvent) => void): () => void;
  state: Watched<"connected" | "connecting" | "offline">;
}
export interface Transfers {
  download(file: c.FileId): Promise<AsyncIterable<Uint8Array>>;
  downloadKnowledge(input: Operations["knowledge.export"]["in"]): Promise<AsyncIterable<Uint8Array>>;
  terminal(id: string): Promise<{ type(keys: Uint8Array): void; resize(columns: number, rows: number): void; shown: AsyncIterable<Uint8Array>; close(): void }>;
}
/** Which server, and signed in or not. Refuses a server whose API number it doesn't know. */
export interface Session {
  state: Watched<"unknown" | "signed_out" | "signed_in" | "update_needed">;
  signIn(proof: Operations["person.sign_in"]["in"] | { key: string }): Promise<c.Result<null>>;
  /** Still signed in if the server can't be reached. */
  signOut(options?: { everywhere?: boolean; device?: string }): Promise<c.Result<null>>;
}
export type Client = Calls & Views & { live: LiveLine; transfers: Transfers; session: Session };
export type MakeClient = (server: string, platform: Platform) => Client;
