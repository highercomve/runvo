// Restart and Resume, after the tap and until the new attempts may start.
// They wait until the runner has confirmed the new epoch and every older attempt is quiet.
import { agentRules } from "../agents";
import type { Attempt, Given, RunFacts, RunJob } from "../types";
import { updateAgent } from "./ending";
import { keep, release, releaseDeferred, releaseSource } from "./files";
import { savingRepairFiles } from "./repair";
import { active, affected, current, entryOf, fresh, restartingRoots, restartRoots } from "./steps";

export function publicationBusy(facts: RunFacts, roots: string | string[]) {
  return (
    savingRepairFiles(facts) ||
    affected(facts, current(facts), roots).some((attempt) => attempt.state === "collecting")
  );
}

export function beginRestart(facts: RunFacts, given: Given, jobs: RunJob[]) {
  const request = facts.restart;
  if (!request) return false;
  const newRoots = restartRoots(request);
  if (publicationBusy(facts, newRoots)) return false;
  const steps = current(facts);
  const newAffected = affected(facts, steps, newRoots);
  const newAffectedSteps = new Set(newAffected.map((entry) => entry.step));
  const mergedRoots = [
    ...restartingRoots(facts).filter((root) => !newAffectedSteps.has(root)),
    ...newRoots,
  ];
  const rootSet = new Set(newRoots);
  delete facts.restart;
  facts.wantStop = false;
  facts.restarting = mergedRoots[0] ?? request.step;
  if (mergedRoots.length > 1) facts.restartingSteps = mergedRoots;
  else delete facts.restartingSteps;
  for (const old of newAffected) {
    const attempt = fresh(old.step, given, old.epoch + 1);
    attempt.epochConfirmed = false;
    const step = entryOf(facts, old.step)?.step;
    if (!request.resume && rootSet.has(old.step) && step?.type === "script" && step.reuse)
      attempt.refreshReuse = true;
    const resumes = request.resume && rootSet.has(old.step);
    if (resumes) {
      if (old.modelPick?.choice) attempt.modelPick = old.modelPick;
      if (old.agent) {
        attempt.agent = agentRules.resume(old.agent, request.sendAgain === true, given);
        for (const wait of attempt.agent.waits) {
          if (wait.ask)
            jobs.push(
              {
                do: "agent_open",
                attempt: attempt.id,
                launchVersion: 0,
                wait: { ...wait, ask: wait.ask },
              },
              { do: "agent_time", attempt: attempt.id, launchVersion: 0, at: wait.until },
            );
        }
        attempt.state = agentRules.state(attempt.agent);
      }
      attempt.resumeFrom =
        old.resumeFrom ??
        (old.resumeUntil !== undefined && (old.mayHaveRun || old.keptFiles) ? old.id : undefined);
      if (attempt.resumeFrom) {
        delete old.resumeFrom;
        delete old.resumeUntil;
      }
    }
    if (old.agent && !resumes && (active(old) || old.state === "pending" || old.state === "lost")) {
      updateAgent(
        facts,
        old,
        { is: "end", ending: { state: "replaced", reason: "Replaced." } },
        given,
        jobs,
      );
    }
    if (active(old) && old.quiet) jobs.push({ do: "cleanup", attempt: old.id });
    if (active(old) || old.state === "pending") old.state = "replaced";
    facts.attempts.push(attempt);
    jobs.push({ do: "raise_epoch", attempt: attempt.id });
  }
  return true;
}

export function pastFence(facts: RunFacts, steps: Attempt[]) {
  const roots = restartingRoots(facts);
  if (roots.length === 0) return false;
  // biome-ignore format: tests/models look for this exact text
  return affected(facts, steps, roots).every(
    (attempt) =>
      attempt.epochConfirmed !== false && facts.attempts.every(
        (old) => old.step !== attempt.step || old.epoch >= attempt.epoch || old.quiet,
      ),
  );
}

export function endRestart(facts: RunFacts, steps: Attempt[], now: number, jobs: RunJob[]) {
  const roots = restartingRoots(facts);
  if (roots.length === 0 || !pastFence(facts, steps)) return false;
  for (const attempt of affected(facts, steps, roots)) {
    for (const old of facts.attempts) {
      if (old.step === attempt.step && old.epoch < attempt.epoch && old.id !== attempt.resumeFrom) {
        if (old.mayHaveRun || old.keptFiles || old.resumeUntil !== undefined) release(old, jobs);
        releaseSource(facts, old, jobs);
      }
    }
  }
  for (const root of roots) {
    const target = steps.find((attempt) => attempt.step === root);
    if (target && (facts.wantStop || target.held)) {
      target.state = "stopped";
      if (target.resumeFrom) keep(target, now, jobs);
    }
  }
  delete facts.restarting;
  delete facts.restartingSteps;
  releaseDeferred(facts, jobs);
  return true;
}
