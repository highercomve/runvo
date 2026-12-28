import { expect, test } from "bun:test";
import type { StepLine } from "@runvo/api";
import { sampleRun } from "@runvo/fakes";
import { runProgress } from "./progress";

const of = (...progress: StepLine[]) => runProgress(sampleRun({ progress }));

test("a group is one column, and what works or waits now is named", () => {
  const seen = of(
    { name: "build", state: "succeeded" },
    { name: "a", group: "review", state: "running", doing: "Read" },
    { name: "b", group: "review", state: "waiting_input" },
    { name: "fix", state: "waiting" },
  );
  expect(seen.columns.map(({ name, steps }) => [name, steps.length])).toEqual([
    ["build", 1],
    ["review", 2],
    ["fix", 1],
  ]);
  expect(seen).toMatchObject({ done: 1, total: 4, active: [{ name: "a" }, { name: "b" }] });
  expect(seen.failed).toBeUndefined();
});

test("a failed step that the run may go on without isn't where it broke", () => {
  const seen = of({ name: "lint", state: "failed", continuedAnyway: true }, { name: "test", state: "failed", reason: "exit 1" });
  expect(seen).toMatchObject({ done: 1, failed: { name: "test" } });
});
