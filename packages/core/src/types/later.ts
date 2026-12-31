// Types of later milestones (agent steps M2a, knowledge M2c). They can still change.
import { z } from "zod";
import type { KnowledgeId, ProjectId, Result, Time } from "./base";

export const knowledgeKind = z.enum(["lesson", "finding", "decision", "how-to", "pitfall", "idea"]);
export type KnowledgeKind = z.infer<typeof knowledgeKind>;
export const knowledgeState = z.enum(["suggested", "in_use", "still_true", "rejected", "retired"]);
export type KnowledgeState = z.infer<typeof knowledgeState>;

export type Source = {
  kind: "link" | "run" | "commit" | "issue" | "file" | "person";
  ref: string;
  atCommit?: string;
  quote?: string;
};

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
  onSuggest(
    entry: Omit<KnowledgeEntry, "id" | "state" | "version">,
    openSuggestions: number,
    saveByItself: boolean,
  ): Result<KnowledgeState>;
  onDecide(state: KnowledgeState, decision: KnowledgeDecision): Result<KnowledgeState>;
}

export type LogLine = {
  at: Time;
  stream: "out" | "err";
  text: string;
  position: number;
  lineEnd?: boolean;
};

export const knowledgeMode = z.enum(["off", "read", "suggest"]);

export const knowledgeSource = z
  .strictObject({
    kind: z.enum(["link", "run", "commit", "issue", "file", "person"]),
    ref: z.string().trim().min(1).max(1000),
    at_commit: z
      .string()
      .regex(/^[a-f0-9]{7,64}$/i)
      .optional(),
    quote: z.string().max(500).optional(),
  })
  .refine(
    (source) => source.kind !== "file" || source.at_commit !== undefined,
    "A file source needs its commit.",
  );

export const knowledgeRelation = z.enum(["supports", "contradicts", "part_of"]);
export const knowledgeVerdict = z.enum(["helped", "not_needed", "wrong"]);
export const knowledgeChange = z.enum(["edit", "wrong", "double", "replaces"]);

export const knowledgeTool = z.enum([
  "search_knowledge",
  "read_knowledge",
  "ask_history",
  "knowledge_feedback",
  "remember",
  "suggest_change",
  "link_knowledge",
]);

export type KnowledgeTool = z.infer<typeof knowledgeTool>;

export const suggestsKnowledge = (tool: KnowledgeTool) =>
  tool === "remember" || tool === "suggest_change" || tool === "link_knowledge";
