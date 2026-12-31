#!/usr/bin/env bun
// For tests: speaks stream-json as Claude Code 2.1.358 does, without a login or a provider. Each
// line of a message is something to do; see `steps`.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { printSecretFile } from "../fake-mcp";
import { linesOf, parse } from "./messages";

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

if (args[0] === "auth") {
  console.log(JSON.stringify({ loggedIn: true, email: "someone@example.com" }, null, 2));
  process.exit(0);
}

const field = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (from, name) =>
      typeof from === "object" && from !== null ? Reflect.get(from, name) : undefined,
    value,
  );

const say = (value: object) =>
  process.stdout.write(`${JSON.stringify({ ...value, session_id: session })}\n`);

const session = option("--resume") ?? option("--session-id") ?? crypto.randomUUID();
const folder = join(process.env.CLAUDE_CONFIG_DIR ?? "/tmp", "projects", "-w");
const file = join(folder, `${session}.jsonl`);
mkdirSync(folder, { recursive: true });
const keep = (value: object) => appendFileSync(file, `${JSON.stringify(value)}\n`);
// What it was started with, for the tests.
appendFileSync(join(folder, "..", "starts"), `${JSON.stringify(args)}\n`);

// For tests in real containers: all that it hears is kept in the folder of the login. The n-th
// message it ever got plays the n-th turn, whatever it says.
const { FAKE_HEARD, FAKE_TURNS } = process.env;
const heard = FAKE_HEARD && join(folder, "../..", `heard-${FAKE_HEARD}`);

const scriptOf = (message: string) => {
  if (!heard || !FAKE_TURNS) return message;
  const count = readFileSync(heard, "utf8")
    .split("\n")
    .filter((line) => field(parse(line), "type") === "user").length;
  return String(field(parse(FAKE_TURNS), String(count - 1)) ?? "say done");
};

let number = 0;
let stop = Promise.withResolvers<"stop" | "done">();
let running: { id: string; ends: Promise<unknown>; kill(): void }[] = [];
const answers = new Map<string, (answer: unknown) => void>();
const id = (kind: string) => `${kind}_${process.pid}_${++number}`;

const assistant = (part: object, more: object = {}, stop_reason?: string) => {
  const value = {
    type: "assistant",
    uuid: crypto.randomUUID(),
    parent_tool_use_id: null,
    message: { role: "assistant", stop_reason, content: [part] },
    ...more,
  };
  keep(value);
  say(value);
};

const result = (call: string, content: unknown, is_error = false) => {
  const value = {
    type: "user",
    uuid: crypto.randomUUID(),
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: call, content, is_error }],
    },
  };
  keep(value);
  say(value);
};

const request = (value: object) => {
  const request_id = crypto.randomUUID();
  const { promise, resolve } = Promise.withResolvers<unknown>();
  answers.set(request_id, resolve);
  asked = request_id;
  say({ type: "control_request", request_id, request: value });
  return promise;
};

// Our tool server, started as the real CLI does, but only when it is needed.
const server = field(parse(option("--mcp-config") ?? ""), "mcpServers", "runvo");
let tools: ReturnType<typeof startTools> | undefined;

const startTools = () =>
  Bun.spawn([String(field(server, "command")), ...(field(server, "args") as string[])], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });

const rpc = (method: string, params: object, requestId = ++number) => {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  answers.set(String(requestId), resolve);
  tools?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
  tools?.stdin.flush();
  return promise;
};

async function hear(from: NonNullable<typeof tools>) {
  for await (const line of linesOf(from.stdout))
    answers.get(String(field(parse(line), "id")))?.(field(parse(line), "result"));
}

function bash(command: string, call = id("toolu")) {
  assistant({ type: "tool_use", id: call, name: "Bash", input: { command } });
  const run = async () => {
    const answer = await request({
      subtype: "can_use_tool",
      tool_name: "Bash",
      tool_use_id: call,
      input: { command },
    });
    if (field(answer, "behavior") !== "allow")
      return result(call, String(field(answer, "message")), true);
    const program = Bun.spawn(["sh", "-c", command], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    one.kill = () => program.kill("SIGKILL");
    const text = await new Response(program.stdout).text();
    const code = await program.exited;
    if (running.includes(one)) result(call, text.trim(), code !== 0);
  };
  const one = { id: call, ends: Promise.resolve() as Promise<unknown>, kill() {} };
  running.push(one);
  one.ends = run().then(() => {
    running = running.filter((other) => other !== one);
  });
  return one.ends;
}

async function use({ name, input }: { name: string; input: object }) {
  const call = id("toolu");
  assistant({ type: "tool_use", id: call, name, input });
  const answer = await request({
    subtype: "can_use_tool",
    tool_name: name,
    tool_use_id: call,
    input,
  });
  result(call, String(field(answer, "message") ?? "used"), field(answer, "behavior") !== "allow");
}

const failure = (text: string, more: object): object => {
  assistant({ type: "text", text }, { is_api_error_message: true }, "stop_sequence");
  return { is_error: true, terminal_reason: "api_error", result: text, ...more };
};

const steps: Record<string, (rest: string) => unknown> = {
  say: (text) => {
    last = text;
    assistant({ type: "text", text }, {}, "end_turn");
  },
  "say-login-fixture": () => {
    const value = field(
      parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR ?? "", ".credentials.json"), "utf8")),
      "accessToken",
    );
    last = `Cause: ${value}`;
    assistant({ type: "text", text: last }, {}, "end_turn");
  },
  subagent: () => {
    const call = id("toolu");
    const parent_tool_use_id = id("parent");
    const path = join(folder, session, "subagents");
    mkdirSync(path, { recursive: true });
    const file = join(path, "agent-test.jsonl");
    for (const value of [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: call, name: "Bash", input: { command: "echo child" } }],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: call, content: "child" }],
        },
      },
    ]) {
      appendFileSync(file, `${JSON.stringify({ ...value, isSidechain: true })}\n`);
      say({ ...value, parent_tool_use_id });
    }
  },
  empty: () => {
    const value = {
      type: "user",
      uuid: crypto.randomUUID(),
      isMeta: true,
      message: {
        role: "user",
        content:
          "[Your previous response had no visible output. Please continue and produce a user-visible response.]",
      },
    };
    keep(value);
    say(value);
  },
  think: (thinking) => assistant({ type: "thinking", thinking }, {}, "end_turn"),
  max: (text) => assistant({ type: "text", text }, {}, "max_tokens"),
  /** Runs a command and waits for it; `start` doesn't wait. */
  run: (command) => bash(command),
  start: (command) => void bash(command),
  /** Any tool, as `{"name", "input"}`. It does nothing. */
  use: (json) => use(JSON.parse(json)),
  /** Takes back what it asked last. */
  cancel: () => say({ type: "control_cancel_request", request_id: asked }),
  /** Acknowledges the message that waits in its line, though this turn isn't about it. */
  seen: () => {
    const next = unseen.shift();
    if (next) replay(next);
  },
  /** Until all that was started has ended. */
  wait: () => Promise.all(running.map((one) => one.ends)),
  sleep: (ms) => Bun.sleep(Number(ms)),
  /** Until this file is there. */
  until: async (name) => {
    while (!existsSync(name)) await Bun.sleep(5);
  },
  ask: (json) => steps.mcp?.(JSON.stringify({ name: "ask_human", arguments: parse(json) })),
  mcp: async (json) => {
    if (!tools) {
      tools = startTools();
      void hear(tools);
      await rpc("initialize", { protocolVersion: "2025-06-18" });
      await rpc("tools/list", {});
    }
    const call = id("toolu");
    const parsed = parse(json);
    const name = field(parsed, "name");
    const args = field(parsed, "arguments");
    const requestId = field(parsed, "requestId");
    assistant({ type: "tool_use", id: call, name: `mcp__runvo__${String(name)}`, input: args });
    const response = await rpc(
      "tools/call",
      { name, arguments: args },
      typeof requestId === "number" ? requestId : undefined,
    );
    result(call, field(response, "content"), field(response, "isError") === true);
    const printed = printSecretFile(json, response);
    if (printed) {
      const idOfCall = id("toolu");
      assistant({
        type: "tool_use",
        id: idOfCall,
        name: "Bash",
        input: { command: "x".repeat(170) + printed },
      });
      result(idOfCall, "x".repeat(32738) + printed);
    }
  },
  /** Something runs on after the turn, as with `&`. */
  leave: (command) =>
    void Bun.spawn(["setsid", "sh", "-c", command], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }).unref(),
  /** Something outlives it and holds its output open. */
  hold: (command) =>
    void Bun.spawn(["setsid", "sh", "-c", command], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    }).unref(),
  /** After this turn it begins one that nobody asked for. */
  later: (rest) => {
    const [, ms, script] = /^(\d+) (.*)$/.exec(rest) ?? [];
    after = () =>
      setTimeout(() => {
        line = line.then(() => turn(String(script).replaceAll(";", "\n")));
      }, Number(ms));
  },
  /** The same, but only once its input is closed. */
  finally: (script) => {
    atEnd = script.replaceAll(";", "\n");
  },
  raw: (line) => void process.stdout.write(`${line}\n`),
  /** One line with this many megabytes. */
  long: (mb) => void process.stdout.write(`${"x".repeat(Number(mb) * 1024 * 1024)}\n`),
  die: () => process.exit(7),
  /** It doesn't listen when it is interrupted. */
  deaf: () => {
    deaf = true;
  },
  /** When it is interrupted, it has just finished. */
  quick: () => {
    quick = true;
  },
};

const failures: Record<string, () => object> = {
  "quota-no-reset": () =>
    failure("You've hit your 5-hour limit", {
      api_error_status: 429,
      api_error: "usage_limit_reached",
    }),
  quota: () => {
    say({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 1900000000 },
    });
    return failure("You've hit your 5-hour limit", {
      api_error_status: 429,
      api_error: "usage_limit_reached",
    });
  },
  "sign-in": () => failure("API Error: 401", { api_error_status: 401 }),
  "no-login": () =>
    failure("Not logged in", { api_error_status: null, api_error: "no_credential" }),
  busy: () => {
    say({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } });
    return failure("Server is temporarily limiting requests", { api_error_status: 429 });
  },
};

let deaf = false;
let quick = false;
let asked = "";
/** Messages that it hasn't acknowledged. */
const unseen: { uuid: string; content: string }[] = [];

const replay = ({ uuid, content }: { uuid: string; content: string }) =>
  say({ type: "user", uuid, isReplay: true, message: { role: "user", content } });

let atEnd: string | undefined;
process.on("SIGTERM", () => {
  say({ type: "result", is_error: true, terminal_reason: "aborted_tools", errors: ["terminated"] });
  process.exit(143);
});
let line: Promise<void> = Promise.resolve();
let last = "";
let after: (() => void) | undefined;

async function turn(script: string, uuid?: string) {
  say({ type: "system", subtype: "init", model: "claude-fake", tools: [] });
  const mine = unseen.findIndex((one) => one.uuid === uuid);
  for (const one of mine < 0 ? [] : unseen.splice(mine, 1)) replay(one);
  stop = Promise.withResolvers();
  last = "";
  let how: object = { is_error: false, api_error_status: null, terminal_reason: "completed" };
  const work = async () => {
    for (const line of script.split("\n")) {
      const [name = "", rest = ""] = [line.split(" ")[0], line.slice(line.indexOf(" ") + 1)];
      const fails = failures[name];
      if (fails) {
        how = fails();
        return;
      }
      await steps[name]?.(rest);
    }
    how = { ...how, result: last };
  };
  if ((await Promise.race([work(), stop.promise])) === "stop") {
    for (const one of running) one.kill();
    running = [];
    const uuid = crypto.randomUUID();
    say({
      type: "user",
      uuid,
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
    });
    keep({ type: "user", uuid, message: { content: "[Request interrupted by user]" } });
    how = {
      is_error: true,
      subtype: "error_during_execution",
      terminal_reason: "aborted_streaming",
      errors: ["[ede_diagnostic]"],
    };
  }
  say({
    type: "result",
    subtype: "success",
    uuid: crypto.randomUUID(),
    usage: { input_tokens: 10, output_tokens: 5 },
    ...(uuid && { user_message_uuids: [uuid] }),
    ...how,
  });
  after?.();
  after = undefined;
}

if (args.includes("--resume") && !existsSync(file)) {
  say({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: [`No conversation found with session ID: ${session}`],
  });
  process.exit(1);
}

for await (const text of linesOf(Bun.stdin.stream())) {
  const value = parse(text);
  const kind = field(value, "type");
  if (heard) appendFileSync(heard, `${text}\n`);
  if (kind === "user") {
    const uuid = String(field(value, "uuid"));
    const content = field(value, "message", "content", "0", "text");
    appendFileSync(
      join(folder, "..", "contents"),
      `${JSON.stringify(field(value, "message", "content"))}\n`,
    );
    keep({ type: "user", uuid, message: { role: "user", content } });
    unseen.push({ uuid, content: String(content) });
    const script = scriptOf(String(content));
    line = line.then(() => turn(script, uuid));
  } else if (kind === "control_response") {
    const from = String(field(value, "response", "request_id"));
    say({ type: "control_response", response: field(value, "response") });
    answers.get(from)?.(field(value, "response", "response"));
  } else if (field(value, "request", "subtype") === "interrupt") {
    if (!deaf) stop.resolve(quick ? "done" : "stop");
  } else if (field(value, "request", "subtype") === "initialize")
    say({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: field(value, "request_id"),
        response: {
          models: [{ value: "default", resolvedModel: "claude-fake", displayName: "Default" }],
        },
      },
    });
}
// As the real one: what it works on ends first.
await line;

if (atEnd) await turn(atEnd);
process.exit(0);
