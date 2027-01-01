// R2 may extend the events, facts and jobs in this file while it builds `RunRules`; nobody else
// changes it.
import { z } from "zod";
import type { AgentEvent, AgentFacts, AgentJob, ModelPick } from "./agents";
import type {
  AskId,
  AttemptId,
  ExecutionId,
  FileId,
  Given,
  LoginId,
  Result,
  RunId,
  Time,
  UserId,
} from "./base";
import type { Compiled, ModelChoice, StepName, Value } from "./pipeline";

export const runState = z.enum([
  "queued",
  "running",
  "waiting",
  "succeeded",
  "failed",
  "stopped",
  "interrupted",
]);

export type RunState = z.infer<typeof runState>;

export type AttemptState =
  | "pending"
  | "starting"
  | "running"
  | "waiting_input"
  | "collecting"
  | "succeeded"
  | "failed"
  | "stopped"
  | "replaced"
  | "lost"
  | "skipped";

export type Actor =
  | { user: UserId }
  | { service: "trigger" | "schedule" | "main_agent" | "app"; id: string; setUpBy?: UserId };

/** `known: false` means nothing trustworthy says how it ended; it is never treated as a success. */
export type Ending =
  { known: true; success: boolean; endedBeforeSignal: boolean; reason?: string } | { known: false };

export type StopRecord = { by: Actor; at: Time; source?: string; reason?: string };

export type Attempt = {
  id: AttemptId;
  step: StepName;
  epoch: number;
  state: AttemptState;
  reason?: string;
  couldntCheck?: true;
  checkRetries?: number;
  /**
   * The last line of a script that failed. A fact for people beside the reason: nothing is decided
   * by it.
   */
  words?: string;
  failureLog?: string;
  changedPaths?: string;
  held: boolean;
  toleratedBy?: Actor;
  tries: number;
  nextTryAt?: Time;
  /** Distinguishes replies to repeated dispatches of the same launch key. */
  launchVersion?: number;
  neverStarted?: number;
  when?: { run: boolean; saw: Record<string, unknown> };
  quiet: boolean;
  output?: string;
  agent?: AgentFacts;
  historyGiven?: true;
  modelPick?: ModelPick;
  quotaReached?: {
    login: LoginId;
    launchVersion: number;
    until: Time;
    resetAt?: Time;
    calls: number;
    summary?: string;
    retryAt?: Time;
    declined?: true;
    groupPending?: true;
    choices?: ModelChoice[];
    offer?: { ask: AskId; until: Time; choice: ModelChoice };
  };
  quotaFrom?: AttemptId;
  modelPickAt?: Time;
  modelPickDeadline?: Time;
  approval?: {
    message: string;
    shown: { name: string; value: string }[];
    until?: Time;
    answer?: "approved" | "rejected";
    comment?: string;
    by?: Actor;
    at?: Time;
  };
  files?: FileId;
  epochConfirmed?: boolean;
  mayHaveRun?: boolean;
  /** The same for the launches before the last one. */
  ranBefore?: boolean;
  stoppedBy?: StopRecord;
  stopRequested?: boolean;
  stopConfirmed?: boolean;
  publication?: "publishing" | "taking_back";
  publicationFile?: FileId;
  /** A final tolerated failure waits for its safe files to be published. */
  failedAfterPublish?: string;
  resumeUntil?: Time;
  resumeFrom?: AttemptId;
  refreshReuse?: true;
  filesReleased?: boolean;
  keptFiles?: boolean;
  releaseWhenUnused?: boolean;
};

export type RunFacts = {
  id: RunId;
  compiled: Compiled;
  inputs: Record<string, Value>;
  state: RunState;
  wantStop: boolean /** Newest attempt of a step last. */;
  attempts: Attempt[] /** Goes up whenever a button could mean something else. */;
  basis: number;
  restart?: {
    step: StepName;
    steps?: StepName[];
    resume: boolean;
    sendAgain?: boolean;
    held?: StepName[];
  };
  restarting?: StepName;
  restartingSteps?: StepName[];
  groupWhen?: Record<
    string,
    Record<number, { run: boolean; saw: Record<string, unknown>; reason?: string }>
  >;
  stoppedBy?: StopRecord;
  endedAt?: Time;
  restartsExpired?: boolean;
  spaceReleasedAt?: Time;
};

export const buttonName = z.enum([
  "stop_run",
  "resume_run",
  "restart_run",
  "stop_step",
  "resume_step",
  "restart_step",
  "continue_anyway",
  "try_now",
  "next_model",
  "fix_failure",
]);

export type ButtonName = z.infer<typeof buttonName>;

export type Button = {
  name: ButtonName;
  step?: StepName /** Steps that started or may have, and would run again. The page shows them. */;
  runsAgain: StepName[];
  warning?: string;
  needsSendAgain?: true;
  models?: ModelChoice[];
};

export type RepairChoice = { agent: string; model?: string; effort?: string; note?: string };

export type RunEvent =
  | {
      is: "tap";
      button: ButtonName;
      step?: StepName;
      by: Actor;
      stopSource?: string;
      stopReason?: string;
      basis: number;
      sendAgain?: boolean;
      repair?: RepairChoice;
      nextModel?: ModelPick;
    }
  | {
      is: "agent";
      attempt: AttemptId;
      launchVersion: number;
      quotaLogin?: LoginId;
      event: Extract<AgentEvent, { is: "spool" | "gone" | "command_refused" | "output_checked" }>;
    }
  | {
      is: "agent";
      attempt: AttemptId;
      event: Exclude<
        AgentEvent,
        { is: "launch" | "spool" | "gone" | "command_refused" | "output_checked" }
      >;
    }
  | {
      is: "admitted" | "started" | "quiet" | "stop_confirmed" | "epoch_confirmed";
      attempt: AttemptId;
    }
  /** Echo `launchVersion` from the launch job so a late refusal cannot settle a later dispatch. */
  | {
      is: "refused";
      attempt: AttemptId;
      reason: string;
      again: boolean;
      couldntCheck?: true;
      launchVersion?: number;
    }
  /** The execution is quiet and the runner has reported its durable ending. */
  | {
      is: "ended";
      attempt: AttemptId;
      ending: Ending;
      powerCut?: boolean;
      /** Docker refused to start it, because something on the computer was missing. */
      couldntCheck?: true;
      filesUnsafe?: true;
      words?: string;
      failureLog?: string;
    }
  | { is: "never_started"; attempt: AttemptId; keepFiles?: boolean }
  | { is: "resume_expired"; attempt: AttemptId }
  | { is: "release_copy"; attempt: AttemptId; reason: "retention" | "disk_full" }
  | { is: "expire_restart"; freeSpace?: true }
  | { is: "approval_decided"; attempt: AttemptId; approve: boolean; comment?: string; by: Actor }
  | { is: "approval_expired"; attempt: AttemptId }
  | { is: "publishing"; attempt: AttemptId }
  | { is: "publish_failed"; attempt: AttemptId; reason: string }
  /** The log and result are durable. `files` is the generation reserved by `publishing`. */
  | {
      is: "saved";
      attempt: AttemptId;
      output: string;
      files?: FileId;
      note?: string;
      changedPaths?: string;
    }
  | { is: "not_saved"; attempt: AttemptId; reason: string }
  | {
      is: "quota_choices";
      attempt: AttemptId;
      pick: ModelPick;
      choices: ModelChoice[];
      nextReset?: Time;
    }
  | { is: "quota_answer"; attempt: AttemptId; ask: AskId; pick?: ModelPick }
  | { is: "model_login_ready"; attempt: AttemptId }
  | { is: "model_picked"; attempt: AttemptId; at: Time; pick: ModelPick }
  | { is: "time" };

/**
 * What must be done after the transaction. Saved together with the change, so a crash can't lose
 * one.
 */
export type RunJob =
  | (AgentJob & { attempt: AttemptId; launchVersion: number })
  | { do: "launch"; attempt: AttemptId; launchVersion?: number }
  | {
      do:
        | "stop"
        | "raise_epoch"
        | "collect"
        | "publish"
        | "take_back"
        | "cleanup"
        | "release_files";
      attempt: AttemptId;
    }
  | { do: "expire_resume"; attempt: AttemptId; at: Time }
  | { do: "quota_pick"; attempt: AttemptId; launchVersion: number; at: Time }
  | { do: "pick_model"; attempt: AttemptId; at: Time }
  | { do: "look_again"; at: Time }
  | { do: "expire_approval"; attempt: AttemptId; at: Time };

/**
 * The engine's rules: old facts and one event in, new facts and jobs out. The models in plan/model
 * are replayed against it.
 */
export interface RunRules {
  begin(
    id: RunId,
    compiled: Compiled,
    inputs: Record<string, Value>,
    given: Given,
  ): { facts: RunFacts; jobs: RunJob[] };
  next(facts: RunFacts, event: RunEvent, given: Given): Result<{ facts: RunFacts; jobs: RunJob[] }>;
  /** Every page, bot and the CLI shows exactly these buttons, and none that would be refused. */
  buttons(facts: RunFacts): Button[];
}

/** Runs with the same `concurrency` key. Follows queue.model.ts. */
export interface QueueRules {
  arrive(
    mode: "cancel_previous" | "queue" | "skip",
    holder: RunId | undefined,
    waiting: RunId[],
    arriving: RunId,
  ): { hold: boolean; replace: RunId[]; skip: boolean };
}

export const failureAnswer = z.strictObject({
  cause: z.string().trim().min(1).max(500),
  lines: z.array(z.string().min(1).max(2000)).max(5),
  sure: z.enum(["high", "medium", "low"]),
  suggestion: z
    .strictObject({
      text: z.string().trim().min(1).max(4000),
      diff: z
        .string()
        .max(64_000)
        .refine((text) => /(?:^|\n)--- [^\n]+\n\+\+\+ [^\n]+\n@@ /m.test(text))
        .optional(),
    })
    .optional(),
});

export type FailureAnswer = z.infer<typeof failureAnswer>;

export type FailureExplanation =
  | { state: "running"; id: ExecutionId; earlierAttempt?: true }
  | {
      state: "done";
      answer: FailureAnswer;
      checkoutNote?: string;
      id?: ExecutionId;
      accepted?: true;
    }
  | { state: "failed"; reason: string };
