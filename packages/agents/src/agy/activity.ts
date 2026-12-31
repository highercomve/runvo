import type { ActivityKind } from "@runvo/core";
import { permissionText as anyPermissionText, title } from "../claude/activity";

const KINDS: Record<string, ActivityKind> = {
  run_command: "command",
  write_file: "file_edit",
  edit_file: "file_edit",
  search_web: "search",
  invoke_subagent: "subagent",
  swarm: "subagent",
  update_steps: "plan",
  call_mcp_tool: "mcp_call",
};

/** The field that says best what a call does. */
const MAIN = [
  "CommandLine",
  "Path",
  "query",
  "Url",
  "Prompt",
  "ToolName",
  "Uri",
  "TaskId",
  "question",
];

const fieldOf = (args: unknown): string | undefined => {
  if (typeof args !== "object" || args === null) return undefined;
  for (const name of MAIN) {
    const value: unknown = Reflect.get(args, name);
    if (typeof value === "string" && value) return value;
  }
};

export function describeCall(
  tool: string,
  args: unknown,
  heading = title,
): { kind: ActivityKind; title: string } {
  const kind = KINDS[tool] ?? "tool_call";
  const main = fieldOf(args);
  if ((kind === "command" || tool === "question") && main) return { kind, title: heading(main) };
  return { kind, title: heading(main ? `${tool}: ${main}` : tool) };
}

/**
 * The whole request, since you decide about exactly what you see. Nothing if it is too large to be
 * shown whole.
 */
export function permissionText(tool: string, args: unknown): string | undefined {
  if (tool !== "run_command" || typeof args !== "object" || args === null)
    return anyPermissionText(tool, args);
  const { CommandLine: command, ...others }: Record<string, unknown> = { ...args };
  return anyPermissionText("Bash", { command, ...others });
}
