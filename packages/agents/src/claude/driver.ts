// Talks to Claude Code in its own language, stream-json. What it does was seen in M0 and with a fake provider, version 2.1.358.
import { createHash, randomUUID } from "node:crypto";
import { type Activity, type AskId, id as idType } from "@runvo/core";
import { AGENT_HOMES } from "@runvo/protocol";
import type { AgentDriver, AgentSession, Said, StartOptions } from "../interfaces";
import { describeCall, permissionText, short, title } from "./activity";
import { type Block, greeting, linesOf, type Message, message, parse } from "./messages";

/** Its own question tool, and tools that start work later or by themselves. */
const OFF = ["AskUserQuestion", "ScheduleWakeup", "Monitor", "RemoteTrigger", "CronCreate", "CronDelete", "CronList"];
/** Messages that say nothing for the activity view. */
const QUIET = ["command_lifecycle", "stream_event", "keep_alive", "tool_progress", "tool_use_summary", "auth_status", "prompt_suggestion", "control_response", "rate_limit_event"];
const QUIET_SYSTEM = ["init", "ui_invalidate", "thinking_tokens", "status", "session_state_changed", "task_started", "task_progress", "task_updated", "task_notification"];
/** How long the CLI may take to end once nothing goes on in it. */
const LAST_WORDS = 10_000;
/** How long its output is still read once it has ended: something else may hold it open. */
const LAST_READING = 2_000;
const TOO_LARGE = "This request is too large to show to the owner, who must see all of it (at most 32 KB). It was refused. Do it in smaller parts.";

const env = AGENT_HOMES.claude?.env ?? {};
const askId = idType<"ask">();
type End = Extract<Said, { is: "turn_ended" }>;
type Call = { activity: Activity; open: boolean };
type Ask = { request: string; tool?: string; input: unknown; activity: Activity; answered?: { allow: boolean; tell(taken: boolean): void } };

/** Claude Code wants a UUID for each message; the same message always gets the same one. */
const uuidOf = (id: string): string => {
  const hex = createHash("sha256").update(id).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export const claude: AgentDriver = {
  agent: "claude",
  async start(options) {
    return conversation(options);
  },
};

function conversation(options: StartOptions): AgentSession {
  const session = options.session ?? randomUUID();
  const ownTool = `mcp__${options.tools.name}__`;
  const [command = "", ...args] = options.tools.command;
  const cli = options.spawn(
    [
      ...["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages"],
      // Only our settings count, at every start (M0: the managed settings alone aren't enough). In "allow" the answer comes from below.
      ...["--permission-prompt-tool", "stdio", "--setting-sources", "", "--strict-mcp-config"],
      ...["--mcp-config", JSON.stringify({ mcpServers: { [options.tools.name]: { command, args } } }), "--disallowedTools", OFF.join(",")],
      ...(options.model ? ["--model", options.model] : []),
      ...(options.effort ? ["--effort", options.effort] : []),
      ...(options.session ? ["--resume", session] : ["--session-id", session]),
    ],
    { cwd: options.folder, env },
  );
  const said = queue<Said>();
  let ready = false;
  let working = false;
  let open = true;
  let lastWords = "";
  /** Messages whose turn hasn't ended. That the CLI repeats one says only that it has it, maybe while it works on something else. */
  const waiting = new Set<string>();
  const asks = new Map<AskId, Ask>();
  let turn = newTurn();

  const write = (value: unknown) => cli.write(`${JSON.stringify(value)}\n`);
  const show = (activity: Activity) => said.push({ is: "activity", activity: { ...activity } });
  const once = (kind: Activity["kind"], name: string, more: Partial<Activity> = {}) => {
    const now = Date.now();
    show({ id: randomUUID(), kind, status: "done", title: title(name), begin: now, end: now, ...more });
  };
  const answer = (request: string, response: object) => write({ type: "control_response", response: { subtype: "success", request_id: request, response } });
  const allowed = (input: unknown) => ({ behavior: "allow", updatedInput: input });

  function begin() {
    if (working) return;
    working = true;
    turn = newTurn();
    said.push({ is: "began_by_itself" });
  }
  function end(how: End["how"], more: Pick<End, "until" | "reason" | "text"> = {}) {
    for (const [id, ask] of asks) if (!ask.answered?.allow) settle(id);
    // What you allowed and what never told its end isn't settled: its call is in `open`, and nobody knows what became of it.
    for (const ask of asks.values()) ask.answered?.tell(false);
    asks.clear();
    const calls = [...turn.calls.values()];
    const open = calls.filter((call) => call.open);
    for (const { activity } of open) show({ ...activity, status: "failed", end: Date.now(), result: "It gave no result before the turn ended." });
    working = false;
    waiting.clear();
    said.push({
      is: "turn_ended",
      how,
      ...more,
      calls: {
        total: calls.length,
        open: open.map((call) => call.activity.title),
        failed: calls.filter((call) => !call.open && call.activity.status === "failed" && !turn.refused.has(call.activity.id)).map((call) => call.activity.title),
      },
    });
  }
  function settle(id: AskId, taken = false) {
    const ask = asks.get(id);
    if (!ask) return;
    asks.delete(id);
    if (!ask.answered) show({ ...ask.activity, status: "failed", end: Date.now(), result: "Closed without an answer." });
    ask.answered?.tell(taken);
    said.push({ is: "settled", ask: id });
  }

  function onPart(part: Block, from: Message) {
    const parent = from.parent_tool_use_id;
    const child = parent ? { parent } : {};
    if (part.type === "text") {
      if (!part.text) return;
      if (from.is_api_error_message) return once("error", part.text, { ...child, status: "failed" });
      if (!parent) turn.text = part.text;
      once("message", part.text, { ...child, result: short(part.text) });
    } else if (part.type === "thinking") {
      if (part.thinking) once("thinking", part.thinking, { ...child, result: short(part.thinking) });
    } else if (part.type === "tool_use" && part.id && part.name) {
      const mine = part.name.startsWith(ownTool);
      const about = mine ? { kind: "question" as const, title: describeCall("question", part.input).title } : describeCall(part.name, part.input);
      const activity: Activity = { id: part.id, ...child, ...about, status: "running", begin: Date.now(), input: short(part.input) };
      (mine ? turn.ours : turn.calls).set(part.id, { activity, open: true });
      show(activity);
    } else once("unknown", `Claude Code: ${part.type}`, { ...child, result: short(part) });
  }
  function onResult(part: Block) {
    const id = part.tool_use_id;
    const call = id ? (turn.calls.get(id) ?? turn.ours.get(id)) : undefined;
    if (!id || !call) return;
    call.open = false;
    call.activity = { ...call.activity, status: part.is_error ? "failed" : "done", end: Date.now(), result: short(part.content) };
    show(call.activity);
    for (const [ask, { tool }] of asks) if (tool === id) settle(ask, true);
  }
  function onPermission(from: Message) {
    const { request, request_id: id } = from;
    if (!id) return;
    if (request?.subtype !== "can_use_tool" || !request.tool_name) {
      write({ type: "control_response", response: { subtype: "error", request_id: id, error: "Runvo doesn't support this." } });
      return once("unknown", `Claude Code asks: ${request?.subtype}`);
    }
    if (options.permissions === "allow" || request.tool_name.startsWith(ownTool)) return answer(id, allowed(request.input));
    begin();
    const text = permissionText(request.tool_name, request.input);
    const ask = askId.parse(Bun.randomUUIDv7());
    const activity: Activity = {
      id: ask,
      kind: "permission",
      status: "running",
      title: title(text ?? describeCall(request.tool_name, request.input).title),
      begin: Date.now(),
      input: short(request.input),
      ...(request.tool_use_id && { parent: request.tool_use_id }),
    };
    if (text === undefined) {
      if (request.tool_use_id) turn.refused.add(request.tool_use_id);
      show({ ...activity, status: "failed", end: Date.now(), result: TOO_LARGE });
      return answer(id, { behavior: "deny", message: TOO_LARGE });
    }
    asks.set(ask, { request: id, tool: request.tool_use_id, input: request.input, activity });
    show(activity);
    said.push({ is: "asks", ask, kind: "permission", text });
  }
  /** The CLI repeats our answer once it has taken it. */
  function onTaken(request: string) {
    for (const [id, ask] of asks) {
      if (ask.request !== request || !ask.answered) continue;
      ask.answered.tell(true);
      // What you allowed is over only with its result (agent.model.ts), so that a crash until then is noticed.
      if (!ask.answered.allow || !ask.tool) settle(id, true);
    }
  }
  function onEnd(from: Message) {
    const reason = from.terminal_reason?.startsWith("aborted") ? "It was interrupted." : (from.result ?? from.errors?.join(" ") ?? "Claude Code reported an error without a reason.");
    if (from.is_error) lastWords = reason;
    // It can't load the conversation. No turn has begun, and it ends now.
    if (!ready) return;
    // The end of something that it had begun by itself just before our message came. The result of a message always names it.
    if (waiting.size && !from.user_message_uuids?.some((uuid) => waiting.has(uuid))) return;
    begin();
    const { usage } = from;
    if (usage) {
      const read = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      once("usage", `${read} tokens read, ${usage.output_tokens ?? 0} written`, { result: usage });
    }
    const text = from.result || turn.text;
    if (!from.is_error) return end("normal", { ...(text && { text }) });
    const said = { reason, ...(turn.text && { text: turn.text }) };
    if (from.api_error_status === 401 || from.api_error === "no_credential") return end("sign_in", said);
    // A 429 without a reset time isn't your quota: the provider is only busy.
    if (from.api_error_status === 429 && (turn.until || from.api_error === "usage_limit_reached")) return end("quota", { ...said, ...(turn.until && { until: turn.until }) });
    end("error", said);
  }
  function on(from: Message) {
    const parts = from.message?.content ?? [];
    switch (from.type) {
      case "assistant":
        begin();
        for (const part of parts) onPart(part, from);
        return;
      case "user":
        if (from.isReplay) return;
        for (const part of parts) if (part.type === "tool_result") onResult(part);
        return;
      case "control_request":
        return onPermission(from);
      case "control_cancel_request":
        // What you allowed may run already: only its result or the end of the turn says more.
        for (const [id, ask] of asks) if (ask.request === from.request_id && !ask.answered?.allow) settle(id);
        return;
      case "control_response": {
        if (from.response?.request_id !== "initialize") return onTaken(from.response?.request_id ?? "");
        const models = greeting.safeParse(from.response.response).data?.models;
        const model = models?.find((one) => one.value === (options.model ?? "default"))?.resolvedModel ?? options.model;
        ready = true;
        return said.push({ is: "ready", session, ...(model && { model }) });
      }
      case "rate_limit_event":
        if (from.rate_limit_info?.status === "rejected" && from.rate_limit_info.resetsAt) turn.until = from.rate_limit_info.resetsAt * 1000;
        return;
      case "result":
        return onEnd(from);
      case "system":
        // Every turn begins with it, also one that no message asked for.
        if (from.subtype === "init") return begin();
        if (from.subtype === "api_retry") return once("error", `The provider gave an error${from.error_status ? ` (${from.error_status})` : ""}. Claude Code tries again.`, { status: "failed" });
        if (from.subtype && QUIET_SYSTEM.includes(from.subtype)) return;
    }
    if (!QUIET.includes(from.type)) once("unknown", `Claude Code: ${from.type}${from.subtype ? ` ${from.subtype}` : ""}`, { result: short(from) });
  }

  async function read() {
    for await (const line of linesOf(cli.output)) {
      if (!line.trim()) continue;
      const whole = message.safeParse(parse(line));
      if (whole.success) on(whole.data);
      else once("unknown", "Claude Code said something that can't be read", { result: short(line) });
    }
  }
  async function listen() {
    const reading = Promise.all([read(), listenToErrors()]);
    const code = await cli.exited;
    await Promise.race([reading, Bun.sleep(LAST_READING)]);
    open = false;
    const reason = `Claude Code ended in the middle of its work (code ${code}).${lastWords && ` ${lastWords}`}`;
    if (working && turn.interrupted) end("error", { reason });
    else if (working) once("error", reason, { status: "failed" });
    else if (code) once("error", `Claude Code ended (code ${code}). ${lastWords}`, { status: "failed" });
    said.close();
  }
  async function listenToErrors() {
    for await (const line of linesOf(cli.errors)) {
      console.error(line);
      if (line.trim()) lastWords = title(line);
    }
  }
  const over = listen();
  // Answered before the first message, so we know that it runs and which model it takes.
  write({ type: "control_request", request_id: "initialize", request: { subtype: "initialize" } });

  return {
    events: said.values,
    async send(text, id) {
      const uuid = uuidOf(id);
      if (!working) turn = newTurn();
      working = true;
      waiting.add(uuid);
      write({ type: "user", uuid, session_id: "", parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text }] } });
    },
    decide(id, allow) {
      const ask = asks.get(id);
      if (!ask || ask.answered || !open) return Promise.resolve({ taken: false });
      const { promise, resolve } = Promise.withResolvers<{ taken: boolean }>();
      ask.answered = { allow, tell: (taken) => resolve({ taken }) };
      if (!allow && ask.tool) turn.refused.add(ask.tool);
      show({ ...ask.activity, status: allow ? "done" : "failed", end: Date.now(), result: allow ? "You allowed it." : "You refused it." });
      answer(ask.request, allow ? allowed(ask.input) : { behavior: "deny", message: "The owner said no." });
      return promise;
    },
    async interrupt() {
      turn.interrupted = true;
      if (open) write({ type: "control_request", request_id: `interrupt-${randomUUID()}`, request: { subtype: "interrupt" } });
    },
    async saved(id) {
      // The files belong to the agent's user, so a program of that user reads them.
      const script = 'f=$(find "$CLAUDE_CONFIG_DIR/projects" -name "$0.jsonl" | head -n 1) && [ -n "$f" ] && sync "$f" && cat "$f"';
      const reading = options.spawn(["sh", "-c", script, session], { cwd: options.folder, env });
      reading.closeInput();
      return endsAfter(uuidOf(id), linesOf(reading.output));
    },
    async close() {
      if (open) cli.closeInput();
      // It may just have begun something by itself: that may end first.
      while (!(await Promise.race([over.then(() => true), Bun.sleep(LAST_WORDS).then(() => false)]))) if (!working) cli.kill();
    },
  };
}
/** `ours` are calls of our own tools: they are neither counted nor in doubt. */
type Turn = { calls: Map<string, Call>; ours: Map<string, Call>; refused: Set<string>; interrupted?: true; text?: string; until?: number };
const newTurn = (): Turn => ({ calls: new Map(), ours: new Map(), refused: new Set() });

/** Whether the conversation has this message, and after it the end of a turn. A file that was cut short loads without an error (M0), so it is always read. */
async function endsAfter(uuid: string, lines: AsyncIterable<string>): Promise<boolean> {
  let seen = false;
  for await (const line of lines) {
    const found = saved(parse(line));
    if (!found) continue;
    if (found.uuid === uuid) seen = true;
    else if (seen && found.ends) return true;
  }
  return false;
}
function saved(line: unknown): { uuid: unknown; ends: boolean } | undefined {
  const field = (value: unknown, name: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined);
  const type = field(line, "type");
  if ((type !== "user" && type !== "assistant") || field(line, "isSidechain")) return undefined;
  const reason = field(field(line, "message"), "stop_reason");
  const interrupted = type === "user" && JSON.stringify(field(field(line, "message"), "content")).includes("[Request interrupted by user");
  return { uuid: field(line, "uuid"), ends: interrupted || (type === "assistant" && typeof reason === "string" && reason !== "tool_use") };
}

/** Values that wait until somebody reads them. */
export function queue<T>() {
  const items: T[] = [];
  let wake = () => {};
  let closed = false;
  async function* values(): AsyncGenerator<T> {
    for (;;) {
      for (let next = items.shift(); next !== undefined; next = items.shift()) yield next;
      if (closed) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  return {
    values: values(),
    push(item: T) {
      items.push(item);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
  };
}
