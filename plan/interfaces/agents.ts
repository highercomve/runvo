// Runs inside the container, in the shim: one driver per agent CLI turns its own language into ours.
import type * as c from "@runvo/core";
import type { ShimEvent } from "@runvo/protocol";

type Said<E> = E extends { number: number; at: number } ? Omit<E, "number" | "at"> : never;
export type StartOptions = { session?: string; model?: string; effort?: string; folder: string; tools: { name: string; socket: string }[]; permissions: "allow" | "ask" };
/** The one interface a new CLI needs. */
export interface AgentDriver { agent: c.AgentName; start(options: StartOptions): Promise<AgentSession> }
export interface AgentSession {
  events: AsyncIterable<Said<ShimEvent>>;
  send(text: string): Promise<void>; decide(ask: c.AskId, allow: boolean): Promise<{ taken: boolean }>; interrupt(): Promise<void>;
  /** Null if the CLI can't save what happened so far. */
  save(): Promise<{ session: string; file: string } | null>; close(): Promise<void>;
}
