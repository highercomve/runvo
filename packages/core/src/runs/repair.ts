// The repair of a failed step: an agent and its follow-up steps are added to the same run.
// Nothing starts while files of the failed step are still being saved for the repair.
import { fixAnswer, repairPlan } from "../pipeline";
import { type Given, ok, type RunEvent, type RunFacts, type RunJob, refuse } from "../types";
import { changedTap } from "./buttons";
import { fileId } from "./files";
import { entryOf, fresh } from "./steps";

export function addRepairRound(
  facts: RunFacts,
  { step, basis, repair: choice }: Extract<RunEvent, { is: "tap" }>,
  given: Given,
) {
  if (basis !== facts.basis) return changedTap();
  if (!choice?.agent) return refuse("invalid", "Choose an agent to fix this failure.");
  const repair = repairPlan(facts, step, choice);
  if (!repair.ok) return repair;
  const { compiled, fixer, tolerate } = repair.value;
  const existing = new Set(facts.compiled.steps.map(({ step }) => step.id));
  const attempts = facts.attempts.map((attempt) => ({ ...attempt }));
  const next: RunFacts = {
    ...facts,
    compiled,
    attempts,
    wantStop: false,
    restart: { step: fixer, resume: false },
  };
  const jobs: RunJob[] = [];
  for (const id of tolerate) {
    const attempt = attempts.findLast(({ step }) => step === id);
    if (!attempt) continue;
    attempt.toleratedBy = { service: "app", id: "continue_on_error" };
    const entry = entryOf(next, id);
    if (
      entry?.group &&
      entry.step.type === "script" &&
      entry.step.workspace === undefined &&
      attempt.resumeUntil !== undefined &&
      !attempt.files &&
      !attempt.filesReleased &&
      attempt.mayHaveRun
    ) {
      attempt.publication = "publishing";
      attempt.publicationFile = fileId.parse(given.newId());
      jobs.push({ do: "publish", attempt: attempt.id });
    }
  }
  for (const { step } of compiled.steps)
    if (!existing.has(step.id)) attempts.push(fresh(step.id, given));
  return ok({ facts: next, jobs });
}

export const savingRepairFiles = (facts: RunFacts) =>
  facts.attempts.some((attempt) => attempt.state === "failed" && attempt.publication);

export function stalledRepair(facts: RunFacts, scope: string, completedRound: number) {
  if (completedRound < 2) return;
  const attempts = new Map(facts.attempts.map((item) => [item.step, item]));
  const round = (number: number) => {
    const fixer = facts.compiled.steps.find(
      (entry) =>
        entry.repair?.of === scope && entry.repair.round === number && !entry.repair.manual,
    );
    const tried = fixer && attempts.get(fixer.step.id);
    const answer = tried?.state === "succeeded" && fixAnswer(tried.output);
    if (!answer || !answer.fixed || !tried.changedPaths) return;
    const checks = facts.compiled.steps.flatMap(({ step, recheck }) => {
      if (recheck?.of !== scope || recheck.round !== number) return [];
      return [{ name: recheck.original, result: attempts.get(step.id) }];
    });
    if (
      checks.some(
        ({ result }) =>
          !result ||
          result.couldntCheck ||
          (result.state !== "succeeded" &&
            result.state !== "skipped" &&
            (result.state !== "failed" || !result.failureLog)),
      )
    )
      return;
    const failed = checks.flatMap(({ name, result }) =>
      result?.state === "failed" ? [{ name, reason: result.reason, log: result.failureLog }] : [],
    );
    const passed = checks.flatMap(({ name, result }) =>
      result?.state === "succeeded" ? [name] : [],
    );
    return { paths: tried.changedPaths, failed, passed };
  };
  const previous = round(completedRound - 1);
  const latest = round(completedRound);
  if (previous && latest?.failed.length && JSON.stringify(previous) === JSON.stringify(latest))
    return `No progress after round ${completedRound}. A person should look at the failing checks: ${latest.failed.map(({ name }) => name).join(", ")}.`;
}
