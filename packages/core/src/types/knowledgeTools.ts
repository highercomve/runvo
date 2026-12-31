import { z } from "zod";
import { id } from "./base";
import {
  knowledgeChange,
  knowledgeKind,
  knowledgeRelation,
  knowledgeSource,
  knowledgeVerdict,
} from "./later";
import { memoryText } from "./memories";

const entry = id<"knowledge">();
const words = z.string().trim().max(500);

const line = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((text) => !/[\r\n]/.test(text));

const note = {
  title: memoryText.shape.title,
  applies_when: memoryText.shape.appliesWhen,
  body: memoryText.shape.body,
};

export const knowledgeSearchInput = z.strictObject({
  words,
  kind: knowledgeKind.optional(),
  topic: words.optional(),
  rejected: z.boolean().optional(),
});

export const knowledgeOpenInput = z.strictObject({
  entry,
  section: z
    .enum(["body", "sources", "links", "history"])
    .optional()
    .describe("Use the section named in next to continue reading."),
  offset: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .optional()
    .describe("Use the offset returned for that section."),
});

export const knowledgeFeedbackInput = z.strictObject({
  entry,
  verdict: knowledgeVerdict,
  sentence: line,
});

export const knowledgeHistoryInput = z.strictObject({
  pipeline: words.optional(),
  step: words.optional(),
});

export const knowledgeRememberInput = z.strictObject({
  ...note,
  kind: knowledgeKind.optional(),
  topic: words.optional(),
  from_internet: z.boolean().optional(),
  reason: line.optional().describe("Why this is worth suggesting."),
  sources: z.array(knowledgeSource).max(8).optional(),
});

export const knowledgeChangeInput = z.strictObject({
  entry: entry.describe("The entry to edit or retire."),
  change: knowledgeChange,
  reason: line,
  other: entry
    .optional()
    .describe("For replaces, the approved entry to keep. For double, the matching entry."),
  title: note.title.optional(),
  applies_when: note.applies_when.optional(),
  body: note.body.optional(),
});

export const knowledgeLinkInput = z.strictObject({
  entry,
  other: entry,
  relation: knowledgeRelation,
  reason: line.optional(),
});
