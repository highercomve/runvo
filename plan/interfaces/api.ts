// Layer 2, a contract: everything a client can ask of the server. The server implements this list, the client is derived from it. Nothing here is a secret's value.
import type * as c from "./core";

export type ProjectView = { id: c.ProjectId; name: string; paused: boolean; running: number; asks: number };
export type PipelineView = { id: c.PipelineId; project: c.ProjectId; name: string; on: boolean; version: number; lastRun?: RunLine; savedInputs: { name: string; values: Record<string, c.Value>; complete: boolean }[] };
export type RunLine = { id: c.RunId; pipeline: c.PipelineId; name: string; state: c.RunState; startedBy: string; begin: c.Time; end?: c.Time; trust: c.Trust };
export type StepView = { name: c.StepName; attempt?: c.AttemptId; state: c.AttemptState | "waiting"; reason?: string; begin?: c.Time; end?: c.Time; model?: string; calls?: number; continuedAnyway: boolean; executions: c.ExecutionId[] };
/** `basis` names what the page showed. A button sends it back, and the server refuses if the run has moved on. */
export type RunView = RunLine & { version: number; compiled: c.Compiled; inputs: Record<string, c.Value>; steps: StepView[]; buttons: c.Button[]; basis: string };
export type Ask = { id: c.AskId; run?: c.RunId; step?: c.StepName; kind: "question" | "permission" | "approval" | "work_limit" | "finish" | "knowledge" | "start" | "sign_in" | "unclear"; title: string; text: string; choices?: string[]; until?: c.Time; basis: string };
export type Choice = { id: string; name: string; description?: string; efforts?: string[] };
export type AgentView = { login: c.LoginId; agent: c.AgentName; account?: string; state: "ready" | "signed_out" | "quota" | "checking"; slots: number; until?: c.Time };
export type TriggerView = { id: c.TriggerId; pipeline: c.PipelineId; kind: "http" | "github" | "gitlab" | "gmail" | "schedule"; on: boolean; settings: Record<string, unknown>; nextAt?: c.Time; problem?: string };
export type ConnectionView = { id: string; kind: "github" | "gitlab" | "gmail" | "telegram" | "slack" | "tool" | "secret"; name: string; state: "works" | "broken" | "unchecked"; usedBy: c.PipelineId[] };
export type MessagePart = { is: "text"; markdown: string } | { is: "activity"; activity: c.Activity } | { is: "run"; run: c.RunId } | { is: "ask"; ask: c.AskId } | { is: "proposal"; id: c.ProposalId; action: c.Action; shown: string; needs: c.Verdict; basis: string };
export type Message = { id: string; from: "person" | "agent"; via: c.Entry; at: c.Time; parts: MessagePart[] };
export type Conversation = { id: c.ConversationId; title: string; kind: "normal" | "closed"; about?: { run?: c.RunId; pipeline?: c.PipelineId } };
/** A key for the CLI. It can never approve, permit, or read a secret, since a program on the computer could use it. */
export type KeyView = { id: string; name: string; may: "read" | "read_and_run"; projects: c.ProjectId[] | "all"; lastUsed?: c.Time };
export type Page<T> = { items: T[]; next?: string };
type Op<In, Out> = { in: In; out: Out };
type Of<T> = { project?: T; next?: string };

/** Every operation. A write also carries a `RequestId` made once per tap (client.ts), so sending it again changes nothing twice. */
export interface Operations {
  "project.list": Op<{}, ProjectView[]>; "project.save": Op<{ id?: c.ProjectId; name: string }, ProjectView>; "project.delete": Op<{ id: c.ProjectId }, null>;
  "pipeline.list": Op<Of<c.ProjectId>, Page<PipelineView>>; "pipeline.get": Op<{ id: c.PipelineId; version?: number }, PipelineView & { yaml: string }>;
  "pipeline.check": Op<{ project: c.ProjectId; yaml: string }, { problems: c.Problem[] }>;
  "pipeline.save": Op<{ project: c.ProjectId; id?: c.PipelineId; basedOn?: number; yaml: string }, PipelineView>; "pipeline.delete": Op<{ id: c.PipelineId }, null>;
  "pipeline.examples": Op<{}, { name: string; about: string; yaml: string }[]>; "pipeline.save_inputs": Op<{ id: c.PipelineId; name: string; values: Record<string, c.Value> | null }, PipelineView>;
  "start.now": Op<{ pipeline: c.PipelineId; inputs: Record<string, c.Value>; saved?: string }, { run?: c.RunId; waitsFor?: c.AskId }>;
  "start.held": Op<Of<c.ProjectId>, Page<{ id: string; trigger: c.TriggerId; about: string; at: c.Time }>>; "start.release": Op<{ ids: string[]; start: boolean }, null>;
  "run.list": Op<Of<c.ProjectId> & { pipeline?: c.PipelineId; state?: c.RunState }, Page<RunLine>>; "run.get": Op<{ id: c.RunId }, RunView>;
  "run.press": Op<{ id: c.RunId; button: c.ButtonName; step?: c.StepName; basis: string }, RunView>;
  "run.log": Op<{ execution: c.ExecutionId; from: number }, { lines: c.LogLine[]; next: number; over: boolean; missing?: string }>;
  "run.activity": Op<{ attempt: c.AttemptId; next?: string }, Page<c.Activity>>; "run.files": Op<{ id: c.RunId }, { id: c.FileId; step: c.StepName; name: string; size: number; preview: "text" | "image" | "none" }[]>;
  "inbox.list": Op<Of<c.ProjectId>, Page<Ask>>; "inbox.answer": Op<{ id: c.AskId; text: string }, null>; "inbox.permit": Op<{ id: c.AskId; allow: boolean; basis: string }, null>;
  "inbox.approve": Op<{ id: c.AskId; approve: boolean; comment?: string; basis: string }, null>; "inbox.allow_more_work": Op<{ id: c.AskId; goOn: boolean }, null>;
  "agent.list": Op<{}, AgentView[]>; "agent.choices": Op<{ login: c.LoginId; askAgain?: boolean }, { models: Choice[]; at: c.Time }>;
  "agent.sign_in": Op<{ agent: c.AgentName; login?: c.LoginId }, { terminal: string }>; "agent.sign_out": Op<{ login: c.LoginId }, null>;
  "agent.save": Op<{ project: c.ProjectId; name: string; fields: Partial<c.AgentStep> }, { name: string; version: number }>;
  "trigger.list": Op<Of<c.ProjectId>, Page<TriggerView>>; "trigger.save": Op<Omit<TriggerView, "id" | "nextAt" | "problem"> & { id?: c.TriggerId }, TriggerView>; "trigger.delete": Op<{ id: c.TriggerId }, null>; "trigger.switch": Op<{ id: c.TriggerId; on: boolean }, TriggerView>;
  "connection.list": Op<{}, ConnectionView[]>; "connection.save": Op<{ id?: string; kind: ConnectionView["kind"]; name: string; settings: Record<string, unknown> }, ConnectionView>; "connection.test": Op<{ id: string }, ConnectionView>; "connection.delete": Op<{ id: string }, null>;
  "secret.save": Op<{ project?: c.ProjectId; name: string; value: string }, ConnectionView>; "secret.delete": Op<{ id: c.SecretId }, null>; "tool.sign_in": Op<{ tool: string }, { terminal: string }>;
  "knowledge.search": Op<{ project?: c.ProjectId; words?: string; state?: c.KnowledgeState; next?: string }, Page<c.KnowledgeEntry>>; "knowledge.get": Op<{ id: c.KnowledgeId }, c.KnowledgeEntry & { uses: number; helped: number; wrong: number; links: { to: c.KnowledgeId; how: string }[] }>;
  "knowledge.save": Op<{ id?: c.KnowledgeId; basedOn?: number; entry: Omit<c.KnowledgeEntry, "id" | "state" | "version"> }, c.KnowledgeEntry>; "knowledge.decide": Op<{ ids: c.KnowledgeId[]; decision: c.KnowledgeDecision; reason?: string }, null>; "knowledge.link": Op<{ from: c.KnowledgeId; to: c.KnowledgeId; how: string }, null>;
  "chat.list": Op<{ next?: string }, Page<Conversation>>; "chat.open": Op<{ id: c.ConversationId } | { kind: "normal" | "closed"; about?: Conversation["about"] }, Conversation & { messages: Message[] }>;
  "chat.send": Op<{ to: c.ConversationId; text: string }, Message>; "chat.stop_turn": Op<{ id: c.ConversationId }, null>; "chat.decide_proposal": Op<{ id: c.ProposalId; approve: boolean; basis: string }, null>;
  "person.me": Op<{}, { id: c.UserId; name: string; entry: c.Entry }>; "person.sign_in": Op<{ password: string } | { passkey: unknown }, null>; "person.sign_out": Op<{ everywhere?: boolean }, null>; "person.pair": Op<{ with: "telegram" | "slack" }, { code: string; until: c.Time }>;
  "person.keys": Op<{}, KeyView[]>; "person.make_key": Op<Omit<KeyView, "id" | "lastUsed">, { key: string; view: KeyView }>; "person.revoke_key": Op<{ id: string }, null>;
  "system.status": Op<{}, { version: string; api: number; paused?: { until?: c.Time; note?: string }; locked?: string; problems: c.Problem[] }>; "system.pause": Op<{ project?: c.ProjectId; on: boolean; until?: c.Time; note?: string }, null>; "system.stop_everything": Op<{}, null>;
  "system.settings": Op<{}, Record<string, unknown>>; "system.save_settings": Op<Record<string, unknown>, null>; "system.backup": Op<{}, { file: c.FileId }>; "system.audit": Op<{ next?: string }, Page<{ at: c.Time; who: string; action: c.Action; about: string }>>;
}

/** Doesn't compile if an action has no description here, or one is described that `Action` doesn't name. */
export type Complete<T extends [never, never] = [Exclude<c.Action, keyof Operations>, Exclude<keyof Operations, c.Action>]> = T;

/** What the server tells open pages by itself. Each has a number, so a client that was away gets what it missed, or `start_over`. */
export type LiveEvent = { number: number } & (
  | { is: "run"; run: RunView } | { is: "log"; execution: c.ExecutionId; lines: c.LogLine[] } | { is: "activity"; attempt: c.AttemptId; activity: c.Activity }
  | { is: "asks"; open: number } | { is: "message"; conversation: c.ConversationId; message: Message } | { is: "changed"; what: "projects" | "pipelines" | "agents" | "triggers" | "connections" | "knowledge" | "system" } | { is: "start_over" });
export type Topic = { run: c.RunId } | { log: c.ExecutionId } | { activity: c.AttemptId } | { conversation: c.ConversationId } | "overview";
