import { describe, expect, test } from "bun:test";
import type { Client, Loaded } from "@runvo/client";
import { ok, type PipelineId, type ProjectId, type TriggerId } from "@runvo/core";
import { box } from "./box";
import {
  buildCronFromDraft,
  describeSchedule,
  formatScheduleTime,
  openSchedules,
  parseCronToDraft,
} from "./schedules";

const project = "01900000-0000-7000-8000-000000000001" as ProjectId;
const pipeline = "01900000-0000-7000-8000-000000000010" as PipelineId;
const trig1 = "01900000-0000-7000-8000-000000000101" as TriggerId;
const trig2 = "01900000-0000-7000-8000-000000000102" as TriggerId;

function mockClient(initial: { id: TriggerId; on: boolean; settings: Record<string, unknown> }[]) {
  const savedCalls: unknown[] = [];
  const trigBox = box<Loaded<{ items: unknown[]; next?: string }>>({
    is: "ready",
    value: {
      items: initial.slice(0, 1).map((t) => ({ ...t, pipeline, kind: "schedule" })),
      ...(initial.length > 1 ? { next: initial[0]?.id } : {}),
    },
    old: false,
  });
  const projBox = box<Loaded<unknown[]>>({ is: "ready", value: [], old: false });
  const client = {
    watch: (action: string) => {
      const b = action === "trigger.list" ? trigBox : projBox;
      return { now: b.now, changed: b.changed, close: () => {} };
    },
    call: async (action: string, input: Record<string, unknown>) => {
      if (action === "trigger.list" && input.next) {
        return ok({ items: initial.slice(1).map((t) => ({ ...t, pipeline, kind: "schedule" })) });
      }
      if (action === "trigger.save") {
        savedCalls.push(input);
        return ok({
          id: input.id ?? trig1,
          pipeline,
          kind: "schedule",
          on: input.on,
          settings: input.settings,
        });
      }
      return ok(null);
    },
  } as unknown as Client;
  return { client, trigBox, savedCalls };
}

describe("schedule screen helpers", () => {
  test("round-trips simple modes through cron", () => {
    const cases = [
      {
        mode: "every_hour" as const,
        minute: 15,
        hour: 9,
        daysOfWeek: [1],
        dayOfMonth: 1,
        cron: "",
      },
      { mode: "every_day" as const, minute: 30, hour: 8, daysOfWeek: [1], dayOfMonth: 1, cron: "" },
      {
        mode: "every_week" as const,
        minute: 0,
        hour: 10,
        daysOfWeek: [1, 3, 5],
        dayOfMonth: 1,
        cron: "",
      },
      {
        mode: "every_month" as const,
        minute: 45,
        hour: 6,
        daysOfWeek: [1],
        dayOfMonth: 15,
        cron: "",
      },
    ];
    for (const draft of cases) {
      const cron = buildCronFromDraft(draft);
      const parsed = parseCronToDraft(cron);
      expect(parsed.mode).toBe(draft.mode);
      expect(buildCronFromDraft(parsed)).toBe(cron);
    }
  });

  test("falls back to advanced for custom cron expressions", () => {
    const parsed = parseCronToDraft("*/15 * * * *");
    expect(parsed.mode).toBe("advanced");
    expect(parsed.cron).toBe("*/15 * * * *");
  });

  test("refuses empty weekly days instead of silently saving Monday", () => {
    expect(
      buildCronFromDraft({
        mode: "every_week",
        minute: 0,
        hour: 9,
        daysOfWeek: [],
        dayOfMonth: 1,
        cron: "",
      }),
    ).toBe("");
  });

  test("describes schedules in plain words", () => {
    expect(describeSchedule({ cron: "0 * * * *" })).toBe("Every hour at :00");
    expect(describeSchedule({ cron: "30 9 * * *" })).toBe("Every day at 09:30");
    expect(describeSchedule({ cron: "0 10 * * 1,3,5" })).toBe("Every Mon, Wed, Fri at 10:00");
    expect(describeSchedule({ cron: "15 8 1 * *" })).toBe("Every month on day 1 at 08:15");
  });

  test("formats times in the chosen time zone", () => {
    const formatted = formatScheduleTime(Date.parse("2026-01-10T12:00:00Z"), "UTC");
    expect(formatted).toContain("12:00");
    expect(formatted).toContain("Jan");
  });

  test("items 9, 10, 11, 14: preserves inputs, current on state, pagination, and advanced cron", async () => {
    const { client, trigBox, savedCalls } = mockClient([
      {
        id: trig1,
        on: true,
        settings: { cron: "0 9 * * *", timeZone: "UTC", inputs: { env: "staging" } },
      },
      { id: trig2, on: false, settings: { cron: "0 10 * * *", timeZone: "UTC" } },
    ]);
    const screen = openSchedules(client, {
      project,
      pipeline,
      inputRules: { env: { type: "string", required: true } },
      savedInputs: [],
    });
    await Bun.sleep(20);
    const items = screen.now().items;
    expect(items.is).toBe("ready");
    if (items.is === "ready") expect(items.value).toHaveLength(2);

    // Item 10: open edit while schedule is ON, then it flips OFF remotely before Save.
    screen.startEdit({
      id: trig1,
      pipeline,
      kind: "schedule",
      on: true,
      settings: { cron: "0 9 * * *", timeZone: "UTC", inputs: { env: "staging" } },
    });
    trigBox.set({
      is: "ready",
      value: {
        items: [
          {
            id: trig1,
            pipeline,
            kind: "schedule",
            on: false,
            settings: { cron: "0 9 * * *", timeZone: "UTC", inputs: { env: "staging" } },
          },
        ],
      },
      old: false,
    });

    // Item 14: Advanced -> simple -> Advanced preserves cron text.
    screen.updateDraft({ mode: "advanced", cron: "*/15 * * * *" });
    screen.updateDraft({ mode: "every_day" });
    screen.updateDraft({ mode: "advanced" });
    expect(screen.now().editing?.cron).toBe("*/15 * * * *");

    // Item 9: preserves own inputs and passes current `on: false`.
    const res = await screen.save();
    expect(res.ok).toBe(true);
    expect(savedCalls[0]).toMatchObject({
      on: false,
      settings: { cron: "*/15 * * * *", inputs: { env: "staging" } },
    });
    screen.close();
  });
});
