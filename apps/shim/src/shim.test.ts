import { expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { maskCredentials } from "./credentials";
import { cleanUp, done, lab, line, no, token, until } from "./lab-line";

cleanUp();

test("row 68: an explainer refuses model-directed commands and reads outside the checkout", async () => {
  const at = lab({ explainer: true });
  const credential = ["opaque", "fixture", "value"].join("-");
  writeFileSync(
    join(at.folder, "home", ".credentials.json"),
    JSON.stringify({ accessToken: credential }),
  );
  at.start();
  const server = await line(at.folder);
  const request = JSON.stringify({
    name: "Read",
    input: { file_path: join(at.folder, "home", ".credentials.json") },
  });
  expect(
    await server.ask({
      do: "message",
      text: `run touch '${at.file("started")}'\nuse ${request}\nsay-login-fixture`,
    }),
  ).toEqual(done);
  await until("the explainer ends its turn", () => at.count("turn_ended") === 1);
  expect(at.last("turn_ended")).toMatchObject({ text: "Cause: ***" });
  const refusals = at
    .events()
    .filter((event) => event.is === "activity" && event.activity.status === "failed");
  expect(refusals).toHaveLength(2);
  expect(() => statSync(at.file("started"))).toThrow();
  expect(readFileSync(at.spool, "utf8").includes(credential)).toBe(false);
});

test("prompt, answer and finish: every event is numbered, and the program ends with 0", async () => {
  const at = lab();
  const shim = at.start();
  const server = await line(at.folder);
  expect(await server.ask({ do: "message", text: "say Hello" }, "prompt")).toEqual(done);
  await until("the turn ends", () => at.count("turn_ended") === 1);
  expect(await server.ask({ do: "finish", turn: 1 })).toEqual(done);
  expect(await shim.exited).toBe(0);
  await until("the line ends", server.isClosed);
  expect(at.kinds()).toEqual(["turn_began", "turn_ended", "finished"]);
  expect(at.last("turn_began")).toMatchObject({ turn: 1, message: "prompt" });
  expect(at.last("finished")?.output).toBe("Hello");
  expect(server.heard).toEqual(at.events());
  expect(server.heard.map((one) => one.number)).toEqual(server.heard.map((_, i) => i + 1));
  expect(at.agents()).toEqual([]);
  // Started once more in the same folder, it does nothing again.
  expect(await at.start().exited).toBe(0);
  expect(server.heard).toEqual(at.events());
});

test("without the token nobody gets an answer, and a second line hears only what came after its number", async () => {
  const at = lab();
  at.start();
  const server = await line(at.folder);
  await server.ask({ do: "message", text: "say Hello" });
  await until("the turn ends", () => at.count("turn_ended") === 1);
  for (const hello of [
    { token: "b".repeat(64), after: 0 },
    { token: "", after: 0 },
    { after: 0 },
  ]) {
    const stranger = await line(at.folder, 0, hello);
    await until("the stranger is sent away", stranger.isClosed);
    expect(stranger.heard).toEqual([]);
  }
  const second = await line(at.folder, 2);
  await until("the rest comes", () => second.heard.length === at.events().length - 2);
  expect(second.heard).toEqual(at.events().slice(2));
  await until(
    "a sign of life",
    () => Date.now() - Number(readFileSync(join(at.folder, "shim", "alive"), "utf8")) < 1000,
  );
});

test("a repeated command gets the same answer and is carried out once, also after a restart", async () => {
  const at = lab();
  const shim = at.start();
  const server = await line(at.folder);
  const prompt = { do: "message", text: "run echo x >> times\nuntil go" } as const;
  expect(await server.ask(prompt, "same")).toEqual(done);
  expect(await server.ask({ do: "message", text: "say Too early" }, "early")).toEqual(
    no("turn_active"),
  );
  writeFileSync(at.file("go"), "");
  await until("the turn ends", () => at.count("turn_ended") === 1);
  expect(await server.ask(prompt, "same")).toEqual(done);
  expect(await server.ask({ do: "message", text: "say Too early" }, "early")).toEqual(
    no("turn_active"),
  );
  shim.kill("SIGKILL");
  await shim.exited;
  const number = at.events().length;
  const restarted = at.start();
  await until("it is ready again", () => at.count("ready") === 2);
  const again = await line(at.folder, number);
  expect(await again.ask(prompt, "same")).toEqual(done);
  expect(await again.ask({ do: "message", text: "say Too early" }, "early")).toEqual(
    no("turn_active"),
  );
  expect(await again.ask({ do: "message", text: "say On we go" })).toEqual(done);
  await until("the next turn ends", () => at.count("turn_ended") === 2);
  // The same conversation, and the numbers go on.
  expect(
    new Set(at.events().flatMap((one) => (one.is === "ready" ? [one.session] : []))).size,
  ).toBe(1);
  expect(at.events().map((one) => one.number)).toEqual(at.events().map((_, i) => i + 1));
  expect(at.last("turn_ended")?.turn).toBe(2);
  expect(readFileSync(at.file("times"), "utf8")).toBe("x\n");

  restarted.kill("SIGKILL");
  await restarted.exited;
  const transcript = join(
    at.folder,
    "home",
    "projects",
    "-w",
    `${at.last("ready")?.session}.jsonl`,
  );
  const lines = readFileSync(transcript, "utf8").trimEnd().split("\n");
  writeFileSync(transcript, `${lines.slice(0, -1).join("\n")}\n`);
  expect(await at.start().exited).toBe(1);
  expect(at.count("ready")).toBe(2);
});

test("a picture that can't be read is refused before the turn begins", async () => {
  const at = lab();
  at.start();
  const server = await line(at.folder);
  // A link to itself: only reading it fails, and also for root.
  mkdirSync(at.file("attachments/m"), { recursive: true });
  symlinkSync("loop.png", at.file("attachments/m/loop.png"));
  for (const name of ["a.png", "loop.png"])
    expect(
      await server.ask(
        {
          do: "message",
          text: "say Seen",
          pictures: [{ path: `attachments/m/${name}`, type: "image/png" }],
        },
        name,
      ),
    ).toEqual(no("no_picture"));
  expect(at.count("turn_began")).toBe(0);
  expect(at.given("Seen")).toBe(0);
  expect(await server.ask({ do: "message", text: "say Seen" }, "again")).toEqual(done);
});

test("killed just before the turn is noted: the agent got nothing, and the repeated message is given once", async () => {
  const at = lab();
  writeFileSync(join(at.folder, "kill-at"), "shim.message_came");
  const shim = at.start();
  (await line(at.folder)).send({ do: "message", text: "say Only once" }, "prompt");
  await shim.exited;
  expect(at.count("turn_began")).toBe(0);
  expect(at.given("Only once")).toBe(0);
  at.start();
  await until("it is ready again", () => at.count("ready") === 2);
  expect(
    await (await line(at.folder)).ask({ do: "message", text: "say Only once" }, "prompt"),
  ).toEqual(done);
  await until("the turn ends", () => at.count("turn_ended") === 1);
  expect(at.given("Only once")).toBe(1);
});

test("killed just after the turn is noted: it is never given again, and the turn stays cut off", async () => {
  const at = lab();
  writeFileSync(join(at.folder, "kill-at"), "shim.turn_noted");
  const shim = at.start();
  (await line(at.folder)).send({ do: "message", text: "say Only once" }, "prompt");
  await shim.exited;
  expect(at.last("turn_began")).toMatchObject({ turn: 1, message: "prompt" });
  const before = readFileSync(at.spool, "utf8");
  expect(await at.start().exited).toBe(1);
  expect(readFileSync(at.spool, "utf8")).toBe(before);
  expect(at.given("Only once")).toBe(0);
});

test("a cut last line in the spool is taken off, and the numbers go on after the last whole one", async () => {
  const at = lab();
  const shim = at.start();
  const server = await line(at.folder);
  await server.ask({ do: "message", text: "say Hello" });
  await until("the turn ends", () => at.count("turn_ended") === 1);
  shim.kill("SIGKILL");
  await shim.exited;
  const whole = at.events();
  appendFileSync(at.spool, `{"number":${whole.length + 1},"at":17,"is":"turn_be`);
  at.start();
  await until("it is ready again", () => at.count("ready") === 2);
  expect(at.events().slice(0, whole.length)).toEqual(whole);
  expect(at.events()[whole.length]).toMatchObject({ number: whole.length + 1, is: "ready" });
});

test("a finish that comes as the agent begins by itself, or names an older turn, is refused", async () => {
  const at = lab();
  const shim = at.start();
  const server = await line(at.folder);
  await server.ask({ do: "message", text: "later 150 until go;say Something more\nsay First" });
  await until("it begins by itself", () => at.count("turn_began") === 2);
  expect(at.last("turn_began")).toEqual(
    expect.not.objectContaining({ message: expect.anything() }),
  );
  expect(await server.ask({ do: "finish", turn: 1 })).toEqual(no("turn_active"));
  expect(await server.ask({ do: "checkpoint", turn: 1 })).toEqual(no("turn_active"));
  writeFileSync(at.file("go"), "");
  await until("that turn ends", () => at.count("turn_ended") === 2);
  expect(await server.ask({ do: "finish", turn: 1 })).toEqual(no("newer_turn"));
  expect(await server.ask({ do: "checkpoint", turn: 1 })).toEqual(no("newer_turn"));
  expect(await server.ask({ do: "finish", turn: 2 })).toEqual(done);
  expect(await shim.exited).toBe(0);
  expect(at.last("finished")?.output).toBe("Something more");
});

test("when the agent begins by itself while it is being ended, that turn ends first and nothing is finished", async () => {
  const at = lab();
  const shim = at.start();
  const server = await line(at.folder);
  await server.ask({ do: "message", text: "finally sleep 300;say Late\nsay First" });
  await until("the first turn ends", () => at.count("turn_ended") === 1);
  expect(await server.ask({ do: "finish", turn: 1 })).toEqual(no("newer_turn"));
  expect(await shim.exited).toBe(1);
  expect(at.kinds()).toEqual(["turn_began", "turn_ended", "turn_began", "turn_ended"]);
  expect(at.last("turn_ended")).toMatchObject({ how: "normal", text: "Late" });
});

test("what a turn leaves running is ended with it; the tool server stays", async () => {
  const at = lab();
  at.start();
  const server = await line(at.folder);
  await server.ask({
    do: "message",
    text: 'leave while :; do echo x >> ticks; sleep 0.02; done\nask {"question":"There?"}\nsleep 300\nsay Done',
  });
  await until("the turn ends", () => at.count("turn_ended") === 1);
  const size = statSync(at.file("ticks")).size;
  expect(size).toBeGreaterThan(0);
  await Bun.sleep(300);
  expect(statSync(at.file("ticks")).size).toBe(size);
  await server.ask({ do: "message", text: 'ask {"question":"Still there?"}' });
  await until("the question comes", () => at.count("asks") === 2);
});

test("when the CLI is gone in the middle of a turn, the turn stays open, also while something holds its output", async () => {
  for (const script of ["die", "hold sleep 30\ndie"]) {
    const at = lab();
    const shim = at.start();
    await (await line(at.folder)).ask({ do: "message", text: script });
    const from = Date.now();
    expect(await shim.exited).toBe(1);
    expect(Date.now() - from).toBeLessThan(2000);
    expect(at.kinds()).toEqual(["turn_began"]);
    expect(at.agents()).toEqual([]);
    expect(await at.start().exited).toBe(1);
  }
});

test("SIGTERM ends the CLI in the middle of a turn, and nothing claims that it ended well", async () => {
  const at = lab();
  const shim = at.start();
  const server = await line(at.folder);
  await server.ask({ do: "message", text: "say Working\nsleep 30000" });
  await until("it works", () => at.count("activity") === 1);
  shim.kill("SIGTERM");
  expect(await shim.exited).toBe(143);
  expect(at.kinds()).toEqual(["turn_began"]);
  expect(at.agents()).toEqual([]);
});

test("a message that comes while the shim is being stopped isn't given to the CLI: nobody would know of it, and it would be sent again", async () => {
  const at = lab();
  const shim = at.start({ LAB_SLOW: "1" });
  const server = await line(at.folder);
  await until("it is ready", () => at.count("ready") === 1);
  shim.kill("SIGTERM");
  await Bun.sleep(500);
  server.send({ do: "message", text: "say Too late" });
  expect(await shim.exited).toBe(143);
  expect(at.count("turn_began")).toBe(0);
  expect(at.given("Too late")).toBe(0);
});

test("a checkpoint says that the conversation is saved, and ends", async () => {
  const at = lab();
  const shim = at.start();
  const server = await line(at.folder);
  await server.ask({ do: "message", text: "say Hello" });
  await until("the turn ends", () => at.count("turn_ended") === 1);
  expect(await server.ask({ do: "checkpoint", turn: 1 })).toEqual(done);
  expect(await shim.exited).toBe(0);
  expect(at.kinds()).toEqual(["turn_began", "turn_ended", "checkpointed"]);
});

test.each(["close", "save"])(
  "a checkpoint that stalls in %s reports a failed save and exits",
  async (stalled) => {
    const at = lab();
    const shim = at.start({ LAB_STALL_CHECKPOINT: stalled });
    const server = await line(at.folder);
    await server.ask({ do: "message", text: "say Hello" });
    await until("the turn ends", () => at.count("turn_ended") === 1);
    expect(await server.ask({ do: "checkpoint", turn: 1 })).toEqual(done);
    expect(await shim.exited).toBe(0);
    expect(at.kinds()).toEqual(["turn_began", "turn_ended", "checkpoint_failed"]);
    expect(at.agents()).toEqual([]);
  },
  5000,
);

test("when the spool can't be written, the shim ends instead of going on in silence", async () => {
  const at = lab();
  writeFileSync(at.spool, "");
  chmodSync(at.spool, 0o400);
  const shim = at.start();
  expect(await shim.exited).not.toBe(0);
  expect(at.agents()).toEqual([]);
});

test("the step's variables reach the agent and nothing before it, and ours win", async () => {
  const step = {
    MY_SECRET: 'it\'s\nof the "step" $HOME',
    LD_PRELOAD: "/nowhere.so",
    BUN_OPTIONS: "--smol",
    HOME: "/elsewhere",
    PATH: "/elsewhere",
    CLAUDE_CODE_DISABLE_CRON: "0",
  };
  const at = lab({ env: step });
  const shim = at.start();
  await (await line(at.folder)).ask({ do: "message", text: "run env -0 > all" });
  await until("the turn ends", () => at.count("turn_ended") === 1);
  const all = Object.fromEntries(
    readFileSync(at.file("all"), "utf8")
      .split("\0")
      .map((one) => [one.slice(0, one.indexOf("=")), one.slice(one.indexOf("=") + 1)]),
  );
  expect(all).toMatchObject({
    ...step,
    HOME: "/home/agent",
    PATH: process.env.PATH,
    CLAUDE_CODE_DISABLE_CRON: "1",
  });
  expect(JSON.stringify(all)).not.toContain(token);
  for (const seen of [
    readFileSync(`/proc/${shim.pid}/environ`, "utf8"),
    readFileSync(join(at.folder, "changer"), "utf8"),
  ]) {
    expect(seen).toContain("PATH=");
    expect(seen).not.toMatch(/MY_SECRET|of the "step"|nowhere|BUN_OPTIONS/);
  }
});

test("the runner's tool path reaches the agent after its privileges are dropped", async () => {
  const toolPath = `${process.env.PATH}:/opt/runvo/tools/probe`;
  const at = lab({
    toolPath,
    env: { PATH: "/elsewhere", PROBE_CONFIG_DIR: "/opt/runvo/tool-logins/probe" },
  });
  const shim = at.start();
  await (await line(at.folder)).ask({ do: "message", text: "run env -0 > all" });
  await until("the turn ends", () => at.count("turn_ended") === 1);
  const child = readFileSync(at.file("all"), "utf8").split("\0");
  expect(child).toContain(`PATH=${toolPath}`);
  expect(child).toContain("PROBE_CONFIG_DIR=/opt/runvo/tool-logins/probe");
  for (const before of [
    readFileSync(`/proc/${shim.pid}/environ`, "utf8"),
    readFileSync(join(at.folder, "changer"), "utf8"),
  ]) {
    expect(before).not.toContain("/opt/runvo/tools/probe");
    expect(before).not.toContain("PROBE_CONFIG_DIR=");
  }
});

test("a conversation that is missing: no turn is claimed, the reason is shown, and the program ends", async () => {
  const at = lab({ session: crypto.randomUUID(), sessionCheck: { turns: [] } });
  const shim = at.start();
  expect(await shim.exited).toBe(1);
  expect(at.events()).toEqual([]);
  expect(await new Response(shim.stderr).text()).toBe(
    "The saved conversation is missing, incomplete, or unreadable.\n",
  );
});

test("a cut conversation exits before ready and before giving a queued message to the CLI", async () => {
  const previous = lab();
  const old = previous.start();
  const server = await line(previous.folder);
  await server.ask({ do: "message", text: "say Hello" }, "prompt");
  await until("the turn ends", () => previous.count("turn_ended") === 1);
  await server.ask({ do: "checkpoint", turn: 1 });
  expect(await old.exited).toBe(0);

  const session = previous.last("ready")?.session;
  const at = lab({ session, sessionCheck: { turns: [{ message: "prompt", ended: true }] } });
  const projects = join(at.folder, "home", "projects", "-w");
  mkdirSync(projects, { recursive: true });
  const transcript = readFileSync(
    join(previous.folder, "home", "projects", "-w", `${session}.jsonl`),
    "utf8",
  );
  writeFileSync(join(projects, `${session}.jsonl`), transcript.slice(0, -10));

  const shim = at.start({ LAB_HOLD_READER: "1" });
  (await line(at.folder)).send({ do: "message", text: "say Must not arrive" });
  writeFileSync(join(at.folder, "read-now"), "");

  expect(await shim.exited).toBe(1);
  expect(at.events()).toEqual([]);
  expect(at.given("Must not arrive")).toBe(0);
  expect(await new Response(shim.stderr).text()).toBe(
    "The saved conversation is missing, incomplete, or unreadable.\n",
  );
});

test("a session from before verification uses the conversation load failure path", async () => {
  const old = lab();
  const shim = old.start();
  const server = await line(old.folder);
  await server.ask({ do: "message", text: "say Hello" });
  await until("the turn ends", () => old.count("turn_ended") === 1);
  await server.ask({ do: "checkpoint", turn: 1 });
  expect(await shim.exited).toBe(0);

  const session = old.last("ready")?.session;
  const at = lab({ session });
  const projects = join(at.folder, "home", "projects", "-w");
  mkdirSync(projects, { recursive: true });
  writeFileSync(
    join(projects, `${session}.jsonl`),
    readFileSync(join(old.folder, "home", "projects", "-w", `${session}.jsonl`)),
  );
  expect(await at.start().exited).toBe(1);
  expect(at.events()).toEqual([]);
});

test("a stalled startup file reader is killed at the verification deadline", async () => {
  const at = lab({ session: crypto.randomUUID(), sessionCheck: { turns: [] } });
  const start = performance.now();
  const shim = at.start({ LAB_HOLD_READER: "1" });
  (await line(at.folder)).send({ do: "message", text: "say Must not arrive" });

  expect(await Promise.race([shim.exited, Bun.sleep(60_000).then(() => "deadline missed")])).toBe(
    1,
  );
  expect(performance.now() - start).toBeGreaterThan(28_000);
  expect(at.events()).toEqual([]);
  expect(at.given("Must not arrive")).toBe(0);
  expect(at.agents()).toEqual([]);
});

test("legacy remember spools while the server is away and does not block finish", async () => {
  const startTool = (
    at: ReturnType<typeof lab>,
    suggest: boolean,
    socket = `runvo-lab-${at.folder}`,
  ) => {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "ask.ts"),
        socket,
        ...(suggest ? ["--remember"] : []),
      ],
      { stdin: "pipe", stdout: "pipe" },
    );
    const lines = child.stdout.pipeThrough(new TextDecoderStream())[Symbol.asyncIterator]();
    return {
      async call(id: number, method: string, params?: object) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        child.stdin.flush();
        const { value } = await lines.next();
        return JSON.parse(value ?? "null");
      },
      async close() {
        child.stdin.end();
        await child.exited;
      },
      async crash() {
        child.kill("SIGKILL");
        await child.exited;
      },
    };
  };
  const readOnly = lab();
  const read = startTool(readOnly, false);
  try {
    const listed = await read.call(1, "tools/list");
    expect(listed.result.tools.map(({ name }: { name: string }) => name)).toEqual(["ask_human"]);
  } finally {
    await read.close();
  }

  const at = lab({ remember: true });
  const shim = at.start();
  const before = await line(at.folder);
  await before.ask({ do: "message", text: "until carry-on\nsay Done" });
  await until("the turn starts", () => at.count("turn_began") === 1);
  before.close();
  const input = {
    name: "remember",
    arguments: {
      title: "Cache",
      applies_when: "When checking changes.",
      body: "Run the cache first.",
    },
  };
  const proxyName = `runvo-lost-tool-reply-${process.pid}`;
  const proxy = createServer((socket) => {
    const shim = connect(`\0runvo-lab-${at.folder}`);
    // Forward the request and withhold its reply until the helper is killed.
    socket.pipe(shim);
    shim.resume();
    socket.on("close", () => shim.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(`\0${proxyName}`, resolve));
  const interrupted = startTool(at, true, proxyName);
  try {
    const reply = interrupted.call(2, "tools/call", input);
    await until("the memory is on disk", () => at.count("remember") === 1);
    await interrupted.crash();
    expect(await reply).toBeNull();
  } finally {
    proxy.close();
  }
  const tool = startTool(at, true);
  try {
    const listed = await tool.call(1, "tools/list");
    expect(listed.result.tools.map(({ name }: { name: string }) => name)).toEqual([
      "ask_human",
      "remember",
    ]);
    for (let i = 0; i < 2; i++) {
      expect(await tool.call(2, "tools/call", input)).toMatchObject({
        result: {
          content: [{ text: "Handed over. It is used only if the owner approves it" }],
          isError: false,
        },
      });
    }
    expect(at.count("remember")).toBe(1);
    expect(at.count("asks")).toBe(0);
    writeFileSync(at.file("carry-on"), "");
    await until("the turn ends", () => at.count("turn_ended") === 1);
    const back = await line(at.folder);
    expect(await back.ask({ do: "finish", turn: 1 }, "finish-after-reconnect")).toEqual(done);
    expect(await shim.exited).toBe(0);
    expect(back.heard.filter(({ is }) => is === "remember")).toEqual(
      at.events().filter(({ is }) => is === "remember"),
    );
  } finally {
    await tool.close();
  }
});

test("read mode offers reading and feedback, and times out when knowledge is unavailable", async () => {
  const at = lab({ knowledge: "read" });
  at.start();
  const server = await line(at.folder);
  expect(await server.ask({ do: "message", text: "until carry-on" })).toEqual(done);
  await until("the turn starts", () => at.count("turn_began") === 1);
  const helper = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "ask.ts"),
      `runvo-lab-${at.folder}`,
      "--knowledge=read",
    ],
    { stdin: "pipe", stdout: "pipe" },
  );
  const lines = helper.stdout.pipeThrough(new TextDecoderStream())[Symbol.asyncIterator]();
  let pending = "";
  function send(id: number, method: string, params?: object) {
    helper.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    helper.stdin.flush();
  }

  async function reply() {
    while (!pending.includes("\n")) {
      const { done, value } = await lines.next();
      if (done) throw new Error("The helper closed before replying.");
      pending += value;
    }
    const end = pending.indexOf("\n");
    const response = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    return response;
  }
  try {
    send(1, "tools/list");
    const listed = await reply();
    expect(listed.result.tools.map(({ name }: { name: string }) => name)).toEqual([
      "ask_human",
      "search_knowledge",
      "read_knowledge",
      "ask_history",
      "knowledge_feedback",
    ]);
    const start = performance.now();
    send(2, "tools/call", { name: "search_knowledge", arguments: { words: "build" } });
    send(3, "tools/call", { name: "ask_history", arguments: {} });
    const received = [await reply(), await reply()];
    expect(received.map(({ id }) => id).sort()).toEqual([2, 3]);
    for (const { result } of received)
      expect(result).toEqual({
        content: [{ type: "text", text: "Not available now, go on without it" }],
        isError: true,
      });
    expect(performance.now() - start).toBeLessThan(15_000);
  } finally {
    helper.stdin.end();
    await helper.exited;
  }
});

test("the main agent's container saves its session and ends after its idle time, and refuses a message that comes meanwhile", async () => {
  const at = lab({ main: true });
  const shim = at.start({ LAB_IDLE: "1500" });
  const server = await line(at.folder);
  expect(await server.ask({ do: "message", text: "say Hello\nfinally sleep 1500" })).toEqual(done);
  await until("the turn ends", () => at.count("turn_ended") === 1);
  // Its session is being saved: the CLI still works on what it had to end.
  await Bun.sleep(2700);
  expect(at.count("checkpointed") + at.count("checkpoint_failed")).toBe(0);
  expect(await server.ask({ do: "message", text: "say Too late" })).toEqual(no("too_late"));
  await shim.exited;
  expect(at.given("Too late")).toBe(0);
  expect(at.events().filter((event) => event.is === "turn_began" && event.message)).toHaveLength(1);
});

test("the main agent's container stays while something goes on in the background, and ends after it", async () => {
  const at = lab({ main: true });
  const shim = at.start({ LAB_IDLE: "1000" });
  const server = await line(at.folder);
  const raw = (event: object) => `raw ${JSON.stringify(event)}`;
  const use = raw({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "bg",
          name: "Bash",
          input: { command: "serve", run_in_background: true },
        },
      ],
    },
  });
  const result = raw({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: "bg", content: "Running in background" }],
    },
  });
  await server.ask({ do: "message", text: `${use}\n${result}\nsay It runs.` });
  await until("the turn ends", () => at.count("turn_ended") === 1);
  await Bun.sleep(2700);
  expect(at.count("checkpointed") + at.count("checkpoint_failed")).toBe(0);
  expect(
    await server.ask({
      do: "message",
      text: `${raw({ type: "system", subtype: "task_notification", tool_use_id: "bg", status: "completed", summary: "Over" })}\nsay Done`,
    }),
  ).toEqual(done);
  await shim.exited;
  expect(at.count("turn_ended")).toBe(2);
});

test("a turn of the main agent ends when its time is over, and nothing of it runs on", async () => {
  const at = lab({ main: true, seconds: 1 });
  const shim = at.start();
  const server = await line(at.folder);
  await server.ask({ do: "message", text: "say Hello" });
  await until("the first turn ends", () => at.count("turn_ended") === 1);
  // Idle time doesn't count.
  await Bun.sleep(1200);
  expect(shim.exitCode).toBeNull();
  expect(await server.ask({ do: "message", text: "until never" })).toEqual(done);
  expect(await shim.exited).toBe(124);
  expect(at.count("turn_ended")).toBe(1);
  expect(at.agents()).toEqual([]);
});

test("the beginning of a credential isn't written down while the main agent's answer is still growing", async () => {
  const at = lab({ main: true });
  const credential = ["opaque", "fixture", "value"].join("-");
  writeFileSync(
    join(at.folder, "home", ".credentials.json"),
    JSON.stringify({ accessToken: credential }),
  );
  at.start();
  const server = await line(at.folder);
  const raw = (event: object) => `raw ${JSON.stringify({ type: "stream_event", event })}`;
  const start = raw({ type: "content_block_start", index: 0, content_block: { type: "text" } });
  const delta = raw({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: `It is ${credential.slice(0, 10)}` },
  });
  await server.ask({
    do: "message",
    text: `${start}\n${delta}\nsleep 100\nsay It is ${credential}.`,
  });
  await until("the turn ends", () => at.count("turn_ended") === 1);
  const said = at
    .events()
    .flatMap((event) =>
      event.is === "activity" && event.activity.kind === "message" ? [event.activity.result] : [],
    );
  expect(said).toEqual(["It is ", "It is ***."]);
});

test("the main MCP server forwards an active turn's call and returns the server reply", async () => {
  const at = lab({ main: true });
  at.start();
  const server = await line(at.folder);
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "ask.ts"), `runvo-lab-${at.folder}`, "--main"],
    { stdin: "pipe", stdout: "pipe" },
  );
  const reader = child.stdout.pipeThrough(new TextDecoderStream())[Symbol.asyncIterator]();
  const call = (id: number, method: string, params?: object) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    child.stdin.flush();
  };
  const result = async () => JSON.parse((await reader.next()).value ?? "null").result;
  const params = { name: "runvo_overview", arguments: {} };
  try {
    call(1, "tools/list");
    expect((await result()).tools.map(({ name }: { name: string }) => name)).toEqual([
      "runvo_overview",
      "runvo_find",
      "runvo_read",
      "runvo_change",
      "request_secret",
      "ask_owner",
    ]);
    call(2, "tools/call", params);
    expect(await result()).toMatchObject({ isError: true });
    expect(server.main).toHaveLength(0);
    expect(await server.ask({ do: "message", text: "until carry-on" }, "owner-message")).toEqual(
      done,
    );
    call(3, "tools/call", params);
    await until("the authenticated server receives the tool call", () => server.main.length === 1);
    const request = server.main[0];
    expect(request).toMatchObject({ tool: "runvo_overview", message: "owner-message", args: {} });
    if (!request) throw new Error("No tool call reached the server.");
    server.replyMain({ id: request.id, sent: true, text: "There are 2 pipelines." });
    expect(await result()).toEqual({
      content: [{ type: "text", text: "There are 2 pipelines." }],
      isError: false,
    });
  } finally {
    child.stdin.end();
    await child.exited;
  }
});

test.each(["claude", "codex", "agy"] as const)(
  "%s discovers Runvo and shows the MCP call and its arguments",
  async (agent) => {
    const at = lab({ main: true, agent });
    at.start();
    const server = await line(at.folder);
    const args = { words: "start.now" };
    const text = `mcp ${JSON.stringify({ name: "runvo_find", arguments: args })}`;
    expect(await server.ask({ do: "message", text }, "owner-message")).toEqual(done);
    await until("the CLI calls its configured Runvo server", () => server.main.length === 1);
    const request = server.main[0];
    if (!request) throw new Error("No Runvo call.");
    expect(request).toMatchObject({ tool: "runvo_find", args, message: "owner-message" });
    server.replyMain({ id: request.id, sent: true, text: "Found start.now." });
    await until("the CLI reports the result", () =>
      at
        .events()
        .some(
          (event) =>
            event.is === "activity" &&
            event.activity.kind === "mcp_call" &&
            event.activity.status === "done",
        ),
    );
    expect(at.events()).toContainEqual(
      expect.objectContaining({
        is: "activity",
        activity: expect.objectContaining({ kind: "mcp_call", title: "runvo_find", input: args }),
      }),
    );
  },
);

test("Antigravity masks opaque credential files and JSON values under unfamiliar keys", () => {
  const at = lab();
  const raw = join(at.folder, "home", "opaque");
  const json = join(at.folder, "home", "json");
  const sample = "opaque-fixture";
  const other = "unfamiliar-fixture";
  writeFileSync(raw, `${sample}\n`);
  writeFileSync(json, JSON.stringify({ account: { value: other } }));
  const mask = maskCredentials([raw, json], true)();
  expect(mask.hide({ input: sample, result: [other] })).toEqual({ input: "***", result: ["***"] });
  expect(mask.unfinished(`An answer: ${sample.slice(0, -1)}`)).toBe("An answer: ");
});

test.each(["claude", "codex", "agy"] as const)(
  "%s requests a secret and masks its forms before the spool",
  async (agent) => {
    const at = lab({ main: true, agent });
    const shim = at.start();
    const server = await line(at.folder);
    const fixture = ["temporary", 'fixture+"', crypto.randomUUID()].join("/");
    const forms = [
      fixture,
      encodeURIComponent(fixture),
      Buffer.from(fixture).toString("base64"),
      Buffer.from(fixture).toString("base64url"),
      JSON.stringify(fixture).slice(1, -1),
    ];
    const key = crypto.randomUUID();
    const args = {
      purpose: "Connect to a test service",
      destination: { mode: "once" },
      fields: [{ name: "TOKEN", label: "Token", secret: true, optional: false }],
    };
    expect(
      await server.ask(
        {
          do: "message",
          text: `mcp ${JSON.stringify({ name: "request_secret", arguments: args, printSecret: true })}`,
        },
        "owner-message",
      ),
    ).toEqual(done);
    await until("the CLI requests the secret", () => server.main.length === 1);
    const request = server.main[0];
    if (!request) throw new Error("Missing request.");
    expect(request).toMatchObject({ tool: "request_secret", args, message: "owner-message" });
    const secret = { id: key, ms: 15_000, files: [{ name: "TOKEN", value: fixture }] };
    expect(await server.ask({ do: "chat_secret", message: "other-message", secret })).toEqual(
      no("too_late"),
    );
    expect(await server.ask({ do: "chat_secret", message: "owner-message", secret })).toEqual(done);
    const path = join(at.folder, "secret-files", key, "TOKEN");
    expect(statSync(path).mode & 0o777).toBe(0o400);
    expect(readFileSync(path, "utf8") === fixture).toBe(true);
    server.replyMain({
      id: request.id,
      sent: true,
      text: `TOKEN is at ${path}. Use it as cmd "$(cat ${path})".`,
    });
    await until("the turn ends", () => at.count("turn_ended") === 1);
    expect(() => statSync(path)).toThrow();
    expect(
      at
        .events()
        .some((event) => event.is === "activity" && JSON.stringify(event).includes("****")),
    ).toBe(true);
    for (const file of [at.spool, join(at.folder, "shim", "decisions.ndjson")]) {
      const text = readFileSync(file, "utf8");
      expect([...forms, fixture.slice(0, 29)].some((value) => text.includes(value))).toBe(false);
    }
    expect(await shim.exited).toBe(0);
    expect(at.count("checkpoint_failed")).toBe(1);
    const errors = await new Response(shim.stderr).text();
    expect(forms.some((value) => errors.includes(value))).toBe(false);
  },
);

test("a file expires during an open turn and another is removed on Stop", async () => {
  const at = lab({ main: true });
  const shim = at.start();
  const server = await line(at.folder);
  expect(await server.ask({ do: "message", text: "until continue" }, "owner-message")).toEqual(
    done,
  );
  const files = [{ name: "TOKEN", value: crypto.randomUUID() }];
  const soon = crypto.randomUUID();
  const later = crypto.randomUUID();
  expect(
    await server.ask({
      do: "chat_secret",
      message: "owner-message",
      secret: { id: soon, files, ms: 250 },
    }),
  ).toEqual(done);
  expect(
    await server.ask({
      do: "chat_secret",
      message: "owner-message",
      secret: { id: later, files, ms: 60_000 },
    }),
  ).toEqual(done);
  const root = join(at.folder, "secret-files");
  await until("the first file expires", () => {
    try {
      statSync(join(root, soon));
      return false;
    } catch {
      return true;
    }
  });
  expect(at.count("turn_ended")).toBe(0);
  shim.kill("SIGTERM");
  await shim.exited;
  expect(() => statSync(join(root, later))).toThrow();
});

test("a crash after installing a temporary file never replays the handoff", async () => {
  const at = lab({ main: true });
  const shim = at.start();
  const server = await line(at.folder);
  expect(await server.ask({ do: "message", text: "until continue" }, "owner-message")).toEqual(
    done,
  );
  writeFileSync(join(at.folder, "kill-at"), "shim.chat_secret_installed");
  const key = crypto.randomUUID();
  const value = crypto.randomUUID();
  server.send({
    do: "chat_secret",
    message: "owner-message",
    secret: { id: key, files: [{ name: "TOKEN", value }], ms: 900_000 },
  });
  expect(await shim.exited).not.toBe(0);
  expect(at.count("turn_ended")).toBe(0);
  expect(readFileSync(at.spool, "utf8").includes(value)).toBe(false);
  expect(readFileSync(join(at.folder, "shim", "decisions.ndjson"), "utf8").includes(key)).toBe(
    false,
  );
  expect(await at.start().exited).toBe(1);
});
