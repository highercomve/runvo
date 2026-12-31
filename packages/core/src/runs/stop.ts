// Stop, for the whole run or one step.
// stop_run blocks all launches until a tap. stop_step holds the selected step and blocks its
// dependents.
import type { Attempt, Given, RunFacts, RunJob, StopRecord } from "../types";
import { stopAgent } from "./ending";
import { keep } from "./files";
import { active, affected, good, ready, restartRoots } from "./steps";

export function requestStop(
  facts: RunFacts,
  steps: Attempt[],
  target: Attempt | undefined,
  given: Given,
  jobs: RunJob[],
  stoppedBy: StopRecord,
) {
  const { now } = given;
  if (!facts.restart && (target ? target.held : facts.wantStop)) return;
  const canceled = facts.restart;
  const canceledRoots = canceled ? restartRoots(canceled) : [];
  delete facts.restart;
  for (const attempt of steps) {
    if (canceled?.held?.includes(attempt.step)) {
      attempt.held = true;
      delete attempt.modelPickAt;
    }
    if (
      canceled?.resume &&
      canceledRoots.includes(attempt.step) &&
      attempt.resumeUntil !== undefined &&
      attempt.resumeUntil <= now
    ) {
      jobs.push({ do: "expire_resume", attempt: attempt.id, at: now });
    }
  }
  if (!target) {
    facts.wantStop = true;
    facts.stoppedBy = stoppedBy;
  } else if (canceled && good(target)) {
    const following = affected(facts, steps, target.step).filter(
      (entry) => entry.step !== target?.step,
    );
    if (following.every((entry) => entry.state === "pending")) target.held = true;
    else target = following.find((entry) => active(entry) || entry.state === "pending") ?? target;
  } else if (good(target)) {
    const following = affected(facts, steps, target.step).filter(
      (entry) => entry.step !== target?.step,
    );
    if (following.length > 0 && following.every((entry) => entry.state === "pending"))
      target.held = true;
  }
  if (target && (active(target) || target.state === "pending" || target.quotaReached?.offer))
    target.held = true;
  for (const attempt of target ? [target] : steps) {
    if (attempt.held || active(attempt)) attempt.stoppedBy ??= stoppedBy;
    delete attempt.modelPickAt;
    if (
      attempt.agent &&
      (active(attempt) ||
        (attempt.state === "pending" && ready(facts, steps, attempt) && !facts.restarting)) &&
      attempt.state !== "collecting"
    ) {
      attempt.stoppedBy ??= stoppedBy;
      stopAgent(facts, attempt, given, jobs);
    } else if (attempt.state === "pending" && ready(facts, steps, attempt) && !facts.restarting) {
      attempt.stoppedBy ??= stoppedBy;
      attempt.state = "stopped";
      delete attempt.nextTryAt;
      if (attempt.resumeFrom) keep(attempt, now, jobs);
    } else if (attempt.state === "waiting_input") {
      attempt.state = "stopped";
      attempt.reason = "Stopped.";
    } else if (active(attempt) && !attempt.quiet && !attempt.stopRequested) {
      attempt.stopRequested = true;
      jobs.push({ do: "stop", attempt: attempt.id });
    }
  }
}
