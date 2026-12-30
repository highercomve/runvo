import { expect, test } from "bun:test";
import { accessRules, operationCatalog } from "@runvo/core";
import { inputs } from "./inputs";
import { describeOperation, findOperations, isOperation, operationInputSchema, operationTools } from "./operations";
import { READS } from "./web";

test("the shared operation descriptions cover the access table and keep credential fields in the app", () => {
  expect(Object.keys(operationCatalog).sort()).toEqual(Object.keys(accessRules.table).sort());
  for (const name of Object.keys(inputs).filter(isOperation)) {
    const info = describeOperation(name);
    expect(info.kind === "read", name).toBe(READS.includes(name));
    expect(info.inputSchema, name).toBeDefined();
    expect(info.example.operation).toBe(name);
    const schema = operationInputSchema(name);
    if (schema) expect(schema.safeParse(info.example.input).success, `${name}: ${JSON.stringify(info.example.input)}`).toBe(true);
    if (!operationCatalog[name].owner) expect(inputs[name].safeParse(info.example.input).success, name).toBe(true);
  }
  expect(describeOperation("secret.save").inputSchema.properties).toMatchObject({ name: {}, project: {} });
  for (const name of ["secret.save", "person.sign_in", "person.make_key", "connection.save", "notification.telegram_save", "system.recovery_confirm"] as const) {
    const fields = describeOperation(name).inputSchema.properties ?? {};
    expect(Object.keys(fields), name).not.toContain("value");
    expect(Object.keys(fields), name).not.toContain("token");
    expect(Object.keys(fields), name).not.toContain("password");
    expect(Object.keys(fields), name).not.toContain("key");
  }
  expect(describeOperation("run.press")).toMatchObject({
    decides: "key or owner",
    ownerDecisions: { next_model: expect.stringContaining("quota"), accept_explanation: expect.stringContaining("learning") },
  });
  expect(operationTools.read.readOnly).toBe(true);
  expect(operationTools.change.destructive).toBe(true);
});

test("search combines operation words and area and can read another page", () => {
  const first = findOperations();
  const next = findOperations("", first.nextOffset);
  expect(first.nextOffset).toBeDefined();
  expect(new Set([...first.items, ...next.items].map(({ name }) => name)).size).toBe(first.items.length + next.items.length);
  expect(findOperations("schedule create").items).toContainEqual(expect.objectContaining({ name: "trigger.save" }));
});
