// Types of later milestones (agent steps M2a, knowledge M2c). They can still change.
import { z } from "zod";
import type { AskId, KnowledgeId, ProjectId, Result, Time } from "./base";
import type { AttemptState, Ending } from "./runs";

export type Wait = { for: "permission" | "question" | "finish" | "sign_in" | "quota" | "work_limit"; ask?: AskId; until?: Time };
export type AgentFacts = {
  waits: Wait[];
  turn: "none" | "active" | "ended" | "cut_off";
  ready: boolean;
  messages: { id: string; state: "due" | "handed" | "applied" }[];
  inDoubt: string[];
  calls: number;
  callLimit: number;
};
/** One agent step: what it waits for and what it is told next. Follows agent.model.ts. */
export interface AgentRules {
  state(facts: AgentFacts, ending?: Ending): { state: AttemptState; reason?: string };
  next(facts: AgentFacts, ending: Ending | undefined, now: Time): "wait" | "send_messages" | "checkpoint" | "wake" | "interrupt" | "finish" | "ask_owner";
}

export const knowledgeKind = z.enum(["lesson", "finding", "decision", "how-to", "pitfall", "idea"]);
export type KnowledgeKind = z.infer<typeof knowledgeKind>;
export const knowledgeState = z.enum(["suggested", "in_use", "still_true", "rejected", "retired"]);
export type KnowledgeState = z.infer<typeof knowledgeState>;
export type Source = { kind: "link" | "run" | "commit" | "issue" | "file" | "person"; ref: string; atCommit?: string; quote?: string };
export type KnowledgeEntry = {
  id: KnowledgeId;
  project?: ProjectId;
  kind: KnowledgeKind;
  state: KnowledgeState;
  topic: string;
  title: string;
  appliesWhen: string;
  body: string;
  version: number;
  fromInternet: boolean;
  sources: Source[];
};
export type KnowledgeDecision = "approve" | "reject" | "still_true" | "retire";
/** Follows knowledge.model.ts. */
export interface KnowledgeRules {
  onSuggest(entry: Omit<KnowledgeEntry, "id" | "state" | "version">, openSuggestions: number, saveByItself: boolean): Result<KnowledgeState>;
  onDecide(state: KnowledgeState, decision: KnowledgeDecision): Result<KnowledgeState>;
}

export type ActivityKind = "message" | "thinking" | "tool_call" | "mcp_call" | "command" | "file_edit" | "search" | "subagent" | "permission" | "question" | "plan" | "usage" | "error" | "unknown";
/** One format for what any agent does. Drivers write it, the activity view draws it. */
export type Activity = { id: string; parent?: string; kind: ActivityKind; status: "running" | "done" | "failed"; title: string; begin: Time; end?: Time; input?: unknown; result?: unknown };
export type LogLine = { at: Time; stream: "out" | "err"; text: string; position: number };
