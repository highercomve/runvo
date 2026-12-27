// The runner's own modules. It is the only program with the Docker socket. It answers `RunnerRequests` of protocol.ts.
import type * as c from "./core";
import type { LaunchSpec } from "./protocol";

export type JournalRow = { execution: c.ExecutionId; key: string; epoch: number; state: "unknown" | "created" | "start_sent" | "fenced_never" | "fenced_started"; containerId?: string; outcome?: string };
/** `runner.db`. Written before Docker is asked. */
export interface Journal { row(execution: c.ExecutionId): JournalRow | undefined; write(row: JournalRow): void; epoch(owner: string): number; open(): JournalRow[] }
/** One queue for everything that can start or forbid a start. */
export interface Gate { through<T>(work: () => Promise<T>): Promise<T>; atBoot(): Promise<void> }
export type ContainerFacts = { id: string; state: "created" | "running" | "exited" | "missing"; started: boolean; exit?: number; endedAt?: c.Time };
/** Docker's Engine API, only what we use. The template is built here, never taken from a request. */
export interface Containers { create(spec: LaunchSpec): Promise<string>; start(id: string): Promise<void>; signal(id: string, how: "term" | "kill"): Promise<void>; look(id: string): Promise<ContainerFacts>; remove(id: string): Promise<void>; log(id: string, from: number): AsyncIterable<c.LogLine> }
export interface Images { fetch(name: string): Promise<{ digest: string }>; allow(digests: string[]): void; allowed(digest: string): boolean }
export interface Networks { make(execution: c.ExecutionId, hosts: string[] | "any_public"): Promise<{ name: string }>; remove(execution: c.ExecutionId): Promise<void> }
/** Files that steps wrote. Read only when quiet, no links followed. */
export interface StepFiles { prepare(execution: c.ExecutionId, from: c.FileId | "empty"): Promise<void>; publish(execution: c.ExecutionId, as: c.FileId): Promise<{ hash: string }>; remove(files: c.FileId[]): Promise<void>; free(): Promise<number> }
