// What Claude Code 2.1.358 writes with `--output-format stream-json`. Only the fields that we use; a wrong type counts as absent, so that a new version can't stop us.
import { z } from "zod";

const maybe = <T extends z.ZodType>(type: T) => type.optional().catch(undefined);
const text = maybe(z.string());
const block = z.object({
  type: z.string(),
  id: text,
  name: text,
  text,
  thinking: text,
  tool_use_id: text,
  input: z.unknown().optional(),
  content: z.unknown().optional(),
  is_error: maybe(z.boolean()),
});
export type Block = z.infer<typeof block>;

export const message = z.object({
  type: z.string(),
  subtype: text,
  uuid: text,
  parent_tool_use_id: text,
  isReplay: maybe(z.boolean()),
  message: maybe(z.object({ content: z.union([z.string().transform((text): Block[] => [{ type: "text", text }]), z.array(block)]) })),
  /** Of an answer that Claude Code wrote itself because the provider gave an error. */
  is_api_error_message: maybe(z.boolean()),
  // control_request, control_cancel_request, control_response
  request_id: text,
  request: maybe(z.object({ subtype: z.string(), tool_name: text, display_name: text, tool_use_id: text, input: z.unknown().optional() })),
  response: maybe(z.object({ request_id: z.string(), response: z.unknown().optional() })),
  rate_limit_info: maybe(z.object({ status: text, resetsAt: maybe(z.number()) })),
  // system
  attempt: maybe(z.number()),
  error_status: maybe(z.number()),
  // result
  is_error: maybe(z.boolean()),
  api_error_status: maybe(z.number()),
  api_error: text,
  terminal_reason: text,
  result: text,
  errors: maybe(z.array(z.string())),
  user_message_uuids: maybe(z.array(z.string())),
  usage: maybe(z.looseObject({ input_tokens: maybe(z.number()), cache_read_input_tokens: maybe(z.number()), cache_creation_input_tokens: maybe(z.number()), output_tokens: maybe(z.number()) })),
});
export type Message = z.infer<typeof message>;

/** The answer to `initialize`. */
export const greeting = z.object({ models: maybe(z.array(z.object({ value: z.string(), resolvedModel: text }))) });

export function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
/** A log can have other lines around the JSON that we asked for. */
export function jsonIn<T>(output: string, type: z.ZodType<T>): T | undefined {
  for (const piece of [output, output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1), ...output.split("\n")]) {
    const found = type.safeParse(parse(piece));
    if (found.success) return found.data;
  }
}
/** Whole lines out of pieces of bytes. */
export async function* linesOf(pieces: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const piece of pieces) {
    const lines = (rest + decoder.decode(piece, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    yield* lines;
  }
  if (rest) yield rest;
}
