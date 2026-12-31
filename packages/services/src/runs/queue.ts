import { queueRules, type RunId } from "@runvo/core";
import type { Clock, Row, Tx } from "@runvo/ports";
import { unfinished } from "../projects";
import { isRunQuiet, queueLine } from "../queue";
import { saveRun } from "./ending";

/** A decision can wake a run that already returned its concurrency key. */
export function queueAgain(tx: Tx, clock: Clock, before: Row<"runs">) {
  const { id, queueKey, queueState } = before;
  if (queueKey === undefined || queueState === "holder" || queueState === "waiting") return;
  const run = tx.table("runs").get(id);
  if (!run || !unfinished(run.state)) return;
  const { hold, seq } = arriveQueue(
    tx,
    clock,
    queueKey,
    "queue",
    id,
    () => {},
    () => {},
  );
  tx.table("runs").replace(run, {
    ...run,
    queueState: hold ? "holder" : "waiting",
    queueSeq: seq,
    state: hold ? run.facts.state : "queued",
  });
  if (hold) {
    const now = clock.now();
    tx.jobs.add({
      key: `look_again:${id}:${now}`,
      run: id,
      notBefore: now,
      job: { do: "look_again", at: now },
    });
  }
}

function nextSeq(tx: Tx, queueKey: string): number {
  const id = `queue_seq:${queueKey}`;
  const current = tx.table("settings").get(id);
  const seq = (typeof current?.value === "number" ? current.value : 0) + 1;
  if (current) tx.table("settings").replace(current, { id, value: seq });
  else tx.table("settings").add({ id, value: seq });
  return seq;
}

/**
 * Applies `queueRules.arrive` for an arriving or resumed run in the current transaction.
 * For `cancel_previous`, stops the holder (leaving it as holder until quiet) and stops waiting runs through `stopWaiting`.
 */
export function arriveQueue(
  tx: Tx,
  clock: Clock,
  queueKey: string,
  mode: "cancel_previous" | "queue" | "skip",
  arriving: RunId,
  stopHolder: (holder: Row<"runs">) => void,
  stopWaiting: (waited: Row<"runs">) => void,
): { hold: boolean; skip: boolean; seq: number } {
  const { holder, waiting } = queueLine(tx, queueKey);
  const seq = nextSeq(tx, queueKey);
  const decision = queueRules.arrive(
    mode,
    holder?.id,
    waiting.map((run) => run.id),
    arriving,
  );
  if (decision.skip) return { hold: false, skip: true, seq };
  for (const oldId of decision.replace) {
    if (holder && oldId === holder.id) {
      stopHolder(holder);
    } else {
      const waited = waiting.find((run) => run.id === oldId);
      if (waited) {
        const now = clock.now();
        const stopped = {
          ...waited,
          queueState: "replaced" as const,
          state: "stopped" as const,
          end: now,
        };
        saveRun(tx, clock, waited, stopped);
        stopWaiting(waited);
      }
    }
  }
  return { hold: decision.hold, skip: false, seq };
}

/**
 * Releases a quiet holder and hands the key to the oldest waiting run in the same transaction.
 * Idempotent: safe to call whenever any run with a queueKey changes.
 */
export function advanceQueue(tx: Tx, clock: Clock, queueKey: string | undefined): void {
  if (!queueKey) return;
  const line = queueLine(tx, queueKey);
  let holder = line.holder;
  if (holder && isRunQuiet(tx, holder)) {
    const { queueState: _, ...rest } = holder;
    tx.table("runs").replace(holder, rest);
    holder = undefined;
  }
  if (holder) return;
  const next = line.waiting[0];
  if (!next) return;
  const now = clock.now();
  const state = next.facts.state;
  const current = { ...next, queueState: "holder" as const, state };
  saveRun(tx, clock, next, current);
  tx.events.add({ at: now, about: { run: next.id, project: next.project }, is: "run", data: null });
  tx.jobs.add({
    key: `look_again:${next.id}:${now}`,
    run: next.id,
    notBefore: now,
    job: { do: "look_again", at: now },
  });
}
