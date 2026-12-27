// The line between the server and a working agent (M2a). It can still change.
import type * as c from "@runvo/core";

/** Commands have ids; the shim keeps its decision for each and repeats it. */
export type ShimCommand = { id: string } & (
  | { do: "message"; text: string }
  | { do: "decide"; ask: c.AskId; allow: boolean }
  | { do: "checkpoint" }
  | { do: "finish" }
  | { do: "interrupt" }
  | { do: "allow_calls"; more: number }
  | { do: "confirm"; upTo: number }
);
export type ShimEvent = { number: number; at: c.Time } & (
  | { is: "ready"; session?: string }
  | { is: "handed"; message: string }
  | { is: "turn_ended"; how: "normal" | "error" | "quota" | "sign_in" | "interrupted"; until?: c.Time; text?: string }
  | { is: "activity"; activity: c.Activity }
  | { is: "asks"; ask: c.AskId; kind: "question" | "permission" | "work_limit"; text: string; choices?: string[] }
  | { is: "knowledge"; call: string; input: unknown }
  | { is: "checkpointed"; hash: string }
  | { is: "finished"; output: string }
);
export interface ShimLine {
  send(command: ShimCommand): Promise<{ done: true } | { done: false; why: "too_late" | "turn_active" | "open_question" }>;
  events(after: number): AsyncIterable<ShimEvent>;
  close(): void;
}
