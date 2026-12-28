// Types of later milestones (agent steps M2a, knowledge M2c). They can still change.
import { z } from "zod";
import type { KnowledgeId, ProjectId, Result, Time } from "./base";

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

export type LogLine = { at: Time; stream: "out" | "err"; text: string; position: number; lineEnd?: boolean };
