import { z } from "zod";
import type { AgentUse } from "./agents";
import { type ExecutionId, id, type KnowledgeId } from "./base";
import type { LogLine } from "./later";
import { memoryText } from "./memories";

export const learningSettings = z.strictObject({
  on: z.boolean(),
  time: z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/),
  zone: z.string().trim().min(1).max(100),
  choice: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("default") }),
    z.strictObject({ kind: z.literal("list"), name: z.string().min(1).max(120) }),
    z.strictObject({ kind: z.literal("saved"), name: z.string().min(1).max(120) }),
    z.strictObject({
      kind: z.literal("agent"),
      agent: z.string().min(1).max(120),
      model: z.string().trim().min(1).max(120).optional(),
    }),
  ]),
});

export type LearningSettings = z.infer<typeof learningSettings>;

export type LearningResult = {
  at: number;
  id?: ExecutionId;
  state: "running" | "done" | "skipped" | "failed";
  runs: number;
  used?: AgentUse;
  suggestions: { id: KnowledgeId; title: string }[];
  reason?: string;
};

export type LearningView = {
  settings: LearningSettings;
  defaultList?: string;
  nextAt?: number;
  last?: LearningResult;
  lastRunAt?: number;
  lastRun?: LearningResult;
};

export type LearningLog = { result: LearningResult; zone: string; log: LogLine[]; note?: string };

const run = id<"run">();
const lesson = id<"knowledge">();

export const learningAnswer = z.strictObject({
  suggestions: z
    .array(
      z.discriminatedUnion("type", [
        z.strictObject({
          type: z.literal("lesson"),
          ...memoryText.shape,
          kind: z.enum(["lesson", "how-to", "decision", "pitfall", "preference"]),
          runs: z.array(run).min(1).max(12),
        }),
        z.strictObject({ type: z.literal("double"), lessons: z.tuple([lesson, lesson]) }),
        z.strictObject({ type: z.literal("contradiction"), lessons: z.tuple([lesson, lesson]) }),
      ]),
    )
    .max(5),
});
