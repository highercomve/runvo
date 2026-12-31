// The steps of a run and their attempts: which one counts now, what it waits for, which steps follow it.
// The newest attempt of a step is the one that counts. A step is ready once every step before it is
// good and not held.
import { type Attempt, type Given, id, type RunFacts } from "../types";

const attemptId = id<"attempt">();

export const good = (attempt: Attempt) =>
  attempt.state === "succeeded" || attempt.state === "skipped" || attempt.toleratedBy !== undefined;

export const active = (attempt: Attempt) =>
  attempt.state === "starting" ||
  attempt.state === "running" ||
  attempt.state === "waiting_input" ||
  attempt.state === "collecting";

export const failed = (attempt: Attempt) => attempt.state === "failed" || attempt.state === "lost";

export const blocked = (attempt: Attempt) =>
  !good(attempt) && (failed(attempt) || attempt.state === "stopped");

export const current = (facts: RunFacts) =>
  facts.compiled.steps.flatMap(({ step }) => {
    const attempt = facts.attempts.findLast((entry) => entry.step === step.id);
    return attempt ? [attempt] : [];
  });

export const entryOf = (facts: RunFacts, step: string) =>
  facts.compiled.steps.find((entry) => entry.step.id === step);

export const deps = (facts: RunFacts, step: string) => entryOf(facts, step)?.after ?? [];

export const groupOf = (facts: RunFacts, groupId: string) => {
  const item = facts.compiled.pipeline.steps.find(
    (entry) => "parallel" in entry && entry.id === groupId,
  );
  return item && "parallel" in item ? item : undefined;
};

export const membersOf = (facts: RunFacts, groupId: string) =>
  facts.compiled.steps.filter((entry) => entry.group === groupId).map((entry) => entry.step.id);

export const restartRoots = (request: NonNullable<RunFacts["restart"]>) =>
  request.steps ?? [request.step];

export const restartingRoots = (facts: RunFacts) =>
  facts.restartingSteps ?? (facts.restarting ? [facts.restarting] : []);

export const affected = (facts: RunFacts, steps: Attempt[], roots: string | string[]) => {
  const set = new Set(typeof roots === "string" ? [roots] : roots);
  for (const { step, after } of facts.compiled.steps) {
    if (after.some((dep) => set.has(dep))) set.add(step.id);
  }
  return steps.filter((entry) => set.has(entry.step));
};

export const fresh = (step: string, given: Given, epoch = 1, tries = 0): Attempt => ({
  id: attemptId.parse(given.newId()),
  step,
  epoch,
  tries,
  state: "pending",
  quiet: true,
  held: false,
});

export const ready = (facts: RunFacts, steps: Attempt[], attempt: Attempt) =>
  deps(facts, attempt.step).every((dep) => {
    const entry = steps.find((item) => item.step === dep);
    return entry !== undefined && good(entry) && !entry.held;
  });

export const willBeReplaced = (facts: RunFacts, attempt: Attempt) =>
  facts.restart !== undefined &&
  affected(facts, current(facts), restartRoots(facts.restart)).some(
    (entry) => entry.id === attempt.id,
  );
