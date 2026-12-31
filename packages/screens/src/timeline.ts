import type { MessagePart } from "@runvo/api";
import type { Activity } from "@runvo/core";
import { countedAs, describeActivity, type PlanItem, planOf } from "./calls";
import { formatDuration } from "./drawing";

/** `held`: so many bytes of it are still on the server. */
export type TimelineCall = { activity: Activity; held?: number; inside: TimelineRow[] };
/** `key` stays the same while more arrives. `writing`: more of that text will come. */
export type TimelineRow = { key: string } & (
  | { is: "text"; markdown: string; writing: boolean }
  /** What is no call, or a text that is too large to be here. */
  | { is: "line"; activity: Activity; held?: number }
  | { is: "calls"; calls: TimelineCall[] }
  | { is: "plan"; items: PlanItem[] }
  | { is: "card"; id: string }
  /** Parts of other kinds, each with a drawing of its own. */
  | { is: "part"; part: Exclude<MessagePart, { is: "text" | "activity" }> }
);
type Entry = { part: MessagePart; key: string };

/** What an answer consists of, in the order in which it happened. Calls that follow each other are one group. `every`: also what says nothing to a reader. */
export function timelineRows(
  parts: MessagePart[],
  every = false,
  cardAt?: (activity: string) => string | undefined,
): TimelineRow[] {
  const place = new Map(
    parts.flatMap((part, index) =>
      part.is === "activity" ? [[part.activity.id, index] as const] : [],
    ),
  );
  const inside = new Map<string, Entry[]>();
  const top: Entry[] = [];
  for (const [index, part] of parts.entries()) {
    const entry = { part, key: `part-${index}` };
    const parent = part.is === "activity" ? part.activity.parent : undefined;
    // Only what came before can hold something, so that nothing holds itself.
    if (parent !== undefined && (place.get(parent) ?? index) < index) {
      const others = inside.get(parent);
      if (others) others.push(entry);
      else inside.set(parent, [entry]);
    } else top.push(entry);
  }
  return rowsOf(top, inside, 0, every, cardAt);
}

const DEEPEST = 8;
function rowsOf(
  entries: Entry[],
  inside: Map<string, Entry[]>,
  depth: number,
  every: boolean,
  cardAt?: (activity: string) => string | undefined,
): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const plan = planner();
  for (const { part, key } of entries) {
    if (part.is === "text") {
      if (part.markdown)
        rows.push({ key, is: "text", markdown: part.markdown, writing: part.writing === true });
      continue;
    }
    if (part.is !== "activity") {
      rows.push({ key, is: "part", part });
      continue;
    }
    const { activity, held } = part;
    if (activity.kind === "message" && !held) {
      rows.push({
        key,
        is: "text",
        markdown: typeof activity.result === "string" ? activity.result : activity.title,
        writing: activity.status === "running",
      });
      continue;
    }
    if (activity.kind === "usage" || activity.kind === "thinking" || activity.kind === "message") {
      // Codex can think without a word about it.
      if (every || (activity.kind !== "usage" && (activity.result !== undefined || held)))
        rows.push({ key, is: "line", activity, ...(held && { held }) });
      continue;
    }
    // One that failed changed nothing. It is a call that says why.
    const items = activity.status === "failed" ? undefined : plan.next(activity);
    if (items) {
      const at = rows.findIndex(({ is }) => is === "plan");
      const row: TimelineRow = { key: at < 0 ? key : (rows[at]?.key ?? key), is: "plan", items };
      if (at < 0) rows.push(row);
      else rows[at] = row;
      continue;
    }
    const call: TimelineCall = {
      activity,
      ...(held && { held }),
      inside:
        depth < DEEPEST ? rowsOf(inside.get(activity.id) ?? [], inside, depth + 1, every) : [],
    };
    const last = rows.at(-1);
    if (last?.is === "calls") last.calls.push(call);
    else rows.push({ key, is: "calls", calls: [call] });
    const card = cardAt?.(activity.id);
    if (card) rows.push({ key: `card-${card}`, is: "card", id: card });
  }
  return rows;
}

/** Follows a plan through the calls that change it: the whole list each time, or item by item. */
function planner() {
  let items: (PlanItem & { id?: string })[] = [];
  return {
    next(activity: Activity): PlanItem[] | undefined {
      const whole = planOf(activity);
      if (whole) {
        items = whole;
        return items;
      }
      const tool = /^Task(Create|Update|List)\b/.exec(activity.title)?.[1];
      if (activity.kind !== "tool_call" || !tool) return undefined;
      const input: Record<string, unknown> =
        typeof activity.input === "object" && activity.input !== null ? { ...activity.input } : {};
      if (tool === "Create" && typeof input.subject === "string") {
        const id =
          /#(\w+)/.exec(typeof activity.result === "string" ? activity.result : "")?.[1] ??
          String(items.length + 1);
        items = [...items, { id, text: input.subject.slice(0, 400), state: "open" }];
      }
      if (tool === "Update") {
        const { taskId, status, subject } = input;
        items = items.flatMap((item) => {
          if (item.id !== String(taskId)) return [item];
          if (status === "deleted") return [];
          const state =
            status === "completed"
              ? "done"
              : status === "in_progress"
                ? "now"
                : status === "pending"
                  ? "open"
                  : item.state;
          return [
            { ...item, state, ...(typeof subject === "string" && { text: subject.slice(0, 400) }) },
          ];
        });
      }
      return items.length ? items : undefined;
    },
  };
}

/** What folds into one line when the answer is there: everything before its last text, but never a part that waits for the person. What came after that text stays. */
export function foldRows(
  rows: TimelineRow[],
  answered: boolean,
  keepText = false,
): { steps: TimelineRow[]; rest: TimelineRow[]; count: number } {
  const last = answered
    ? Math.max(
        0,
        rows.findLastIndex(({ is }) => is === "text"),
      )
    : 0;
  const visible = new Set<TimelineRow>();
  for (const [index, row] of rows.entries()) {
    if (row.is === "text" && keepText) visible.add(row);
    if (row.is === "card" || row.is === "part") {
      visible.add(row);
      const previous = rows[index - 1];
      const text =
        row.is === "card" && previous?.is === "calls" && previous.calls.length === 1
          ? rows[index - 2]
          : previous;
      if (text?.is === "text" && (row.is === "card" || row.part.is !== "run")) visible.add(text);
    }
  }
  const before = rows.slice(0, last);
  const steps = before.filter((row) => !visible.has(row));
  return {
    steps,
    rest: [...before.filter((row) => visible.has(row)), ...rows.slice(last)],
    count: steps.reduce(
      (sum, row) => sum + (row.is === "calls" ? row.calls.length : row.is === "text" ? 0 : 1),
      0,
    ),
  };
}

/** "Working for 29s", "Worked for 1m 20s". */
export function turnLine(
  message: { began?: number; ended?: number; state?: string },
  now: number,
): string | undefined {
  if (message.began === undefined) return undefined;
  if (message.state === "running") return `Working for ${formatDuration(message.began, now)}`;
  return message.ended === undefined
    ? undefined
    : `Worked for ${formatDuration(message.began, message.ended)}`;
}

const many = (count: number, one: string, more = `${one}s`) =>
  `${count} ${count === 1 ? one : more}`;
const COUNTS: Record<ReturnType<typeof countedAs>["shape"], (count: number) => string> = {
  command: (n) => `ran ${many(n, "command")}`,
  read: (n) => `read ${many(n, "file")}`,
  edit: (n) => `changed ${many(n, "file")}`,
  search: (n) => `searched ${n === 1 ? "once" : `${n} times`}`,
  web: (n) => `looked at the web ${n === 1 ? "once" : `${n} times`}`,
  plan: () => "updated the plan",
  agent: (n) => `asked ${many(n, "helper")}`,
  tool: (n) => `used ${many(n, "tool")}`,
};
/** "Ran 3 commands, read 2 files": a file counts once. */
export function groupLine(calls: Pick<TimelineCall, "activity">[]): string {
  const kinds = new Map<ReturnType<typeof countedAs>["shape"], Set<string>>();
  for (const { activity } of calls) {
    const { shape, what } = countedAs(activity);
    kinds.set(shape, (kinds.get(shape) ?? new Set()).add(what ?? activity.id));
  }
  const text = [...kinds].map(([shape, seen]) => COUNTS[shape](seen.size)).join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export const failedIn = (calls: Pick<TimelineCall, "activity">[]) =>
  calls.filter(({ activity }) => activity.status === "failed").length;

/** What goes on after the turn that began it. */
export function inBackground(
  messages: { id: string; state?: string; reply?: MessagePart[] }[],
): { message: string; call: TimelineCall }[] {
  return messages.flatMap(({ id, state, reply = [] }) =>
    state === "running"
      ? []
      : reply.flatMap((part) =>
          part.is === "activity" &&
          part.activity.status === "running" &&
          describeActivity(part.activity).icon !== "question"
            ? [
                {
                  message: id,
                  call: {
                    activity: part.activity,
                    ...(part.held && { held: part.held }),
                    inside: [],
                  },
                },
              ]
            : [],
        ),
  );
}
