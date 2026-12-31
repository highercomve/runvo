import {
  chatFilePath,
  filePath,
  inputs,
  type OperationChange,
  type OperationRead,
  type Operations,
  operationInputSchema,
  pathOf,
} from "@runvo/api";
import {
  type Action,
  id,
  ok,
  operationCatalog,
  type Result,
  refuse,
  utf8Length,
} from "@runvo/core";
import { DownloadRefused } from "./client";
import type { Client } from "./interfaces";

type Read = OperationRead;
type Change = OperationChange;

type Schema<A extends Action> = {
  safeParse(
    input: unknown,
  ):
    | { success: true; data: Operations[A]["in"] }
    | { success: false; error: { issues: { path: PropertyKey[] }[] } };
};

const schemas: { [A in Action]: Schema<A> } = inputs;

export function pageOperationAnswer(value: unknown, offset: number, requestId?: string) {
  const serialized = JSON.stringify(value) ?? "null";
  const json = serialized.replace(/runvo_[0-9a-f]{64}/g, "[hidden]");
  if (offset === 0 && utf8Length(JSON.stringify(json)) <= 40_000)
    return ok(json === serialized ? value : JSON.parse(json));
  if (offset >= json.length)
    return refuse("invalid", "Use the nextOffset returned by the previous answer.");
  let end = Math.min(offset + 6_000, json.length);
  if (json.charCodeAt(end) >= 0xdc00 && json.charCodeAt(end) <= 0xdfff) end--;
  return ok({
    encoding: "json-text",
    text: json.slice(offset, end),
    ...(end < json.length && {
      nextOffset: end,
      next: requestId
        ? "Repeat with the same requestId and nextOffset as offset. Join the text chunks."
        : "Repeat with nextOffset as offset and join the text chunks.",
    }),
    ...(requestId && { requestId }),
  });
}

function link(address: string, problem: string) {
  return problem.replace(
    /\b(Open |on |at )(\/[\w/?=&.%:#-]+)/g,
    (_, before: string, path: string) => `${before}${address}${path}`,
  );
}

export async function callOperation(
  client: Client,
  address: string,
  mode: "read" | "change",
  args: Read | Change,
  options: { newId: () => string; upload?: unknown; encode?: (data: Uint8Array) => string },
): Promise<Result<unknown>> {
  const { operation, input = {}, offset = 0 } = args;
  const item = operationCatalog[operation];
  if ((mode === "read") !== (item.kind === "read"))
    return refuse("invalid", `Use ${item.kind === "read" ? "read" : "change"} for ${operation}.`);
  if (item.owner) {
    const prepared = operationInputSchema(operation)?.safeParse(input).data;
    const result = await client.call(operation, {}, undefined, {
      prepare: prepared && typeof prepared === "object" ? prepared : {},
    });
    if (result.ok) return refuse("unavailable", "The server did not return an owner handoff.");
    const problems = result.problems.map((problem) => {
      const url = problem.url && address + problem.url;
      return { ...problem, text: link(address, problem.text), ...(url && { url }) };
    });
    const problem = problems[0];
    if (
      problem?.url?.includes("?") &&
      (operation === "secret.save" || operation === "connection.save")
    )
      return ok({ next: problem.text, url: problem.url });
    return { ok: false, problems };
  }
  if (operation === "knowledge.export") {
    const parsed = inputs[operation].safeParse(input);
    if (!parsed.success || !options.encode)
      return refuse("invalid", "Give a project ID or null for a global export.");
    try {
      const bytes = new Uint8Array(12_000);
      let position = 0;
      let length = 0;
      for await (const chunk of await client.transfers.downloadKnowledge(parsed.data)) {
        const start = Math.max(0, offset - position);
        const part = chunk.subarray(start, start + bytes.length - length);
        bytes.set(part, length);
        length += part.length;
        position += chunk.length;
        if (length === bytes.length) break;
      }
      return ok({
        encoding: "base64",
        bytes: options.encode(bytes.subarray(0, length)),
        ...(length === bytes.length && { nextOffset: offset + length }),
        url: `${address}${pathOf(operation)}?input=${encodeURIComponent(JSON.stringify(input))}`,
      });
    } catch (error) {
      return error instanceof DownloadRefused
        ? { ok: false, problems: error.problems }
        : refuse("unavailable", "The knowledge export could not be downloaded.");
    }
  }
  if (operation === "notification.telegram_save" && "token" in input)
    return refuse(
      "invalid",
      "Remove token from the input and retry. The owner enters it in Runvo.",
    );
  if (operation === "notification.webhook_save" && "address" in input)
    return refuse(
      "invalid",
      "Remove address from the input and retry. The owner enters it in Runvo.",
    );
  const parsed = schemas[operation].safeParse(input);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".");
    return refuse(
      "invalid",
      `Check ${field || "the input"} with describe_operation for ${operation}.`,
    );
  }
  const requestId =
    mode === "change"
      ? (("requestId" in args ? args.requestId : undefined) ?? options.newId())
      : undefined;
  if (mode === "change" && offset > 0 && (!("requestId" in args) || !args.requestId))
    return refuse("invalid", "Use the requestId from the previous answer to continue a change.");
  const confirm = "confirm" in args ? args.confirm : undefined;
  if (options.upload !== undefined && operation !== "chat.upload")
    return refuse("invalid", "Only chat.upload accepts file bytes.");
  const result = await client.call(operation, parsed.data, requestId && `op/${requestId}`, {
    confirm,
  });
  if (!result.ok) {
    return {
      ok: false,
      problems: result.problems.map((problem) => ({
        ...problem,
        text:
          link(address, problem.text) +
          (problem.code === "signed_out"
            ? ` Reconnect with a key from ${address}/keys.`
            : problem.code === "not_found"
              ? " Use the matching list operation to check the ID and scope."
              : ""),
      })),
    };
  }
  const value = result.value;
  if (operation === "chat.upload" && value && typeof value === "object" && "id" in value) {
    const file = id<"file">().safeParse(value.id).data;
    if (file && options.upload) {
      const uploaded = await client.transfers.upload(file, options.upload, () => {}).answer;
      if (!uploaded.ok) return uploaded;
      return ok({ ...uploaded.value, url: `${address}${chatFilePath(file)}` });
    }
    if (file)
      return ok({
        ...value,
        url: `${address}${chatFilePath(file)}`,
        next: "Send the file bytes by authenticated PUT, or repeat with data and the same requestId.",
        requestId,
      });
  }
  if (
    item.handoff &&
    value &&
    typeof value === "object" &&
    "terminal" in value &&
    typeof value.terminal === "string"
  ) {
    const tool =
      operation === "tool.sign_in" && "tool" in value && typeof value.tool === "string"
        ? `?tool=${encodeURIComponent(value.tool)}`
        : "";
    return ok({
      url: `${address}${item.handoff}${encodeURIComponent(value.terminal)}${tool}`,
      next: "Show this link to the owner to finish sign-in.",
    });
  }
  if (
    operation === "trigger.list" &&
    value &&
    typeof value === "object" &&
    "items" in value &&
    Array.isArray(value.items)
  )
    return pageOperationAnswer(
      { ...value, items: value.items.map((trigger) => withLink("trigger.save", trigger, address)) },
      offset,
      requestId,
    );
  if (operation === "run.files" && Array.isArray(value)) {
    const artifacts = inputs["run.files"].safeParse(input);
    if (artifacts.success)
      return pageOperationAnswer(
        {
          items: value.flatMap((entry) =>
            typeof entry === "object" && "id" in entry && typeof entry.id === "string"
              ? [{ ...entry, url: `${address}${filePath(entry.id)}` }]
              : [],
          ),
          next: "Use get_artifact with the run and file IDs for bytes.",
        },
        offset,
        requestId,
      );
  }
  return pageOperationAnswer(withLink(operation, value, address), offset, requestId);
}

function withLink(action: Action, value: unknown, address: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  if (action === "tool.prepare" && "url" in value && typeof value.url === "string")
    return {
      ...value,
      url: address + value.url,
      next: "Open this link to approve the checked image.",
    };
  if (
    (action === "trigger.save" || action === "trigger.switch") &&
    "project" in value &&
    "pipeline" in value &&
    "id" in value
  )
    return {
      ...value,
      url: `${address}/projects/${value.project}/pipelines/${value.pipeline}#trigger-${value.id}`,
    };
  if (action === "project.save" && "id" in value)
    return { ...value, url: `${address}/projects/${value.id}` };
  if (
    (action === "pipeline.get" ||
      action === "pipeline.save" ||
      action === "pipeline.save_inputs") &&
    "project" in value &&
    "id" in value
  )
    return { ...value, url: `${address}/projects/${value.project}/pipelines/${value.id}` };
  if (
    (action === "start.now" || action === "start.get" || action === "knowledge.idea_start") &&
    "run" in value &&
    typeof value.run === "string"
  )
    return { ...value, url: `${address}/runs/${value.run}` };
  if (
    action === "run.inspect" &&
    "run" in value &&
    value.run &&
    typeof value.run === "object" &&
    "id" in value.run
  )
    return { ...value, url: `${address}/runs/${value.run.id}` };
  if ((action === "chat.get" || action === "chat.open") && "id" in value)
    return { ...value, url: `${address}/chat?conversation=${value.id}` };
  return value;
}
