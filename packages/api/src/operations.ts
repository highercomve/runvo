import { type Action, operationCatalog, runOwnerDecisions } from "@runvo/core";
import type { z } from "zod";
import { connectionPreparation, inputs, operationChange, operationDescription, operationRead, operationSearch, programSettings, programTriggerSave, secretPreparation } from "./inputs";

export function isOperation(value: string): value is Action {
  return Object.hasOwn(operationCatalog, value);
}

const areas: Record<string, string> = {
  agent: "agents models usage settings",
  chat: "chat conversations main agent",
  inbox: "inbox questions approvals permissions",
  knowledge: "knowledge learning memories",
  notification: "notifications telegram webhooks",
  person: "account keys password passkey",
  start: "start launch runs",
  system: "system settings audit backups space",
  trigger: "triggers schedules automation",
};

function decides(name: Action) {
  const { owner, handoff, ownerForSomeInputs } = operationCatalog[name];
  return owner || handoff ? "owner" : ownerForSomeInputs ? "key or owner" : "key";
}

export function findOperations(words = "", offset = 0) {
  const terms = words.toLowerCase().match(/[a-z\d]+/g) ?? [];
  const matching = Object.keys(operationCatalog)
    .filter(isOperation)
    .filter((name) => {
      const area = name.split(".")[0] ?? "";
      const text = `${name} ${operationCatalog[name].description} ${areas[area] ?? ""}`.toLowerCase();
      return terms.every((word) => text.includes(word));
    })
    .map((name) => {
      const { description, kind } = operationCatalog[name];
      return { name, description, kind, decides: decides(name) };
    });
  return { items: matching.slice(offset, offset + 40), ...(offset + 40 < matching.length && { nextOffset: offset + 40 }) };
}

const descriptions: Record<string, string> = {
  id: "ID of the target, as returned by its read or list operation.",
  project: "ID of the project.",
  pipeline: "ID of the pipeline.",
  run: "ID of the run.",
  execution: "Execution ID from the run steps.",
  attempt: "Attempt ID from the run steps.",
  login: "ID of the agent or tool login.",
  to: "ID of the destination.",
  basedOn: "Version or revision from the last read. Use trigger.list for a trigger revision and pipeline.get for savedInputsRevision.",
  basis: "Basis from the last read. Send it unchanged.",
  next: "Cursor from the last page.",
  before: "Cursor from the last page.",
  yaml: "The full pipeline YAML.",
  button: "Name of the run button from the run view.",
  values: "Input names and values. Use null to remove a saved set.",
};

type Schema = z.core.JSONSchema.JSONSchema;

function explain(schema: Schema) {
  for (const [field, value] of Object.entries(schema.properties ?? {})) {
    if (typeof value === "boolean") continue;
    value.description ??=
      descriptions[field] ??
      `${field
        .replace(/([A-Z])/g, " $1")
        .toLowerCase()
        .replace(/^./, (char) => char.toUpperCase())} for this operation.`;
    explain(value);
  }
  for (const item of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.prefixItems ?? []), ...arrayItems(schema)]) if (typeof item !== "boolean") explain(item);
  return schema;
}

const arrayItems = (schema: Schema) => (Array.isArray(schema.items) ? schema.items : schema.items === undefined ? [] : [schema.items]);

function example(schema: Schema | boolean, field = ""): unknown {
  if (typeof schema === "boolean") return undefined;
  const option = schema.anyOf?.[0] ?? schema.oneOf?.[0];
  if (option) return example(option, field);
  if (schema.examples?.length) return schema.examples[0];
  if ("const" in schema) return schema.const;
  if (schema.enum?.length) return schema.enum[0];
  switch (schema.type) {
    case "object":
      return Object.fromEntries((schema.required ?? []).map((key) => [key, example(schema.properties?.[key] ?? {}, key)]));
    case "array":
      if (schema.prefixItems) return schema.prefixItems.map((item) => example(item));
      return Array.from({ length: schema.minItems ?? 0 }, () => example(arrayItems(schema)[0] ?? {}));
    case "boolean":
      return true;
    case "number":
    case "integer":
      return Math.max(schema.minimum ?? 0, 1);
    case "null":
      return null;
    default:
      if (schema.format === "uuid") return "01890000-0000-7000-8000-000000000001";
      if (field === "yaml") return "version: 1\nname: Hello\nsteps:\n  - id: hello\n    type: script\n    image: alpine:3.22\n    run: echo Hello";
      return "example";
  }
}

export function operationInputSchema(name: Action) {
  const { owner } = operationCatalog[name];
  const preparations: Partial<Record<Action, z.ZodType>> = {
    "secret.save": secretPreparation,
    "secret.delete": inputs["secret.delete"],
    "connection.save": connectionPreparation,
    "connection.delete": inputs["connection.delete"],
    "knowledge.decide": inputs["knowledge.decide"].pick({ items: true }).strip(),
    "inbox.permit": inputs["inbox.permit"].pick({ id: true }).strip(),
    "inbox.approve": inputs["inbox.approve"].pick({ id: true }).strip(),
    "inbox.allow_more_work": inputs["inbox.allow_more_work"].pick({ id: true }).strip(),
    "tool.install": inputs["tool.install"],
    "notification.webhook_delete": inputs["notification.webhook_delete"],
    "notification.webhook_save": inputs["notification.webhook_save"].omit({ address: true }),
    "trigger.save": programTriggerSave,
    "system.save_settings": programSettings,
    "notification.telegram_save": inputs["notification.telegram_save"].omit({ token: true }),
  };
  return preparations[name] ?? (owner ? undefined : inputs[name]);
}

export function describeOperation(name: Action) {
  const operation = operationCatalog[name];
  const { owner } = operation;
  const shape = operationInputSchema(name);
  const schema = explain(shape?.toJSONSchema({ io: "input", unrepresentable: "any" }) ?? { type: "object", properties: {}, additionalProperties: false });
  return {
    name,
    description: operation.description,
    kind: operation.kind,
    decides: decides(name),
    ...(owner && { owner }),
    inputSchema: schema,
    ...(name === "run.press" && {
      ownerDecisions: runOwnerDecisions,
    }),
    example: { operation: name, input: example(schema), ...(operation.kind === "delete" && { confirm: name === "system.stop_everything" ? "everything" : "Target name" }) },
  };
}

/** The generic tool definitions are shared by callers. Its transport supplies the execution and authentication. */
export const operationTools = {
  find_operations: { description: "Find Runvo operations by words or area. Pass offset from nextOffset for more.", schema: operationSearch, readOnly: true, destructive: false },
  describe_operation: { description: "Read an operation's fields, example and who decides.", schema: operationDescription, readOnly: true, destructive: false },
  read: { description: "Run a read operation. Use find_operations and describe_operation for names and fields.", schema: operationRead, readOnly: true, destructive: false },
  change: {
    description: "Run a change or deletion with a Use everything key. Choose and reuse a requestId for retries. Repeat the target name in confirm for deletions.",
    schema: operationChange,
    readOnly: false,
    destructive: true,
  },
};
