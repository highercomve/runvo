import { expect, test } from "bun:test";
import { pipelineText } from "./index";

const problemsOf = (steps: string) => {
  const read = pipelineText.read(`version: 1\nname: Test\n${steps}`);
  return read.ok ? [] : read.problems.map(({ text, at }) => `${at?.line} ${text}`);
};

test("a mistake is named in plain words, at its line", () => {
  expect(problemsOf("steps:\n  - id: a\n    type: scrpt\n")).toEqual([
    '5 "type" must be script, agent or approval',
  ]);
  expect(problemsOf("steps:\n  - id: a\n    image: x\n")).toEqual([
    '4 "type" must be script, agent or approval',
  ]);
  expect(problemsOf("steps:\n  - id: a\n    type: script\n    image: 3\n")).toEqual([
    '6 "image" must be text',
    '4 "run" is missing',
  ]);
  expect(
    problemsOf(
      "steps:\n  - id: g\n    parallel:\n      - id: a\n        type: script\n        image: x\n        run: a\n        rnu: b\n",
    ),
  ).toEqual(["6 Unknown field: rnu"]);
  expect(
    problemsOf(
      "steps:\n  - id: a\n    type: script\n    image: x\n    run: a\n    when: { inputs.x: [] }\n",
    )[0],
  ).not.toContain("Invalid input");
  expect(problemsOf("")).toEqual(['1 "steps" is missing']);
});
