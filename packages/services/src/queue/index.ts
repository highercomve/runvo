import {
  type Compiled,
  type PipelineId,
  pipelineText,
  type Result,
  type RunId,
  refuse,
  type Value,
} from "@runvo/core";
import type { ReadTx, Row, Vault } from "@runvo/ports";
import { maskRunText } from "../connections";
import { unfinished } from "../projects";
import { titleOf } from "../runs/view";

export const latestCheckedStart = (key: string) => `latest_checked_start:${key}`;

/** The start by a person that came after this one with the same key. One that was refused or skipped replaces nothing. */
export function newerStart(tx: ReadTx, key: string, startKey: string) {
  const latest = tx.table("settings").get(latestCheckedStart(key))?.value;
  const start =
    typeof latest === "string" && latest !== startKey
      ? tx.table("start_requests").get(latest)
      : undefined;
  return start && start.state !== "refused" && start.state !== "skipped" ? start : undefined;
}

/** Computes the concurrency key scoped to one pipeline (not its version), if declared. */
export function queueKeyOf(
  pipeline: PipelineId,
  compiled: Compiled,
  inputs: Record<string, Value>,
): Result<string | undefined> {
  const key = compiled.pipeline.concurrency?.key;
  if (key === undefined) return { ok: true, value: undefined };
  const filled = pipelineText.fill(key, { inputs, steps: {} });
  if (!filled.ok)
    return refuse(
      "invalid",
      `concurrency.key: ${filled.problems[0]?.text ?? "can't be filled in."}`,
    );
  return { ok: true, value: `${pipeline}:${filled.value}` };
}

/**
 * A run is quiet when it is finished and none of its attempts or executions can still be active.
 */
export function isRunQuiet(tx: ReadTx, run: Row<"runs">): boolean {
  if (unfinished(run.state)) return false;
  if (run.facts.attempts.some((attempt) => !attempt.quiet)) return false;
  return tx
    .table("executions")
    .find({ run: run.id })
    .every(
      (execution) =>
        execution.cleaned ||
        !execution.facts ||
        execution.facts.state === "over" ||
        execution.facts.state === "never_started",
    );
}

/**
 * Current holder and FIFO waiting line for a queue key. Queries only active queue rows via
 * `runs_queue_key_state`.
 */
export function queueLine(
  tx: ReadTx,
  queueKey: string,
): { holder?: Row<"runs">; waiting: Row<"runs">[] } {
  const holder = tx.table("runs").find({ queueKey, queueState: "holder" }, { limit: 1 })[0];
  const waiting = tx
    .table("runs")
    .find({ queueKey, queueState: "waiting" })
    .sort(
      (a, b) => (a.queueSeq ?? 0) - (b.queueSeq ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  return { ...(holder && { holder }), waiting };
}

/** The runs a cancel_previous start would stop. */
export function queueStops(tx: ReadTx, key: string | undefined): RunId[] {
  if (!key) return [];
  const { holder, waiting } = queueLine(tx, key);
  return [...(holder ? [holder.id] : []), ...waiting.map(({ id }) => id)];
}

const nameOf = (tx: ReadTx, vault: Vault | undefined, holder: Row<"runs">, hideOutside: boolean) =>
  (holder.trust === "untrusted" || (hideOutside && holder.trust === "run_as_trusted")
    ? undefined
    : titleOf(holder.facts, (text) => maskRunText(tx, vault, holder.id)(text))) ??
  holder.facts.compiled.pipeline.name;

/** Who this run is waiting for, if it is currently queued behind a holder. */
export function waitingForOf(
  tx: ReadTx,
  run: Row<"runs">,
  vault: Vault | undefined,
  knownHolders?: Map<string, { id: RunId; name: string }>,
  hideOutside = false,
): { id: RunId; name: string } | undefined {
  if (!run.queueKey || run.queueState !== "waiting") return undefined;
  if (knownHolders) {
    if (!knownHolders.has(run.queueKey)) {
      const holder = tx
        .table("runs")
        .find({ queueKey: run.queueKey, queueState: "holder" }, { limit: 1 })[0];
      if (holder)
        knownHolders.set(run.queueKey, {
          id: holder.id,
          name: nameOf(tx, vault, holder, hideOutside),
        });
    }
    return knownHolders.get(run.queueKey);
  }
  const holder = tx
    .table("runs")
    .find({ queueKey: run.queueKey, queueState: "holder" }, { limit: 1 })[0];
  return holder ? { id: holder.id, name: nameOf(tx, vault, holder, hideOutside) } : undefined;
}
