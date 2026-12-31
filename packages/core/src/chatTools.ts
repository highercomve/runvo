import { z } from "zod";
import { id } from "./types/base";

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
          .refine(
            (choices) =>
              choices.filter((choice) => choice.recommended).length <= 1 &&
              new Set(choices.map(({ label }) => label)).size === choices.length,
          ),
        multiple: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(4),
});

const operation = z.string().min(1).max(120);
const args = z.record(z.string(), z.unknown()).optional();
export const CHAT_SECRET_WAIT = 300_000;
export const CHAT_SECRET_FOLDER = "/run/runvo-chat-secrets";

export const chatSecretName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,79}$/)
  .meta({ examples: ["GITHUB_TOKEN"] });

export const chatSecretField = z.strictObject({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,79}$/),
  label: z.string().trim().min(1).max(120).describe("What the owner should enter."),
  secret: z
    .boolean()
    .describe(
      "True for credentials such as tokens. False for an open field such as an email address.",
    ),
  optional: z.boolean().describe("Whether the owner can leave this field empty."),
});

export const saveChatSecret = z.strictObject({
  mode: z.literal("save").describe("Save the value in the vault with the owner’s approval."),
  name: chatSecretName,
  project: id<"project">(),
});

export const chatSecretDestination = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("once") }),
  saveChatSecret,
]);

export const chatSecretRequest = z.strictObject({
  purpose: z
    .string()
    .trim()
    .min(1)
    .max(600)
    .describe("What the agent will use the new credential for."),
  fields: z
    .array(chatSecretField)
    .min(1)
    .max(8)
    .refine((fields) => new Set(fields.map(({ name }) => name)).size === fields.length)
    .describe("One to eight distinct fields the owner fills in."),
  link: z
    .url({ protocol: /^https$/ })
    .max(1000)
    .refine(
      (link) => /^https:\/\//i.test(link) && !link.slice(8).split(/[/?#]/, 1)[0]?.includes("@"),
    )
    .optional()
    .describe("HTTPS page where the owner can create the credential."),
  destination: chatSecretDestination.describe("Where the owner is asked to send the value."),
});

export const chatSecretValues = z
  .array(
    z
      .string()
      .max(4096)
      .refine((value) => !value.includes("\0")),
  )
  .min(1)
  .max(8);

export type ChatSecretRequest = z.infer<typeof chatSecretRequest>;

export const mainTools = {
  runvo_overview: {
    description: "See projects, pipelines, recent runs and what is paused. Use this first.",
    input: z.strictObject({}),
  },
  runvo_find: {
    description: "Find Runvo operations by words and see their input schema.",
    input: z.strictObject({
      words: z.string().max(200).optional(),
      offset: z.int().min(0).optional(),
    }),
  },
  runvo_read: {
    description:
      "Read from Runvo using an operation from runvo_find. For run.inspect, wait can be up to 50 seconds.",
    input: z.strictObject({
      operation,
      args,
      wait: z.int().min(1).max(50).optional(),
      offset: z.int().min(0).optional(),
    }),
  },
  runvo_change: {
    description:
      "Request a Runvo change using an operation from runvo_find. End your turn when the owner needs to decide.",
    input: z.strictObject({ operation, args }),
  },
  request_secret: {
    description:
      "Ask the owner for a third-party credential using Runvo’s secure form. Never ask for a Runvo password or an existing saved value. Do not print supplied values or put them in chat or files. If the form is still open after five minutes, go on or end your turn.",
    input: chatSecretRequest,
  },
  ask_owner: {
    description:
      "Ask the owner one to four questions. End your turn after the card is saved. The answer starts a new turn.",
    input: ownerQuestions,
  },
};
