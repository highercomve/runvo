import { type Compiled, type PipelineId, pipelineText, queueRules, type Result, type RunId, refuse, type Value } from "@runvo/core";
import type { Clock, ReadTx, Row, Tx, Vault } from "@runvo/ports";
import { maskRunText } from "../connections";
import { endedWebhook } from "../notifications/webhooks";
import { unfinished } from "../projects";
import { titleOf } from "../runs/view";

/** Computes the concurrency key scoped to one pipeline (not its version), if declared. */
export function queueKeyOf(pipeline: PipelineId, compiled: Compiled, inputs: Record<string, Value>): Result<string | undefined> {
  const key = compiled.pipeline.concurrency?.key;
  if (key === undefined) return { ok: true, value: undefined };
  const filled = pipelineText.fill(key, { inputs, steps: {} });
  if (!filled.ok) return refuse("invalid", `concurrency.key: ${filled.problems[0]?.text ?? "can't be filled in."}`);
  return { ok: true, value: `${pipeline}:${filled.value}` };
}

/** A run is quiet when it is finished and none of its attempts or executions can still be active. */
export function isRunQuiet(tx: ReadTx, run: Row<"runs">): boolean {
  if (unfinished(run.state)) return false;
  if (run.facts.attempts.some((attempt) => !attempt.quiet)) return false;
  return tx
    .table("executions")
    .find({ run: run.id })
    .every((execution) => execution.cleaned || !execution.facts || execution.facts.state === "over" || execution.facts.state === "never_started");
}

/** Current holder and FIFO waiting line for a queue key. Queries only active queue rows via `runs_queue_key_state`. */
export function queueLine(tx: ReadTx, queueKey: string): { holder?: Row<"runs">; waiting: Row<"runs">[] } {
  const holder = tx.table("runs").find({ queueKey, queueState: "holder" }, { limit: 1 })[0];
  const waiting = tx
    .table("runs")
    .find({ queueKey, queueState: "waiting" })
    .sort((a, b) => (a.queueSeq ?? 0) - (b.queueSeq ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ...(holder && { holder }), waiting };
}

function nextSeq(tx: Tx, queueKey: string): number {
  const id = `queue_seq:${queueKey}`;
  const current = tx.table("settings").get(id);
  const seq = (typeof current?.value === "number" ? current.value : 0) + 1;
  if (current) tx.table("settings").replace(current, { id, value: seq });
  else tx.table("settings").add({ id, value: seq });
  return seq;
}

const nameOf = (tx: ReadTx, vault: Vault | undefined, holder: Row<"runs">) => titleOf(holder.facts, (text) => maskRunText(tx, vault, holder.id)(text)) ?? holder.facts.compiled.pipeline.name;

/** Who this run is waiting for, if it is currently queued behind a holder. */
export function waitingForOf(tx: ReadTx, run: Row<"runs">, vault: Vault | undefined, knownHolders?: Map<string, { id: RunId; name: string }>): { id: RunId; name: string } | undefined {
  if (!run.queueKey || run.queueState !== "waiting") return undefined;
  if (knownHolders) {
    if (!knownHolders.has(run.queueKey)) {
      const holder = tx.table("runs").find({ queueKey: run.queueKey, queueState: "holder" }, { limit: 1 })[0];
      if (holder) knownHolders.set(run.queueKey, { id: holder.id, name: nameOf(tx, vault, holder) });
    }
    return knownHolders.get(run.queueKey);
  }
  const holder = tx.table("runs").find({ queueKey: run.queueKey, queueState: "holder" }, { limit: 1 })[0];
  return holder ? { id: holder.id, name: nameOf(tx, vault, holder) } : undefined;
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
        const stopped = { ...waited, queueState: "replaced" as const, state: "stopped" as const, end: now };
        if (tx.table("runs").replace(waited, stopped)) endedWebhook(tx, clock, waited, stopped);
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
  tx.table("runs").replace(next, current);
  endedWebhook(tx, clock, next, current);
  tx.events.add({ at: now, about: { run: next.id, project: next.project }, is: "run", data: null });
  tx.jobs.add({ key: `look_again:${next.id}:${now}`, run: next.id, notBefore: now, job: { do: "look_again", at: now } });
}
