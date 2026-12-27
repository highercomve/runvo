// Layer 5, server side: what the app does. Pages, triggers, bots, the CLI and the main agent all end up here, so a rule holds for all of them.
import type * as c from "./core";
import type { LiveEvent, Operations, Topic } from "./api";
import type { Incoming, Tx } from "./ports";

type Of<Group extends string> = Extract<c.Action, `${Group}.${string}`>;
/** A module answers all operations of its groups. A missing one doesn't compile. */
export type Handles<Group extends string> = { [A in Of<Group>]: (who: c.Caller, input: Operations[A]["in"], request: c.RequestId) => Promise<c.Result<Operations[A]["out"]>> };

/** The one way in: checks sign-in, input and access, then calls the module, then writes the audit row. */
export interface Door { handle<A extends c.Action>(who: c.Caller, action: A, input: unknown, request: c.RequestId): Promise<c.Result<Operations[A]["out"]>> }

export interface Projects extends Handles<"project"> {}
export interface Pipelines extends Handles<"pipeline"> { compiled(id: c.PipelineId, version?: number): c.Result<{ compiled: c.Compiled; version: number; images: string[] }> }
export type StartRequest = { pipeline: c.PipelineId; inputs: Record<string, c.Value>; by: c.Actor; startKey: string; origin: c.Origin; tapped: boolean };
/** From "something wants a run" to a run or a refusal: inputs, commit, trust, approval, pause, waiting line. */
export interface Starts extends Handles<"start"> { request(tx: Tx, start: StartRequest): c.Result<{ run?: c.RunId; ask?: c.AskId; held?: true }> }
/** The engine. The only one that writes runs, attempts and executions; decides nothing itself but asks `RunRules`. */
export interface Runs extends Handles<"run"> { create(tx: Tx, start: StartRequest, compiled: c.Compiled, trust: c.Trust): c.RunId; apply(tx: Tx, run: c.RunId, event: c.RunEvent): c.Result<null>; /** At boot, regularly, and after losing the runner. */ reconcile(): Promise<void>; stopAll(tx: Tx): void }
/** Everything that waits for a person, whatever asked. */
export interface Inbox extends Handles<"inbox"> { ask(tx: Tx, ask: { run?: c.RunId; attempt?: c.AttemptId; kind: string; text: string; choices?: string[]; mayAnswer: c.UserId[]; until?: c.Time }): c.AskId; close(tx: Tx, ask: c.AskId, why: "answered" | "expired" | "cancelled"): void }
/** Agent logins, slots, quota, model lists, and the live line to each shim. */
export interface Agents extends Handles<"agent"> { slot(tx: Tx, agent: c.AgentName, attempt: c.AttemptId): { login: c.LoginId; folder: string } | undefined; release(tx: Tx, attempt: c.AttemptId): void; follow(attempt: c.AttemptId, execution: c.ExecutionId): Promise<void> }
export interface Triggers extends Handles<"trigger"> { arrived(trigger: c.TriggerId, event: Incoming): c.Result<null>; /** Schedules that are due. */ due(now: c.Time): void }
export interface Connections extends Handles<"connection" | "secret" | "tool"> { forStep(tx: Tx, project: c.ProjectId, names: string[], trust: c.Trust): c.Result<{ id: c.SecretId; version: number; as: string }[]> }
export interface Knowledge extends Handles<"knowledge"> { forStep(project: c.ProjectId, about: string): c.KnowledgeEntry[]; tool(attempt: c.AttemptId, call: string, input: unknown): Promise<c.Result<unknown>> }
/** Conversations with the main agent, and its control tools. */
export interface Chat extends Handles<"chat"> { message(conversation: c.ConversationId, from: c.Caller, messageId: string, text: string): c.Result<null>; tool(conversation: c.ConversationId, action: c.Action, input: unknown): Promise<c.Result<unknown>> }
export interface People extends Handles<"person"> { callerOf(proof: { cookie?: string; key?: string; paired?: { channel: string; account: string } }, listener: "private" | "public_app" | "local"): c.Result<c.Caller> }
export interface System extends Handles<"system"> { pausedAt(project: c.ProjectId, at: c.Time): boolean }
/** Tells people through their channels, once each, and updates copies that are answered. */
export interface Notifier { tell(tx: Tx, who: c.UserId, about: { ask?: c.AskId; run?: c.RunId; text: string }): void }
/** Tells open pages. Reads the saved events, so nothing is announced that a crash could take back. */
export interface Live { follow(who: c.Caller, topics: Topic[], after?: number): AsyncIterable<LiveEvent> }
