import { expect, test } from "bun:test";
import type { MessagePart } from "@runvo/api";
import type { Activity, ActivityKind, RunId } from "@runvo/core";
import { foldRows, groupLine, inBackground, timelineRows, turnLine } from "./timeline";

const text = (markdown: string): MessagePart => ({ is: "text", markdown });
let number = 0;

const call = (kind: ActivityKind, title: string, more: Partial<Activity> = {}): MessagePart => ({
  is: "activity",
  activity: { id: `c${++number}`, kind, title, status: "done", begin: 0, end: 1, ...more },
});

const shape = (parts: MessagePart[]): unknown[] =>
  timelineRows(parts).map((row) => (row.is === "calls" ? row.calls.length : row.is));

test("everything stands in its order, and calls that follow each other are one group", () => {
  const parts = [
    text("First"),
    call("command", "ls"),
    call("command", "pwd"),
    text("Then"),
    call("thinking", "Hm", { result: "Hm" }),
    call("thinking", "Codex: reasoning"),
    call("tool_call", "Read: a.ts"),
    call("usage", "9 tokens"),
    text(""),
    text("Last"),
  ];
  expect(shape(parts)).toEqual(["text", 2, "text", "line", 1, "text"]);
  // In the list of everything that a step did, nothing is left out.
  expect(timelineRows(parts, true).filter(({ is }) => is === "line")).toHaveLength(3);
});

test("a text or thought that is too large to be here is a line that can be opened, never a shortened text", () => {
  const large = (kind: ActivityKind): MessagePart => ({
    is: "activity",
    activity: { id: kind, kind, title: "The first words…", status: "done", begin: 0 },
    held: 30_000,
  });
  expect(timelineRows([large("message"), large("thinking")])).toMatchObject([
    { is: "line", held: 30_000, activity: { id: "message" } },
    { is: "line", held: 30_000, activity: { id: "thinking" } },
  ]);
});

test("a change of the plan that failed changes nothing and is a call that says why", () => {
  const task = (title: string, input: object, more: Partial<Activity> = {}) =>
    call("tool_call", title, { input, result: "ok", ...more });
  const rows = timelineRows([
    task("TaskCreate", { subject: "One" }, { result: "Task #1 created" }),
    task("TaskCreate", { subject: "Two" }, { status: "failed", result: "No room" }),
    task(
      "TaskUpdate",
      { taskId: "1", status: "completed" },
      { status: "failed", result: "Locked" },
    ),
  ]);
  expect(rows).toMatchObject([
    { is: "plan", items: [{ text: "One", state: "open" }] },
    {
      is: "calls",
      calls: [{ activity: { result: "No room" } }, { activity: { result: "Locked" } }],
    },
  ]);
  const todos = (content: string, status: Activity["status"]) =>
    call("plan", "TodoWrite", {
      status,
      input: { todos: [{ content, status: "pending" }] },
      result: "x",
    });
  expect(timelineRows([todos("Good", "done"), todos("Bad", "failed")])).toMatchObject([
    { is: "plan", items: [{ text: "Good" }] },
    { is: "calls" },
  ]);
});

test("a tool with a field like a plan's is still a tool", () => {
  expect(
    shape([
      call("mcp_call", "tasks: save", { input: { todos: [{ content: "x" }] } }),
      call("tool_call", "Other", { input: { plan: ["x"] } }),
    ]),
  ).toEqual([2]);
});

test("a group is counted in words, and a file once", () => {
  const calls = [
    call("command", "ls"),
    call("command", "pwd"),
    call("tool_call", "Read: a.ts", { input: { file_path: "a.ts" } }),
    call("tool_call", "Read: a.ts", { input: { file_path: "a.ts" } }),
    call("file_edit", "Edit: b.ts", { input: { file_path: "b.ts" } }),
    call("mcp_call", "github: get_issue"),
  ].flatMap((part) => (part.is === "activity" ? [part] : []));
  expect(groupLine(calls)).toBe("Ran 2 commands, read 1 file, changed 1 file, used 1 tool");
});

test("a row keeps its key while more arrives", () => {
  const parts = [
    text("a"),
    call("command", "ls"),
    call("command", "pwd"),
    text("b"),
    call("command", "id"),
  ];
  const keys = parts.map((_, end) => timelineRows(parts.slice(0, end + 1)).map(({ key }) => key));
  for (const [index, now] of keys.entries())
    expect((keys[index + 1] ?? now).slice(0, now.length)).toEqual(now);
});

test("a plan changes in place, also when it is told item by item", () => {
  const todo = (status: string) =>
    call("plan", "TodoWrite", { input: { todos: [{ content: "One", status }] } });
  const rows = timelineRows([
    todo("pending"),
    call("command", "ls"),
    todo("completed"),
    text("Done"),
  ]);
  expect(rows).toMatchObject([
    { is: "plan", items: [{ text: "One", state: "done" }] },
    { is: "calls" },
    { is: "text" },
  ]);
  const tasks = [
    call("tool_call", "TaskCreate", {
      input: { subject: "One" },
      result: "Task #1 created successfully: One",
    }),
    call("tool_call", "TaskCreate", {
      input: { subject: "Two" },
      result: "Task #2 created successfully: Two",
    }),
    call("tool_call", "TaskUpdate", {
      input: { taskId: "1", status: "completed" },
      result: "Updated task #1",
    }),
    call("tool_call", "TaskUpdate", {
      input: { taskId: "2", status: "in_progress" },
      result: "Updated task #2",
    }),
  ];
  expect(timelineRows(tasks)).toMatchObject([
    {
      is: "plan",
      items: [
        { text: "One", state: "done" },
        { text: "Two", state: "now" },
      ],
    },
  ]);
});

test("a helper holds its own calls and texts; nothing is lost if they hold each other", () => {
  const helper = call("subagent", "Agent: Look");
  const id = helper.is === "activity" ? helper.activity.id : "";
  const rows = timelineRows([
    helper,
    call("command", "ls", { parent: id }),
    call("message", "Found", { parent: id, result: "Found it" }),
    text("End"),
  ]);
  expect(rows).toMatchObject([
    {
      is: "calls",
      calls: [
        {
          inside: [
            { is: "calls", calls: [{ activity: { title: "ls" } }] },
            { is: "text", markdown: "Found it" },
          ],
        },
      ],
    },
    { is: "text" },
  ]);
  const circle = [
    call("command", "a", { id: "x", parent: "y" }),
    call("command", "b", { id: "y", parent: "x" }),
    call("command", "c", { id: "z", parent: "z" }),
    call("command", "d", { parent: "gone" }),
  ];
  const seen = JSON.stringify(timelineRows(circle));
  for (const title of ["a", "b", "c", "d"]) expect(seen).toContain(`"title":"${title}"`);
  const chain = Array.from({ length: 5000 }, (_, index) =>
    call("subagent", "deep", { id: `d${index}`, parent: `d${index - 1}` }),
  );
  expect(timelineRows(chain)).toHaveLength(1);
});

test("with the answer everything before its last text folds, but never what waits for the person", () => {
  const card: MessagePart = { is: "run", run: "r" as RunId };
  const parts = [
    text("I look."),
    call("command", "ls"),
    call("command", "pwd"),
    card,
    call("thinking", "Hm", { result: "Hm" }),
    text("The answer"),
  ];
  const rows = timelineRows(parts);
  const folded = foldRows(rows, true);
  expect(folded.count).toBe(3);
  expect(folded.rest).toMatchObject([
    { is: "part", part: card },
    { is: "text", markdown: "The answer" },
  ]);
  expect(foldRows(rows, false)).toMatchObject({ steps: [], rest: rows });
  expect(foldRows(timelineRows(parts.slice(0, 3)), true).steps).toEqual([]);
  // A call after the answer doesn't keep everything open.
  const later = foldRows(timelineRows([...parts, call("command", "rm x")]), true);
  expect(later.count).toBe(3);
  expect(later.rest).toMatchObject([
    { is: "part" },
    { is: "text", markdown: "The answer" },
    { is: "calls" },
  ]);
});

test("the line of a turn counts, and then says how long it took", () => {
  expect(turnLine({ state: "running", began: 1000 }, 30_000)).toBe("Working for 29s");
  expect(turnLine({ state: "answered", began: 1000, ended: 81_000 }, 0)).toBe("Worked for 1m 20s");
  expect(turnLine({ state: "waiting" }, 0)).toBeUndefined();
});

test("what still runs after its turn is in the background", () => {
  const left = call("command", "bun dev", { status: "running", end: undefined });
  const large: MessagePart = left.is === "activity" ? { ...left, held: 40_000 } : left;
  expect(
    inBackground([
      { id: "m", state: "answered", reply: [large, call("command", "ls"), text("It runs.")] },
    ]),
  ).toMatchObject([{ message: "m", call: { held: 40_000, activity: { title: "bun dev" } } }]);
  expect(inBackground([{ id: "m", state: "running", reply: [left] }])).toEqual([]);
});
