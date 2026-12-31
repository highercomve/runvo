import { ok, refuse, type Time, type UsageWindow } from "@runvo/core";

const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

function reset(text: string, now: Time): Time | undefined {
  const match =
    /^([A-Z][a-z]{2}) (\d{1,2}), (?:(\d{4}), )?(\d{1,2})(?::(\d{2}))?(am|pm) \(([^)]+)\)$/.exec(
      text,
    );
  if (!match) return;
  const [, month, day = "", year, hour = "", minute = "0", half, timeZone] = match;
  const monthIndex = months.indexOf(month ?? "");
  if (monthIndex < 0 || +hour < 1 || +hour > 12 || +minute > 59 || +day < 1 || +day > 31) return;
  try {
    const zone = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      timeZoneName: "longOffset",
    });
    const parts = (at: Time, type: string) =>
      zone.formatToParts(at).find((part) => part.type === type)?.value;
    const y = Number(year ?? parts(now, "year"));
    const wall = Date.UTC(y, monthIndex, +day, (+hour % 12) + (half === "pm" ? 12 : 0), +minute);
    if (new Date(wall).getUTCMonth() !== monthIndex) return;
    const offset = (at: Time) => {
      const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(parts(at, "timeZoneName") ?? "");
      return match
        ? (match[1] === "+" ? 1 : -1) * (Number(match[2]) * 60 + Number(match[3])) * 60_000
        : 0;
    };
    const candidate = wall - offset(wall);
    const at = wall - offset(candidate);
    if (Number.isFinite(at) && at + offset(at) === wall) return at;
  } catch {
    // An unrecognized time zone leaves the reset time unknown.
  }
}

export const usage = {
  command: ["env", "TZ=UTC", "claude", "-p", "/usage"],
  read(output: string, now = Date.now()) {
    const windows: UsageWindow[] = [];
    for (const line of output.split("\n")) {
      const match =
        /^\s*Current ([\w -]+?)(?: \(([^)]+)\))?: (\d+(?:\.\d+)?)% used(?:\s*·|\s*$)/.exec(line);
      if (!match) continue;
      const [, title = "", scope, percent] = match;
      const used = Number(percent);
      if (used > 100) continue;
      const resetsAt = reset(/·\s*resets\s+(.+?)\s*$/.exec(line)?.[1] ?? "", now);
      windows.push({
        name: title.trim().replace(/^./, (letter) => letter.toUpperCase()),
        used,
        ...(resetsAt !== undefined && { resetsAt }),
        counts: !scope || scope.toLowerCase() === "all models" ? "all" : [scope],
      });
    }
    return windows.length
      ? ok(windows)
      : refuse("unavailable", "This CLI didn't say what is left.");
  },
};
