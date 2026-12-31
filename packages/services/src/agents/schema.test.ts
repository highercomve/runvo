import { expect, test } from "bun:test";
import { outputFits, schemaProblem } from "./schema";

test("an output is JSON only, of exactly the shape that was asked for", () => {
  const schema = {
    type: "object",
    required: ["kind", "files"],
    properties: {
      kind: { enum: ["bug", null, { a: [1] }] },
      files: { type: "array", items: { type: ["string", "integer"] } },
    },
    additionalProperties: { type: "boolean" },
  };
  expect(schemaProblem(schema)).toBeUndefined();
  for (const good of [
    '{"kind":"bug","files":[]}',
    ' {"kind":{"a":[1]},"files":["a",2],"more":true}\n',
    '{"kind":null,"files":[]}',
  ])
    expect(outputFits(good, schema).ok).toBe(true);
  for (const bad of [
    "",
    "Here: {}",
    "{}",
    "[]",
    "null",
    '{"kind":"other","files":[]}',
    '{"kind":"bug","files":[1.5]}',
    '{"kind":"bug","files":[],"more":1}',
    '{"kind":{"a":[2]},"files":[]}',
  ])
    expect(outputFits(bad, schema).ok).toBe(false);
  // Names that every object has aren't in the JSON.
  expect(outputFits("{}", { required: ["toString"] }).ok).toBe(false);
  expect(outputFits('{"toString":1}', { properties: {}, additionalProperties: false }).ok).toBe(
    false,
  );
});

test("a schema that can't be checked is refused", () => {
  for (const bad of [
    1,
    { type: "text" },
    { type: [] },
    { required: "a" },
    { enum: [] },
    { items: { pattern: "x" } },
    { properties: { a: { $ref: "x" } } },
    { additionalProperties: { minimum: 1 } },
  ])
    expect(schemaProblem(bad)).toBeString();
});
