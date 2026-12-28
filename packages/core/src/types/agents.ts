import type { AskId, Given, Time } from "./base";
import type { AttemptState } from "./runs";

export type ActivityKind = "message" | "thinking" | "tool_call" | "mcp_call" | "command" | "file_edit" | "search" | "subagent" | "permission" | "question" | "plan" | "usage" | "error" | "unknown";
/** One format for what any agent does. Drivers write it, the activity view draws it. */
export type Activity = { id: string; parent?: string; kind: ActivityKind; status: "running" | "done" | "failed"; title: string; begin: Time; end?: Time; input?: unknown; result?: unknown };

export type AgentHistory = {
  missing: boolean;
  calls: Iterable<Pick<Activity, "id" | "title" | "status">>;
  /** Newest first. Read at most the requested characters plus one to detect a cut. */
  details: Iterable<{ id: string; call: boolean; read(limit: number): string }>;
};

export type AgentUse = { calls: number; milliseconds: number };
/** The shim spool, read in order within one launch. */
export type AgentSpoolEvent = { number: number; at: Time } & (
  | { is: "ready"; session?: string; model?: string }
  | { is: "turn_began"; turn: number; message?: string }
  | {
      is: "turn_ended";
      turn: number;
      how: "normal" | "error" | "quota" | "sign_in" | "work_limit" | "timeout";
      until?: Time;
      reason?: string;
      text?: string;
      calls: { total: number; open: string[]; failed: string[] };
      /** What this container has used of the limits, all its turns together. */
      used?: AgentUse;
    }
  | { is: "activity"; activity: Activity }
  | { is: "asks"; ask: AskId; kind: "question" | "permission"; text: string; choices?: string[] }
  | { is: "settled"; ask: AskId }
  | { is: "checkpointed" }
  | { is: "checkpoint_failed" }
  | { is: "finished"; output: string }
  /** Nothing comes after it, although a turn may still be open. */
  | { is: "log_limit" }
);

export type AgentCommand =
  { id: string; do: "message"; text: string; moreCalls?: number } | { id: string; do: "decide"; ask: AskId; allow: boolean } | { id: string; do: "checkpoint" | "finish"; turn: number };

export type AgentMessage = {
  id: string;
  kind: "prompt" | "answer" | "continue" | "closed" | "warning" | "expired" | "call_warning" | "record";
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
  /** `until`: the CLI must take it by then. Gone once it has. */
  decision?: { allow: boolean; until?: Time };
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
  command?: { wire: AgentCommand; messages: string[]; until?: Time; humanCheckpoint?: true; saveFailed?: true };
  ending?: AgentEnding;
  result?: { output: string };
  /** Set when the shim confirms that it saved the session for a checkpoint. */
  checkpointed?: true;
  /** When the grace period for questions or Finish ends. */
  checkpointAt?: Time;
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
  /** Starts in a row that ended before the CLI could go on with `session`. */
  notLoaded?: number;
  /** What was in doubt in the attempts that this one goes on from. */
  doubtBefore?: string[];
  /** What the attempt has used of its limits, and how much of that before this container. */
  used?: AgentUse;
  usedBefore?: AgentUse;
  /** So many calls the attempt may make in all, once the owner has allowed more. */
  allowedCalls?: number;
  tryAt?: Time;
};
export type AgentSettings = { interactive: boolean; waitMs: number; onTimeout: "fail" | "continue"; callLimit?: number; workMs?: number; checkOutput?: boolean };

export type AgentEvent =
  | { is: "launch" }
  | { is: "spool"; event: AgentSpoolEvent }
  /** Send only a refusal. The spool confirms successful commands. */
  | { is: "output_checked"; turn: number; valid: boolean }
  | { is: "command_refused"; id: string; why: "too_late" | "turn_active" | "newer_turn" }
  /** Send after the execution is quiet and the spool has been drained. */
  /** `again`: it never started, and that uses up no try. `history`: masked activity by attempt, oldest attempt first. */
  | { is: "gone"; spool: "read" | "unreadable"; ending?: AgentEnding; filesUnsafe?: true; again?: true; history?: AgentHistory[] }
  | { is: "end"; ending: AgentEnding }
  | { is: "answer"; ask: AskId; text: string }
  | { is: "permission"; ask: AskId; allow: boolean }
  | { is: "work"; ask: AskId; goOn: boolean }
  | { is: "finish"; ask: AskId }
  /** The shim has answered `decide`: the CLI took it, or nobody waits for it any more. */
  | { is: "decision_taken"; ask: AskId }
  /** The login works again. */
  | { is: "signed_in" }
  | { is: "checkpoint" }
  | { is: "try_quota_now" }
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
