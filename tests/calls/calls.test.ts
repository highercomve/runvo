import { describe, expect, test } from "bun:test";
import type { Activity } from "@runvo/core";
// The real drivers' own words for what the two CLIs tell.
import { describeCall, short } from "../../packages/agents/src/claude/activity";
import { activityFor } from "../../packages/agents/src/codex/activity";
import { ansiLines } from "../../packages/screens/src/ansi";
import {
  activityBody,
  cutOff,
  describeActivity,
  fieldsOf,
  inWords,
  shellSpans,
  shortPath,
  siteOf,
} from "../../packages/screens/src/calls";
import { readDiff } from "../../packages/screens/src/diff";

const claude = (
  tool: string,
  input: unknown,
  result?: unknown,
  status: Activity["status"] = "done",
): Activity => ({
  id: "a",
  ...describeCall(tool, input),
  status,
  begin: 1000,
  ...(status !== "running" && { end: 3000 }),
  input: short(input),
  ...(result !== undefined && { result: short(result) }),
});

function codex(item: Record<string, unknown>, completed = true): Activity {
  const activity = activityFor({ id: "a", ...item }, "runvo", completed);
  if (!activity) throw new Error("Codex shows nothing for it.");
  return activity;
}

const line = (activity: Activity, more = {}) => {
  const { icon, text, why } = describeActivity(activity, more);
  return [icon, text, ...(why ? [why] : [])];
};

describe("commands", () => {
  const command = {
    command: "cd /w && bun test --only 'a b' | tail -5",
    description: "Run the tests of the chat",
  };
  test("the line says what it is for; without that, a short form", () => {
    expect(line(claude("Bash", command, "ok"))).toEqual(["command", "Run the tests of the chat"]);
    expect(line(claude("Bash", { command: "cd /w && git status\ngit log" }, "ok"))).toEqual([
      "command",
      "Ran git status …",
    ]);
    expect(
      line(codex({ type: "commandExecution", command: "/bin/bash -lc 'cat package.json'" }, false)),
    ).toEqual(["command", "Running cat package.json"]);
  });
  test("both CLIs tell why it failed, and the output is without that line", () => {
    const one = claude("Bash", command, "Exit code 2\nno such file", "failed");
    const two = codex({
      type: "commandExecution",
      command: 'bash -lc "ls \\"x\\""',
      status: "failed",
      exitCode: 2,
      aggregatedOutput: "no such file",
    });
    expect(line(one)).toEqual(["command", "Run the tests of the chat", "exit code 2"]);
    expect(line(two)).toEqual(["command", 'Ran ls "x"', "exit code 2"]);
    expect(activityBody(one)).toEqual({
      is: "command",
      command: command.command,
      output: "no such file",
      exit: 2,
    });
    expect(activityBody(two)).toEqual({
      is: "command",
      command: 'ls "x"',
      output: "no such file",
      exit: 2,
    });
  });
  test("without the shell that Codex starts, also if it needed no quotes", () => {
    expect(line(codex({ type: "commandExecution", command: "/bin/bash -lc ls" }))).toEqual([
      "command",
      "Ran ls",
    ]);
    expect(line(codex({ type: "commandExecution", command: "bash -c run.sh --all" }))).toEqual([
      "command",
      "Ran bash -c run.sh --all",
    ]);
  });
  test("an exit code that isn't 0 is a failure, whatever else Codex says", () => {
    expect(
      line(
        codex({
          type: "commandExecution",
          command: "make",
          status: "completed",
          exitCode: 1,
          aggregatedOutput: "",
        }),
      ),
    ).toEqual(["command", "Ran make", "exit code 1"]);
  });
  test("a command that worked can print those words", () => {
    expect(activityBody(claude("Bash", command, "Exit code 2"))).toEqual({
      is: "command",
      command: command.command,
      output: "Exit code 2",
    });
  });
  test("colours for programs, texts and options; nothing is lost", () => {
    const text = `FOO=1 bun test --only "a \\" b" 'c' && git log -n 3 | wc -l; echo "open`;
    const spans = shellSpans(text);
    expect(spans.map((span) => span.text).join("")).toBe(text);
    expect(spans.filter(({ is }) => is === "program").map((span) => span.text)).toEqual([
      "bun",
      "git",
      "wc",
      "echo",
    ]);
    expect(spans.filter(({ is }) => is === "option").map((span) => span.text)).toEqual([
      "--only",
      "-n",
      "-l",
    ]);
    expect(spans.filter(({ is }) => is === "text").map((span) => span.text)).toEqual([
      `"a \\" b"`,
      "'c'",
      `"open`,
    ]);
  });
});

describe("files", () => {
  const path = "/home/agent/work/packages/services/src/knowledge/learning-evidence.ts";
  test("reading: name, lines, content with its first number", () => {
    const read = claude(
      "Read",
      { file_path: path, offset: 41 },
      "    41\tconst a = 1;\n    42\t\n    43\t}\n\n<system-reminder>Not for people.</system-reminder>",
    );
    expect(line(read)).toEqual([
      "read",
      "Read /home/agent/work/packages/…/learning-evidence.ts, lines 41–43",
    ]);
    expect(describeActivity(read).whole).toBe(path);
    expect(activityBody(read)).toEqual({
      is: "file",
      path,
      text: "const a = 1;\n\n}",
      from: 41,
      language: "ts",
    });
    expect(
      line(
        claude(
          "Read",
          { file_path: "a.md" },
          "<tool_use_error>File does not exist.</tool_use_error>",
          "failed",
        ),
      ),
    ).toEqual(["read", "Couldn't read a.md", "File does not exist."]);
  });
  test("changing: how much, and a diff with the file's own numbers if the CLI tells them", () => {
    const input = { file_path: "/w/app.ts", old_string: "a\nb\nc", new_string: "a\nB\nB2\nc" };
    const told = claude(
      "Edit",
      input,
      "The file has been updated. Here's a snippet:\n   9→x\n  10→a\n  11→B\n  12→B2\n  13→c",
    );
    expect(describeActivity(told)).toMatchObject({
      icon: "edit",
      text: "Changed /w/app.ts",
      added: 2,
      removed: 1,
    });
    expect(activityBody(told)).toMatchObject({
      is: "changes",
      files: [
        {
          placed: true,
          rows: [
            { kind: "same", text: "a", old: 10, new: 10 },
            { kind: "remove", text: "b", old: 11 },
            { kind: "add", text: "B", new: 11 },
            { kind: "add", text: "B2", new: 12 },
            { kind: "same", text: "c", old: 12, new: 13 },
          ],
        },
      ],
    });
    expect(
      activityBody(claude("Edit", input, "The file /w/app.ts has been updated successfully.")),
    ).toMatchObject({ files: [{ placed: false, rows: [{ old: 1, new: 1 }, {}, {}, {}, {}] }] });
  });
  test("a new file is its content", () => {
    const write = claude(
      "Write",
      { file_path: "new.md", content: "one\ntwo\n" },
      "File created successfully at: new.md",
    );
    expect(describeActivity(write)).toMatchObject({ text: "Wrote new.md", added: 2, removed: 0 });
    expect(activityBody(write)).toMatchObject({
      is: "changes",
      files: [{ isNew: true, rows: [{ text: "one" }, { text: "two" }] }],
    });
  });
  test("Codex changes several files at once", () => {
    const change = codex({
      type: "fileChange",
      status: "completed",
      changes: [
        {
          path: "a.ts",
          kind: { type: "update" },
          diff: "@@ -10,3 +10,3 @@\n x\n--- old\n+++ new\n y\n",
        },
        { path: "b.ts", kind: { type: "add" }, diff: "hello\n" },
        { path: "c.ts", kind: { type: "delete" }, diff: "gone\n" },
      ],
    });
    expect(describeActivity(change)).toMatchObject({
      text: "Changed 3 files",
      added: 2,
      removed: 2,
    });
    expect(activityBody(change)).toMatchObject({
      files: [
        {
          path: "a.ts",
          isNew: false,
          rows: [
            { kind: "gap" },
            { kind: "same", old: 10 },
            { kind: "remove", text: "-- old", old: 11 },
            { kind: "add", text: "++ new", new: 11 },
            { kind: "same", old: 12, new: 12 },
          ],
        },
        { path: "b.ts", isNew: true, rows: [{ kind: "add", text: "hello" }] },
        { path: "c.ts", isNew: false, rows: [{ kind: "remove", text: "gone" }] },
      ],
    });
  });
  test("a diff of git: its file names aren't lines", () => {
    const { rows, added, removed } = readDiff(
      "diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1 +1,2 @@ f()\n-a\n+b\n+c\n",
    );
    expect([added, removed]).toEqual([2, 1]);
    expect(rows.map(({ kind }) => kind)).toEqual([
      "gap",
      "gap",
      "gap",
      "gap",
      "gap",
      "remove",
      "add",
      "add",
    ]);
  });
  test("a long path is shortened in the middle", () => {
    expect(shortPath(path, 40)).toBe("/home/agent/work/…/learning-evidence.ts");
    expect(shortPath("short/a.ts")).toBe("short/a.ts");
    expect(shortPath(`/a/${"x".repeat(80)}.ts`, 20)).toHaveLength(20);
  });
});

describe("searching and the web", () => {
  test("finds are a list by file", () => {
    const grep = claude(
      "Grep",
      { pattern: "openChat", path: "/w/src", output_mode: "content" },
      "/w/src/a.ts:12:import { openChat }\n/w/src/a.ts:40:openChat(client)\n/w/src/b.ts:3:x: y",
    );
    expect(line(grep)).toEqual(["search", "Searched for “openChat” in /w/src"]);
    expect(activityBody(grep)).toMatchObject({
      is: "finds",
      files: [
        {
          path: "/w/src/a.ts",
          finds: [
            { line: 12, text: "import { openChat }" },
            { line: 40, text: "openChat(client)" },
          ],
        },
        { path: "/w/src/b.ts", finds: [{ line: 3, text: "x: y" }] },
      ],
    });
    expect(activityBody(claude("Glob", { pattern: "**/*.ts" }, "/w/a.ts\n/w/b.ts"))).toMatchObject({
      files: [{ path: "/w/a.ts", finds: [] }, { path: "/w/b.ts" }],
    });
    expect(activityBody(claude("Grep", { pattern: "x" }, "No matches found"))).toMatchObject({
      files: [],
      text: "No matches found",
    });
  });
  test("lines around a find belong to its file, and one file's own numbers aren't names", () => {
    const finds = (input: object, result: string) =>
      activityBody(claude("Grep", { pattern: "x", ...input }, result));
    expect(
      finds(
        { output_mode: "content" },
        "src/a-1-b.ts-11-const x\nsrc/a-1-b.ts:12:x-3-y\n--\nsrc/b.ts:2:x\nsrc/b.ts-3-after",
      ),
    ).toMatchObject({
      files: [
        {
          path: "src/a-1-b.ts",
          finds: [
            { line: 11, text: "const x" },
            { line: 12, text: "x-3-y" },
          ],
        },
        {
          path: "src/b.ts",
          finds: [
            { line: 2, text: "x" },
            { line: 3, text: "after" },
          ],
        },
      ],
    });
    expect(
      finds({ output_mode: "content", path: "/w/app.log" }, "12:2026-01-01 ERR\n13-10:20:30 more"),
    ).toMatchObject({
      files: [
        {
          path: "/w/app.log",
          finds: [
            { line: 12, text: "2026-01-01 ERR" },
            { line: 13, text: "10:20:30 more" },
          ],
        },
      ],
    });
    // Nobody can tell where a name ends here, so it stays as it was printed.
    expect(
      finds({ output_mode: "content", "-n": false }, "src/a.ts:const x\nsrc/a.ts:x()"),
    ).toMatchObject({ files: [], text: "src/a.ts:const x\nsrc/a.ts:x()" });
    expect(
      activityBody(claude("Glob", { pattern: "*", path: "/w" }, "2026-01.md\n2026-02.md")),
    ).toMatchObject({ files: [{ path: "2026-01.md", finds: [] }, { path: "2026-02.md" }] });
  });
  test("results of the web are links with titles; an address that can't be opened isn't one", () => {
    const search = claude(
      "WebSearch",
      { query: "bun test" },
      `Web search results for query: "bun test"\n\nLinks: [{"title":"Bun","url":"https://bun.sh/docs"},{"title":"Bad","url":"javascript:alert(1)"}]\n\nBun has a **test runner**.`,
    );
    expect(line(search)).toEqual(["web", "Searched the web for “bun test”"]);
    expect(activityBody(search)).toEqual({
      is: "web",
      query: "bun test",
      links: [{ title: "Bun", href: "https://bun.sh/docs", site: "bun.sh" }],
      markdown: "Bun has a **test runner**.",
    });
    const other = codex({
      type: "webSearch",
      query: "fixture",
      action: { type: "search", query: "fixture" },
      results: [{ title: "Fixture", url: "https://example.org/x" }],
    });
    expect(line(other)).toEqual(["web", "Searched the web for “fixture”"]);
    expect(activityBody(other)).toMatchObject({
      links: [{ title: "Fixture", site: "example.org" }],
    });
    expect(
      line(claude("WebFetch", { url: "https://example.org/a", prompt: "What is it?" }, "# It")),
    ).toEqual(["web", "Looked up example.org"]);
    expect(
      line(
        codex({
          type: "webSearch",
          query: "",
          action: { type: "openPage", url: "https://example.org/a" },
        }),
      ),
    ).toEqual(["web", "Looked up example.org"]);
  });
  test("the site is who gets the request, not what stands before an @", () => {
    expect(siteOf("https://bank.example@evil.example/x")).toBe("evil.example");
    expect(siteOf("https://evil.example?@bank.example")).toBe("evil.example");
  });
});

describe("plans, helpers, tools, thinking", () => {
  test("a plan is a check list from both CLIs", () => {
    const items = [
      { text: "One", state: "done" },
      { text: "Two", state: "now" },
      { text: "Three", state: "open" },
    ];
    const todos = [
      { content: "One", status: "completed" },
      { content: "Two", status: "in_progress" },
      { content: "Three", status: "pending" },
    ];
    expect(activityBody(claude("TodoWrite", { todos }, "ok"))).toEqual({
      is: "plan",
      items,
    } as never);
    const plan = [
      { step: "One", status: "completed" },
      { step: "Two", status: "inProgress" },
      { step: "Three", status: "pending" },
    ];
    expect(
      activityBody({
        id: "p",
        kind: "plan",
        title: "Plan",
        status: "done",
        begin: 1,
        input: { plan },
      }),
    ).toEqual({ is: "plan", items } as never);
    expect(activityBody(claude("ExitPlanMode", { plan: "# Do it" }))).toEqual({
      is: "markdown",
      markdown: "# Do it",
    });
  });
  test("a helper has a task and an answer", () => {
    const helper = claude(
      "Agent",
      {
        description: "Find the caller",
        prompt: "Look for callers of x.",
        subagent_type: "Explore",
      },
      [
        { type: "text", text: "It is **a.ts**." },
        { type: "text", text: "agentId: a1 (use SendMessage)\n<usage>9</usage>" },
      ],
    );
    expect(line(helper)).toEqual(["agent", "Helper: Find the caller"]);
    expect(activityBody(helper)).toEqual({
      is: "agent",
      task: "Look for callers of x.",
      markdown: "It is **a.ts**.",
    });
  });
  test("a helper of Codex has its task and its answer too", () => {
    const item = {
      type: "collabAgentToolCall",
      tool: "spawnAgent",
      status: "completed",
      prompt: "Look for callers.",
      receiverThreadIds: ["t1"],
      agentsStates: { t1: { status: "completed", message: "Only **a.ts**." } },
    };
    expect(line(codex(item))).toEqual(["agent", "Helper: Look for callers."]);
    expect(activityBody(codex(item))).toEqual({
      is: "agent",
      task: "Look for callers.",
      markdown: "Only **a.ts**.",
    });
    expect(line(codex({ ...item, tool: "wait", prompt: null }))).toEqual([
      "agent",
      "Helper: wait for its answer",
    ]);
  });
  test("tools of MCP servers are in words, with fields first", () => {
    const issue = claude(
      "mcp__github__create_issue",
      { title: "Broken", labels: ["bug", "chat"], draft: false, by: { name: "Ann" } },
      [{ type: "text", text: '{"number":7,"state":"open"}' }],
    );
    expect(line(issue)).toEqual(["tool", "Used github: create issue “Broken”"]);
    const body = activityBody(issue);
    expect(body).toMatchObject({
      is: "fields",
      input: [
        { name: "Title", value: "Broken" },
        { name: "Labels", value: "bug, chat" },
        { name: "Draft", value: "no" },
        { name: "By › Name", value: "Ann" },
      ],
      answer: [
        { name: "Number", value: "7" },
        { name: "State", value: "open" },
      ],
    });
    const other = codex({
      type: "mcpToolCall",
      server: "github",
      tool: "getIssue",
      arguments: { number: 7 },
      result: { content: [{ type: "text", text: "It is open." }] },
    });
    expect(activityBody(other)).toMatchObject({
      is: "fields",
      input: [{ name: "Number", value: "7" }],
      answer: [{ name: "", value: "It is open." }],
    });
    expect(inWords("listPull_requests")).toBe("List pull requests");
  });
  test("thinking is its first words", () => {
    const thought = codex({
      type: "reasoning",
      summary: ["**Weighing** whether to split this\nThen more."],
    });
    expect(line(thought)).toEqual(["thinking", "Weighing whether to split this Then more."]);
  });
  test("an unknown kind has title, input and answer", () => {
    const odd: Activity = {
      id: "x",
      kind: "from_next_year" as never,
      title: "Something new",
      status: "done",
      begin: 1,
      input: { a: 1 },
      result: "fine",
    };
    expect(line(odd)).toEqual(["tool", "Something new"]);
    expect(activityBody(odd)).toMatchObject({
      is: "fields",
      input: [{ name: "A", value: "1" }],
      answer: [{ value: "fine" }],
    });
  });
});

describe("calls that don't end well", () => {
  test("still running after the turn", () => {
    expect(
      line(claude("Bash", { command: "sleep 9" }, undefined, "running"), { over: true }),
    ).toEqual(["command", "Ran sleep 9", "still running when the turn ended"]);
    expect(line(claude("Bash", { command: "sleep 9" }, undefined, "running"))).toEqual([
      "command",
      "Running sleep 9",
    ]);
  });
  test("a result that the driver cut says so, and only that", () => {
    const long = claude("Bash", { command: "yes" }, "y\n".repeat(40_000));
    expect(cutOff(long.result).bytes).toBe(80_000);
    expect(activityBody(long)).toMatchObject({ output: expect.not.stringContaining("cut here") });
    expect(cutOff("x\n[cut here: 99999 bytes in all]").bytes).toBeUndefined();
    const parts = claude("WebFetch", { url: "https://example.org" }, [
      { type: "text", text: `Line "one"\n${"z".repeat(50_000)}` },
    ]);
    expect(activityBody(parts)).toMatchObject({
      markdown: expect.stringMatching(/^Line "one"\nzz/),
    });
  });
  test("a large input or answer that the driver cut is still a file, a diff and fields", () => {
    const content = 'a "quoted" \\ line\n'.repeat(4000);
    const write = activityBody(
      claude("Write", { file_path: "/w/big.md", content }, "File created successfully"),
    );
    expect(write).toMatchObject({ is: "changes", files: [{ path: "/w/big.md", isNew: true }] });
    expect(write.is === "changes" && write.files[0]?.rows[100]?.text).toBe('a "quoted" \\ line');
    const change = codex({
      type: "fileChange",
      status: "completed",
      changes: [
        { path: "a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
        { path: "b.ts", kind: { type: "add" }, diff: "line\n".repeat(20_000) },
      ],
    });
    expect(activityBody(change)).toMatchObject({
      is: "changes",
      files: [
        { path: "a.ts", added: 1 },
        { path: "b.ts", isNew: true },
      ],
    });
    const answer = codex({
      type: "mcpToolCall",
      server: "s",
      tool: "list",
      arguments: { a: 1 },
      result: {
        content: [
          { type: "text", text: JSON.stringify({ state: "open", items: Array(9000).fill("one") }) },
        ],
      },
    });
    const body = activityBody(answer);
    expect(body).toMatchObject({
      is: "fields",
      answer: [{ name: "State", value: "open" }, { name: "Items" }],
    });
    // What only begins like JSON is a text and stays one.
    const log = codex({
      type: "mcpToolCall",
      server: "s",
      tool: "log",
      arguments: {},
      result: `[info] started\n${"x".repeat(40_000)}`,
    });
    expect(activityBody(log)).toMatchObject({
      answer: [{ name: "", value: expect.stringMatching(/^\[info\] started\nxx/) }],
    });
    // The new text is behind the cut: nothing may look as if it was removed.
    const edit = activityBody(
      claude("Edit", { file_path: "a.ts", old_string: "o".repeat(40_000), new_string: "n" }, "ok"),
    );
    expect(edit).toMatchObject({
      is: "fields",
      input: [{ name: "File path", value: "a.ts" }, { name: "Old string" }],
    });
  });
  test("part of a call isn't called whole", () => {
    const edit = claude("Edit", { file_path: "a.ts", old_string: "a", new_string: "b" }, "ok");
    expect(describeActivity(edit, { held: true }).added).toBeUndefined();
  });
});

describe("hostile calls", () => {
  const hidden = "\u202e";
  test("hidden characters are visible in every line and box", () => {
    const calls = [
      claude("Bash", { command: `ls ${hidden}`, description: `Say ${hidden}` }, `a${hidden}`),
      claude("Read", { file_path: `a${hidden}.ts` }, `1\t${hidden}`),
      claude("Grep", { pattern: hidden, path: hidden }, `${hidden}:1:${hidden}`),
      claude("WebFetch", { url: `https://e.org/${hidden}` }, "x"),
      claude("mcp__a__b", { [hidden]: hidden }, hidden),
      claude("TodoWrite", { todos: [{ content: hidden, status: hidden }] }),
      codex({ type: "fileChange", changes: [{ path: hidden, diff: "+a" }] }),
    ];
    for (const call of calls) {
      const drawn = JSON.stringify([describeActivity(call), activityBody(call)]).replace(
        /"(?:command|output)":"(?:[^"\\]|\\.)*"/g,
        "",
      );
      expect(drawn, call.title).not.toContain(hidden);
    }
    expect(JSON.stringify([shellSpans(`ls ${hidden}`), ansiLines(`a${hidden}`)])).not.toContain(
      hidden,
    );
  });
  test("deep and huge values end", () => {
    let deep: unknown = "end";
    for (let i = 0; i < 50_000; i++) deep = [deep];
    expect(fieldsOf(deep).length).toBeGreaterThan(0);
    expect(fieldsOf("[".repeat(30_000)).length).toBe(1);
    expect(
      fieldsOf(Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i]))).length,
    ).toBe(101);
    for (const body of ["__proto__", "constructor"])
      expect(fieldsOf(JSON.parse(`{"${body}":"x"}`))).toEqual([
        { name: inWords(body), value: "x" },
      ]);
    // The processor's time, since the computer tests other things too.
    const begin = process.cpuUsage();
    for (const text of [
      "\\".repeat(30_000),
      '"'.repeat(30_000),
      "\r".repeat(30_000),
      " ".repeat(30_000),
      "\x1b[".repeat(15_000),
      "1:".repeat(15_000),
      "/".repeat(30_000),
    ])
      for (const tool of ["Bash", "Read", "Grep", "WebSearch", "mcp__a__b"]) {
        const call = claude(
          tool,
          { command: text, file_path: text, pattern: text, query: text },
          text,
          "failed",
        );
        describeActivity(call);
        activityBody(call);
        ansiLines(text);
        shellSpans(text);
      }
    expect(process.cpuUsage(begin).user / 1000).toBeLessThan(5000);
  }, 60_000);
});

describe("colours of a terminal", () => {
  test("letters keep their colours; what moves the cursor or hides text does nothing", () => {
    expect(
      ansiLines(
        "\x1b[1;31mred\x1b[0m plain\n\x1b[2J\x1b[8mhidden\x1b[41m?\x1b[38;5;2mgreen\x1b[39m\x1b[38;2;1;2;3mx",
      ),
    ).toEqual([
      [{ text: "red", color: "red", bold: true }, { text: " plain" }],
      [
        { text: "hidden" },
        { text: "?" },
        { text: "green", color: "green" },
        { text: "x", color: undefined },
      ],
    ]);
  });
  test("a line that was written over is as it was in the end; other codes are visible", () => {
    expect(ansiLines("10%\r50%\r100%\r\nnext\n")).toEqual([[{ text: "100%" }], [{ text: "next" }]]);
    expect(
      ansiLines("\x1b]8;;https://evil.example\x07click")[0]
        ?.map(({ text }) => text)
        .join(""),
    ).toBe("[U+001B]]8;;https://evil.example[U+0007]click");
  });
});
