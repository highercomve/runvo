import { canIgnoreAsk, type RunId } from "@runvo/core";
import type { Clock, ReadTx, Row, Tx } from "@runvo/ports";
import { telegramClosed } from "../notifications/telegram/messages";

type Ask = Row<"asks">;
type Run = Row<"runs">;

export function unclearAttempt(run: Run, ask: Ask) {
  if (ask.kind !== "unclear" || ask.state !== "open" || !ask.step || run.facts.restartsExpired)
    return;
  const attempt = run.facts.attempts.findLast(({ step }) => step === ask.step);
  if (attempt?.id === ask.attempt && attempt?.state === "lost" && !attempt.toleratedBy)
    return attempt;
}

export function openInInbox(tx: ReadTx, ask: Ask) {
  if (ask.state !== "open" || ask.ignored) return false;
  if (ask.kind !== "unclear") return true;
  const run = ask.run && tx.table("runs").get(ask.run);
  return !!run && unclearAttempt(run, ask) !== undefined;
}

export function canIgnore(ask: Ask, run: Run | undefined) {
  return (
    run &&
    !ask.ignored &&
    canIgnoreAsk(ask.kind, run.state) &&
    unclearAttempt(run, ask) !== undefined
  );
}

export function changeIgnored(tx: Tx, clock: Clock, ask: Ask, ignored: Ask["ignored"]) {
  tx.table("asks").replace(ask, { ...ask, ignored });
  if (ignored) telegramClosed(tx, clock, ask.id);
  tx.events.add({
    at: clock.now(),
    about: { run: ask.run, project: ask.project },
    is: "asks",
    data: null,
  });
}

export function ignoreRestartedRun(tx: Tx, clock: Clock, previous: RunId, startedAgain: RunId) {
  const run = tx.table("runs").get(previous);
  if (!run) return;
  for (const ask of tx.table("asks").find({ run: previous, state: "open", kind: "unclear" })) {
    if (canIgnore(ask, run))
      changeIgnored(tx, clock, ask, { token: clock.newId(), at: clock.now(), startedAgain });
  }
}

export function unclearText(agent: boolean) {
  return agent
    ? "The connection to the agent was lost. Runvo can't tell whether its last action took effect."
    : "The connection to the step was lost. Runvo can't tell whether its last action took effect.";
}
