import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "@runvo/core";
import { agentCatalog } from "./index";

const now = Date.UTC(2026, 11, 28);

test("Claude reports session and scoped weekly usage with local reset times", () => {
  const { command, read } = agentCatalog.usage("claude");
  expect(command).toEqual(["env", "TZ=UTC", "claude", "-p", "/usage"]);
  const sample = `Subscription usage:
Current session: 18% used · 1h 52m of 5h · resets Dec 28, 9:30pm (America/Santiago)
Current week (all models): 45% used · day 4 of 7 · resets Jan 1, 2027, 1am (America/Santiago)
Current week (Fable): 0% used · resets Jan 1, 2027, 1am (America/Santiago)
More information below.`;
  expect(read(sample, now)).toEqual(
    ok([
      { name: "Session", used: 18, resetsAt: Date.UTC(2026, 11, 29, 0, 30), counts: "all" },
      { name: "Week", used: 45, resetsAt: Date.UTC(2027, 0, 1, 4), counts: "all" },
      { name: "Week", used: 0, resetsAt: Date.UTC(2027, 0, 1, 4), counts: ["Fable"] },
    ]),
  );
  expect(read("Current month (Fable): 100% used", now)).toEqual(
    ok([{ name: "Month", used: 100, counts: ["Fable"] }]),
  );
  expect(read("Current session: 18% used · resets Dec 28, 9pm (UTC)", now)).toEqual(
    ok([{ name: "Session", used: 18, counts: "all", resetsAt: Date.UTC(2026, 11, 28, 21) }]),
  );
});

test("Antigravity reports remaining percentages by model group, including new groups", () => {
  const { read } = agentCatalog.usage("agy");
  const sample = [
    "Gemini Models\tWeekly Limit Remaining\t86%\t2027-01-04T14:48:59Z",
    "Gemini Models\tFive Hour Limit Remaining\t90%\t2026-12-29T01:32:50Z",
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
  ].join("\n");
  expect(read(sample, now)).toEqual(
    ok([
      { name: "Weekly", used: 14, resetsAt: Date.UTC(2027, 0, 4, 14, 48, 59), counts: ["Gemini"] },
      {
        name: "Five Hour",
        used: 10,
        resetsAt: Date.UTC(2026, 11, 29, 1, 32, 50),
        counts: ["Gemini"],
      },
      { name: "Weekly", used: 0, counts: ["Claude", "GPT"] },
    ]),
  );
  expect(read("Gemini Pro\tMonthly Limit Remaining\t0%\t", now)).toEqual(
    ok([{ name: "Monthly", used: 100, counts: ["Gemini Pro"] }]),
  );
});

test("Codex reports windows in minutes and epoch seconds without account data", () => {
  const { read } = agentCatalog.usage("codex");
  const sample =
    '{"rateLimits":{},"rateLimitsByLimitId":{"codex":{"limitId":"codex","limitName":null,"primary":{"usedPercent":35,"windowDurationMins":10080,"resetsAt":1799022703},"secondary":null}}}';
  expect(read(sample, now)).toEqual(
    ok([{ name: "Week", used: 35, resetsAt: 1799022703000, counts: "all" }]),
  );
  expect(
    read(
      JSON.stringify({
        accountId: "example-account",
        rateLimits: {
          primary: null,
          secondary: {
            usedPercent: 100,
            windowDurationMins: 300,
            resetsAt: null,
            accountId: "example-account",
          },
        },
      }),
      now,
    ),
  ).toEqual(ok([{ name: "5 hours", used: 100, counts: "all" }]));
  expect(
    read(
      '{"rateLimitsByLimitId":{"extra":{"limitName":"Extra Model","primary":{"usedPercent":30,"windowDurationMins":20}}}}',
      now,
    ),
  ).toEqual(ok([{ name: "20 minutes", used: 30, counts: ["Extra Model"] }]));
  expect(
    read(
      '{"rateLimits":{"primary":{"usedPercent":35,"windowDurationMins":10080}},"rateLimitsByLimitId":{"extra":{"primary":{"usedPercent":30,"windowDurationMins":20}}}}',
      now,
    ),
  ).toEqual(
    ok([
      { name: "Week", used: 35, counts: "all" },
      { name: "20 minutes", used: 30, counts: ["extra"] },
    ]),
  );
});

test("the Codex catalog asks app-server for usage and prints only the limits", () => {
  const home = mkdtempSync(join(tmpdir(), "runvo-codex-catalog-"));
  const env = { ...process.env, HOME: home, TMPDIR: home, PATH: `${home}:${process.env.PATH}` };
  try {
    writeFileSync(
      join(home, "codex"),
      `#!/bin/sh\nexport CODEX_HOME="${home}"\nexec "${process.execPath}" "${join(import.meta.dir, "codex/fake-codex.ts")}" "$@"\n`,
      { mode: 0o755 },
    );
    const asked = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "codex/catalog-command.ts"), "usage"],
      { env },
    );
    expect(asked.exitCode).toBe(0);
    expect(JSON.parse(asked.stdout.toString())).toEqual({
      rateLimits: {
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_900_000_000 },
      },
    });
  } finally {
    rmSync(home, { recursive: true });
  }
});

test.each(["claude", "agy", "codex"])(
  "%s reports missing or unreadable usage as a plain problem",
  (agent) => {
    const { read } = agentCatalog.usage(agent);
    for (const output of [
      "",
      "Error: please sign in",
      '{"rateLimits":{"primary":null,"secondary":null}}',
    ]) {
      expect(read(output, now)).toMatchObject({
        ok: false,
        problems: [{ text: "This CLI didn't say what is left." }],
      });
    }
  },
);
