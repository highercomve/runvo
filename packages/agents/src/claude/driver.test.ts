import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Said, StartOptions } from "../interfaces";
import { claude } from "./driver";
import { linesOf } from "./messages";

const fake = join(import.meta.dir, "fake-claude.ts");
const clean: (() => void)[] = [];
afterEach(() => {
  for (const one of clean.splice(0).reverse()) one();
});

async function talk(
  more: Partial<StartOptions> = {},
  home = mkdtempSync(join(tmpdir(), "runvo-claude-")),
) {
  const heard: Said[] = [];
  const started = await claude.start({
    agent: "claude",
    permissions: "allow",
    folder: home,
    tools: { name: "runvo", command: ["cat"] },
    spawn(command, { env }) {
      const real =
        command[0] === "claude"
          ? [
              process.execPath,
              fake,
              ...command.slice(1).map((one) => (one.startsWith('{"mcpServers"') ? "{}" : one)),
            ]
          : command;
      const started = Bun.spawn(real, {
        cwd: home,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, ...env, CLAUDE_CONFIG_DIR: home },
      });
      clean.push(() => started.kill("SIGKILL"));
      return {
        write: (text) => {
          started.stdin.write(text);
          started.stdin.flush();
        },
        closeInput: () => void started.stdin.end(),
        output: started.stdout,
        errors: started.stderr,
        exited: started.exited,
        kill: () => started.kill("SIGKILL"),
      };
    },
    ...more,
  });
  if (!started.ok) throw new Error(started.problems[0]?.text);
  const session = started.value;
  clean.push(() => rmSync(home, { recursive: true, force: true }));
  const events = session.events[Symbol.asyncIterator]();
  async function until<K extends Said["is"]>(is: K): Promise<Extract<Said, { is: K }>> {
    for (;;) {
      const { value, done } = await events.next();
      if (done) throw new Error(`It ended without "${is}": ${JSON.stringify(heard.at(-1))}`);
      heard.push(value);
      if (value.is === is) return value as Extract<Said, { is: K }>;
    }
  }
  const ready = await until("ready");
  let number = 0;
  const turn = async (script: string, id = `message-${++number}`) => {
    await session.send(script, id);
    return until("turn_ended");
  };
  const shown = () => heard.flatMap((one) => (one.is === "activity" ? [one.activity] : []));
  return { session, home, heard, until, turn, shown, ready };
}

test("starts with only our settings, tells its session and model, and answers", async () => {
  const { turn, ready, home, shown } = await talk({ model: "opus", effort: "high" });
  expect(ready).toEqual({ is: "ready", session: expect.any(String), model: "opus" });
  expect(await turn("think Let me see\nsay Hello")).toMatchObject({
    is: "turn_ended",
    how: "normal",
    text: "Hello",
    calls: { total: 0, open: [], failed: [] },
  });
  expect(shown().map((one) => [one.kind, one.title])).toEqual([
    ["thinking", "Let me see"],
    ["message", "Hello"],
    ["usage", "10 tokens read, 5 written"],
  ]);
  const args: string[] = JSON.parse(readFileSync(join(home, "projects", "starts"), "utf8"));
  const after = (name: string) => args[args.indexOf(name) + 1];
  expect([
    after("--setting-sources"),
    after("--model"),
    after("--effort"),
    args.includes("--strict-mcp-config"),
  ]).toEqual(["", "opus", "high", true]);
  expect(after("--disallowedTools")?.split(",")).toContain("AskUserQuestion");
});

test("a call is shown while it runs and when it ends, and a failed one is named at the end", async () => {
  const { turn, shown } = await talk();
  const end = await turn("run echo one\nrun echo two; exit 1\nsay Done");
  expect(end.calls).toEqual({ total: 2, open: [], failed: ["echo two; exit 1"] });
  expect(
    shown()
      .filter((one) => one.kind === "command")
      .map(({ status, title, result }) => [status, title, result]),
  ).toEqual([
    ["running", "echo one", undefined],
    ["done", "echo one", "one"],
    ["running", "echo two; exit 1", undefined],
    ["failed", "echo two; exit 1", "two"],
  ]);
});

test("each problem of the provider is told apart, although all say success", async () => {
  const { turn } = await talk();
  expect(await turn("quota")).toMatchObject({
    how: "quota",
    until: 1900000000_000,
    reason: "You've hit your 5-hour limit",
  });
  const noReset = await turn("quota-no-reset");
  expect(noReset.how).toBe("quota");
  expect(noReset.until).toBeUndefined();
  expect(await turn("busy")).toMatchObject({
    how: "error",
    reason: "Server is temporarily limiting requests",
  });
  expect(await turn("sign-in")).toMatchObject({ how: "sign_in" });
  expect(await turn("no-login")).toMatchObject({ how: "sign_in" });
  expect(await turn("say Fine")).toMatchObject({ how: "normal" });
});

test("a permission waits for its own decision; an allowed command is settled only when it has ended", async () => {
  const { session, until, turn, heard, home } = await talk({ permissions: "ask" });
  await session.send("run sleep 0.3; touch yes\nrun touch no\nsay Done", "first");
  const one = await until("asks");
  expect(one).toMatchObject({ kind: "permission", text: "sleep 0.3; touch yes" });
  expect(await session.decide(one.ask, true)).toEqual({ taken: true });
  expect(await session.decide(one.ask, true)).toEqual({ taken: false });
  expect(await Bun.file(join(home, "yes")).exists()).toBe(false);
  expect((await until("settled")).ask).toBe(one.ask);
  expect(await Bun.file(join(home, "yes")).exists()).toBe(true);
  const two = await until("asks");
  expect(await session.decide(one.ask, true)).toEqual({ taken: false });
  expect(await session.decide(two.ask, false)).toEqual({ taken: true });
  // What you refused never ran, so it isn't among the calls that may have taken effect.
  expect((await until("turn_ended")).calls).toEqual({ total: 2, open: [], failed: [] });
  expect(await Bun.file(join(home, "no")).exists()).toBe(false);
  expect(heard.filter((said) => said.is === "settled")).toHaveLength(2);
  expect(await turn("say More")).toMatchObject({ how: "normal" });
});

test("a permission shows every field, and one too large to show whole is refused without asking", async () => {
  const { session, until, turn, heard, shown } = await talk({ permissions: "ask" });
  const input = { command: "ls", description: "Lists files", run_in_background: true };
  await session.send(
    `use ${JSON.stringify({ name: "Bash", input })}\nuse ${JSON.stringify({ name: "Write", input: { file_path: "/a", content: "x".repeat(32_000) } })}`,
    "first",
  );
  const one = await until("asks");
  expect(one.text).toStartWith("ls\n");
  for (const part of ["Lists files", '"run_in_background": true']) expect(one.text).toContain(part);
  await session.decide(one.ask, true);
  const two = await until("asks");
  expect(two.text).toContain("x".repeat(32_000));
  await session.decide(two.ask, true);
  await until("turn_ended");
  // Two bytes for each letter: only the bytes are too many.
  const end = await turn(
    `use ${JSON.stringify({ name: "Write", input: { file_path: "/a", content: "ä".repeat(16_400) } })}\nsay Done`,
  );
  expect(end).toMatchObject({
    how: "normal",
    text: "Done",
    calls: { total: 1, open: [], failed: [] },
  });
  expect(heard.filter((said) => said.is === "asks")).toHaveLength(2);
  expect(shown().findLast((one) => one.kind === "permission")).toMatchObject({
    status: "failed",
    result: expect.stringContaining("too large to show"),
  });
  // The CLI was told why.
  expect(shown().findLast((one) => one.kind === "file_edit")).toMatchObject({
    status: "failed",
    result: expect.stringContaining("too large to show"),
  });
});

test("Claude can read approved memory paths with permissions set to ask", async () => {
  const { session, turn, heard, until } = await talk({
    permissions: "ask",
    memoryIndex: "Approved memories",
  });
  const path = "/runvo/memories/global/01900000-0000-7000-8000-000000000999.md";
  expect(
    await turn(`use ${JSON.stringify({ name: "Read", input: { file_path: path } })}\nsay Read`),
  ).toMatchObject({ how: "normal", text: "Read" });
  expect(heard.filter(({ is }) => is === "asks")).toEqual([]);
  await session.send(
    `use ${JSON.stringify({ name: "Write", input: { file_path: path, content: "Changed" } })}`,
    "write",
  );
  const asked = await until("asks");
  expect(asked).toMatchObject({ kind: "permission" });
  await session.decide(asked.ask, false);
  await until("turn_ended");
  await session.close();
});

test("what you allowed isn't settled when the CLI takes its request back; what nobody answered is", async () => {
  const { session, until, heard } = await talk({ permissions: "ask" });
  await session.send(
    "start sleep 0.5\nsleep 200\ncancel\nwait\nstart echo never\nsleep 100\ncancel\nsay Done",
    "first",
  );
  const one = await until("asks");
  expect(await session.decide(one.ask, true)).toEqual({ taken: true });
  await until("settled");
  const before = heard.findLast((said) => said.is === "activity");
  // Its command had ended by then.
  expect(before).toMatchObject({ activity: { kind: "command", status: "done" } });
  const two = await until("asks");
  expect((await until("settled")).ask).toBe(two.ask);
  expect(heard.at(-2)).toMatchObject({ activity: { result: "Closed without an answer." } });
});

test("an interrupted turn names the call without a result, closes its permission, and the next turn works", async () => {
  const { session, until, turn } = await talk({ permissions: "ask" });
  await session.send("start sleep 20\nstart sleep 21\nwait", "first");
  const one = await until("asks");
  const two = await until("asks");
  await session.decide(one.ask, true);
  await session.interrupt();
  expect((await until("settled")).ask).toBe(two.ask);
  expect(await until("turn_ended")).toMatchObject({
    how: "error",
    reason: "It was interrupted.",
    calls: { total: 2, open: ["sleep 20", "sleep 21"] },
  });
  expect(await session.decide(two.ask, true)).toEqual({ taken: false });
  expect(await turn("say Again")).toMatchObject({ how: "normal", text: "Again" });
});

test("what it doesn't know is shown as unknown and stops nothing", async () => {
  const { turn, shown } = await talk();
  const end = await turn(
    'raw {"type":"brand_new","a":1}\nraw no json at all\nraw {"type":7}\nraw {"type":"assistant","message":{"content":[{"type":"hologram"}]}}\nraw {"type":"assistant","message":5}\nsay Still here',
  );
  expect(end).toMatchObject({ how: "normal", text: "Still here" });
  expect(
    shown()
      .filter((one) => one.kind === "unknown")
      .map((one) => one.title),
  ).toEqual([
    "Claude Code: brand_new",
    "Claude Code said something that can't be read",
    "Claude Code said something that can't be read",
    "Claude Code: hologram",
  ]);
});

test("a long result is cut at 32 KB, with a mark", async () => {
  const { turn, shown } = await talk();
  await turn("run head -c 100000 /dev/zero | tr '\\0' ä");
  const result = shown().find((one) => one.kind === "command" && one.status === "done")?.result;
  expect(String(result).length).toBeLessThan(33_000);
  expect(String(result)).toEndWith("bytes in all]");
});

test("a turn that nobody asked for is told, and a message that comes during it gets its own end", async () => {
  const { turn, until, session } = await talk();
  await turn("later 1 sleep 200;say By myself\nsay First");
  await until("began_by_itself");
  await session.send("say Yours", "mine");
  expect(await until("turn_ended")).toMatchObject({ text: "Yours" });
  // The same when the message is acknowledged before the other turn's end.
  await turn("later 1 sleep 200;seen;say By myself\nsay First");
  await until("began_by_itself");
  await session.send("say Mine", "other");
  expect(await until("turn_ended")).toMatchObject({ text: "Mine" });
});

test("when the CLI ends in a turn, nothing claims an end; a conversation that is missing says why", async () => {
  const { turn, session, shown } = await talk();
  await expect(turn("die")).rejects.toThrow("It ended without");
  expect(shown().at(-1)).toMatchObject({
    kind: "error",
    status: "failed",
    title: "Claude Code ended in the middle of its work (code 7).",
  });
  expect(
    await session.decide((await import("@runvo/core")).id<"ask">().parse(Bun.randomUUIDv7()), true),
  ).toEqual({ taken: false });
  await expect(talk({ session: crypto.randomUUID() })).rejects.toThrow(
    "saved conversation is missing",
  );
});

test("the end of the CLI is noticed although something holds its output open", async () => {
  const { turn } = await talk();
  const from = Date.now();
  await expect(turn("hold sleep 6\ndie")).rejects.toThrow("It ended without");
  expect(Date.now() - from).toBeLessThan(4000);
});

test("a line that never seems to end is cut, and the next ones are read", async () => {
  const { turn, shown } = await talk();
  expect(await turn("long 20\nsay Still here")).toMatchObject({
    how: "normal",
    text: "Still here",
  });
  expect(shown().find((one) => one.kind === "unknown")?.title).toBe(
    "Claude Code said something that can't be read",
  );
  let longest = 0;
  for await (const line of linesOf(
    pieces(["a\nb", "c\n", ...Array.from({ length: 20 }, () => "x".repeat(1024 * 1024)), "y\nend"]),
  ))
    longest = Math.max(longest, line.length);
  expect(longest).toBeLessThan(17 * 1024 * 1024);
  expect(await Array.fromAsync(linesOf(pieces(["a\nb", "c\n\nd", "e"])))).toEqual([
    "a",
    "bc",
    "",
    "de",
  ]);
});

async function* pieces(all: string[]) {
  for (const one of all) yield Buffer.from(one);
}

test("a conversation goes on after a new start, and `saved` finds a message only with the end of its turn", async () => {
  const first = await talk();
  await first.turn("say One", "one");
  expect(await first.session.saved("one")).toBe(true);
  expect(await first.session.saved("two")).toBe(false);
  await first.session.close();
  const session = first.ready.session ?? "";
  const second = await talk({ session }, first.home);
  expect(second.ready.session).toBe(session);
  await second.turn("say Two", "two");
  expect(await second.session.saved("two")).toBe(true);
  const file = join(first.home, "projects", "-w", `${session}.jsonl`);
  truncateSync(file, readFileSync(file).length - 5);
  expect(await second.session.saved("two")).toBe(false);
  appendFileSync(file, '\n{"type":"assistant","message":{"stop_reason":"tool_use"}}\n');
  expect(await second.session.saved("two")).toBe(false);
  expect(await second.session.saved("one")).toBe(true);
});

test("checks all handed messages, ended turns and the last tool result before resuming", async () => {
  const first = await talk();
  await first.turn("say One", "one");
  await first.turn("run echo done\nsay Two", "two");
  const result = first.heard.findLast((event) => event.is === "activity" && event.savedCall);
  const call = result?.is === "activity" ? result.savedCall : undefined;
  expect(call).toBeString();
  const session = first.ready.session;
  const file = join(first.home, "projects", "-w", `${session}.jsonl`);
  await first.session.close();
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  const last = lines.at(-1) ?? "";
  const one = { message: "one", ended: true };
  const two = { message: "two", ended: true };
  const resume = (turns = [one, two]) =>
    talk({ session, sessionCheck: { turns, call } }, first.home);
  await (await resume()).session.close();

  writeFileSync(file, `${lines.slice(0, -1).join("\n")}\n`);
  await expect(resume()).rejects.toThrow("saved conversation is missing");
  await (await resume([one, { ...two, ended: false }])).session.close();
  appendFileSync(file, last.slice(0, -4));
  await expect(resume([one, { ...two, ended: false }])).rejects.toThrow(
    "saved conversation is missing",
  );

  writeFileSync(
    file,
    `${lines.filter((line) => !line.includes('"content":"say One"')).join("\n")}\n`,
  );
  await expect(resume()).rejects.toThrow("saved conversation is missing");
  writeFileSync(
    file,
    `${lines.filter((line) => !line.includes('"type":"tool_result"')).join("\n")}\n`,
  );
  await expect(resume()).rejects.toThrow("saved conversation is missing");

  // A later turn's end cannot stand in for the first turn's missing end.
  writeFileSync(file, `${lines.filter((line) => !line.includes('"text":"One"')).join("\n")}\n`);
  await expect(resume()).rejects.toThrow("saved conversation is missing");
});

test("resumes a conversation over 100 MB", async () => {
  const first = await talk();
  await first.turn("say Saved", "one");
  await first.session.close();
  const session = first.ready.session;
  const file = join(first.home, "projects", "-w", `${session}.jsonl`);
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  writeFileSync(file, `${lines[0]}\n{"data":"`);
  const chunk = "x".repeat(1024 * 1024);
  for (let i = 0; i < 105; i++) appendFileSync(file, chunk);
  appendFileSync(file, `","type":"progress"}\n${lines.slice(1).join("\n")}\n`);
  expect(await first.session.saved("one")).toBe(true);
  const resumed = await talk(
    { session, sessionCheck: { turns: [{ message: "one", ended: true }] } },
    first.home,
  );
  await resumed.session.close();
});

test("an empty reply after a tool result can be checkpointed and followed by another turn", async () => {
  const first = await talk();
  const empty = await first.turn("run echo done\nempty", "one");
  expect(empty.text).toBeUndefined();
  expect(await first.session.saved("one")).toBe(true);
  const next = await first.turn("say Two", "two");
  await first.session.close();
  await (
    await talk(
      {
        session: first.ready.session,
        sessionCheck: {
          turns: [
            { message: "one", ended: true, nativeTurn: empty.nativeTurn },
            { message: "two", ended: true, nativeTurn: next.nativeTurn },
          ],
        },
      },
      first.home,
    )
  ).session.close();
});

test.each(["think hidden thought", "max first part"])(
  "the final reply is required after %s",
  async (before) => {
    const first = await talk();
    const end = await first.turn(`${before}\nsay Final answer`, "one");
    const session = first.ready.session;
    const file = join(first.home, "projects", "-w", `${session}.jsonl`);
    expect(await first.session.saved("one")).toBe(true);
    await first.session.close();
    const resume = () =>
      talk(
        {
          session,
          sessionCheck: { turns: [{ message: "one", ended: true, nativeTurn: end.nativeTurn }] },
        },
        first.home,
      );
    await (await resume()).session.close();
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    writeFileSync(file, `${lines.slice(0, -1).join("\n")}\n`);
    expect(await first.session.saved("one")).toBe(false);
    await expect(resume()).rejects.toThrow("saved conversation is missing");
  },
);

test("a turn with no message must match its own reply and a subagent result must be in its transcript", async () => {
  const first = await talk();
  const one = await first.turn("subagent\nthink Before\nsay First\nlater 100 say By itself", "one");
  await first.until("began_by_itself");
  const later = await first.until("turn_ended");
  const result = first.heard.findLast((event) => event.is === "activity" && event.savedCall);
  const call = result?.is === "activity" ? result.savedCall : undefined;
  expect(call).toStartWith("subagent:");
  const session = first.ready.session;
  const dir = join(first.home, "projects", "-w");
  const file = join(dir, `${session}.jsonl`);
  const child = join(dir, session ?? "", "subagents", "agent-test.jsonl");
  await first.session.close();
  const turns = [
    { message: "one", ended: true, nativeTurn: one.nativeTurn },
    { ended: true, nativeTurn: later.nativeTurn },
  ];
  const resume = () => talk({ session, sessionCheck: { turns, call } }, first.home);
  await (await resume()).session.close();

  const childText = readFileSync(child, "utf8");
  writeFileSync(child, `${childText.split("\n")[0]}\n`);
  await expect(resume()).rejects.toThrow("saved conversation is missing");
  writeFileSync(child, childText);

  const all = readFileSync(file, "utf8").trimEnd().split("\n");
  writeFileSync(file, `${all.slice(0, -1).join("\n")}\n`);
  await expect(resume()).rejects.toThrow("saved conversation is missing");
});

test("approved memory index is passed in Claude's appended system prompt", async () => {
  const index = "Approved memories\n- Cache | /runvo/memories/global/one.md";
  const { session, home } = await talk({ memoryIndex: index });
  const args: string[] = JSON.parse(readFileSync(join(home, "projects", "starts"), "utf8"));
  expect(args[args.indexOf("--append-system-prompt") + 1]).toBe(index);
  await session.close();
});

test("the explainer disables Claude web search and only allows local read tools", async () => {
  const { turn, home, session } = await talk({ explainer: true, tools: undefined });
  await turn("say Done");
  const args: string[] = JSON.parse(readFileSync(join(home, "projects", "starts"), "utf8"));
  expect(args).toContain("--disable-slash-commands");
  expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
  expect(args[args.indexOf("--disallowedTools") + 1]?.split(",")).toEqual(
    expect.arrayContaining(["WebSearch", "WebFetch", "mcp__*"]),
  );
  await session.close();
});

test("a step on a restricted network disables Claude provider search and retains its tools", async () => {
  const { turn, home, session } = await talk({ noProviderWebSearch: true });
  await turn("say Done");
  const args: string[] = JSON.parse(readFileSync(join(home, "projects", "starts"), "utf8"));
  const disallowed = args[args.indexOf("--disallowedTools") + 1]?.split(",");
  expect(disallowed).toEqual(expect.arrayContaining(["WebSearch", "WebFetch"]));
  expect(disallowed).not.toContain("mcp__*");
  await session.close();
});

test("the learner starts Claude without any tools", async () => {
  const { turn, home, session } = await talk({ explainer: true, learner: true, tools: undefined });
  await turn("say Done");
  const args: string[] = JSON.parse(readFileSync(join(home, "projects", "starts"), "utf8"));
  expect(args[args.indexOf("--tools") + 1]).toBe("");
  expect(args[args.indexOf("--disallowedTools") + 1]?.split(",")).toEqual(
    expect.arrayContaining(["WebSearch", "WebFetch", "mcp__*"]),
  );
  await session.close();
});

test("Claude streams main-agent text and completes the same activity", async () => {
  const { turn, shown } = await talk({ main: true, tools: undefined });
  const raw = (event: object) => `raw ${JSON.stringify({ type: "stream_event", event })}`;
  expect(
    await turn(
      [
        raw({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
        raw({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Partial" },
        }),
        "say Partial reply",
      ].join("\n"),
    ),
  ).toMatchObject({ how: "normal", text: "Partial reply" });
  const replies = shown().filter(({ kind }) => kind === "message");
  expect(replies).toEqual([
    expect.objectContaining({ status: "running", result: "Partial" }),
    expect.objectContaining({ id: replies[0]?.id, status: "done", result: "Partial reply" }),
  ]);
});

test("streamed text completes its own activity when the answer began with thinking, and an empty block leaves nothing behind", async () => {
  const { turn, shown } = await talk({ main: true, tools: undefined });
  const raw = (event: object) => `raw ${JSON.stringify({ type: "stream_event", event })}`;
  const text = (index: number, text: string) => [
    raw({ type: "content_block_start", index, content_block: { type: "text" } }),
    ...(text
      ? [raw({ type: "content_block_delta", index, delta: { type: "text_delta", text } })]
      : []),
  ];
  await turn(
    [
      raw({ type: "message_start" }),
      raw({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
      "think Let me see",
      raw({ type: "content_block_stop", index: 0 }),
      ...text(1, "First"),
      "say First text",
      raw({ type: "content_block_stop", index: 1 }),
      ...text(2, ""),
      "say ",
      ...text(3, "Second"),
      "say Second text",
    ].join("\n"),
  );
  const last = new Map(shown().flatMap((one) => (one.kind === "message" ? [[one.id, one]] : [])));
  expect([...last.values()].map(({ status, result }) => [status, result])).toEqual([
    ["done", "First text"],
    ["done", "Second text"],
  ]);
});

test("what the main agent leaves in the background runs until the CLI tells its end, also after the turn", async () => {
  const { turn, shown } = await talk({ main: true, tools: undefined });
  const raw = (event: object) => `raw ${JSON.stringify(event)}`;
  const use = raw({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "bg",
          name: "Bash",
          input: { command: "bun dev", run_in_background: true },
        },
      ],
    },
  });
  const result = raw({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "bg",
          content: "Command running in background with ID: b1",
        },
      ],
    },
  });
  const ended = await turn([use, result, "say It runs."].join("\n"));
  expect(ended.calls).toEqual({ total: 1, open: [], failed: [] });
  const last = () => shown().findLast(({ id }) => id === "bg");
  expect(last()).toMatchObject({
    status: "running",
    result: "Command running in background with ID: b1",
  });
  await turn(
    raw({
      type: "system",
      subtype: "task_notification",
      task_id: "b1",
      tool_use_id: "bg",
      status: "failed",
      summary: "It ended (exit code 1)",
    }),
  );
  expect(last()).toMatchObject({
    status: "failed",
    result: "It ended (exit code 1)",
    end: expect.any(Number),
  });
});

test("a saved session goes on with another model and effort, and pictures are given as image blocks", async () => {
  const { home, session, ready, turn } = await talk({ model: "opus", effort: "high" });
  await turn("say One");
  await session.close();
  const next = await talk({ model: "sonnet", effort: "low", session: ready.session }, home);
  expect(next.ready.session).toBe(ready.session);
  const args: string[] = JSON.parse(
    readFileSync(join(home, "projects", "starts"), "utf8")
      .trim()
      .split("\n")[1] ?? "[]",
  );
  const after = (name: string) => args[args.indexOf(name) + 1];
  expect([
    after("--resume"),
    after("--model"),
    after("--effort"),
    args.includes("--session-id"),
  ]).toEqual([ready.session, "sonnet", "low", false]);
  await next.session.send("say Seen", "look", [
    { path: "a.png", type: "image/png", bytes: Buffer.from("picture") },
  ]);
  await next.until("turn_ended");
  expect(
    JSON.parse(
      readFileSync(join(home, "projects", "contents"), "utf8")
        .trim()
        .split("\n")[1] ?? "[]",
    ),
  ).toEqual([
    { type: "text", text: "say Seen" },
    {
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: Buffer.from("picture").toString("base64"),
      },
    },
  ]);
});
