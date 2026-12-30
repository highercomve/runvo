import { Cron } from "croner";
import { z } from "zod";
import { ok, type Result, refuse, type Time, type Value, values } from "../types";

export const scheduleMissed = z.enum(["skip", "run_once"]);
export const scheduleOverlap = z.enum(["skip", "queue", "allow"]);

export const scheduleSettingsSchema = z.strictObject({
  name: z.string().trim().min(1).max(100).optional(),
  cron: z.string().trim().min(1).max(200),
  timeZone: z.string().trim().min(1).max(100),
  saved: z.string().trim().min(1).max(100).optional(),
  inputs: values.optional(),
  missed: scheduleMissed.default("skip"),
  overlap: scheduleOverlap.default("skip"),
});

export type ScheduleSettings = {
  name?: string;
  cron: string;
  timeZone: string;
  saved?: string;
  inputs?: Record<string, Value>;
  missed: "skip" | "run_once";
  overlap: "skip" | "queue" | "allow";
};

/** Validates an IANA time zone name using Intl without requiring Node or Bun APIs. */
export function checkTimeZone(timeZone: string): Result<string> {
  const trimmed = timeZone.trim();
  if (!trimmed) return refuse("invalid", "Pick a time zone.", { field: "timeZone" });
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return ok(trimmed);
  } catch {
    return refuse("invalid", `Unknown time zone "${trimmed}".`, { field: "timeZone" });
  }
}

function makeCron(cron: string, timeZone: string): Result<Cron> {
  const tz = checkTimeZone(timeZone);
  if (!tz.ok) return tz;
  const text = cron.trim();
  if (!text) return refuse("invalid", "Enter a schedule cron expression.", { field: "cron" });
  const parts = text.split(/\s+/);
  if (parts.length !== 5) {
    return refuse(
      "invalid",
      `A cron expression needs 5 fields (minute hour day month weekday), not ${parts.length}.`,
      { field: "cron" },
    );
  }
  try {
    return ok(new Cron(text, { timezone: tz.value, paused: true, protect: true }));
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const clean = raw.replace(/^CronPattern:\s*/i, "").trim();
    return refuse(
      "invalid",
      clean ? `Invalid schedule: ${clean}` : "This cron expression isn't valid.",
      { field: "cron" },
    );
  }
}

/**
 * Returns the next planned run strictly after `after` in the given time zone.
 * `ok(undefined)` means the cron syntax is valid but no future run exists.
 */
export function nextScheduleTime(
  cron: string,
  timeZone: string,
  after: Time,
): Result<Time | undefined> {
  const parsed = makeCron(cron, timeZone);
  if (!parsed.ok) return parsed;
  try {
    const next = parsed.value.nextRun(new Date(after));
    if (!next) return ok(undefined);
    const ms = next.getTime();
    if (!Number.isFinite(ms)) return ok(undefined);
    if (ms <= after) {
      const later = parsed.value.nextRun(new Date(after + 1000));
      return ok(later ? later.getTime() : undefined);
    }
    return ok(ms);
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    return refuse("invalid", raw || "This cron expression can't be calculated.", { field: "cron" });
  }
}

/** Returns up to `count` upcoming planned times strictly after `after`. */
export function nextScheduleTimes(
  cron: string,
  timeZone: string,
  after: Time,
  count: number,
): Result<Time[]> {
  if (count <= 0) return ok([]);
  const parsed = makeCron(cron, timeZone);
  if (!parsed.ok) return parsed;
  const out: Time[] = [];
  let cursor = after;
  for (let i = 0; i < count; i++) {
    const next = parsed.value.nextRun(new Date(cursor));
    if (!next) break;
    const ms = next.getTime();
    if (!Number.isFinite(ms) || ms <= cursor) break;
    out.push(ms);
    cursor = ms;
  }
  return ok(out);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Lists due times in `[firstDue, now]` (inclusive). Keeps the **newest** `maxCollect` times
 * while counting total due times up to `maxScan`. If the scan limit is hit before `now`,
 * scans again from one day before `now` so the newest window ends at `now` and sets `capped: true`.
 */
export function collectDueTimes(
  cron: string,
  timeZone: string,
  firstDue: Time,
  now: Time,
  maxCollect = 200,
  maxScan = 1000,
): { times: Time[]; count: number; truncated: boolean; capped?: boolean } {
  if (firstDue > now) return { times: [], count: 0, truncated: false };
  const parsed = makeCron(cron, timeZone);
  if (!parsed.ok) return { times: [firstDue], count: 1, truncated: false };

  const pushNewest = (times: Time[], ms: Time) => {
    times.push(ms);
    if (times.length > maxCollect) times.shift();
  };

  let times: Time[] = [firstDue];
  let count = 1;
  let cursor = firstDue;
  let hitLimit = false;
  while (cursor < now) {
    if (count >= maxScan) {
      hitLimit = true;
      break;
    }
    const next = parsed.value.nextRun(new Date(cursor));
    if (!next) break;
    const ms = next.getTime();
    if (!Number.isFinite(ms) || ms <= cursor || ms > now) break;
    count++;
    pushNewest(times, ms);
    cursor = ms;
  }

  if (hitLimit) {
    const dayStart = Math.max(firstDue, now - DAY_MS);
    const tail: Time[] = [];
    let tailCursor = dayStart - 1;
    let tailCount = 0;
    const tailLimit = Math.max(maxScan, 1500);
    while (tailCount < tailLimit) {
      const next = parsed.value.nextRun(new Date(tailCursor));
      if (!next) break;
      const ms = next.getTime();
      if (!Number.isFinite(ms) || ms <= tailCursor || ms > now) break;
      tailCount++;
      pushNewest(tail, ms);
      tailCursor = ms;
    }
    if (tail.length > 0) times = tail;
    return { times, count, truncated: true, capped: true };
  }

  return { times, count, truncated: count > times.length };
}

/** Parses and validates schedule trigger settings, including cron and time zone. */
export function parseScheduleSettings(raw: unknown): Result<ScheduleSettings> {
  const parsed = scheduleSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join(".");
    if (field === "cron") return refuse("invalid", "Enter a cron expression.", { field: "cron" });
    if (field === "timeZone") return refuse("invalid", "Pick a time zone.", { field: "timeZone" });
    if (field === "missed")
      return refuse("invalid", 'Missed rule must be "skip" or "run_once".', { field: "missed" });
    if (field === "overlap")
      return refuse("invalid", 'Overlap rule must be "skip", "queue", or "allow".', {
        field: "overlap",
      });
    if (field === "name")
      return refuse("invalid", "The schedule name must be 1 to 100 characters.", { field: "name" });
    return refuse(
      "invalid",
      field ? `"${field}" isn't valid for a schedule.` : "These schedule settings aren't valid.",
      field ? { field } : undefined,
    );
  }
  const value = parsed.data;
  const check = makeCron(value.cron, value.timeZone);
  if (!check.ok) return check;
  return ok({
    ...(value.name !== undefined && { name: value.name }),
    cron: value.cron,
    timeZone: value.timeZone,
    ...(value.saved !== undefined && { saved: value.saved }),
    ...(value.inputs !== undefined && { inputs: value.inputs }),
    missed: value.missed,
    overlap: value.overlap,
  });
}
