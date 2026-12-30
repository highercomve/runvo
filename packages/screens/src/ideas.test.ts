import { expect, test } from "bun:test";
import { ideaInputValues } from "./ideas";

test("idea details fill matching text inputs and preserve other input defaults", () => {
  const entry = {
    title: "Use a cache",
    body: "Keep package files.\nReuse them later.",
    appliesWhen: "When rebuilding",
  };
  expect(
    ideaInputValues(
      {
        idea: { type: "string" },
        task: { type: "string" },
        title: { type: "string" },
        text: { type: "string" },
        count: { type: "number", default: 3 },
        test: { type: "boolean", default: true },
        other: { type: "string" },
      },
      entry,
    ),
  ).toEqual({
    idea: entry.body,
    task: entry.body,
    title: entry.title,
    text: entry.body,
    count: "3",
    test: true,
    other: "",
  });
  expect(ideaInputValues({ idea: { type: "number", default: 8 } }, entry)).toEqual({ idea: "8" });
});
