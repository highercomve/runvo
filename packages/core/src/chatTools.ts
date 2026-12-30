import { z } from "zod";

export const ownerQuestions = z.strictObject({
  questions: z
    .array(
      z.strictObject({
        question: z.string().trim().min(1).max(1000),
        choices: z
          .array(
            z.strictObject({
              label: z.string().trim().min(1).max(120),
              explanation: z.string().trim().min(1).max(240),
              recommended: z.literal(true).optional(),
            }),
          )
          .min(2)
          .max(4)
          .refine((choices) => choices.filter((choice) => choice.recommended).length <= 1 && new Set(choices.map(({ label }) => label)).size === choices.length),
        multiple: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(4),
});

const operation = z.string().min(1).max(120);
const args = z.record(z.string(), z.unknown()).optional();
export const mainTools = {
  runvo_overview: { description: "See projects, pipelines, recent runs and what is paused. Use this first.", input: z.strictObject({}) },
  runvo_find: { description: "Find Runvo operations by words and see their input schema.", input: z.strictObject({ words: z.string().max(200).optional(), offset: z.int().min(0).optional() }) },
  runvo_read: {
    description: "Read from Runvo using an operation from runvo_find. For run.inspect, wait can be up to 50 seconds.",
    input: z.strictObject({ operation, args, wait: z.int().min(1).max(50).optional(), offset: z.int().min(0).optional() }),
  },
  runvo_change: { description: "Request a Runvo change using an operation from runvo_find. End your turn when the owner needs to decide.", input: z.strictObject({ operation, args }) },
  ask_owner: { description: "Ask the owner one to four questions. End your turn after the card is saved. The answer starts a new turn.", input: ownerQuestions },
};
