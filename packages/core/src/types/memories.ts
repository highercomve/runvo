import { z } from "zod";
import type { KnowledgeId, ProjectId, RunId, Time } from "./base";
import { type KnowledgeKind, knowledgeState, type Source } from "./later";
import type { StepName } from "./pipeline";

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
  sources?: Source[];
  proposal?: { action: string; before: MemoryText; targetProject?: ProjectId | null; otherTitle?: string; reason: string };
  state: MemoryState;
  version: number;
  origin?: { run: RunId; step: StepName };
  reason?: string;
};
export type MemoryVersion = MemoryText & { version: number; createdAt: Time };
export type MemoryDetail = Memory & { versions: MemoryVersion[] };
export type MemoryBasis = { id: KnowledgeId; version: number };
export type MemorySnapshot = { hash: string; index?: string; entries: (MemoryBasis & { title: string; project: ProjectId | null })[] };
