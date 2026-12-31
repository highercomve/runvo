import type { Attempt, RunTriggerEnding, StopRecord } from "@runvo/core";
import type { Clock, ReadTx, Row, Tx } from "@runvo/ports";
import { projectBrowserEnding } from "../notifications";
import { telegramEnding } from "../notifications/telegram/messages";
import { runWebhook } from "../notifications/webhooks";
import { followRun } from "../triggers/run";

function currentChecks({ facts }: Row<"runs">) {
  const current = new Map(facts.attempts.map((attempt) => [attempt.step, attempt]));
  for (const { step, recheck } of facts.compiled.steps) {
    const attempt = current.get(step.id);
    if (!recheck || !attempt) continue;
    current.delete(step.id);
    if (attempt.state !== "skipped" && attempt.state !== "pending")
      current.set(recheck.original, attempt);
  }
  return [...current.values()];
}

export function runEnding(row: Row<"runs">): RunTriggerEnding | undefined {
  if (row.state === "interrupted") return "unclear";
  if (row.state !== "failed")
    return row.state === "stopped" || row.state === "succeeded" ? row.state : undefined;
  const current = currentChecks(row);
  return row.facts.compiled.steps.some(({ step }) => {
    const attempt = row.facts.attempts.findLast((item) => item.step === step.id);
    return attempt?.state === "lost" && !attempt.toleratedBy;
  })
    ? "unclear"
    : current.some(
          (attempt) => attempt.state === "failed" && !attempt.couldntCheck && !attempt.toleratedBy,
        )
      ? "failed"
      : current.some((attempt) => attempt.couldntCheck && !attempt.toleratedBy)
        ? "couldnt_check"
        : "failed";
}

/** The attempt that ended the run like this: the one that did it just now, or else the last one. */
export function causeOf(
  run: Row<"runs">,
  state: RunTriggerEnding,
  before?: Row<"runs">,
): Attempt | undefined {
  const wanted = state === "unclear" ? "lost" : state;
  const previous = new Map(before?.facts.attempts.map((attempt) => [attempt.id, attempt.state]));
  const current = currentChecks(run);
  const causes = current.filter((attempt) =>
    state === "couldnt_check"
      ? attempt.couldntCheck && !attempt.toleratedBy
      : attempt.state === wanted && !attempt.couldntCheck && !attempt.toleratedBy,
  );
  return causes.findLast((attempt) => previous.get(attempt.id) !== attempt.state) ?? causes.at(-1);
}

export function stopText(tx: ReadTx, record: StopRecord | undefined) {
  if (!record) return undefined;
  const { by, source, reason, at } = record;
  const from =
    source ??
    ("user" in by
      ? "App"
      : ({
          concurrency: "A newer start replaced it",
          stop_everything: "Stop everything",
          update: "An update",
        }[by.id] ?? by.id));
  const name = "user" in by ? (tx.table("users").get(by.user)?.name ?? by.user) : undefined;
  return `Stopped${name ? ` by ${name}` : ""} · ${from} · ${new Date(at).toISOString()}${reason ? ` · ${reason}` : ""}`;
}

export function runStopText(tx: ReadTx, run: Row<"runs">) {
  if (run.state !== "stopped") return undefined;
  return stopText(
    tx,
    (run.facts.wantStop && run.facts.stoppedBy) ||
      causeOf(run, "stopped")?.stoppedBy ||
      run.facts.attempts.findLast((attempt) => attempt.held)?.stoppedBy,
  );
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
