import { ok, refuse, type UsageWindow } from "@runvo/core";
import { z } from "zod";

const iso = z.iso.datetime({ offset: true });

export const usage = {
  command: ["bun", "/opt/runvo/agy-models.js", "usage"],
  read(output: string) {
    const windows: UsageWindow[] = [];
    for (const line of output.split("\n")) {
      const [group, label, remaining, time] = line.trimEnd().split("\t");
      const name = label?.trim().match(/^(.+) Limit Remaining$/i)?.[1];
      if (!group?.trim() || !name || !remaining || !/^\d+(?:\.\d+)?%$/.test(remaining)) continue;
      const left = Number(remaining.slice(0, -1));
      if (left > 100) continue;
      const at = iso.safeParse(time).success && time ? Date.parse(time) : NaN;
      const counts = group
        .trim()
        .replace(/\s+models?$/i, "")
        .split(/\s+and\s+|,\s*/i);
      windows.push({
        name,
        used: 100 - left,
        counts,
        ...(Number.isFinite(at) && { resetsAt: at }),
      });
    }
    return windows.length
      ? ok(windows)
      : refuse("unavailable", "This CLI didn't say what is left.");
  },
};
