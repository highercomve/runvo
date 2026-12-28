import type { Activity, ActivityKind } from "@runvo/core";
import { short, title } from "../claude/activity";
import { fields, rows, text } from "./messages";

const kinds: Record<string, ActivityKind> = {
  commandExecution: "command",
  fileChange: "file_edit",
  mcpToolCall: "mcp_call",
  dynamicToolCall: "tool_call",
  collabAgentToolCall: "subagent",
  webSearch: "search",
  imageView: "tool_call",
  imageGeneration: "tool_call",
  sleep: "tool_call",
};

export function activityFor(item: Record<string, unknown>, ownServer: string, completed: boolean, before?: Activity): Activity | undefined {
  const id = text(item.id);
  const type = text(item.type);
  if (!id || !type || type === "userMessage" || type === "functionCallOutput") return;
  const ours = type === "mcpToolCall" && item.server === ownServer;
  const remember = ours && item.tool !== "ask_human";
  const kind = remember ? "memory" : ours ? "question" : type === "agentMessage" ? "message" : type === "reasoning" ? "thinking" : type === "plan" ? "plan" : (kinds[type] ?? "unknown");
  if (!completed && (kind === "message" || kind === "thinking")) return;
  const changes = rows(item.changes);
  const words =
    text(item.text) ??
    rows(item.summary)
      .filter((part) => typeof part === "string")
      .join("\n");
  const name = text(item.command) ?? text(item.tool) ?? text(item.query) ?? text(fields(changes[0]).path) ?? (words || undefined);
  const result = item.aggregatedOutput ?? item.result ?? item.error ?? item.contentItems ?? (words || undefined);
  const failed = item.status === "failed" || item.status === "declined" || item.success === false;
  const now = Date.now();
  return {
    id,
    kind,
    title: title(name ?? `Codex: ${type}`),
    begin: before?.begin ?? now,
    status: completed ? (failed ? "failed" : "done") : "running",
    ...(completed && { end: now, result: short(result) }),
    ...(!remember && { input: short(item.command ?? item.changes ?? item.arguments ?? item.query) }),
  };
}

export function approvalText(method: string, params: Record<string, unknown>, changes: unknown): string | undefined {
  if (method === "item/fileChange/requestApproval" && !rows(changes).length) return;
  if (method === "item/commandExecution/requestApproval" && !text(params.command) && !params.networkApprovalContext) return;
  const { threadId: _thread, turnId: _turn, itemId: _item, command, ...details } = params;
  const body = method === "item/fileChange/requestApproval" ? { changes, ...details } : details;
  const heading = text(command) ?? (method === "item/fileChange/requestApproval" ? "File changes" : "Network access");
  const full = `${heading}\n\n${JSON.stringify(body, null, 2)}`;
  return Buffer.byteLength(full) <= 32 * 1024 ? full : undefined;
}
