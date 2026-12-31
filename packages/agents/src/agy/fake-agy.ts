#!/usr/bin/env bun
// For tests: speaks as `agy acp` 1.6.4 does, without a login or a provider. Each line of a message
// is something to do; see `steps`.
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { linesOf, parse } from "../claude/messages";
import { fakeMcp, mcpCommand, printSecretFile } from "../fake-mcp";

const home = process.env.RUNVO_FAKE_HOME ?? process.env.HOME ?? "/tmp";
const folder = join(home, ".gemini/antigravity-cli/conversations");
mkdirSync(folder, { recursive: true });
const has = (name: string) => existsSync(join(home, name));
const [command] = process.argv.slice(2);

if (command === "login") {
  if (has("no-network"))
    console.error(
      'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": network is unreachable',
    );
  else if (has("signed-out")) console.error("Error: not signed in; run 'agy login' to sign in");
  else console.log("Signed in as someone@example.com (Google OAuth).");
  process.exit(has("signed-out") || has("no-network") ? 1 : 0);
}

if (command === "usage" || (command === "-p" && process.argv[3] === "/usage")) {
  if (!has("no-reset"))
    console.log(
      "Gemini Models\tWeekly Limit Remaining\t38%\t2030-03-20T00:00:00Z\nGemini Models\tFive Hour Limit Remaining\t0%\t2030-03-17T17:46:40Z\nClaude and GPT models\tWeekly Limit Remaining\t0%\t2031-01-01T00:00:00Z",
    );
  process.exit(0);
}

const field = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (from, name) =>
      typeof from === "object" && from !== null ? Reflect.get(from, name) : undefined,
    value,
  );

const note = (name: string, value: unknown) =>
  appendFileSync(join(home, name), `${JSON.stringify(value)}\n`);

const say = (value: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);

const tell = (update: object) =>
  say({ method: "session/update", params: { sessionId: session, update } });

let session = "";
let runvo: ReturnType<typeof mcpCommand.parse> | undefined;
let db: Database | undefined;
let number = 0;
let last = 0;
let running: { id: string; about: object; kill(): void }[] = [];
let stop = Promise.withResolvers<"stop">();
const answers = new Map<string, (answer: unknown) => void>();

// As the real one, it writes the end of a turn only when it is over.
function open(id: string) {
  session = id;
  db = new Database(join(folder, `${id}.db`));
  db.run("PRAGMA journal_mode = WAL");
  db.run(
    "CREATE TABLE IF NOT EXISTS steps (idx integer PRIMARY KEY, step_type integer, status integer, metadata blob, step_payload blob)",
  );
  db.run("CREATE TABLE IF NOT EXISTS executor_metadata (idx integer PRIMARY KEY, data blob)");
}

const chunk = (
  text: string,
  kind = "agent_message_chunk",
  messageId: string | undefined = `step-${last}`,
) =>
  tell({ sessionUpdate: kind, content: { type: "text", text }, ...(messageId && { messageId }) });

const failure = (text: string) => {
  last++;
  chunk(`\n⚠ ${text}\n`);
};

/** The result and its ACP id have the same fields as in agy 1.6.4. */
function saveCall(id: string, status: number, result: unknown) {
  const key = Buffer.from(id);
  const metadata = Buffer.concat([Buffer.from([0x22, key.length + 2, 0x0a, key.length]), key]);
  const output = Buffer.from(JSON.stringify(result).slice(0, 100));
  const error = status === 7;
  const tag = error ? [0xfa, 0x01] : [0xe2, 0x08];
  const payload = Buffer.concat([
    Buffer.from([...tag, output.length + 2, 0x12, output.length]),
    output,
  ]);
  db?.query(
    "INSERT INTO steps (step_type, status, metadata, step_payload) VALUES (132, ?, ?, ?)",
  ).run(status, metadata, payload);
}

async function use(
  name: string,
  args: object,
  work: (one: { kill(): void }) => Promise<unknown>,
): Promise<"refused" | undefined> {
  const id = `call_${++number}`;
  const about = { toolCallId: id, name, args, kind: "execute", title: name, rawInput: args };
  const one = { id, about, kill() {} };
  running.push(one);
  tell({ sessionUpdate: "tool_call", ...about, status: "in_progress" });
  tell({ sessionUpdate: "tool_call_update", ...about, status: "pending" });
  const request = String(++number);
  const { promise, resolve } = Promise.withResolvers<unknown>();
  answers.set(request, resolve);
  const options = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ];
  say({
    id: request,
    method: "session/request_permission",
    params: { sessionId: session, toolCall: { ...about, status: "pending" }, options },
  });
  const isAllowed = field(await promise, "outcome", "optionId") === "allow";
  tell({ sessionUpdate: "tool_call_update", ...about, status: "in_progress" });
  const rawOutput = isAllowed
    ? await work(one)
    : `permission check failed for "${name}": user denied permission`;
  if (!running.includes(one)) return undefined;
  running = running.filter((other) => other !== one);
  saveCall(id, isAllowed ? 3 : 7, rawOutput);
  tell({
    sessionUpdate: "tool_call_update",
    ...about,
    status: isAllowed ? "completed" : "failed",
    rawOutput,
  });
  return isAllowed ? undefined : "refused";
}

const run = (CommandLine: string) =>
  use("run_command", { CommandLine, WaitMsBeforeAsync: 5000 }, async (one) => {
    const program = Bun.spawn(["sh", "-c", CommandLine], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    one.kill = () => program.kill("SIGKILL");
    const output = await new Response(program.stdout).text();
    return { output, exit_code: await program.exited };
  });

const steps: Record<string, (rest: string) => unknown> = {
  /** In two pieces, as real text comes. */
  say: (text) => {
    last++;
    chunk(text.slice(0, 2));
    chunk(text.slice(2));
  },
  stream: async (text) => {
    last++;
    for (let at = 0; at < text.length; at += 20) {
      chunk(text.slice(at, at + 20));
      if (at === 40_000 || at === 80_000) await Bun.sleep(220);
    }
  },
  think: (text) => {
    last++;
    chunk(text, "agent_thought_chunk");
  },
  /** Runs a command and waits for it; `start` doesn't wait. A refused one ends the turn. */
  run,
  start: (command) => void run(command),
  /** Any tool, as `{"name", "input"}`. It does nothing. */
  use: (json) =>
    use(
      field(parse(json), "name") as string,
      field(parse(json), "input") as object,
      async () => "used",
    ),
  mcp: async (json) => {
    const toolCallId = `call_${++number}`;
    let name = "";
    const result = await fakeMcp(runvo, json, (input) => {
      name = `mcp_runvo_${input.name}`;
      tell({
        sessionUpdate: "tool_call",
        toolCallId,
        name,
        args: input.arguments,
        status: "in_progress",
      });
    });
    const printed = printSecretFile(json, result);
    if (printed) saveCall(toolCallId, 6, printed);
    tell({
      sessionUpdate: "tool_call_update",
      toolCallId,
      name,
      status: "completed",
      rawOutput: printed ?? result,
    });
  },
  /** Its own question tool: only text, and the turn is over. */
  question: () => {
    tell({
      sessionUpdate: "tool_call",
      toolCallId: `call_${++number}`,
      name: "ask_question",
      args: { questions: [] },
      status: "in_progress",
    });
    chunk("\nWhich one?\n- [1] Red\n", "agent_message_chunk", "");
    return "refused";
  },
  wait: async () => {
    while (running.length) await Bun.sleep(5);
  },
  raw: (line) => void process.stdout.write(`${line}\n`),
  die: () => process.exit(7),
  /** After this turn it begins one that nobody asked for. */
  later: (command) => void setTimeout(() => run(command), 100),
  quota: () => failure("You have exhausted your quota on this model."),
  busy: () =>
    failure(
      "Our servers are experiencing high traffic right now, please try again in a minute. (RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).)",
    ),
  "sign-in": () =>
    failure("UNAUTHENTICATED (code 401): Request had invalid authentication credentials."),
  offline: () =>
    failure(
      "failed to construct executor: plan model not specified; you must specify a valid model",
    ),
};

async function turn(id: unknown, text: string) {
  const name = crypto.randomUUID();
  note("prompts", text);
  db?.query(
    "INSERT INTO steps (step_type, status, metadata, step_payload) VALUES (14, 3, ?, ?)",
  ).run(Buffer.from(`\x08\x01b$${name}`), Buffer.from(text));
  stop = Promise.withResolvers();
  const work = async () => {
    // The task is what comes after our own words.
    for (const line of (text.split("Your task:\n\n").at(-1) ?? "")
      .replace(/^\[message .*\]\n\n/, "")
      .split("\n")) {
      const [step = ""] = line.split(" ");
      if ((await steps[step]?.(line.slice(step.length + 1))) === "refused") return;
    }
  };
  const stopped = (await Promise.race([work(), stop.promise])) === "stop";
  for (const { about, id, kill } of stopped ? running.splice(0) : []) {
    kill();
    const rawOutput = { output: "Command was terminated by signal or canceled.", exit_code: -1 };
    saveCall(id, 6, rawOutput);
    tell({ sessionUpdate: "tool_call_update", ...about, status: "failed", rawOutput });
  }
  db?.query("INSERT INTO executor_metadata (data) VALUES (?)").run(
    Buffer.from(`\x08\x04J$${name}`),
  );
  say({
    id,
    result: {
      stopReason: stopped ? "cancelled" : "end_turn",
      usage: { inputTokens: 10, cachedReadTokens: 2, outputTokens: 5 },
    },
  });
}

const levels = [
  ["low", "Low"],
  ["high", "High"],
];

const greeting = () => ({
  sessionId: session,
  models: {
    currentModelId: "gemini-fake-high",
    availableModels: [
      ...levels.map(([value, name]) => ({
        modelId: `gemini-fake-${value}`,
        name: `Gemini Fake (${name})`,
      })),
      { modelId: "gemini-one", name: "Gemini One" },
    ],
  },
  configOptions: [
    {
      id: "model",
      options: [
        { value: "gemini-fake", name: "Gemini Fake" },
        { value: "gemini-one", name: "Gemini One" },
      ],
    },
    { id: "thought_level", options: levels.map(([value, name]) => ({ value, name })) },
  ],
});

let work: Promise<void> = Promise.resolve();

for await (const line of linesOf(Bun.stdin.stream())) {
  const value = parse(line);
  const id = field(value, "id");
  const params = field(value, "params");
  const method = field(value, "method");
  const no = (code: number, message: string) => say({ id, error: { code, message } });
  if (method === undefined) answers.get(String(id))?.(field(value, "result"));
  else if (method === "initialize") say({ id, result: { protocolVersion: 1 } });
  else if (has("signed-out") || has("no-network")) no(-32000, "Authentication required");
  else if (method === "session/new" || method === "session/load") {
    note("starts", { method, params, cwd: process.cwd() });
    const servers = field(params, "mcpServers");
    runvo = mcpCommand.safeParse(
      Array.isArray(servers)
        ? servers.find((server) => field(server, "name") === "runvo")
        : undefined,
    ).data;
    const old = field(params, "sessionId");
    if (typeof old === "string" && !existsSync(join(folder, `${old}.db`))) {
      no(-32603, "conversation not found");
      continue;
    }
    open(typeof old === "string" ? old : crypto.randomUUID());
    // It tells the old conversation again, before it answers.
    if (old && db?.query("SELECT 1 FROM steps").get()) {
      tell({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "old" } });
      chunk("old answer");
    }
    say({ id, result: greeting() });
  } else if (method === "session/set_model") {
    const model = String(field(params, "modelId"));
    note("models", model);
    if (has("offline") || !model.startsWith("gemini-")) no(-32602, `Unknown model ID: ${model}`);
    else say({ id, result: {} });
  } else if (method === "session/cancel") stop.resolve("stop");
  else if (method === "session/prompt")
    work = work.then(() => turn(id, String(field(params, "prompt", "0", "text"))));
}
await work;
process.exit(0);
