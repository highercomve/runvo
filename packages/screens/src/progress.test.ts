import { expect, test } from "bun:test";
import type { StepLine } from "@runvo/api";
import { sampleId, sampleRun } from "@runvo/fakes";
import { describeDoing, describeLive, endedRuns, liveRuns, runProgress } from "./progress";

const ask = { id: sampleId<"ask">(9), text: "Publish it?", since: 1000 };

const of = (state: "running" | "succeeded" | "failed" | "stopped", ...progress: StepLine[]) =>
  runProgress(sampleRun({ state, progress }));

test("a group is one column, and what works, asks and comes next is named", () => {
  const seen = of(
    "running",
    { name: "build", state: "succeeded" },
    { name: "a", group: "review", state: "running", doing: { title: "Read" } },
    { name: "b", group: "review", state: "waiting_input", ask },
    { name: "types", group: "checks", state: "waiting" },
    { name: "rules", group: "checks", state: "waiting" },
    { name: "publish", state: "waiting" },
  );
  expect(seen.columns.map(({ name, steps }) => [name, steps.length])).toEqual([
    ["build", 1],
    ["review", 2],
    ["checks", 2],
    ["publish", 1],
  ]);
  expect(seen).toMatchObject({
    done: 1,
    total: 6,
    active: [{ name: "a" }, { name: "b" }],
    asking: [{ name: "b" }],
    next: "types, rules",
  });
  expect(seen.note).toBeUndefined();
});

test("a run that is over says where it broke, and what it went on without", () => {
  const lint: StepLine = { name: "lint", state: "failed", continuedAnyway: true, reason: "exit 2" };
  expect(of("failed", lint, { name: "test", state: "failed", reason: "exit 1" })).toMatchObject({
    done: 1,
    broken: ["test"],
    note: "test: exit 1",
  });
  expect(of("succeeded", lint, { name: "test", state: "succeeded" })).toMatchObject({
    broken: ["lint"],
    note: "lint failed, and the run went on",
  });
  expect(of("stopped", { name: "test", state: "stopped" }).note).toBe("Stopped at test");
  expect(of("succeeded", { name: "test", state: "succeeded" }).note).toBeUndefined();
});

test("a real failure is named before a check that couldn't run, and an allowed gap isn't hidden", () => {
  const gap: StepLine = {
    name: "types",
    state: "failed",
    couldntCheck: true,
    reason: "volume is in use",
  };
  expect(of("failed", gap, { name: "rules", state: "failed", reason: "exit 1" })).toMatchObject({
    broken: ["rules"],
    note: "rules: exit 1",
  });
  const allowed = { ...gap, continuedAnyway: true as const };
  expect(of("succeeded", allowed, { name: "test", state: "succeeded" })).toMatchObject({
    broken: ["types"],
    unchecked: 1,
    note: "types (volume is in use) couldn’t check, and the run went on",
  });
});

test("what needs the owner comes before what runs, and the line is in its order", () => {
  const run = (
    n: number,
    state: "queued" | "running" | "waiting" | "succeeded",
    progress: StepLine[] = [],
  ) => sampleRun({ id: sampleId(n), state, progress });
  const runs = [
    run(5, "queued"),
    run(4, "queued"),
    run(3, "waiting", [{ name: "ok", state: "waiting_input", ask }]),
    run(2, "running"),
    run(1, "succeeded"),
  ];
  const { asking, working, inLine } = liveRuns(runs);
  expect([asking, working, inLine].map((list) => list.map(({ id }) => id))).toEqual([
    [sampleId(3)],
    [sampleId(2)],
    [sampleId(4), sampleId(5)],
  ]);
  expect(describeLive(runs)).toBe("1 waiting for you, 1 running, 2 in line");
  expect(describeLive([])).toBe("Nothing is running");
});

test("what an agent does is said in words, and a long silence is noticed", () => {
  expect(describeDoing({ title: "ls", kind: "command", at: 0 }, 60_000)).toEqual({
    text: "Command: ls",
    silent: false,
  });
  expect(describeDoing({ title: "Read: a.ts", kind: "tool_call", at: 0 }, 180_000)).toEqual({
    text: "Read: a.ts",
    silent: true,
  });
  expect(describeDoing({ title: "Read: a.ts" }, 180_000)).toEqual({
    text: "Read: a.ts",
    silent: false,
  });
});

test("of the runs that are over, the one that ended last is first", () => {
  const run = (n: number, begin: number, end?: number) =>
    sampleRun({
      id: sampleId(n),
      state: end ? "succeeded" : "running",
      begin,
      ...(end && { end }),
    });
  expect(endedRuns([run(3, 30), run(2, 20, 25), run(1, 10, 40)]).map(({ id }) => id)).toEqual([
    sampleId(1),
    sampleId(2),
  ]);
});

test("a continued check result is neither counted twice nor blamed for a later failure", () => {
  const lint: StepLine = { name: "lint", state: "failed", continuedAnyway: true };
  const result: StepLine = {
    name: "checks-result",
    state: "failed",
    continuedAnyway: true,
    fixResult: true,
  };
  expect(of("succeeded", lint, result)).toMatchObject({ broken: ["lint"], done: 2 });
  expect(of("failed", lint, result, { name: "publish", state: "failed" })).toMatchObject({
    broken: ["publish"],
    note: "publish: It failed.",
  });
});

test("a failed script is told in its own words, and they can't pass for a reason of Runvo", () => {
  const verdict: StepLine = {
    name: "verdict",
    state: "failed",
    reason: "exit code 1",
    words: "main moved during the validation. Start it again.",
  };
  expect(of("failed", verdict).note).toBe(
    "verdict: “main moved during the validation. Start it again.”",
  );
  expect(of("failed", { ...verdict, words: "timeout" }).note).toBe("verdict: “timeout”");
  expect(of("succeeded", { ...verdict, words: "3 warnings", continuedAnyway: true }).note).toBe(
    "verdict (“3 warnings”) failed, and the run went on",
  );
});
