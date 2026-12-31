import type { Attempt, RunTriggerEnding } from "@runvo/core";
import type { Clock, Row, Tx } from "@runvo/ports";
import { projectBrowserEnding } from "../notifications";
import { telegramEnding } from "../notifications/telegram/messages";
import { runWebhook } from "../notifications/webhooks";
import { followRun } from "../triggers/run";

export function runEnding(row: Row<"runs">): RunTriggerEnding | undefined {
  if (row.state === "interrupted") return "unclear";
  if (row.state === "failed") {
    return row.facts.compiled.steps.some(({ step }) => {
      const attempt = row.facts.attempts.findLast((item) => item.step === step.id);
      return attempt?.state === "lost" && !attempt.toleratedBy;
    })
      ? "unclear"
      : "failed";
  }
  if (row.state === "stopped" || row.state === "succeeded") return row.state;
}

/** The attempt that ended the run like this: the one that did it just now, or else the last one. */
export function causeOf(
  run: Row<"runs">,
  state: RunTriggerEnding,
  before?: Row<"runs">,
): Attempt | undefined {
  const wanted = state === "unclear" ? "lost" : state;
  const previous = new Map(before?.facts.attempts.map((attempt) => [attempt.id, attempt.state]));
  const current = [
    ...new Map(run.facts.attempts.map((attempt) => [attempt.step, attempt])).values(),
  ];
  const causes = current.filter((attempt) => attempt.state === wanted && !attempt.toleratedBy);
  return causes.findLast((attempt) => previous.get(attempt.id) !== attempt.state) ?? causes.at(-1);
}

/** Saves the run, its ending history and the work caused by this ending together. */
export function saveRun(tx: Tx, clock: Clock, before: Row<"runs"> | undefined, run: Row<"runs">) {
  const previous = before && runEnding(before);
  const state = runEnding(run);
  const past = new Set(run.endedStates);
  if (previous) past.add(previous);
  const transition = state !== undefined && state !== previous;
  const first = transition && !past.has(state);
  const endedStates = first ? [...past, state] : [...past];
  const saved = endedStates.length ? { ...run, endedStates } : run;
  if (before) {
    if (!tx.table("runs").replace(before, saved)) return;
  } else tx.table("runs").add(saved);
  if (transition) {
    runWebhook(tx, clock, saved, state);
    telegramEnding(tx, clock, saved, state, before);
    projectBrowserEnding(tx, clock, saved, state);
  }
  if (first) followRun(tx, clock, saved, state, past);
}
