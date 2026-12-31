import { expect, test } from "bun:test";
import { accessRules, operationCatalog } from "@runvo/core";
import type { z } from "zod";
import { inputs } from "./inputs";
import {
  describeOperation,
  findOperations,
  isOperation,
  operationInputSchema,
  operationTools,
} from "./operations";
import { READS } from "./web";

function expectFieldDescriptions(schema: z.core.JSONSchema.JSONSchema, path: string) {
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    if (typeof value === "boolean") continue;
    expect(value.description, `${path}.${key}`).toBeTruthy();
    expect(value.description, `${path}.${key}`).not.toEndWith("for this operation.");
    expectFieldDescriptions(value, `${path}.${key}`);
  }
  for (const child of [
    ...(schema.anyOf ?? []),
    ...(schema.oneOf ?? []),
    ...(schema.prefixItems ?? []),
  ])
    if (typeof child !== "boolean") expectFieldDescriptions(child, path);
  if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items))
    expectFieldDescriptions(schema.items, path);
}

test("the shared operation descriptions cover the access table and keep credential fields in the app", () => {
  expect(Object.keys(operationCatalog).sort()).toEqual(Object.keys(accessRules.table).sort());
  for (const name of Object.keys(inputs).filter(isOperation)) {
    const info = describeOperation(name);
    expect(info.kind === "read", name).toBe(READS.includes(name));
    expect(info.inputSchema, name).toBeDefined();
    expectFieldDescriptions(info.inputSchema, name);
    expect(info.example.operation).toBe(name);
    const schema = operationInputSchema(name);
    if (schema)
      expect(
        schema.safeParse(info.example.input).success,
        `${name}: ${JSON.stringify(info.example.input)}`,
      ).toBe(true);
    if (!operationCatalog[name].owner)
      expect(inputs[name].safeParse(info.example.input).success, name).toBe(true);
  }
  expect(describeOperation("secret.save").inputSchema.properties).toMatchObject({
    name: {},
    project: {},
  });
  for (const name of [
    "secret.save",
    "person.sign_in",
    "person.make_key",
    "connection.save",
    "notification.telegram_save",
    "system.recovery_confirm",
  ] as const) {
    const fields = describeOperation(name).inputSchema.properties ?? {};
    expect(Object.keys(fields), name).not.toContain("value");
    expect(Object.keys(fields), name).not.toContain("token");
    expect(Object.keys(fields), name).not.toContain("password");
    expect(Object.keys(fields), name).not.toContain("key");
  }
  expect(describeOperation("run.press")).toMatchObject({
    decides: "key or owner",
    ownerDecisions: {
      next_model: expect.stringContaining("quota"),
      accept_explanation: expect.stringContaining("learning"),
    },
  });
  expect(describeOperation("knowledge.link").inputSchema.properties?.how).toMatchObject({
    enum: ["supports", "contradicts", "part_of"],
  });
  expect(
    describeOperation("notification.webhook_save").inputSchema.properties?.waits,
  ).toMatchObject({ description: expect.stringContaining("waits for an answer") });
  expect(describeOperation("start.release").inputSchema.properties?.start).toMatchObject({
    description: expect.stringContaining("discards"),
  });
  expect(operationTools.read.readOnly).toBe(true);
  expect(operationTools.change.destructive).toBe(true);
});

test("search combines operation words and area and can read another page", () => {
  const first = findOperations();
  const next = findOperations("", first.nextOffset);
  expect(first.nextOffset).toBeDefined();
  expect(new Set([...first.items, ...next.items].map(({ name }) => name)).size).toBe(
    first.items.length + next.items.length,
  );
  expect(findOperations("schedule create").items).toContainEqual(
    expect.objectContaining({ name: "trigger.save" }),
  );
});
