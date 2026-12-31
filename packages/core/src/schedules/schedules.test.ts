import { describe, expect, test } from "bun:test";
import { collectDueTimes, nextScheduleTime, nextScheduleTimes, parseScheduleSettings } from ".";

const utc = (iso: string) => Date.parse(iso);

describe("schedule rules", () => {
  test("computes next run in UTC", () => {
    const res = nextScheduleTime("0 9 * * *", "UTC", utc("2026-01-10T08:00:00Z"));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toBe(utc("2026-01-10T09:00:00Z"));
  });

  test("handles DST spring-forward when wall time does not exist (America/New_York)", () => {
    // 2026-03-08 02:30 does not exist in America/New_York (clocks jump 02:00 -> 03:00 EDT).
    const res = nextScheduleTime("30 2 * * *", "America/New_York", utc("2026-03-08T06:00:00Z"));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toBeDefined();
    if (res.value === undefined) return;
    expect(res.value).toBeGreaterThan(utc("2026-03-08T06:00:00Z"));
    // Must not loop or return NaN; either jumps to next day 02:30 EDT or rolls forward cleanly.
    const iso = new Date(res.value).toISOString();
    expect(iso).toMatch(/^2026-03-0[89]T/);
  });

  test("handles DST fall-back when wall time exists twice (America/New_York)", () => {
    // 2026-11-01 01:30 occurs twice in America/New_York: 05:30Z (EDT) and 06:30Z (EST).
    const first = nextScheduleTime("30 1 * * *", "America/New_York", utc("2026-11-01T04:00:00Z"));
    expect(first.ok).toBe(true);
    if (!first.ok || first.value === undefined) return;
    expect(first.value).toBe(utc("2026-11-01T05:30:00Z"));

    // After the first occurrence, the next run must move strictly forward (never repeat forever).
    const second = nextScheduleTime("30 1 * * *", "America/New_York", first.value);
    expect(second.ok).toBe(true);
    if (!second.ok || second.value === undefined) return;
    expect(second.value).toBeGreaterThan(first.value);
    // Next day 01:30 EST is 06:30Z.
    expect(new Date(second.value).toISOString()).toBe("2026-11-02T06:30:00.000Z");
  });

  test("handles February 29 leap year", () => {
    const res = nextScheduleTime("0 12 29 2 *", "UTC", utc("2026-01-01T00:00:00Z"));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toBe(utc("2028-02-29T12:00:00Z"));
  });

  test("handles end of month day 31 (skips shorter months)", () => {
    const res = nextScheduleTimes("0 8 31 * *", "UTC", utc("2026-01-01T00:00:00Z"), 3);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.map((ms) => new Date(ms).toISOString())).toEqual([
      "2026-01-31T08:00:00.000Z",
      "2026-03-31T08:00:00.000Z",
      "2026-05-31T08:00:00.000Z",
    ]);
  });

  test("returns plain error for invalid cron or wrong field count", () => {
    const bad = nextScheduleTime("99 9 * * *", "UTC", utc("2026-01-01T00:00:00Z"));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.problems[0]?.text.length).toBeGreaterThan(5);

    const short = nextScheduleTime("0 9 *", "UTC", utc("2026-01-01T00:00:00Z"));
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.problems[0]?.text).toContain("5 fields");

    const six = nextScheduleTime("0 0 9 * * *", "UTC", utc("2026-01-01T00:00:00Z"));
    expect(six.ok).toBe(false);
    if (!six.ok) expect(six.problems[0]?.text).toContain("5 fields");
  });

  test("returns plain error for unknown time zone", () => {
    const res = nextScheduleTime("0 9 * * *", "Mars/Olympus", utc("2026-01-01T00:00:00Z"));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.problems[0]?.text).toContain("Mars/Olympus");
  });

  test("returns undefined or invalid for a cron that never comes", () => {
    const res = nextScheduleTime("0 9 30 2 *", "UTC", utc("2026-01-01T00:00:00Z"));
    if (res.ok) expect(res.value).toBeUndefined();
    else expect(res.problems[0]?.text.length).toBeGreaterThan(5);
  });

  test("collectDueTimes counts missed runs in range", () => {
    const collected = collectDueTimes(
      "0 * * * *",
      "UTC",
      utc("2026-01-01T09:00:00Z"),
      utc("2026-01-01T12:15:00Z"),
    );
    expect(collected.count).toBe(4);
    expect(collected.times).toEqual([
      utc("2026-01-01T09:00:00Z"),
      utc("2026-01-01T10:00:00Z"),
      utc("2026-01-01T11:00:00Z"),
      utc("2026-01-01T12:00:00Z"),
    ]);
    expect(collected.truncated).toBe(false);
  });

  test("parseScheduleSettings applies defaults for missed and overlap", () => {
    const parsed = parseScheduleSettings({ cron: "0 9 * * *", timeZone: "UTC" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.missed).toBe("skip");
    expect(parsed.value.overlap).toBe("skip");
  });

  test("collectDueTimes keeps newest times when more than 200 are missed", () => {
    // 300 minutes: 00:00 to 04:59 inclusive = 300 times.
    const collected = collectDueTimes(
      "* * * * *",
      "UTC",
      utc("2026-01-10T00:00:00Z"),
      utc("2026-01-10T04:59:00Z"),
    );
    expect(collected.count).toBe(300);
    expect(collected.truncated).toBe(true);
    expect(collected.times.at(-1)).toBe(utc("2026-01-10T04:59:00Z"));
  });

  test("collectDueTimes stops scanning at 1000 and keeps the newest day window", () => {
    // 2 days of every-minute cron = 2880 minutes (> 1000).
    const collected = collectDueTimes(
      "* * * * *",
      "UTC",
      utc("2026-01-10T00:00:00Z"),
      utc("2026-01-12T00:00:00Z"),
    );
    expect(collected.truncated).toBe(true);
    expect(collected.capped).toBe(true);
    expect(collected.count).toBe(1000);
    expect(collected.times.at(-1)).toBe(utc("2026-01-12T00:00:00Z"));
  });
});
