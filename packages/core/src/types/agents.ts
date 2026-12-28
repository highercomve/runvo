import type { AskId, Given, Time } from "./base";
import type { AttemptState } from "./runs";

export type ActivityKind = "message" | "thinking" | "tool_call" | "mcp_call" | "command" | "file_edit" | "search" | "subagent" | "permission" | "question" | "plan" | "usage" | "error" | "unknown";
/** One format for what any agent does. Drivers write it, the activity view draws it. */
export type Activity = { id: string; parent?: string; kind: ActivityKind; status: "running" | "done" | "failed"; title: string; begin: Time; end?: Time; input?: unknown; result?: unknown };

/** The shim spool, read in order within one launch. */
export type AgentSpoolEvent = { number: number; at: Time } & (
  | { is: "ready"; session?: string; model?: string }
  | { is: "turn_began"; turn: number; message?: string }
  | {
      is: "turn_ended";
      turn: number;
      how: "normal" | "error" | "quota" | "sign_in" | "work_limit";
      until?: Time;
      reason?: string;
      text?: string;
      calls: { total: number; open: string[]; failed: string[] };
    }
  | { is: "activity"; activity: Activity }
  | { is: "asks"; ask: AskId; kind: "question" | "permission"; text: string; choices?: string[] }
  | { is: "settled"; ask: AskId }
  | { is: "checkpointed" }
  | { is: "finished"; output: string }
);

export type AgentCommand =
  { id: string; do: "message"; text: string; moreCalls?: number } | { id: string; do: "decide"; ask: AskId; allow: boolean } | { id: string; do: "checkpoint" | "finish"; turn: number };

export type AgentMessage = {
  id: string;
  kind: "prompt" | "answer" | "continue" | "closed" | "warning" | "expired" | "call_warning";
  text: string;
  /** The question that this answers. */
  about?: string;
  state: "due" | "handed" | "applied" | "in_doubt" | "withdrawn";
};
export type Wait = {
  for: "permission" | "question" | "finish" | "sign_in" | "quota" | "work_limit";
  ask?: AskId;
  text: string;
  choices?: string[];
  until: Time;
  decision?: { allow: boolean; until: Time };
};
export type AgentEnding = { state: "failed" | "stopped" | "lost" | "replaced"; reason: string; force?: true; retry?: true };
export type AgentFacts = {
  box: "off" | "starting" | "ready";
  spool: number;
  turn: number;
  active: boolean;
  messages: AgentMessage[];
  waits: Wait[];
  requests: AskId[];
  inDoubt: { kind: "permission" | "call" | "turn"; text: string }[];
  command?: { wire: AgentCommand; messages: string[]; until?: Time };
  ending?: AgentEnding;
  result?: { output: string };
  /** Set when the shim confirms that it saved the session for a checkpoint. */
  checkpointed?: true;
  awaitTurn?: number;
  interrupting?: true;
  session?: string;
  model?: string;
  lastText?: string;
  lastActivity?: string;
  warn?: true;
  closed?: true;
  grant?: true;
  finishAllowed?: true;
  outputCheck?: { turn: number; valid: boolean };
  corrected?: true;
  goingOn: number;
  tryAt?: Time;
};
export type AgentSettings = { interactive: boolean; waitMs: number; onTimeout: "fail" | "continue"; callLimit?: number; checkOutput?: boolean };

export type AgentEvent =
  | { is: "launch" }
  | { is: "spool"; event: AgentSpoolEvent }
  /** Send only a refusal. The spool confirms successful commands. */
  | { is: "output_checked"; turn: number; valid: boolean }
  | { is: "command_refused"; id: string; why: "too_late" | "turn_active" | "newer_turn" }
  /** Send after the execution is quiet and the spool has been drained. */
  | { is: "gone"; spool: "read" | "unreadable"; ending?: AgentEnding; filesUnsafe?: true }
  | { is: "end"; ending: AgentEnding }
  | { is: "answer"; ask: AskId; text: string }
  | { is: "permission"; ask: AskId; allow: boolean }
  | { is: "work"; ask: AskId; goOn: boolean }
  | { is: "finish"; ask: AskId }
  /** The login works again. */
  | { is: "signed_in" }
  | { is: "checkpoint" }
  | { is: "time" };

export type AgentJob =
  | { do: "agent_check_output"; turn: number; text: string }
  | { do: "agent_command"; command: AgentCommand }
  | { do: "agent_open"; wait: Wait & { ask: AskId } }
  | { do: "agent_close"; ask: AskId; outcome: "answered" | "expired" | "cancelled" }
  | { do: "agent_time"; at: Time }
  | { do: "agent_stop" };

export interface AgentRules {
  begin(prompt: string, given: Given): AgentFacts;
  next(facts: AgentFacts, event: AgentEvent, settings: AgentSettings, given: Given): { facts: AgentFacts; jobs: AgentJob[] };
  resume(facts: AgentFacts, sendAgain: boolean, given: Given): AgentFacts;
  state(facts: AgentFacts): AttemptState;
}
