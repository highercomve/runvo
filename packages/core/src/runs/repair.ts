// The repair of a failed step: an agent and its follow-up steps are added to the same run.
// Nothing starts while files of the failed step are still being saved for the repair.
import { repairPlan } from "../pipeline";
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
