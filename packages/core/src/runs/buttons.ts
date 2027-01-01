// Which buttons a run has right now.
// Pages, bots and the CLI show exactly these. A tap on another one is refused; Stop and the repair
// have their own checks.
import { ranInEpoch } from "../pipeline";
import { type Attempt, type Button, type RunFacts, refuse } from "../types";
import { canChangeModel, hasPendingAnswer, quotaWaits } from "./limits";
import { hasReadyPending } from "./state";
import {
  active,
  affected,
  blocked,
  current,
  deps,
  entryOf,
  failed,
  good,
  ready,
  restartingRoots,
  restartRoots,
} from "./steps";

const runningAgain = (facts: RunFacts, steps: Attempt[], roots: string | string[]) =>
  affected(facts, steps, roots)
    .filter((entry) => ranInEpoch(facts.attempts, entry.step, entry.epoch))
    .map((entry) => entry.step);

export const resumeTargets = (facts: RunFacts, steps: Attempt[]) => {
  const blockedSteps = steps.filter(blocked);
  const blockedIds = new Set(blockedSteps.map((entry) => entry.step));
  // biome-ignore format: tests/models look for this exact text
  return blockedSteps.filter((entry) => deps(facts, entry.step).every((dep) => !blockedIds.has(dep)));
};

const canResume = (attempt: Attempt) =>
  attempt.resumeUntil !== undefined || (!attempt.mayHaveRun && !attempt.filesReleased);

const needsSendAgain = (attempt: Attempt) =>
  attempt.agent?.messages.some((item) => item.state === "in_doubt");

export function buttons(facts: RunFacts): Button[] {
  const steps = current(facts);
  const result: Button[] = [];
  const add = (
    name: Button["name"],
    attempt: Attempt | undefined,
    runsAgain: string[] = [],
    warning?: string,
    choose?: boolean,
  ) => {
    result.push({
      name,
      ...(attempt && { step: attempt.step }),
      runsAgain,
      ...(warning && { warning }),
      ...(choose && { needsSendAgain: true }),
    });
  };
  const restartList = facts.restart ? restartRoots(facts.restart) : [];
  const restartingList = restartingRoots(facts);
  const restartingSteps = affected(facts, steps, [...restartList, ...restartingList]);
  const stoppable = (attempt: Attempt) =>
    active(attempt) ||
    !!attempt.quotaReached?.offer ||
    restartingList.includes(attempt.step) ||
    restartList.includes(attempt.step) ||
    (attempt.state === "pending" && !facts.wantStop && ready(facts, steps, attempt));
  if (!facts.wantStop && (facts.restart || steps.some(stoppable))) add("stop_run", undefined);

  const blockers = resumeTargets(facts, steps);
  // The files that a step needs to begin go together with these buttons.
  const mayBegin = !facts.restart && !facts.restartsExpired;
  if (
    mayBegin &&
    !facts.restarting &&
    !steps.some(active) &&
    !hasReadyPending(facts, steps) &&
    (facts.wantStop || blockers.length > 0 || steps.some((entry) => entry.held)) &&
    blockers.every(
      (attempt) =>
        !(entryOf(facts, attempt.step)?.step.type === "approval" && failed(attempt)) &&
        canResume(attempt),
    )
  ) {
    add(
      "resume_run",
      undefined,
      blockers.length > 0
        ? runningAgain(
            facts,
            steps,
            blockers.map((entry) => entry.step),
          )
        : [],
      blockers.some((entry) => entry.mayHaveRun && !entry.agent)
        ? "Runs again from the beginning on its saved files."
        : undefined,
      blockers.some(needsSendAgain),
    );
  }
  for (const attempt of steps) {
    if (
      attempt.state === "waiting_input" &&
      canChangeModel(facts, attempt) &&
      !hasPendingAnswer(attempt) &&
      attempt.quotaReached?.choices?.length
    )
      result.push({
        name: "next_model",
        step: attempt.step,
        runsAgain: [],
        models: attempt.quotaReached.choices,
      });
    if ((!attempt.held || restartList.includes(attempt.step)) && stoppable(attempt))
      add("stop_step", attempt);
    if (
      !facts.wantStop &&
      !attempt.held &&
      !restartingSteps.includes(attempt) &&
      (quotaWaits(attempt).length ||
        (attempt.state === "waiting_input" && attempt.modelPick && !attempt.modelPick.choice))
    )
      add("try_now", attempt);
    if (
      failed(attempt) &&
      entryOf(facts, attempt.step)?.step.type !== "approval" &&
      attempt.when?.run !== false &&
      !attempt.toleratedBy &&
      !attempt.held &&
      !facts.wantStop &&
      mayBegin &&
      !facts.restarting
    )
      add("continue_anyway", attempt);
    if (
      mayBegin &&
      attempt.state !== "pending" &&
      !(attempt.state === "skipped" && attempt.reason?.startsWith("No progress after round ")) &&
      ready(facts, steps, attempt)
    )
      add("restart_step", attempt, runningAgain(facts, steps, attempt.step));
    const reruns = failed(attempt) || attempt.state === "stopped";
    const resumable = reruns
      ? attempt.toleratedBy
        ? attempt.resumeUntil !== undefined
        : canResume(attempt)
      : good(attempt) && attempt.held;
    if (
      mayBegin &&
      !facts.restarting &&
      resumable &&
      entryOf(facts, attempt.step)?.step.type !== "approval" &&
      ready(facts, steps, attempt)
    ) {
      add(
        "resume_step",
        attempt,
        reruns ? runningAgain(facts, steps, attempt.step) : [],
        reruns && !attempt.agent && (attempt.mayHaveRun || attempt.resumeUntil !== undefined)
          ? "Runs again from the beginning on its saved files."
          : undefined,
        needsSendAgain(attempt),
      );
    }
  }
  return result;
}

/** An open page stays valid while the buttons, their attempts and the quota waits stay the same. */
export const meaning = (facts: RunFacts) =>
  JSON.stringify([
    buttons(facts),
    current(facts).map((attempt) => [attempt.id, quotaWaits(attempt).map((wait) => wait.until)]),
  ]);

export const changedTap = () =>
  refuse("changed_meanwhile", "The run changed. Check it again before choosing an action.");
