// The rules of a run: one event goes in, the new facts and the jobs come out.
// Start reading at `next`. Nothing slow happens here: the jobs say what must be done afterwards.
import { ok, type RunFacts, type RunJob, type RunRules } from "../types";
import { buttons, meaning } from "./buttons";
import { expireRestart, releaseCopy } from "./files";
import { answerQuota, endOldOffers, quotaChoices } from "./modelChange";
import { observe } from "./observe";
import { addRepairRound } from "./repair";
import { modelLoginReady, modelPicked, schedule, tick } from "./start";
import { isTerminal, state } from "./state";
import { fresh } from "./steps";
import { tap } from "./tap";

export { knownValues } from "./conditions";
export { canExpireRestartEarly } from "./files";
export { automaticQuotaPick, canChangeModel } from "./limits";
export { stalledRepair } from "./repair";

export const runRules: RunRules = {
  begin(id, compiled, inputs, given) {
    const facts: RunFacts = {
      id,
      compiled,
      inputs,
      state: "queued",
      wantStop: false,
      basis: 0,
      attempts: compiled.steps.map(({ step }) => fresh(step.id, given)),
    };
    const jobs: RunJob[] = [];
    schedule(facts, given, jobs);
    return { facts, jobs };
  },
  next(facts, event, given) {
    const repair =
      event.is === "tap" && event.button === "fix_failure"
        ? addRepairRound(facts, event, given)
        : undefined;
    if (repair && !repair.ok) return repair;
    const next: RunFacts = repair?.value.facts ?? {
      ...facts,
      attempts: facts.attempts.map((attempt) => ({ ...attempt })),
    };
    const jobs: RunJob[] = repair?.value.jobs ?? [];
    if (event.is === "tap") {
      if (!repair) {
        const result = tap(next, event, given, jobs);
        if (!result.ok) return result;
      }
    } else if (event.is === "time") tick(next, given, jobs);
    else if (event.is === "quota_choices") quotaChoices(next, event, given, jobs);
    else if (event.is === "quota_answer") {
      const result = answerQuota(next, event, given, jobs);
      if (!result.ok) return result;
    } else if (event.is === "model_login_ready") modelLoginReady(next, event.attempt, given, jobs);
    else if (event.is === "model_picked") modelPicked(next, event, given, jobs);
    else if (event.is === "expire_restart") expireRestart(next, given.now, jobs, event.freeSpace);
    else if (event.is === "release_copy")
      releaseCopy(
        next,
        next.attempts.find(({ id }) => id === event.attempt),
        jobs,
      );
    else observe(next, event, given, jobs);
    endOldOffers(next, given, jobs);
    if (
      next.wantStop === facts.wantStop &&
      next.restart === facts.restart &&
      next.restarting === facts.restarting &&
      next.restartingSteps === facts.restartingSteps &&
      next.restartsExpired === facts.restartsExpired &&
      JSON.stringify(next.groupWhen) === JSON.stringify(facts.groupWhen) &&
      JSON.stringify(next.attempts) === JSON.stringify(facts.attempts)
    ) {
      return ok({ facts, jobs });
    }
    next.state = state(next);
    if (isTerminal(next.state)) {
      if (next.endedAt === undefined) next.endedAt = given.now;
    } else {
      delete next.endedAt;
      delete next.restartsExpired;
    }
    if (meaning(next) !== meaning(facts)) next.basis++;
    schedule(next, given, jobs);
    return ok({ facts: next, jobs });
  },
  buttons,
};
