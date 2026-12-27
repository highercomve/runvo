import { expect, test } from "bun:test";
import { runnerExtraLabels } from "./labels";

test("an unlabeled installation gives the runner no extra labels", () => {
  expect(runnerExtraLabels("")).toEqual({});
  expect(runnerExtraLabels(undefined)).toEqual({});
  expect(runnerExtraLabels('{"runvo.test":"lab"}')).toEqual({ "runvo.test": "lab" });
});
