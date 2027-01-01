// How an attempt ends: retry, tolerated failure, kept files, and what it means for the steps beside it.
// A step that ran and failed, stopped or became unclear goes through `finish`. `updateAgent` takes
// every event of an agent, because any of them can end it; agents.ts has the rest.
import { agentRules, STEP_TIMEOUT } from "../agents";
import { parseDuration } from "../pipeline";
import type {
  AgentEvent,
  AgentSettings,
  AgentStep,
  Attempt,
  Given,
  RunFacts,
  RunJob,
  ScriptStep,
} from "../types";
import { keep, release, releaseDeferred, releaseSource } from "./files";
import { automaticQuotaPick } from "./limits";
import { stalledRepair } from "./repair";
import { active, current, entryOf, fresh, good, groupOf, membersOf, willBeReplaced } from "./steps";

export const tryLimit = (step: ScriptStep | undefined) =>
  step?.retry ?? (step?.replay_safe ? 2 : 0);

export function stopSiblings(
  facts: RunFacts,
  attempt: Attempt,
  groupId: string,
  given: Given,
  jobs: RunJob[],
) {
  const group = groupOf(facts, groupId);
  if (!group?.fail_fast) return;
  const members = new Set(membersOf(facts, groupId));
  for (const sibling of current(facts)) {
    if (sibling.id === attempt.id || !members.has(sibling.step)) continue;
    if (sibling.state === "pending" || active(sibling))
      sibling.stoppedBy ??= {
        by: { service: "app", id: "fail_fast" },
        at: given.now,
        source: `Step ${attempt.step} ended in the same group`,
      };
    if (sibling.agent && (active(sibling) || sibling.state === "pending")) {
      stopAgent(facts, sibling, given, jobs);
    } else if (sibling.state === "pending") {
      sibling.state = "stopped";
      delete sibling.nextTryAt;
      if (sibling.resumeFrom) keep(sibling, given.now, jobs);
    } else if (sibling.state === "waiting_input") {
      sibling.state = "stopped";
      sibling.reason = "Stopped.";
    } else if (active(sibling) && !sibling.quiet && !sibling.stopRequested) {
      sibling.stopRequested = true;
      jobs.push({ do: "stop", attempt: sibling.id });
    }
  }
}

export function failQuotaGroup(facts: RunFacts, attempt: Attempt, given: Given, jobs: RunJob[]) {
  const quota = attempt.quotaReached;
  if (!quota?.groupPending) return;
  attempt.quotaReached = { ...quota, groupPending: undefined };
  const group = entryOf(facts, attempt.step)?.group;
  if (
    group &&
    attempt.state === "lost" &&
    !good(attempt) &&
    !facts.wantStop &&
    !willBeReplaced(facts, attempt)
  )
    stopSiblings(facts, attempt, group, given, jobs);
}

export function finish(
  facts: RunFacts,
  attempt: Attempt,
  outcome: "failed" | "lost" | "stopped",
  reason: string,
  given: Given,
  jobs: RunJob[],
  filesUnsafe = false,
  neverRan = false,
) {
  attempt.state = outcome;
  attempt.reason = attempt.failedAfterPublish ?? reason;
  delete attempt.failedAfterPublish;
  attempt.quiet = true;
  delete attempt.publication;
  delete attempt.publicationFile;
  const entry = entryOf(facts, attempt.step);
  if (outcome === "failed" && entry?.fixResult) {
    const round = facts.compiled.steps.findLast(
      ({ step, repair }) =>
        repair?.of === entry.fixResult &&
        facts.attempts.findLast((item) => item.step === step.id)?.state === "succeeded",
    )?.repair?.round;
    if (round) attempt.reason = stalledRepair(facts, entry.fixResult, round) ?? attempt.reason;
  }
  const step = entry?.step;
  const replaySafe = step?.type === "script" && step.replay_safe;
  const limit =
    step?.type === "agent" && (attempt.couldntCheck || attempt.agent?.ending?.retry)
      ? (step.retry ?? 0)
      : tryLimit(step?.type === "script" ? step : undefined);
  const checks = attempt.agent?.checkRetries ?? attempt.checkRetries;
  if (
    // biome-ignore format: tests/models look for this exact text
    !facts.wantStop && !attempt.held && !attempt.stopRequested && !willBeReplaced(facts, attempt) && (outcome === "failed" ||
      (outcome === "lost" && replaySafe)) &&
    (neverRan || attempt.tries < limit) &&
    (!attempt.couldntCheck || ((checks ?? 0) < 2 && !attempt.agent?.inDoubt.length))
  ) {
    release(attempt, jobs);
    const next = fresh(attempt.step, given, attempt.epoch, attempt.tries + (neverRan ? 0 : 1));
    if (step?.type === "agent") releaseSource(facts, attempt, jobs);
    else next.resumeFrom = attempt.resumeFrom;
    next.when = attempt.when;
    next.checkRetries = checks;
    if (attempt.couldntCheck) {
      next.checkRetries = (checks ?? 0) + 1;
      next.nextTryAt = given.now + (next.checkRetries === 1 ? 60_000 : 300_000);
      jobs.push({ do: "look_again", at: next.nextTryAt });
    }
    if (attempt.refreshReuse) next.refreshReuse = true;
    delete attempt.resumeFrom;
    facts.attempts.push(next);
  } else {
    if (
      outcome === "failed" &&
      step &&
      step.type !== "approval" &&
      step.continue_on_error &&
      !willBeReplaced(facts, attempt)
    ) {
      attempt.toleratedBy = { service: "app", id: "continue_on_error" };
    }
    // A script begins again on the files it got; an agent goes on with its own.
    if (attempt.mayHaveRun && (outcome !== "lost" || filesUnsafe || attempt.agent))
      releaseSource(facts, attempt, jobs);
    if (filesUnsafe) release(attempt, jobs);
    else if (attempt.mayHaveRun || attempt.resumeFrom) keep(attempt, given.now, jobs);
    const mayFail =
      outcome === "failed" &&
      step !== undefined &&
      step.type !== "approval" &&
      Boolean(step.continue_on_error);
    // biome-ignore format: tests/models look for this exact text
    if (entry?.group && !good(attempt) && !mayFail && (outcome === "failed" || outcome === "lost")) {
      const quota = attempt.quotaReached;
      if (outcome === "lost" && quota && groupOf(facts, entry.group)?.fail_fast && automaticQuotaPick(facts, attempt, given.now)) {
        attempt.quotaReached = { ...quota, groupPending: true };
        jobs.push({ do: "agent_time", attempt: attempt.id, launchVersion: quota.launchVersion, at: quota.until });
      } else stopSiblings(facts, attempt, entry.group, given, jobs);
    }
  }
  if (attempt.mayHaveRun) jobs.push({ do: "cleanup", attempt: attempt.id });
  releaseDeferred(facts, jobs);
}

export function agentSettings(step: AgentStep): AgentSettings {
  return {
    interactive: step.interactive === true,
    waitMs: parseDuration(step.interaction?.timeout ?? "7d") ?? 7 * 86_400_000,
    onTimeout: step.interaction?.on_timeout ?? "fail",
    callLimit: step.max_tool_calls,
    workMs: parseDuration(step.timeout ?? STEP_TIMEOUT) ?? undefined,
    checkOutput: step.output_schema !== undefined,
  };
}

export function stopAgent(facts: RunFacts, attempt: Attempt, given: Given, jobs: RunJob[]) {
  updateAgent(
    facts,
    attempt,
    { is: "end", ending: { state: "stopped", reason: "Stopped." } },
    given,
    jobs,
  );
}

export function updateAgent(
  facts: RunFacts,
  attempt: Attempt,
  event: AgentEvent,
  given: Given,
  jobs: RunJob[],
) {
  const step = entryOf(facts, attempt.step)?.step;
  if (!attempt.agent || step?.type !== "agent" || attempt.state === "collecting" || good(attempt))
    return;
  const before = attempt.state;
  const changed = agentRules.next(attempt.agent, event, agentSettings(step), given);
  attempt.agent = changed.facts;
  for (const job of changed.jobs)
    jobs.push({ ...job, attempt: attempt.id, launchVersion: attempt.launchVersion ?? 0 });
  attempt.quiet = changed.facts.box === "off";
  attempt.state = agentRules.state(changed.facts);
  if (changed.facts.ending?.state === "stopped" && changed.facts.ending.stoppedBy)
    attempt.stoppedBy = changed.facts.ending.stoppedBy;
  if (attempt.state === "collecting" && changed.facts.result) {
    attempt.output = changed.facts.result.output;
    jobs.push({ do: "collect", attempt: attempt.id });
  }
  if (
    (attempt.state === "lost" || attempt.state === "failed" || attempt.state === "stopped") &&
    before !== attempt.state
  ) {
    if (attempt.state === "failed" && changed.facts.ending?.couldntCheck)
      attempt.couldntCheck = true;
    finish(
      facts,
      attempt,
      attempt.state,
      changed.facts.ending?.reason ?? "The agent could not go on.",
      given,
      jobs,
      event.is === "gone" && event.filesUnsafe === true,
    );
  }
  if (attempt.state === "replaced" && event.is === "gone")
    jobs.push({ do: "cleanup", attempt: attempt.id });
}
