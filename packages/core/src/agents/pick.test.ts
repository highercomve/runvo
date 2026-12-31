import { expect, test } from "bun:test";
import type { ModelChoiceStatus, ModelLevels, UsageWindow } from "../types";
import { pickModel } from "./pick";

const claude = { agent: "claude", model: "claude-opus-4", effort: "medium" };
const codex = { agent: "codex", model: "gpt", effort: "medium" };
const agy = { agent: "agy", model: "gemini", effort: "medium" };

const usage = (
  used: number,
  resetsAt?: number,
  counts: UsageWindow["counts"] = "all",
): UsageWindow => ({ name: "Week", used, resetsAt, counts });

const show = (
  claude: Partial<ModelChoiceStatus>,
  codex: Partial<ModelChoiceStatus> = {},
  agy: Partial<ModelChoiceStatus> = {},
) =>
  new Map<string, ModelChoiceStatus>([
    ["claude", { name: "Claude", ...claude }],
    ["codex", { name: "Codex", ...codex }],
    ["agy", { name: "Antigravity", ...agy }],
  ]);

const choose = (levels: ModelLevels, status: ReturnType<typeof show>, otherMaker?: string) =>
  pickModel(levels, status, 100, 90, otherMaker);

test("picks the best level before comparing usage within it", () => {
  const levels = [[claude, codex], [agy]];
  const status = show(
    { windows: [usage(66), usage(80)] },
    { windows: [usage(74)] },
    { windows: [usage(2)] },
  );
  const picked = choose(levels, status);
  expect(picked).toMatchObject({
    choice: codex,
    reasons: [
      "Claude (claude-opus-4, medium): 80% used",
      "Codex (gpt, medium): 74% used",
      "Antigravity (gemini, medium): 2% used",
    ],
  });
  expect(choose(levels, status)).toEqual(picked);
  expect(choose([[claude], [codex]], show({}, { windows: [usage(74)] })).choice).toEqual(claude);
});

test("known usage precedes unknown, and equal usage follows list order", () => {
  expect(choose([[claude, codex]], show({}, { windows: [usage(89)] })).choice).toEqual(codex);
  for (const status of [show({}, {}), show({ windows: [usage(42)] }, { windows: [usage(42)] })]) {
    expect(choose([[claude, codex]], status).choice).toEqual(claude);
    expect(choose([[codex, claude]], status).choice).toEqual(codex);
  }
});

test("only live windows for the model or its family count", () => {
  const status = show(
    { windows: [usage(99, 100), usage(98, 200, ["sonnet"]), usage(32, 200, ["Opus"])] },
    { windows: [usage(40)] },
  );
  expect(choose([[claude, codex]], status).choice).toEqual(claude);
  expect(choose([[claude, codex]], status).reasons[0]).toContain("32% used");
  expect(
    choose([[claude, codex]], show({ windows: [usage(22, 99)] }, { windows: [usage(40)] })).choice,
  ).toEqual(codex);
  expect(choose([[claude]], show({ windows: [usage(95, 200, ["claude-opus-4"])] })).quota).toBe(
    true,
  );
});

test("the limit is inclusive, skips full choices across levels, and finds the earliest reset that could help", () => {
  const status = show(
    { windows: [usage(92, 140), usage(91, 120), usage(12, 110)] },
    { windows: [usage(90, 125)] },
    { windows: [usage(56)] },
  );
  expect(choose([[claude, codex], [agy]], status).choice).toEqual(agy);
  const waiting = choose([[claude, codex]], status);
  expect(waiting).toMatchObject({ quota: true, retryAt: 120 });
  expect(waiting.choice).toBeUndefined();
  expect(waiting.reasons[1]).toContain("90% used, left out");
  expect(pickModel([[codex]], status, 100, 91).choice).toEqual(codex);
  expect(choose([[claude]], show({ windows: [usage(90)] }))).toMatchObject({
    quota: true,
    reasons: ["Claude (claude-opus-4, medium): 90% used, left out"],
  });
});

test("lists every unavailable choice, including the earlier maker, and only checks known catalogs", () => {
  const status = show(
    { models: [{ id: claude.model, efforts: ["high"] }] },
    { models: [] },
    { unavailable: "sign in first" },
  );
  const out = choose([[claude, codex, agy, { agent: "missing", model: "x" }]], status);
  expect(out).toMatchObject({
    reasons: [
      "Claude (claude-opus-4, medium): effort unavailable, left out",
      "Codex (gpt, medium): model unavailable, left out",
      "Antigravity (gemini, medium): sign in first, left out",
      "missing (x): CLI unavailable, left out",
    ],
  });
  expect(choose([[claude]], show({})).choice).toEqual(claude);
  expect(
    choose([[claude]], show({ models: [{ id: claude.model, efforts: ["medium"] }] })).choice,
  ).toEqual(claude);
  expect(choose([[claude]], show({}), "claude")).toMatchObject({
    reasons: ["Claude (claude-opus-4, medium): made the earlier step, left out"],
  });
});
