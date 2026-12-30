import { z } from "zod";
import type { KnowledgeId, ProjectId, RunId, Time } from "./base";
import type { IdeaAnswer } from "./ideas";
import { type KnowledgeDecision, type KnowledgeKind, knowledgeState, type Source } from "./later";
import type { StepName } from "./pipeline";
import type { Actor } from "./runs";

const breaks = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const singleLine = (limit: number) =>
  z
    .string()
    .min(1)
    .max(limit)
    .refine((text) => !!text.trim() && !breaks.test(text));

export const memoryText = z.strictObject({
  title: singleLine(120),
  appliesWhen: singleLine(300),
  body: z
    .string()
    .min(1)
    .max(4000)
    .refine((text) => !!text.trim()),
});

export type MemoryText = z.infer<typeof memoryText>;
export const memoryState = knowledgeState;
export type MemoryState = z.infer<typeof memoryState>;

export type Memory = MemoryText & {
  id: KnowledgeId;
  project: ProjectId | null;
  kind: KnowledgeKind;
  topic?: string;
  learning?: { id: string; runs: number };
  fromInternet?: true;
  sources?: Source[];
  proposal?: {
    action: string;
    before: MemoryText;
    targetProject?: ProjectId | null;
    otherTitle?: string;
    reason: string;
  };
  state: MemoryState;
  version: number;
  origin?: { run: RunId; step: StepName };
  reason?: string;
  suggestionReason?: string;
  lastUsed?: Time | null;
  wrongReports?: { id: string; run: RunId; sentence: string }[];
};

export type MemoryVersion = MemoryText & {
  version: number;
  createdAt: Time;
  actor: Actor;
  run?: RunId;
  step?: StepName;
  reason?: string;
};

type MemoryHistoryDecision = {
  id: string;
  version: number;
  decision: KnowledgeDecision | "edit";
  actor: Actor;
  at: Time;
  reason?: string;
};

export type MemoryDetail = Omit<Memory, "sources"> & {
  sources: (Source & { id: string; seenAt: Time })[];
  links: {
    id: KnowledgeId;
    title: string;
    relation: "supports" | "contradicts" | "part_of" | "replaces" | "led_to";
    incoming: boolean;
  }[];
  uses: {
    id: string;
    run: RunId;
    step: StepName;
    version: number;
    how: "given" | "searched";
    at: Time;
    verdict?: "helped" | "not_needed" | "wrong";
    sentence?: string;
  }[];
  versions: MemoryVersion[];
  decisions: MemoryHistoryDecision[];
  ideaAnswers?: IdeaAnswer[];
  proposals?: {
    id: KnowledgeId;
    version: number;
    action:
      | "edit"
      | "wrong"
      | "double"
      | "replaces"
      | "supports"
      | "contradicts"
      | "part_of"
      | "confirm"
      | "feedback";
    actor: Actor;
    at: Time;
    reason: string;
    otherTitle?: string;
    decisions: MemoryHistoryDecision[];
  }[];
};

export type MemoryBasis = { id: KnowledgeId; version: number };

export type MemorySnapshot = {
  hash: string;
  index?: string;
  entries: (MemoryBasis & { title: string; project: ProjectId | null })[];
};
