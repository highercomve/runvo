// The `when` conditions of steps and groups.
// The condition of a group is decided once for each epoch, for all its steps together.
import { pipelineText } from "../pipeline";
import type { Attempt, Condition, Given, Known, RunFacts, RunJob, StepName } from "../types";
import { stopSiblings } from "./ending";
import { releaseSource } from "./files";
import { current, entryOf, groupOf, membersOf } from "./steps";

export function knownValues(facts: RunFacts): Known {
  const known: Known = { inputs: facts.inputs, steps: {} };
  for (const old of current(facts)) {
    if (
      old.state === "succeeded" ||
      old.state === "failed" ||
      old.state === "lost" ||
      old.state === "skipped"
    ) {
      known.steps[old.step] = {
        status: old.couldntCheck ? "couldnt_check" : old.state,
        output: old.output ?? "",
        tolerated: old.toleratedBy !== undefined,
      };
    }
  }
  return known;
}

export function decideGroupWhen(
  facts: RunFacts,
  attempt: Attempt,
  groupId: string,
  jobs: RunJob[],
): boolean {
  const group = groupOf(facts, groupId);
  if (!group?.when) return true;
  const saved = facts.groupWhen?.[groupId]?.[attempt.epoch];
  if (saved) {
    if (!saved.run && attempt.state === "pending") {
      attempt.when = { run: false, saw: saved.saw };
      attempt.state = saved.reason ? "failed" : "skipped";
      if (saved.reason) {
        attempt.reason = saved.reason;
        releaseSource(facts, attempt, jobs);
      }
    }
    return saved.run;
  }
  const members = new Set(membersOf(facts, groupId));
  const pending = current(facts).filter(
    (item) => members.has(item.step) && item.epoch === attempt.epoch,
  );
  const known = knownValues(facts);
  const match = pipelineText.matches(group.when, known);
  const saw = { inputs: { ...known.inputs }, steps: known.steps };
  const groupDecisions = { ...(facts.groupWhen?.[groupId] ?? {}) };
  if (!match.ok) {
    const reason = match.problems[0]?.text ?? "Could not check the group condition.";
    groupDecisions[attempt.epoch] = { run: false, saw, reason };
    facts.groupWhen = { ...(facts.groupWhen ?? {}), [groupId]: groupDecisions };
    for (const member of pending) {
      if (member.state !== "pending") continue;
      member.when = { run: false, saw };
      member.state = "failed";
      member.reason = reason;
      releaseSource(facts, member, jobs);
    }
    return false;
  }
  if (!match.value) {
    groupDecisions[attempt.epoch] = { run: false, saw };
    facts.groupWhen = { ...(facts.groupWhen ?? {}), [groupId]: groupDecisions };
    for (const member of pending) {
      if (member.state !== "pending") continue;
      member.when = { run: false, saw };
      member.state = "skipped";
    }
    return false;
  }
  groupDecisions[attempt.epoch] = { run: true, saw };
  facts.groupWhen = { ...(facts.groupWhen ?? {}), [groupId]: groupDecisions };
  for (const member of pending) {
    const memberStep = entryOf(facts, member.step)?.step;
    if (!memberStep?.when) member.when = { run: true, saw };
  }
  return true;
}

export function decideStepWhen(
  facts: RunFacts,
  attempt: Attempt,
  condition: Condition,
  group: StepName | undefined,
  given: Given,
  jobs: RunJob[],
): boolean {
  const known = knownValues(facts);
  const match = pipelineText.matches(condition, known);
  attempt.when = {
    run: match.ok && match.value,
    saw: { inputs: { ...known.inputs }, steps: known.steps },
  };
  if (!match.ok) {
    attempt.state = "failed";
    attempt.reason = match.problems[0]?.text ?? "Could not check the step condition.";
    releaseSource(facts, attempt, jobs);
    if (group) stopSiblings(facts, attempt, group, given, jobs);
    return false;
  }
  if (!match.value) {
    const checks = entryOf(facts, attempt.step)?.fixResult && condition["@failed"];
    const unavailable =
      Array.isArray(checks) &&
      checks.flatMap((history) => {
        if (typeof history !== "string") return [];
        const latest = history
          .split("|")
          .findLast(
            (name) =>
              known.steps[name]?.status !== undefined && known.steps[name]?.status !== "skipped",
          );
        return latest && known.steps[latest]?.status === "couldnt_check" ? [latest] : [];
      })[0];
    if (unavailable) {
      attempt.state = "failed";
      attempt.couldntCheck = true;
      attempt.reason = current(facts).find(({ step }) => step === unavailable)?.reason;
      return false;
    }
    attempt.state = "skipped";
    return false;
  }
  return true;
}
