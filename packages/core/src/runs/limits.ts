// The usage limit of a subscription: whether a step that reached it may go on with another model.
// A step changes its model at most three times, and never after a Stop.
import type { Attempt, RunFacts } from "../types";
import { affected, current, entryOf, restartingRoots, willBeReplaced } from "./steps";

const quotaChangeLimit = 3;

export const quotaWaits = (attempt: Attempt) =>
  attempt.state === "waiting_input"
    ? (attempt.agent?.waits.filter((wait) => wait.for === "quota" && !wait.ask) ?? [])
    : [];

export function canChangeModel(facts: RunFacts, attempt: Attempt) {
  return (
    attempt.quiet &&
    !!attempt.quotaReached &&
    attempt.quotaReached.launchVersion === attempt.launchVersion &&
    !facts.wantStop &&
    !willBeReplaced(facts, attempt) &&
    (!facts.restarting ||
      !affected(facts, current(facts), restartingRoots(facts)).some(
        ({ id }) => id === attempt.id,
      )) &&
    !attempt.held &&
    !attempt.stopRequested &&
    !attempt.toleratedBy &&
    !facts.restartsExpired &&
    (attempt.state === "lost" ||
      (attempt.state === "waiting_input" &&
        attempt.agent?.waits.some((wait) => wait.for === "quota"))) &&
    facts.attempts.findLast(({ step }) => step === attempt.step)?.id === attempt.id &&
    facts.attempts.filter(({ step, quotaFrom }) => step === attempt.step && quotaFrom).length <
      quotaChangeLimit
  );
}

export function hasPendingAnswer(attempt: Attempt) {
  return (
    attempt.agent?.waits.some(({ for: kind }) => kind === "question" || kind === "finish") ||
    attempt.agent?.messages.some(({ kind, state }) => kind === "answer" && state === "due")
  );
}

export function automaticQuotaPick(facts: RunFacts, attempt: Attempt, now: number) {
  const quota = attempt.quotaReached;
  const step = entryOf(facts, attempt.step)?.step;
  return (
    !!quota &&
    !quota.declined &&
    !quota.offer &&
    quota.until > now &&
    canChangeModel(facts, attempt) &&
    step?.type === "agent" &&
    step.on_limit === "next" &&
    (quota.resetAt === undefined || quota.resetAt - now > 30 * 60_000) &&
    !hasPendingAnswer(attempt)
  );
}
