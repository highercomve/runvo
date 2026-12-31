import { ok, refuse, type UsageWindow } from "@runvo/core";
import { z } from "zod";
import { jsonIn } from "../claude/messages";

const window = z.object({
  usedPercent: z.number().min(0).max(100),
  windowDurationMins: z.number().int().positive().nullish(),
  resetsAt: z.number().int().min(0).max(8.64e12).nullish(),
});

const limits = z.object({
  limitId: z.string().nullish(),
  limitName: z.string().nullish(),
  primary: window.nullish(),
  secondary: window.nullish(),
});

export const rateLimits = z.object({
  rateLimits: limits.nullish(),
  rateLimitsByLimitId: z.record(z.string(), limits).nullish(),
});

function nameOf(minutes: number | null | undefined): string {
  if (!minutes) return "Usage limit";
  if (minutes === 10080) return "Week";
  if (minutes === 60) return "1 hour";
  if (minutes % 60 === 0) return `${minutes / 60} hours`;
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

export const usage = {
  command: ["bun", "/opt/runvo/codex-catalog.js", "usage"],
  read(output: string) {
    const found = jsonIn(output, rateLimits);
    const entries = Object.entries(found?.rateLimitsByLimitId ?? {});
    const top = found?.rateLimits;
    if (top && !entries.some(([key, limit]) => (limit.limitId ?? key) === (top.limitId ?? "codex")))
      entries.unshift(["codex", top]);
    const windows: UsageWindow[] = [];
    for (const [key, { limitId, limitName, primary, secondary }] of entries) {
      const id = limitId ?? key;
      for (const one of [primary, secondary]) {
        if (!one) continue;
        windows.push({
          name: nameOf(one.windowDurationMins),
          used: one.usedPercent,
          counts: id === "codex" ? "all" : [limitName || id],
          ...(one.resetsAt != null && { resetsAt: one.resetsAt * 1000 }),
        });
      }
    }
    return windows.length
      ? ok(windows)
      : refuse("unavailable", "This CLI didn't say what is left.");
  },
};
