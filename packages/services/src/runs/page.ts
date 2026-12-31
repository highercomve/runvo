import type { Operations } from "@runvo/api";
import { ok, refuse } from "@runvo/core";
import type { Ports } from "@runvo/ports";
import { activityId } from "../agents/line";

const PAGE_CHARS = 18_000;
const BATCH = 12;

export async function readRunPage(
  { store, logs }: Pick<Ports, "store" | "logs">,
  input: Operations["run.page"]["in"],
) {
  const { id, before } = input;
  const cursor = before?.match(/^(\d{1,12}):(\d{1,12})$/);
  if (before && !cursor) return refuse("invalid", "Use the returned cursor to read the next page.");
  const offset = Number(cursor?.[2] ?? 0);
  const found = store.read((tx) => {
    const run = tx.table("runs").get(id);
    if (!run) return undefined;
    if (run.trust !== "trusted") return { hidden: true as const };
    if ("execution" in input) {
      const row = tx.table("executions").get(input.execution);
      if (row?.run !== id) return undefined;
      return { log: row };
    }
    if (
      !run.facts.attempts.some((attempt) => attempt.id === input.attempt) &&
      !tx.table("executions").find({ run: id, attempt: input.attempt }, { limit: 1 }).length
    )
      return undefined;
    const next = cursor && activityId(input.attempt, Number(cursor[1]) + 1);
    return {
      activity: tx
        .table("activities")
        .find({ attempt: input.attempt }, { limit: BATCH + 1, ...(next && { next }) }),
    };
  });
  if (!found) return refuse("not_found", "There is no such step log or activity.");
  if ("hidden" in found) return ok({ hidden: true as const });

  const log = found.log;
  const rows: { position: number; text: string }[] = [];
  let missing = log?.logMissing ?? (log?.logDeleted ? "The log is missing." : undefined);
  let older: number | undefined;
  if (log && !log.logDeleted) {
    const end = Math.min(log.position, cursor ? Number(cursor[1]) + 1 : log.position);
    const begin = Math.max(0, end - BATCH);
    if (end > begin) {
      const lines = await logs.read(log.id, begin, end - begin);
      rows.push(
        ...lines.reverse().map(({ position, stream, text }) => ({
          position,
          text: `[${position} ${stream}] ${text}\n`,
        })),
      );
      if (lines.length < end - begin) missing ??= "Part of the log is missing.";
      if (begin > 0) older = begin - 1;
    }
  } else if (found.activity) {
    for (const row of found.activity.slice(0, BATCH))
      rows.push({
        position: Number(row.id.split("/").at(-1)),
        text: `${JSON.stringify(row.activity)}\n`,
      });
    const more = found.activity[BATCH];
    if (more) older = Number(more.id.split("/").at(-1));
  }
  let text = "";
  for (const [index, row] of rows.entries()) {
    // Mask keys before computing offsets so a page cannot expose half a key.
    const line = row.text.replace(/runvo_[0-9a-f]{64}/g, "[hidden]");
    const start = index === 0 ? offset : 0;
    const space = PAGE_CHARS - text.length;
    text += line.slice(start, start + space);
    if (start + space < line.length)
      return ok({ text, next: `${row.position}:${start + space}`, missing });
  }
  return ok({ text, ...(older !== undefined && { next: `${older}:0` }), missing });
}
