import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Said, StartOptions } from "../interfaces";
import { activityFor } from "./activity";
import { codex } from "./driver";

const clean: (() => void)[] = [];
afterEach(() => {
  for (const dispose of clean.splice(0).reverse()) dispose();
});

async function talk(more: Partial<StartOptions> = {}, existing?: string) {
  const home = existing ?? mkdtempSync(join(tmpdir(), "runvo-codex-"));
  if (!existing) clean.push(() => rmSync(home, { recursive: true, force: true }));
  const heard: Said[] = [];
  const started = await codex.start({
    agent: "codex",
    folder: home,
    tools: { name: "runvo", command: ["cat"] },
    permissions: "ask",
    spawn(command, { env, cwd }) {
      const argv =
        command[0] === "codex"
          ? [process.execPath, join(import.meta.dir, "fake-codex.ts"), ...command.slice(1)]
          : command;
      const child = Bun.spawn(argv, {
        env: { ...env, PATH: process.env.PATH, CODEX_HOME: home },
        cwd,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      clean.push(() => child.kill("SIGKILL"));
      return {
        write(text) {
          child.stdin.write(text);
          child.stdin.flush();
        },
        closeInput: () => void child.stdin.end(),
        output: child.stdout,
        errors: child.stderr,
        exited: child.exited,
        kill: () => child.kill("SIGKILL"),
      };
    },
    ...more,
  });
  if (!started.ok) throw new Error(started.problems[0]?.text);
  const session = started.value;
  const iterator = session.events[Symbol.asyncIterator]();
  async function until<K extends Said["is"]>(is: K) {
    for (;;) {
      const next = await iterator.next();
      if (next.done) throw new Error(`Codex ended before ${is}`);
      const event = next.value;
      heard.push(event);
      if (event.is === is) return event as Extract<Said, { is: K }>;
    }
  }
  const ready = await until("ready");
  async function turn(text: string) {
    await session.send(text, text);
    return until("turn_ended");
  }
  return { session, ready, until, turn, home, heard, iterator };
}

test("uses an untrusted workspace and tells which model actually ran", async () => {
  const { ready, turn, home, session } = await talk({ model: "wanted", effort: "high" });
  expect(ready.model).toBe("actual");
  expect(await turn("hello")).toMatchObject({ how: "normal", text: "hello" });
  const settings = await Bun.file(join(home, "settings.json")).json();
  expect(settings.args).toEqual(
    expect.arrayContaining([
      "features.plugins=false",
      "features.apps=false",
      "features.default_mode_request_user_input=false",
    ]),
  );
  expect(settings.params).toMatchObject({
    model: "wanted",
    approvalPolicy: "untrusted",
    config: { model_reasoning_effort: "high" },
  });
  expect(settings.args.join(" ")).toContain('trust_level="untrusted"');
  await session.close();
  const defaults = await talk();
  const params = (await Bun.file(join(defaults.home, "settings.json")).json()).params;
  expect(Object.hasOwn(params, "model")).toBe(false);
  expect(Object.hasOwn(params.config, "model_reasoning_effort")).toBe(false);
  await defaults.session.close();
});

test("settles each permission once and waits for the allowed action to end", async () => {
  const { session, until, home } = await talk();
  for (const allow of [true, false]) {
    await session.send(allow ? "allow" : "deny", String(allow));
    const ask = await until("asks");
    expect(ask.text).toContain("touch");
    expect(await Bun.file(join(home, String(allow))).exists()).toBe(false);
    expect(await session.decide(ask.ask, allow)).toEqual({ taken: true });
    expect(await session.decide(ask.ask, allow)).toEqual({ taken: false });
    expect((await until("settled")).ask).toBe(ask.ask);
    expect(await Bun.file(join(home, allow ? "allow" : "deny")).exists()).toBe(allow);
    expect((await until("turn_ended")).calls).toEqual({ total: 1, open: [], failed: [] });
  }
  await session.close();
});

test("keeps the end of an active turn when a second message joins, and detects a cut rollout", async () => {
  const { session, ready, until, turn, home, heard } = await talk();
  await session.send("hold", "one");
  await session.send("joined", "two");
  expect(await until("turn_ended")).toMatchObject({ text: "joined", how: "normal" });
  expect(await session.saved("one")).toBe(true);
  expect(await session.saved("two")).toBe(true);
  expect(await session.saved("missing")).toBe(false);
  expect(await turn("next")).toMatchObject({ text: "next", how: "normal" });
  expect(heard.filter((e) => e.is === "turn_ended")).toHaveLength(2);
  await session.close();
  const resumed = await talk({ session: ready.session }, home);
  expect(resumed.ready.session).toBe(ready.session);
  await resumed.session.close();
  const file = join(home, "sessions", `rollout-${ready.session}.jsonl`);
  truncateSync(file, readFileSync(file).length - 5);
  expect(await session.saved("next")).toBe(false);
  await expect(talk({ session: ready.session }, home)).rejects.toThrow(
    "saved conversation is missing",
  );
});

test("reports quota, sign-in, overload and network failures, and an interrupted turn", async () => {
  const { session, until, turn, home } = await talk();
  expect(await turn("quota")).toMatchObject({ how: "quota", until: 1_900_000_000_000 });
  writeFileSync(join(home, "no-reset"), "");
  const noReset = await turn("quota");
  expect(noReset.how).toBe("quota");
  expect(noReset.until).toBeUndefined();
  expect(await turn("sign-in")).toMatchObject({ how: "sign_in" });
  expect(await turn("busy")).toMatchObject({
    how: "error",
    reason: "Codex is busy. Try again later.",
  });
  expect(await turn("network")).toMatchObject({
    how: "error",
    reason: "Codex couldn't reach its provider.",
  });
  await session.send("hold", "cancel");
  await session.interrupt();
  expect(await until("turn_ended")).toMatchObject({ how: "error", reason: "It was interrupted." });
  expect(await turn("again")).toMatchObject({ how: "normal" });
  await session.close();
});

test("a process that dies during work gives no end", async () => {
  const { turn } = await talk();
  await expect(turn("die")).rejects.toThrow("Codex ended before turn_ended");
});

test("checks all handed messages, ended turns and the last tool result before resuming", async () => {
  const first = await talk({ permissions: "allow" });
  await first.turn("one");
  await first.turn("allow");
  const result = first.heard.findLast((event) => event.is === "activity" && event.savedCall);
  const call = result?.is === "activity" ? result.savedCall : undefined;
  expect(call).toBeString();
  const session = first.ready.session;
  const file = join(first.home, "sessions", `rollout-${session}.jsonl`);
  await first.session.close();
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  const last = lines.at(-1) ?? "";
  const one = { message: "one", ended: true };
  const two = { message: "allow", ended: true };
  const resume = (turns = [one, two]) =>
    talk({ session, sessionCheck: { turns, call } }, first.home);
  await (await resume()).session.close();

  writeFileSync(file, `${lines.slice(0, -1).join("\n")}\n`);
  await expect(resume()).rejects.toThrow("saved conversation is missing");
  await (await resume([one, { ...two, ended: false }])).session.close();
  writeFileSync(file, `${lines.slice(0, -1).join("\n")}\n${last.slice(0, -5)}`);
  await expect(resume([one, { ...two, ended: false }])).rejects.toThrow(
    "saved conversation is missing",
  );

  const prompt = lines.findIndex((line) => line.includes('"type":"UserMessage"'));
  writeFileSync(file, `${lines.filter((_, index) => index !== prompt).join("\n")}\n`);
  await expect(resume()).rejects.toThrow("saved conversation is missing");
  writeFileSync(
    file,
    `${lines.map((line) => line.replace(',"aggregated_output":""', "")).join("\n")}\n`,
  );
  await expect(resume()).rejects.toThrow("saved conversation is missing");
});

// The event and item forms were observed in Codex 0.180.0 with a local provider.
test.each([
  ["paginated", "search"],
  ["legacy", "patch"],
])("checks %s history for the completed %s", async (history, tool) => {
  const first = await talk();
  const session = first.ready.session;
  const file = join(first.home, "sessions", `rollout-${session}.jsonl`);
  await first.session.close();
  if (history === "legacy")
    writeFileSync(file, '{"type":"session_meta","payload":{"history_mode":"legacy"}}\n');

  const agent = await talk({ session, sessionCheck: { turns: [] } }, first.home);
  const end = await agent.turn(tool);
  const result = agent.heard.findLast((event) => event.is === "activity" && event.savedCall);
  const call = tool === "search" ? "ws_fixture" : "patch_fixture";
  expect(result).toMatchObject({ savedCall: call });
  const turns = [{ ended: true, nativeTurn: end.nativeTurn }];
  await agent.session.close();

  const resume = () => talk({ session, sessionCheck: { turns, call } }, first.home);
  await (await resume()).session.close();
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  writeFileSync(file, `${lines.filter((line) => !line.includes(call)).join("\n")}\n`);
  await expect(resume()).rejects.toThrow("saved conversation is missing");
});

test("a legacy rollout without an end cannot resume without a verification record", async () => {
  const first = await talk();
  await first.session.close();
  const file = join(first.home, "sessions", `rollout-${first.ready.session}.jsonl`);
  writeFileSync(
    file,
    '{"type":"session_meta","payload":{"history_mode":"legacy"}}\n{"type":"event_msg","payload":{"type":"task_started","turn_id":"cut"}}\n',
  );
  await expect(talk({ session: first.ready.session }, first.home)).rejects.toThrow(
    "saved conversation is missing",
  );
});

test("approved memory index is passed as Codex thread developer instructions", async () => {
  const index = "Approved memories\n- Cache | /runvo/memories/global/one.md";
  const { session, home } = await talk({ memoryIndex: index });
  const { params } = await Bun.file(join(home, "settings.json")).json();
  expect(params.developerInstructions).toBe(index);
  await session.close();
});

test("the explainer disables Codex web search and starts without MCP servers", async () => {
  const { home, session } = await talk({ explainer: true, tools: undefined });
  const settings = await Bun.file(join(home, "settings.json")).json();
  expect(settings.args).toContain('web_search="disabled"');
  expect(settings.params.config).toMatchObject({
    web_search: "disabled",
    mcp_servers: {},
    project_doc_max_bytes: 0,
  });
  expect(settings.params).toMatchObject({
    sandbox: "read-only",
    ephemeral: true,
    isolatedDynamicTools: true,
    environments: [],
    baseInstructions: expect.any(String),
    developerInstructions: expect.any(String),
  });
  expect(settings.params.dynamicTools.map(({ name }: { name: string }) => name)).toEqual([
    "list_checkout",
    "read_checkout",
    "search_checkout_file",
  ]);
  await session.close();
});

test("a step on a restricted network disables Codex provider search on start and resume", async () => {
  const { home, session, ready } = await talk({ noProviderWebSearch: true });
  const first = await Bun.file(join(home, "settings.json")).json();
  expect(first.args).toContain('web_search="disabled"');
  expect(first.params.config).toMatchObject({ web_search: "disabled" });
  await session.close();
  const resumed = await talk(
    { noProviderWebSearch: true, session: ready.session, sessionCheck: { turns: [] } },
    home,
  );
  const second = await Bun.file(join(home, "settings.json")).json();
  expect(second.args).toContain('web_search="disabled"');
  expect(second.params.config).toMatchObject({ web_search: "disabled" });
  await resumed.session.close();
});

test("the learner starts Codex with no command environment, file tools, MCP servers, or web search", async () => {
  const { home, session } = await talk({ explainer: true, learner: true, tools: undefined });
  const { params } = await Bun.file(join(home, "settings.json")).json();
  expect(params).toMatchObject({
    dynamicTools: [],
    environments: [],
    config: { mcp_servers: {}, web_search: "disabled" },
  });
  await session.close();
});

test("Codex streams main-agent text and completes the same activity", async () => {
  const { heard, turn, session } = await talk({ main: true, tools: undefined });
  expect(await turn("stream reply")).toMatchObject({ how: "normal", text: "Partial reply" });
  const replies = heard.flatMap((event) =>
    event.is === "activity" && event.activity.kind === "message" ? [event.activity] : [],
  );
  expect(replies).toEqual([
    expect.objectContaining({ status: "running", result: "Partial" }),
    expect.objectContaining({ id: replies[0]?.id, status: "done" }),
  ]);
  await session.close();
});

test("a failed command tells its exit code as Claude Code does, and a search keeps its results", () => {
  const show = (item: Record<string, unknown>) => activityFor({ id: "a", ...item }, "runvo", true);
  expect(
    show({
      type: "commandExecution",
      command: "make",
      status: "failed",
      exitCode: 2,
      aggregatedOutput: "no rule",
    }),
  ).toMatchObject({
    status: "failed",
    input: "make",
    result: "Exit code 2\nno rule",
  });
  expect(
    show({
      type: "commandExecution",
      command: "make",
      status: "completed",
      exitCode: 0,
      aggregatedOutput: "ok",
    }),
  ).toMatchObject({ status: "done", result: "ok" });
  const results = [{ title: "One", url: "https://example.org" }];
  expect(
    show({ type: "webSearch", query: "one", action: { type: "search", query: "one" }, results }),
  ).toMatchObject({ title: "one", input: { query: "one" }, result: results });
});

test("the main agent's plan is one activity that changes", async () => {
  const { turn, heard } = await talk({ main: true });
  await turn("plan");
  const plans = heard.flatMap((one) =>
    one.is === "activity" && one.activity.kind === "plan" ? [one.activity] : [],
  );
  expect(plans).toEqual([
    expect.objectContaining({ input: { plan: [{ step: "One", status: "inProgress" }] } }),
    expect.objectContaining({ input: { plan: [{ step: "One", status: "completed" }] } }),
  ]);
  expect(new Set(plans.map(({ id }) => id)).size).toBe(1);
});

test("a saved thread goes on with another model and effort, and pictures are given as local images", async () => {
  const { home, session, ready, turn } = await talk({ model: "first", effort: "low" });
  await turn("hello");
  await session.close();
  const next = await talk(
    { model: "second", effort: "high", session: ready.session, sessionCheck: { turns: [] } },
    home,
  );
  const { params } = await Bun.file(join(home, "settings.json")).json();
  expect(params).toMatchObject({
    threadId: ready.session,
    model: "second",
    config: { model_reasoning_effort: "high" },
  });
  await next.session.send("look", "look", [
    { path: "attachments/m/a.png", type: "image/png", bytes: new Uint8Array() },
  ]);
  await next.until("turn_ended");
  expect(await Bun.file(join(home, "input.json")).json()).toEqual([
    { type: "text", text: "look", text_elements: [] },
    { type: "localImage", path: join(home, "attachments/m/a.png") },
  ]);
  await next.session.close();
});
