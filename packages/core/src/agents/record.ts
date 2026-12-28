import type { Activity, ActivityKind, AgentFacts, AgentHistory, AgentMessage } from "../types";

const CALL_KINDS = ["tool_call", "mcp_call", "command", "file_edit", "search", "subagent"] satisfies ActivityKind[];
export const isCall = ({ kind }: Pick<Activity, "kind">): boolean => CALL_KINDS.some((call) => call === kind);
export const RECORD_TOO_LONG = "The earlier conversation's required record is too long to send.";

const LIMIT = 200_000;
const MISSING = "Some earlier activity was removed or could not be kept.";
const SHORTENED = "Some older or longer results and messages were shortened or left out.";
const HEADING = "\n\nYour activity:";

/** Several answers may go in one message, so each names its question. */
export const said = ({ text, about }: AgentMessage) => (about ? `You asked: ${about}\nAnswer: ${text}` : text);

export function record(facts: AgentFacts, history: AgentHistory[]): string | undefined {
  const prompt = facts.messages.find((item) => item.kind === "prompt");
  const answers = facts.messages.filter((item) => item.kind === "answer" && item.state === "applied");
  const doubts = [...(facts.doubtBefore ?? []), ...facts.inDoubt.map((item) => item.text)];
  const part = (title: string, lines: string[], between = "\n") => (lines.length ? [`${title}\n${lines.join(between)}`] : []);
  const start = [
    "Your earlier conversation about this task can't be loaded. This is what is known about it. Check the real state before you repeat something.",
    ...part("The task:", prompt ? [prompt.text] : []),
    ...part("The owner wrote:", answers.map(said), "\n\n"),
    ...part("Nobody knows whether this took effect:", doubts),
    ...(history.some(({ missing }) => missing) ? [MISSING] : []),
  ].join("\n\n");

  let room = LIMIT - start.length - HEADING.length;
  const activity = history.map(() => new Map<string, string>());
  for (const [i, { calls }] of history.entries()) {
    for (const { id, title, status } of calls) {
      const line = `- ${title.replace(/[\r\n]+/g, " ")}${status === "done" ? "" : status === "failed" ? " (failed)" : " (no result)"}`;
      room -= line.length + 1;
      if (room < 0) return;
      activity[i]?.set(id, line);
    }
  }

  room -= SHORTENED.length + 2;
  let shortened = false;
  details: for (const [i, group] of [...history.entries()].reverse()) {
    const lines = activity[i];
    if (!lines) continue;
    for (const { id, call, read } of group.details) {
      const prefix = call ? "  Result: " : "Agent: ";
      const available = room - prefix.length - 1;
      if (available <= 0) {
        shortened = true;
        break details;
      }
      // One result may use only a share of the budget, even if it is the newest.
      const limit = Math.min(available, LIMIT / 4);
      const text = read(limit);
      const cut = text.length > limit;
      const kept = cut ? `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : text;
      shortened ||= cut;
      const line = prefix + kept;
      room -= line.length + 1;
      const header = lines.get(id);
      lines.set(id, header === undefined ? line : `${header}\n${line}`);
    }
  }

  const lines = activity.flatMap((group) => [...group.keys()].sort().map((id) => group.get(id)));
  const text = `${start}${lines.length ? `${HEADING}\n${lines.join("\n")}` : ""}${shortened ? `\n\n${SHORTENED}` : ""}`;
  return text.length <= LIMIT ? text : undefined;
}
