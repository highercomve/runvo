// What agy 1.6.4 writes as an ACP server (`agy acp`). Only the fields that we use; a wrong type
// counts as absent, so that a new version can't stop us.
import { z } from "zod";

const maybe = <T extends z.ZodType>(type: T) => type.optional().catch(undefined);
const text = maybe(z.string());

const tool = {
  toolCallId: text,
  name: text,
  status: text,
  kind: text,
  args: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
};

export const toolCall = z.object(tool);
export type ToolCall = z.infer<typeof toolCall>;

export const update = z.object({
  sessionUpdate: z.string(),
  messageId: text,
  content: z.unknown().optional(),
  ...tool,
});

export type Update = z.infer<typeof update>;

const id = z.union([z.string(), z.number()]);

export const message = z.object({
  id: maybe(id),
  method: text,
  params: maybe(
    z.object({
      update: maybe(update),
      toolCall: maybe(toolCall),
      options: maybe(z.array(z.object({ optionId: z.string(), kind: z.string() }))),
    }),
  ),
  result: z.unknown().optional(),
  error: maybe(z.object({ code: z.number(), message: z.string() })),
});

export type Message = z.infer<typeof message>;

const choices = z.object({
  id: z.string(),
  options: z.array(z.object({ value: z.string(), name: z.string() })),
});

/** The answer to `session/new` and `session/load`. */
export const opened = z.object({
  sessionId: text,
  models: maybe(
    z.object({
      currentModelId: text,
      availableModels: z.array(z.object({ modelId: z.string(), name: z.string() })),
    }),
  ),
  configOptions: maybe(z.array(choices)),
});

/** The answer to `session/prompt`. */
export const ended = z.object({
  stopReason: z.string(),
  usage: maybe(
    z.looseObject({
      inputTokens: maybe(z.number()),
      cachedReadTokens: maybe(z.number()),
      outputTokens: maybe(z.number()),
    }),
  ),
});
