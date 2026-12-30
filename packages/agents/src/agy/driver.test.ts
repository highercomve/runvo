import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Said, StartOptions } from "../interfaces";
import { agy } from "./driver";

const fake = join(import.meta.dir, "fake-agy.ts");
const clean: (() => void)[] = [];
afterEach(() => {
  for (const one of clean.splice(0).reverse()) one();
});

const newHome = () => {
  const home = mkdtempSync(join(tmpdir(), "runvo-agy-"));
  mkdirSync(join(home, "project"));
  clean.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
};

async function talk(more: Partial<StartOptions> = {}, home = newHome()) {
  const heard: Said[] = [];
  const started: { command: string[]; cwd: string }[] = [];
  const result = await agy.start({
    agent: "agy",
    permissions: "allow",
    folder: join(home, "project"),
    tools: { name: "runvo", command: ["ask", "here"] },
    spawn(command, { cwd, env }) {
      started.push({ command, cwd });
      const real = command[0] === "agy" ? [process.execPath, fake, ...command.slice(1)] : command;
      // Its start folder is only in the image.
      const program = Bun.spawn(real, {
        cwd: existsSync(cwd) ? cwd : home,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, ...env, HOME: home },
      });
      clean.push(() => program.kill("SIGKILL"));
      return {
        write: (text) => {
          program.stdin.write(text);
          program.stdin.flush();
        },
        closeInput: () => void program.stdin.end(),
        output: program.stdout,
        errors: program.stderr,
        exited: program.exited,
        kill: () => program.kill("SIGKILL"),
      };
    },
    ...more,
  });
  if (!result.ok) throw new Error(result.problems[0]?.text);
  const session = result.value;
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
  /** What the CLI noted: its starts, the prompts and the models it was given. */
  const noted = (name: string) =>
    existsSync(join(home, name))
      ? readFileSync(join(home, name), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  return { session, home, heard, until, turn, shown, ready, started, noted };
}

test("starts outside the project with our tool, takes model and level as one id, and gives text whole", async () => {
  const { turn, ready, shown, started, noted, home } = await talk({
    model: "gemini-fake",
    effort: "low",
  });
  expect(ready).toEqual({ is: "ready", session: expect.any(String), model: "gemini-fake-low" });
  expect(await turn("think Let me see\nsay Hello")).toMatchObject({
    is: "turn_ended",
    how: "normal",
    text: "Hello",
    calls: { total: 0, open: [], failed: [] },
  });
  expect(shown().map((one) => [one.kind, one.title])).toEqual([
    ["thinking", "Let me see"],
    ["message", "Hello"],
    ["usage", "12 tokens read, 5 written"],
  ]);
  expect(started[0]).toEqual({ command: ["agy", "acp"], cwd: "/opt/runvo/start" });
  expect(noted("models")).toEqual(["gemini-fake-low"]);
  const [{ params }] = noted("starts");
  expect(params.cwd).toBe("/opt/runvo/start");
  expect(params.mcpServers).toEqual([{ name: "runvo", command: "ask", args: ["here"], env: [] }]);
  expect(JSON.stringify(params)).not.toContain(join(home, "project"));
});

test("only the first message says where the project is and what its rules are", async () => {
  const home = newHome();
  writeFileSync(join(home, "project", "AGENTS.md"), "Always say KIWI.");
  writeFileSync(join(home, "secret"), "not for the agent");
  symlinkSync(join(home, "secret"), join(home, "project", "GEMINI.md"));
  const { turn, noted } = await talk({}, home);
  await turn("say One", "one");
  await turn("/usage", "two");
  const [first, second] = noted("prompts");
  for (const part of [join(home, "project"), "AGENTS.md:\nAlways say KIWI.", "ask_human"])
    expect(first).toContain(part);
  expect(first).not.toContain("not for the agent");
  expect(first).toEndWith("say One");
  // Not at the beginning, where agy would take it for a command.
  expect(second).toBe("[message two]\n\n/usage");
});

test("rules are cut at 64 KB, with a mark, and a named pipe holds nothing up", async () => {
  const home = newHome();
  writeFileSync(join(home, "project", "GEMINI.md"), `${"x".repeat(70_000)}THE END`);
  Bun.spawnSync(["mkfifo", join(home, "project", "AGENTS.md")]);
  const { turn, noted } = await talk({}, home);
  await turn("say One");
  const [first] = noted("prompts");
  expect(first).toContain("[cut here: only the first 64 KB]");
  expect(first).not.toContain("THE END");
  expect(first.length).toBeLessThan(67_000);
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
    ["done", "echo one", "one\n"],
    ["running", "echo two; exit 1", undefined],
    ["failed", "echo two; exit 1", "two\n"],
  ]);
});

test("each problem of the provider is told apart, although agy says all of them as its own text", async () => {
  const home = newHome();
  const { turn, shown } = await talk({}, home);
  // 2030-03-17T17:46:40Z, from `agy usage`: only of the limit that is used up, and only of this
  // model's group.
  expect(await turn("quota")).toMatchObject({
    how: "quota",
    until: 1900000000_000,
    reason: "You have exhausted your quota on this model.",
  });
  // As the real one says it while the provider only has no room for more.
  expect(await turn("busy")).toMatchObject({ how: "error" });
  expect(await turn("sign-in")).toMatchObject({ how: "sign_in" });
  expect(await turn("offline")).toMatchObject({
    how: "error",
    reason: expect.stringContaining("no connection"),
  });
  expect(shown().filter((one) => one.kind === "error")).toHaveLength(4);
  writeFileSync(join(home, "no-reset"), "");
  const noReset = await turn("quota");
  expect(noReset.how).toBe("quota");
  expect(noReset.until).toBeUndefined();
  expect(await turn("say I have exhausted your quota on this model.")).toMatchObject({
    how: "normal",
  });
});

test("without a login the first turn says so; an unknown model may be a missing connection, and never means another model", async () => {
  const home = newHome();
  writeFileSync(join(home, "signed-out"), "");
  const signedOut = await talk({}, home);
  expect(await signedOut.turn("say Hello")).toMatchObject({
    how: "sign_in",
    promptRefused: true,
    calls: { total: 0 },
  });

  const other = newHome();
  writeFileSync(join(other, "offline"), "");
  const offline = await talk({ model: "gemini-fake", effort: "high" }, other);
  expect(await offline.turn("say Hello")).toMatchObject({
    how: "error",
    promptRefused: true,
    reason: expect.stringContaining("no connection"),
  });
  expect(offline.noted("prompts")).toEqual([]);
  rmSync(join(other, "offline"));
  expect(await offline.turn("say Hello")).toMatchObject({ how: "normal", text: "Hello" });
});

test("a login that can't be renewed for want of a connection is no missing sign-in, and later the conversation opens", async () => {
  const home = newHome();
  writeFileSync(join(home, "no-network"), "");
  const { turn, ready, heard } = await talk({}, home);
  expect(ready).toEqual({ is: "ready" });
  expect(await turn("say Hello")).toMatchObject({
    how: "error",
    reason: expect.stringContaining("no connection"),
  });
  rmSync(join(home, "no-network"));
  expect(await turn("say Hello")).toMatchObject({ how: "normal", text: "Hello" });
  expect(heard.findLast((said) => said.is === "ready")).toEqual({
    is: "ready",
    session: expect.any(String),
    model: "gemini-fake-high",
  });
});

test("a permission waits for its own decision; an allowed command is settled only when it has ended", async () => {
  const { session, until, heard, home } = await talk({ permissions: "ask" });
  const [yes, no] = [join(home, "yes"), join(home, "no")];
  await session.send(`run sleep 0.3; touch ${yes}\nrun touch ${no}`, "first");
  const one = await until("asks");
  expect(one.text).toStartWith(`sleep 0.3; touch ${yes}\n`);
  expect(one.text).toContain('"WaitMsBeforeAsync": 5000');
  expect(await session.decide(one.ask, true)).toEqual({ taken: true });
  expect(await session.decide(one.ask, true)).toEqual({ taken: false });
  expect(existsSync(yes)).toBe(false);
  expect((await until("settled")).ask).toBe(one.ask);
  expect(existsSync(yes)).toBe(true);
  const two = await until("asks");
  expect(await session.decide(one.ask, true)).toEqual({ taken: false });
  expect(await session.decide(two.ask, false)).toEqual({ taken: true });
  // What you refused never ran, so it isn't among the calls that may have taken effect.
  expect((await until("turn_ended")).calls).toEqual({ total: 2, open: [], failed: [] });
  expect(existsSync(no)).toBe(false);
  expect(heard.filter((said) => said.is === "settled")).toHaveLength(2);
});

test("after a refusal agy is told to go on, as part of the same turn", async () => {
  const { session, until, heard, noted } = await talk({ permissions: "ask" });
  await session.send("run touch no\nsay This comes too late", "first");
  await session.decide((await until("asks")).ask, false);
  await until("turn_ended");
  expect(noted("prompts").slice(1)).toEqual([
    "[message first]\n\nThe owner refused that permission. Continue without it.",
  ]);
  expect(
    heard.filter((said) => said.is === "turn_ended" || said.is === "began_by_itself"),
  ).toHaveLength(1);
  expect(await session.saved("first")).toBe(true);
});

test("a request too large to show is refused without asking, and agy hears why", async () => {
  const { turn, heard, noted } = await talk({ permissions: "ask" });
  // Two bytes for each letter: only the bytes are too many.
  const end = await turn(
    `use ${JSON.stringify({ name: "write_file", input: { Path: "/a", Content: "ä".repeat(16_400) } })}`,
  );
  expect(end).toMatchObject({ how: "normal", calls: { total: 1, open: [], failed: [] } });
  expect(heard.filter((said) => said.is === "asks")).toEqual([]);
  expect(noted("prompts").at(-1)).toContain("too large to show");
});

test("our own tool needs no permission and isn't counted; agy's own question tool is answered by us", async () => {
  const { turn, heard, noted } = await talk({ permissions: "ask" });
  const lazy = {
    name: "call_mcp_tool",
    input: { ServerName: "runvo", ToolName: "ask_human", Arguments: { question: "Which?" } },
  };
  const end = await turn(
    `use ${JSON.stringify({ name: "mcp_runvo_ask_human", input: { question: "Which?" } })}\nuse ${JSON.stringify(lazy)}\nquestion`,
  );
  expect(end).toMatchObject({
    is: "turn_ended",
    how: "normal",
    calls: { total: 0, open: [], failed: [] },
  });
  expect(heard.filter((said) => said.is === "asks")).toEqual([]);
  expect(noted("prompts").at(-1)).toContain("Nobody sees that question.");
});

test("an interrupted turn closes its open permission, isn't continued, and the next turn works", async () => {
  const { session, until, turn, noted } = await talk({ permissions: "ask" });
  await session.send("start sleep 20\nstart sleep 21\nwait", "first");
  const one = await until("asks");
  const two = await until("asks");
  await session.decide(one.ask, true);
  await session.interrupt();
  expect(await until("turn_ended")).toMatchObject({
    how: "error",
    reason: "It was interrupted.",
    calls: { total: 2, open: [], failed: ["sleep 20", "sleep 21"] },
  });
  expect(await session.decide(two.ask, true)).toEqual({ taken: false });
  expect(noted("prompts")).toHaveLength(1);
  expect(await turn("say Again")).toMatchObject({ how: "normal", text: "Again" });
});

test("what it doesn't know is shown as unknown and stops nothing", async () => {
  const { turn, shown } = await talk();
  const news = { method: "session/update", params: { update: { sessionUpdate: "hologram" } } };
  expect(
    await turn(
      `raw ${JSON.stringify(news)}\nraw no json at all\nraw {"method":"fs/read_text_file","id":9}\nsay Still here`,
    ),
  ).toMatchObject({ how: "normal", text: "Still here" });
  expect(
    shown()
      .filter((one) => one.kind === "unknown")
      .map((one) => one.title),
  ).toEqual([
    "Antigravity: hologram",
    "Antigravity said something that can't be read",
    "Antigravity: fs/read_text_file",
  ]);
});

test("when agy ends in a turn, or works without being asked, nothing claims an end; a missing conversation says why", async () => {
  const first = await talk();
  await expect(first.turn("die")).rejects.toThrow("It ended without");
  expect(first.shown().at(-1)).toMatchObject({
    kind: "error",
    status: "failed",
    title: "Antigravity ended in the middle of its work (code 7).",
  });
  const second = await talk();
  await second.turn("later sleep 5\nsay Done");
  await second.until("began_by_itself");
  await expect(second.until("turn_ended")).rejects.toThrow("It ended without");
  await expect(talk({ session: crypto.randomUUID() })).rejects.toThrow(
    "saved conversation is missing",
  );
});

test("a conversation goes on after a new start, and `saved` finds a message only with the end of its turn", async () => {
  const first = await talk();
  await first.turn("say One", "one");
  expect(await first.session.saved("one")).toBe(true);
  expect(await first.session.saved("two")).toBe(false);
  await expect(first.turn("die", "two")).rejects.toThrow("It ended without");
  expect(await first.session.saved("two")).toBe(false);
  expect(await first.session.saved("one")).toBe(true);
  const session = first.ready.session ?? "";
  const second = await talk({ session }, first.home);
  expect(second.ready.session).toBe(session);
  expect(await second.turn("say Three", "three")).toMatchObject({ text: "Three" });
  // The conversation knows the project already, and its old text isn't shown again.
  expect(second.noted("prompts").at(-1)).toBe("[message three]\n\nsay Three");
  expect(second.shown().filter((one) => one.kind === "message")).toHaveLength(1);
  await second.session.close();
  expect(await second.session.saved("three")).toBe(true);
  const file = join(first.home, ".gemini/antigravity-cli/conversations", `${session}.db`);
  // Cut in a part that has nothing to do with our message.
  const db = new Database(file);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.run("CREATE TABLE more AS SELECT zeroblob(20000)");
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  expect(await second.session.saved("three")).toBe(true);
  truncateSync(file, readFileSync(file).length - 4096);
  expect(await second.session.saved("three")).toBe(false);
});

test("checks all handed messages and ended turns in SQLite before resuming", async () => {
  const first = await talk();
  await first.turn("say One", "one");
  await first.turn("run echo done\nsay Two", "two");
  const session = first.ready.session;
  const file = join(first.home, ".gemini/antigravity-cli/conversations", `${session}.db`);
  await first.session.close();
  const one = { message: "one", ended: true };
  const two = { message: "two", ended: true };
  const result = first.heard.findLast((event) => event.is === "activity" && event.savedCall);
  const call = result?.is === "activity" ? result.savedCall : undefined;
  expect(call).toBeString();
  const resume = (turns = [one, two]) =>
    talk({ session, sessionCheck: { turns, call } }, first.home);

  expect(
    first.shown().find((event) => event.kind === "command" && event.status === "done")?.result,
  ).toBe("done\n");
  await (await resume()).session.close();

  const db = new Database(file);
  const row = db
    .query<{ step_payload: Uint8Array }, []>("SELECT step_payload FROM steps WHERE step_type = 132")
    .get();
  if (!row) throw new Error("No call result");
  db.run("UPDATE steps SET step_payload = x'' WHERE step_type = 132");
  db.close();
  await expect(resume()).rejects.toThrow("saved conversation is missing");

  const restore = new Database(file);
  restore.query("UPDATE steps SET step_payload = ? WHERE step_type = 132").run(row.step_payload);
  restore.run("DELETE FROM executor_metadata WHERE idx = 2");
  restore.close();
  await expect(resume()).rejects.toThrow("saved conversation is missing");
  await (await resume([one, { ...two, ended: false }])).session.close();

  const edit = new Database(file);
  edit.run("DELETE FROM steps WHERE idx = 1");
  edit.close();
  await expect(resume([one, { ...two, ended: false }])).rejects.toThrow(
    "saved conversation is missing",
  );
  truncateSync(file, 200);
  await expect(resume([{ ...two, ended: false }])).rejects.toThrow("saved conversation is missing");
});

test("resuming requires the final native prompt and its end after a refusal", async () => {
  const first = await talk({ permissions: "ask" });
  await first.session.send("run touch no", "one");
  await first.session.decide((await first.until("asks")).ask, false);
  const end = await first.until("turn_ended");
  await first.session.close();
  const session = first.ready.session;
  const turns = [{ message: "one", ended: true, nativeTurn: end.nativeTurn }];
  const resume = () => talk({ session, sessionCheck: { turns } }, first.home);
  const file = join(first.home, ".gemini/antigravity-cli/conversations", `${session}.db`);
  const db = new Database(file);
  db.query("UPDATE steps SET step_payload = CAST(? || step_payload AS BLOB) WHERE idx = 1").run(
    "x".repeat(1500),
  );
  db.close();
  await (await resume()).session.close();

  const cut = new Database(file);
  const endRow = cut
    .query<{ data: Uint8Array }, []>("SELECT data FROM executor_metadata WHERE idx = 2")
    .get();
  if (!endRow) throw new Error("No continuation end");
  cut.run("DELETE FROM executor_metadata WHERE idx = 2");
  cut.close();
  await expect(resume()).rejects.toThrow("saved conversation is missing");

  const missing = new Database(file);
  missing.query("INSERT INTO executor_metadata (idx, data) VALUES (2, ?)").run(endRow.data);
  missing.run("DELETE FROM steps WHERE idx = (SELECT MAX(idx) FROM steps WHERE step_type = 14)");
  missing.close();
  await expect(resume()).rejects.toThrow("saved conversation is missing");
});

test("agy sees the approved memory index from its empty start folder and can read a mounted Markdown file without a request", async () => {
  const path = "/runvo/memories/global/01900000-0000-7000-8000-000000000999.md";
  const index = `Approved memories\n- Cache | ${path}`;
  const { session, turn, heard, noted, started } = await talk({
    permissions: "ask",
    memoryIndex: index,
  });
  const listing = JSON.stringify({
    name: "list_directory",
    input: { DirectoryPath: "/runvo/memories/global" },
  });
  const reading = JSON.stringify({ name: "view_file", input: { AbsolutePath: path } });
  const end = await turn(`use ${listing}\nuse ${reading}\nsay Read`);
  expect(end).toMatchObject({ how: "normal", text: "Read" });
  expect(heard.filter(({ is }) => is === "asks")).toEqual([]);
  expect(noted("prompts")[0]).toContain(index);
  expect(noted("starts")[0].params.cwd).toBe("/opt/runvo/start");
  expect(started[0]?.command).toEqual(["agy", "acp", "--add-dir", "/runvo/memories"]);
  await session.close();
});

test("the first prompt of a resumed agy session carries the new index once", async () => {
  const first = await talk({ memoryIndex: "Older index" });
  await first.turn("say One", "one");
  await first.session.close();
  const next = await talk({ session: first.ready.session, memoryIndex: "New index" }, first.home);
  await next.turn("say Two", "two");
  await next.turn("say Three", "three");
  expect(next.noted("prompts").slice(1)).toEqual([
    "[message two]\n\nNew index\n\nsay Two",
    "[message three]\n\nsay Three",
  ]);
  await next.session.close();
});

test("main chat streams Antigravity answers from the safe start folder without an MCP server", async () => {
  const t = await talk({ main: true, tools: undefined });
  const ended = await t.turn("say Hello");
  expect(t.started[0]).toMatchObject({ command: ["agy", "acp"], cwd: "/opt/runvo/start" });
  expect(t.shown()).toContainEqual(expect.objectContaining({ kind: "message", status: "running" }));
  expect(ended.how).toBe("normal");
  await t.session.close();
});

test("main chat coalesces long answers and keeps streaming past 32 KB", async () => {
  const t = await talk({ main: true, tools: undefined });
  const answer = "abcdefghij".repeat(10_000);
  expect(await t.turn(`stream ${answer}`)).toMatchObject({ how: "normal", text: answer });
  const partials = t
    .shown()
    .flatMap(({ kind, status, result }) =>
      kind === "message" && status === "running" && typeof result === "string" ? [result] : [],
    );
  expect(partials.length).toBeLessThan(10);
  expect(partials.some((text) => text.length > 32_768)).toBe(true);
  expect(partials.every((text) => answer.startsWith(text))).toBe(true);
  await t.session.close();
});

test("main chat runs Antigravity's own commands without asking, as with the other agents", async () => {
  const t = await talk({ main: true, permissions: "allow", tools: undefined });
  const output = join(t.home, "made");
  await t.turn(`run touch ${output}`);
  expect(existsSync(output)).toBe(true);
  expect(t.shown().some(({ kind }) => kind === "permission")).toBe(false);
  await t.session.close();
});
