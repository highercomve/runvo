import { expect, test } from "bun:test";
import type { StepLine } from "@runvo/api";
import { sampleId, sampleRun } from "@runvo/fakes";
import { describeLive, liveRuns, runProgress } from "./progress";

const ask = { id: sampleId<"ask">(9), text: "Publish it?" };
const of = (state: "running" | "succeeded" | "failed" | "stopped", ...progress: StepLine[]) => runProgress(sampleRun({ state, progress }));

test("a group is one column, and what works, asks and comes next is named", () => {
  const seen = of(
    "running",
    { name: "build", state: "succeeded" },
    { name: "a", group: "review", state: "running", doing: "Read" },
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
  expect(seen).toMatchObject({ done: 1, total: 6, active: [{ name: "a" }, { name: "b" }], asking: [{ name: "b" }], next: "types, rules" });
  expect(seen.note).toBeUndefined();
});

test("a run that is over says where it broke, and what it went on without", () => {
  const lint: StepLine = { name: "lint", state: "failed", continuedAnyway: true, reason: "exit 2" };
  expect(of("failed", lint, { name: "test", state: "failed", reason: "exit 1" })).toMatchObject({ done: 1, note: "test: exit 1" });
  expect(of("succeeded", lint, { name: "test", state: "succeeded" }).note).toBe("lint failed, and the run went on");
  expect(of("stopped", { name: "test", state: "stopped" }).note).toBe("Stopped at test");
  expect(of("succeeded", { name: "test", state: "succeeded" }).note).toBeUndefined();
});

test("what needs the owner comes before what runs, and the line is in its order", () => {
  const run = (n: number, state: "queued" | "running" | "waiting" | "succeeded", progress: StepLine[] = []) => sampleRun({ id: sampleId(n), state, progress });
  const runs = [run(5, "queued"), run(4, "queued"), run(3, "waiting", [{ name: "ok", state: "waiting_input", ask }]), run(2, "running"), run(1, "succeeded")];
  const { asking, working, inLine } = liveRuns(runs);
  expect([asking, working, inLine].map((list) => list.map(({ id }) => id))).toEqual([[sampleId(3)], [sampleId(2)], [sampleId(4), sampleId(5)]]);
  expect(describeLive(runs)).toBe("1 waiting for you, 1 running, 2 in line");
  expect(describeLive([])).toBe("Nothing is running");
});
