import { z } from "zod";
import type { KnowledgeId, ProjectId, RunId, Time } from "./base";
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
export const memoryState = z.enum(["suggested", "in_use", "rejected", "retired"]);
export type MemoryState = z.infer<typeof memoryState>;
export type Memory = MemoryText & {
  id: KnowledgeId;
  project: ProjectId | null;
  kind: "lesson";
  state: MemoryState;
  version: number;
  origin?: { run: RunId; step: StepName };
  reason?: string;
};
export type MemoryVersion = MemoryText & { version: number; createdAt: Time };
export type MemoryDetail = Memory & { versions: MemoryVersion[] };
export type MemoryBasis = { id: KnowledgeId; version: number };
export type MemorySnapshot = { hash: string; index?: string; entries: (MemoryBasis & { title: string; project: ProjectId | null })[] };
