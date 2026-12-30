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

/** What Codex does with its helpers, where it gives no task. */
const HELPING: Record<string, string> = {
  wait: "wait for its answer",
  closeAgent: "end it",
  resumeAgent: "let it go on",
};

function helper(item: Record<string, unknown>) {
  const tool = text(item.tool) ?? "";
  const answers = Object.values(fields(item.agentsStates)).flatMap(
    (state) => text(fields(state).message) ?? [],
  );
  const task = text(item.prompt) || (HELPING[tool] ?? tool);
  return {
    title: `${tool}: ${task}`,
    input: { prompt: task, agents: rows(item.receiverThreadIds) },
    answer: answers.join("\n\n") || undefined,
  };
}

export function activityFor(
  item: Record<string, unknown>,
  ownServer: string,
  completed: boolean,
  before?: Activity,
  uncut = false,
): Activity | undefined {
  const id = text(item.id);
  const clip = uncut ? (value: unknown) => value : short;
  const heading = uncut ? (text: string) => text : title;
  const type = text(item.type);
  if (!id || !type || type === "userMessage" || type === "functionCallOutput") return;
  const ours = type === "mcpToolCall" && item.server === ownServer;
  const runvo = ours && text(item.tool)?.startsWith("runvo_");
  const remember = ours && !runvo && item.tool !== "ask_human" && item.tool !== "ask_owner";
  const kind = remember
    ? "memory"
    : runvo
      ? "mcp_call"
      : ours
        ? "question"
        : type === "agentMessage"
          ? "message"
          : type === "reasoning"
            ? "thinking"
            : type === "plan"
              ? "plan"
              : (kinds[type] ?? "unknown");
  const changes = rows(item.changes);
  const words =
    text(item.text) ??
    rows(item.summary)
      .filter((part) => typeof part === "string")
      .join("\n");
  // Codex also reports texts without a word in them.
  if ((kind === "message" || kind === "thinking") && (!completed || (!words.trim() && !before)))
    return;
  const name =
    text(item.command) ??
    text(item.tool) ??
    text(item.query) ??
    text(fields(changes[0]).path) ??
    (words || undefined);
  const code = item.exitCode;
  const output = text(item.aggregatedOutput) ?? "";
  // Claude Code tells it in the same words.
  const failure =
    type === "commandExecution" && typeof code === "number" && code !== 0
      ? `Exit code ${code}\n${output}`
      : undefined;
  const help = type === "collabAgentToolCall" ? helper(item) : undefined;
  const result =
    failure ??
    item.aggregatedOutput ??
    item.result ??
    item.error ??
    item.contentItems ??
    item.results ??
    help?.answer ??
    (words || undefined);
  const failed =
    failure !== undefined ||
    item.status === "failed" ||
    item.status === "declined" ||
    item.success === false;
  const now = Date.now();
  return {
    id,
    kind,
    title: heading(help?.title ?? name ?? `Codex: ${type}`),
    begin: before?.begin ?? now,
    status: completed ? (failed ? "failed" : "done") : "running",
    ...(completed && { end: now, result: clip(result) }),
    ...(!remember && {
      input: clip(
        help?.input ??
          item.command ??
          item.changes ??
          item.arguments ??
          (type === "webSearch" ? (item.action ?? item.query) : undefined),
      ),
    }),
  };
}

export function approvalText(
  method: string,
  params: Record<string, unknown>,
  changes: unknown,
): string | undefined {
  if (method === "item/fileChange/requestApproval" && !rows(changes).length) return;
  if (
    method === "item/commandExecution/requestApproval" &&
    !text(params.command) &&
    !params.networkApprovalContext
  )
    return;
  const { threadId: _thread, turnId: _turn, itemId: _item, command, ...details } = params;
  const body = method === "item/fileChange/requestApproval" ? { changes, ...details } : details;
  const heading =
    text(command) ??
    (method === "item/fileChange/requestApproval" ? "File changes" : "Network access");
  const full = `${heading}\n\n${JSON.stringify(body, null, 2)}`;
  return Buffer.byteLength(full) <= 32 * 1024 ? full : undefined;
}
