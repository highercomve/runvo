// Going on with another model after a usage limit: by itself, or after your answer.
// If the new agent might repeat something that had an effect outside, you are asked first.
import {
  type Attempt,
  type Given,
  id,
  type ModelPick,
  modelChoiceKey,
  ok,
  type RunEvent,
  type RunFacts,
  type RunJob,
  refuse,
} from "../types";
import { failQuotaGroup, updateAgent } from "./ending";
import { keep } from "./files";
import { automaticQuotaPick, canChangeModel, hasPendingAnswer } from "./limits";
import { entryOf, fresh } from "./steps";

const askId = id<"ask">();

export function modelIsOffered(attempt: Attempt, pick: ModelPick | undefined) {
  const choice = pick?.choice;
  return (
    choice &&
    attempt.quotaReached?.choices?.some((item) => modelChoiceKey(item) === modelChoiceKey(choice))
  );
}

function closeQuotaOffer(
  attempt: Attempt,
  outcome: "answered" | "expired" | "cancelled",
  jobs: RunJob[],
) {
  const quota = attempt.quotaReached;
  if (!quota?.offer) return;
  jobs.push({
    do: "agent_close",
    attempt: attempt.id,
    launchVersion: attempt.launchVersion ?? 0,
    ask: quota.offer.ask,
    outcome,
  });
  attempt.quotaReached = { ...quota, offer: undefined };
}

export function changeModel(
  facts: RunFacts,
  attempt: Attempt,
  pick: ModelPick,
  given: Given,
  jobs: RunJob[],
) {
  const reason = "Replaced after the model reached its usage limit.";
  const next = fresh(attempt.step, given, attempt.epoch, attempt.tries);
  next.when = attempt.when;
  next.modelPick = pick;
  next.quotaFrom = attempt.id;
  closeQuotaOffer(attempt, "cancelled", jobs);
  updateAgent(facts, attempt, { is: "end", ending: { state: "replaced", reason } }, given, jobs);
  if (attempt.quotaReached)
    attempt.quotaReached = { ...attempt.quotaReached, groupPending: undefined };
  attempt.reason = reason;
  keep(attempt, given.now, jobs);
  facts.attempts.push(next);
}

export function quotaChoices(
  facts: RunFacts,
  event: Extract<RunEvent, { is: "quota_choices" }>,
  given: Given,
  jobs: RunJob[],
) {
  const attempt = facts.attempts.find(({ id }) => id === event.attempt);
  const quota = attempt?.quotaReached;
  if (
    !attempt ||
    !quota ||
    quota.offer ||
    !canChangeModel(facts, attempt) ||
    quota.until <= given.now
  )
    return;
  const step = entryOf(facts, attempt.step)?.step;
  if (step?.type !== "agent") return;
  const { choice } = event.pick;
  const automatic = automaticQuotaPick(facts, attempt, given.now);
  const reset = event.nextReset ?? event.pick.retryAt;
  const retryAt =
    attempt.state !== "lost" && reset !== undefined && reset > given.now && reset < quota.until
      ? reset
      : undefined;
  attempt.quotaReached = {
    ...quota,
    retryAt,
    choices: hasPendingAnswer(attempt) ? [] : event.choices,
  };
  if (retryAt !== undefined)
    jobs.push({
      do: "quota_pick",
      attempt: attempt.id,
      launchVersion: quota.launchVersion,
      at: retryAt,
    });
  if (!automatic || !choice) {
    failQuotaGroup(facts, attempt, given, jobs);
    return;
  }
  const agent = attempt.agent;
  if (
    !step.secrets?.length &&
    !step.tools?.length &&
    !step.network?.length &&
    !agent?.inDoubt.length &&
    !agent?.doubtBefore?.length &&
    !agent?.messages.some(({ state }) => state === "in_doubt") &&
    attempt.state !== "lost"
  ) {
    changeModel(facts, attempt, event.pick, given, jobs);
    return;
  }
  const ask = askId.parse(given.newId());
  const until = Math.min(quota.until, quota.resetAt ?? quota.until);
  const summary = quota.summary?.replace(/\s+/g, " ").trim().slice(0, 200);
  const calls = `It made ${quota.calls} tool ${quota.calls === 1 ? "call" : "calls"} before the limit.`;
  const work = summary ? ` Its last recorded work was ${summary}.` : "";
  const wait =
    attempt.state === "lost"
      ? " If you wait, the step stays unclear and still needs your decision after the reset."
      : "";
  const text = `The first agent reached its usage limit. ${calls}${work} Another agent may repeat that work.${wait}`;
  attempt.quotaReached = { ...attempt.quotaReached, offer: { ask, until, choice } };
  jobs.push(
    {
      do: "agent_open",
      attempt: attempt.id,
      launchVersion: quota.launchVersion,
      wait: {
        for: "quota_switch",
        ask,
        until,
        text,
        choices: [`Go on with ${choice.model} on clean files`, "Wait"],
      },
    },
    { do: "agent_time", attempt: attempt.id, launchVersion: attempt.launchVersion ?? 0, at: until },
  );
}

export function answerQuota(
  facts: RunFacts,
  event: Extract<RunEvent, { is: "quota_answer" }>,
  given: Given,
  jobs: RunJob[],
) {
  const attempt = facts.attempts.find(({ id }) => id === event.attempt);
  const offer = attempt?.quotaReached?.offer;
  if (
    !attempt ||
    !offer ||
    offer.ask !== event.ask ||
    offer.until <= given.now ||
    !canChangeModel(facts, attempt) ||
    hasPendingAnswer(attempt)
  )
    return refuse("changed_meanwhile", "The quota wait has changed or ended.");
  if (
    event.pick &&
    (!event.pick.choice || modelChoiceKey(event.pick.choice) !== modelChoiceKey(offer.choice))
  )
    return refuse("changed_meanwhile", "That model is no longer available.");
  closeQuotaOffer(attempt, "answered", jobs);
  if (event.pick) changeModel(facts, attempt, event.pick, given, jobs);
  else {
    if (attempt.quotaReached) attempt.quotaReached = { ...attempt.quotaReached, declined: true };
    failQuotaGroup(facts, attempt, given, jobs);
  }
  return ok(null);
}

export function endOldOffers(facts: RunFacts, given: Given, jobs: RunJob[]) {
  for (const attempt of facts.attempts) {
    const offer = attempt.quotaReached?.offer;
    if (
      offer &&
      (offer.until <= given.now || !canChangeModel(facts, attempt) || hasPendingAnswer(attempt))
    ) {
      closeQuotaOffer(attempt, offer.until <= given.now ? "expired" : "cancelled", jobs);
      failQuotaGroup(facts, attempt, given, jobs);
    }
    if (
      attempt.quotaReached?.groupPending &&
      (attempt.quotaReached.until <= given.now || !canChangeModel(facts, attempt))
    )
      failQuotaGroup(facts, attempt, given, jobs);
  }
}
