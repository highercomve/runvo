import { z } from "zod";

export type Id<Kind extends string> = string & { readonly kind: Kind };
/** Ids are UUIDv7. They are always given to `core`, never made there. */
export const id = <Kind extends string>() => z.uuid() as unknown as z.ZodType<Id<Kind>>;
export type ProjectId = Id<"project">;
export type PipelineId = Id<"pipeline">;
export type RunId = Id<"run">;
export type AttemptId = Id<"attempt">;
export type ExecutionId = Id<"execution">;
export type UserId = Id<"user">;
/** Made once per tap by a client, so that sending again changes nothing twice. */
export type RequestId = Id<"request">;
export type AskId = Id<"ask">;
export type LoginId = Id<"login">;
export type SecretId = Id<"secret">;
export type FileId = Id<"file">;
export type ConversationId = Id<"conversation">;
export type TriggerId = Id<"trigger">;
export type KnowledgeId = Id<"knowledge">;
export type ProposalId = Id<"proposal">;
/** Milliseconds since 1970, always given to `core`. */
export type Time = number;
/** Time and ids for a calculation: `core` never reads a clock. */
export type Given = { now: Time; newId: () => string; nobodyToAsk?: boolean };

export const problem = z.object({
  code: z.enum([
    "invalid",
    "not_found",
    "not_allowed",
    "signed_out",
    "changed_meanwhile",
    "matching_start",
    "paused",
    "locked",
    "unavailable",
  ]),
  text: z.string(),
  url: z.string().optional(),
  at: z
    .object({
      step: z.string().optional(),
      field: z.string().optional(),
      line: z.number().optional(),
    })
    .optional(),
});

/** What went wrong, in words for a person. Expected problems are values, never exceptions. */
export type Problem = z.infer<typeof problem>;
export type Result<T> = { ok: true; value: T } | { ok: false; problems: Problem[] };
export const ok = <T>(value: T): Result<T> => ({ ok: true, value });

export const refuse = (
  code: Problem["code"],
  text: string,
  at?: Problem["at"],
): { ok: false; problems: Problem[] } => ({
  ok: false,
  problems: [{ code, text, ...(at && { at }) }],
});
