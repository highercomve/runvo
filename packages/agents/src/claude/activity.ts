import type { ActivityKind } from "@runvo/core";

const LARGEST = 32 * 1024;

const cut = (text: string): string => {
  const bytes = Buffer.from(text);
  return bytes.length <= LARGEST
    ? text
    : `${new TextDecoder().decode(bytes.subarray(0, LARGEST)).replace(/\uFFFD+$/, "")}\n[cut here: ${bytes.length} bytes in all]`;
};

/** Long inputs and results are cut, with a mark. */
export function short(value: unknown): unknown {
  if (typeof value === "string") return cut(value);
  const text = JSON.stringify(value);
  return text === undefined || Buffer.byteLength(text) <= LARGEST ? value : cut(text);
}

export const title = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

const KINDS: Record<string, ActivityKind> = {
  Bash: "command",
  Edit: "file_edit",
  Write: "file_edit",
  NotebookEdit: "file_edit",
  Grep: "search",
  Glob: "search",
  WebSearch: "search",
  ToolSearch: "search",
  Task: "subagent",
  Agent: "subagent",
  TodoWrite: "plan",
  EnterPlanMode: "plan",
  ExitPlanMode: "plan",
};

/** The field that says best what a call does. */
const MAIN = [
  "command",
  "file_path",
  "notebook_path",
  "pattern",
  "query",
  "url",
  "description",
  "skill",
  "question",
];

const fieldOf = (input: unknown): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  for (const name of MAIN) {
    const value: unknown = Reflect.get(input, name);
    if (typeof value === "string" && value) return value;
  }
};

export function describeCall(
  tool: string,
  input: unknown,
  heading = title,
): { kind: ActivityKind; title: string } {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  const main = fieldOf(input);
  if (mcp)
    return { kind: "mcp_call", title: heading(`${mcp[1]}: ${mcp[2]}${main ? ` ${main}` : ""}`) };
  const kind = KINDS[tool] ?? "tool_call";
  if ((kind === "command" || tool === "question") && main) return { kind, title: heading(main) };
  return { kind, title: heading(main ? `${tool}: ${main}` : tool) };
}

/**
 * The whole request, since you decide about exactly what you see. Nothing if it is too large to be
 * shown whole.
 */
export function permissionText(tool: string, input: unknown): string | undefined {
  const { command, ...others }: Record<string, unknown> =
    tool === "Bash" && typeof input === "object" && input !== null ? { ...input } : {};
  const more = Object.keys(others).length ? `\n\n${JSON.stringify(others, null, 2)}` : "";
  const text =
    typeof command === "string" ? command + more : `${tool}\n${JSON.stringify(input, null, 2)}`;
  return Buffer.byteLength(text) <= LARGEST ? text : undefined;
}
