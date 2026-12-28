import { createHash } from "node:crypto";
import { type Activity, type AskId, id as idType } from "@runvo/core";
import { AGENT_HOMES } from "@runvo/protocol";
import { linesOf, parse } from "../claude/messages";
import type { AgentDriver, AgentSession, Said, StartOptions } from "../interfaces";
import { activityFor, approvalText } from "./activity";
import { APP_SERVER, connect, events, fields, initialize, type Message, rows, text } from "./messages";

const askId = idType<"ask">();
const env = AGENT_HOMES.codex?.env ?? {};
const sessionId = /^[0-9a-f-]{36}$/i;
const commands = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"];
type End = Extract<Said, { is: "turn_ended" }>;
type Call = { activity: Activity; open: boolean; declined: boolean; changes?: unknown };
type Turn = { id: string; calls: Map<string, Call>; text?: string };
type Ask = {
  id: AskId;
  request: number | string;
  turn: Turn;
  item: string;
  activity: Activity;
  decision?: { allow: boolean; taken(value: { taken: boolean }): void };
};

const uuidOf = (id: string): string => {
  const hex = createHash("sha256").update(id).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export const codex: AgentDriver = { agent: "codex", start };

async function start(options: StartOptions): Promise<AgentSession> {
  const { folder, tools } = options;
  const project = `projects.${JSON.stringify(folder)}.trust_level="untrusted"`;
  const cli = options.spawn([...APP_SERVER, "--log-dir", `${env.CODEX_HOME}/log`, "-c", project], { cwd: folder, env });
  const said = events<Said>();
  const turns = new Map<string, Turn>();
  const asks = new Map<AskId, Ask>();
  const requests = new Set<number | string>();
  const quotas = new Map<string, unknown>();
  let session = "";
  let model: string | undefined;
  let sending = 0;
  let current: string | undefined;
  let open = true;
  let interrupted = false;
  const wire = connect(cli, receive);

  const show = (activity: Activity) => said.push({ is: "activity", activity });
  const answer = (id: number | string, allow: boolean) => wire.write({ id, result: { decision: allow ? "accept" : "decline" } });
  const ready = () => said.push({ is: "ready", session, ...(model && { model }) });
  const over = wire.over.then(() => {
    open = false;
    for (const ask of asks.values()) ask.decision?.taken({ taken: false });
    asks.clear();
    if (current && interrupted) {
      const turn = turns.get(current);
      if (turn) finish(turn, { how: "error", reason: "It was interrupted." });
    }
    said.close();
  });

  function begin(id: string): Turn {
    const existing = turns.get(id);
    if (existing) return existing;
    const turn: Turn = { id, calls: new Map() };
    turns.set(id, turn);
    current = id;
    interrupted = false;
    if (!sending) said.push({ is: "began_by_itself" });
    return turn;
  }

  function settle(ask: Ask, taken: boolean) {
    asks.delete(ask.id);
    ask.decision?.taken({ taken });
    if (!ask.decision) show({ ...ask.activity, status: "failed", end: Date.now(), result: "Closed without an answer." });
    said.push({ is: "settled", ask: ask.id });
  }

  function approval(message: Message, params: Record<string, unknown>) {
    const { id, method } = message;
    if (id === undefined || !method || requests.has(id)) return;
    requests.add(id);
    const turnId = text(params.turnId);
    const item = text(params.itemId);
    if (!commands.includes(method) || !turnId || !item || params.threadId !== session) {
      // The step has no native question tool or session-wide grants.
      const result =
        method === "item/tool/requestUserInput"
          ? { answers: {} }
          : method === "mcpServer/elicitation/request"
            ? { action: "decline", content: null, _meta: null }
            : method === "item/permissions/requestApproval"
              ? { permissions: {}, scope: "turn" }
              : undefined;
      if (result) wire.write({ id, result });
      else if (commands.includes(method)) answer(id, false);
      else wire.write({ id, error: { code: -32601, message: "Runvo doesn't support this request." } });
      return;
    }
    const turn = begin(turnId);
    if (options.permissions === "allow") return answer(id, true);
    const display = approvalText(method, params, turn.calls.get(item)?.changes);
    if (display === undefined) {
      return answer(id, false);
    }
    const ask = askId.parse(Bun.randomUUIDv7());
    const activity: Activity = { id: ask, parent: item, kind: "permission", title: display.split("\n")[0]?.slice(0, 200) ?? "Permission", begin: Date.now(), status: "running" };
    asks.set(ask, { id: ask, request: id, turn, item, activity });
    show(activity);
    said.push({ is: "asks", ask, kind: "permission", text: display });
  }

  function onItem(turn: Turn, item: Record<string, unknown>, completed: boolean) {
    const id = text(item.id);
    const before = id ? turn.calls.get(id) : undefined;
    const activity = activityFor(item, tools.name, completed, before?.activity);
    if (!activity) return;
    if (activity.kind === "message") turn.text = text(item.text);
    if (!["message", "thinking", "question", "unknown"].includes(activity.kind)) {
      turn.calls.set(activity.id, { activity, open: !completed, declined: item.status === "declined", changes: item.changes ?? before?.changes });
    }
    show(activity);
    if (completed) for (const ask of asks.values()) if (ask.turn === turn && ask.item === id) settle(ask, Boolean(ask.decision));
  }

  function finish(turn: Turn, why: Pick<End, "how" | "reason" | "until">) {
    for (const ask of asks.values()) {
      if (ask.turn !== turn) continue;
      if (!ask.decision?.allow) settle(ask, false);
      else {
        ask.decision.taken({ taken: false });
        asks.delete(ask.id);
      }
    }
    const calls = [...turn.calls.values()];
    const open = calls.filter((call) => call.open);
    for (const { activity } of open) show({ ...activity, status: "failed", end: Date.now(), result: "It gave no result before the turn ended." });
    said.push({
      is: "turn_ended",
      ...why,
      ...(turn.text && { text: turn.text }),
      calls: {
        total: calls.length,
        open: open.map(({ activity }) => activity.title),
        failed: calls.filter((call) => !call.open && !call.declined && call.activity.status === "failed").map(({ activity }) => activity.title),
      },
    });
  }

  async function quota(): Promise<Pick<End, "how" | "reason" | "until">> {
    const reason = "Codex reached its usage limit.";
    const known = resetAt([...quotas.values()]);
    if (known !== undefined) return { how: "quota", reason, until: known };
    const got = fields(await wire.request("account/rateLimits/read", {}, 5_000).catch(() => undefined));
    const until = resetAt([got.rateLimits, ...Object.values(fields(got.rateLimitsByLimitId))]);
    return { how: "quota", reason, ...(until !== undefined && { until }) };
  }

  function receive(message: Message) {
    const params = fields(message.params);
    if (message.id !== undefined) return approval(message, params);
    if (message.method === "account/rateLimits/updated") {
      const state = fields(params.rateLimits);
      const key = text(state.limitId) ?? "";
      const previous = fields(quotas.get(key));
      quotas.set(key, { primary: state.primary ?? previous.primary, secondary: state.secondary ?? previous.secondary });
      return;
    }
    if (!session || params.threadId !== session) return;
    if (message.method === "serverRequest/resolved") {
      const ask = [...asks.values()].find((one) => one.request === params.requestId);
      if (ask?.decision?.allow) ask.decision.taken({ taken: true });
      else if (ask) settle(ask, Boolean(ask.decision));
      return;
    }
    if (message.method === "model/rerouted" && typeof params.toModel === "string" && model !== params.toModel) {
      model = params.toModel;
      ready();
      return;
    }
    if (message.method === "turn/started" || message.method === "turn/completed") {
      const value = fields(params.turn);
      const id = text(value.id);
      if (!id) return;
      if (message.method === "turn/started") {
        begin(id);
        return;
      }
      const turn = turns.get(id);
      if (!turn) return;
      turns.delete(id);
      if (current === id) current = undefined;
      const why = ending(value);
      if (why.how === "quota") void quota().then((reason) => finish(turn, reason));
      else finish(turn, why);
      return;
    }
    const id = text(params.turnId);
    if (!id) return;
    if (message.method === "item/started" || message.method === "item/completed") {
      onItem(begin(id), fields(params.item), message.method === "item/completed");
    }
    if (message.method === "item/fileChange/patchUpdated") {
      const call = turns.get(id)?.calls.get(text(params.itemId) ?? "");
      if (call) call.changes = params.changes;
    }
  }

  async function rollout(thread: string, message?: string): Promise<boolean> {
    if (!sessionId.test(thread)) return false;
    const script = 'f=$(find "$CODEX_HOME/sessions" -type f -name "*-$0.jsonl" -print -quit) && [ -n "$f" ] && sync "$f" && exec cat "$f"';
    const reading = options.spawn(["sh", "-c", script, thread], { cwd: folder, env });
    reading.closeInput();
    const found = new Set<string>();
    let last: string | undefined;
    let ended = false;
    for await (const line of linesOf(reading.output)) {
      const entry = fields(parse(line));
      if (!entry.type) {
        reading.kill();
        return false;
      }
      if (entry.type !== "event_msg") continue;
      const payload = fields(entry.payload);
      const turn = text(payload.turn_id);
      if (!turn) continue;
      if (payload.type === "task_started") {
        last = turn;
        ended = false;
      }
      const item = fields(payload.item);
      if (message && payload.type === "item_completed" && item.type === "UserMessage" && item.client_id === message) found.add(turn);
      if (payload.type === "task_complete" || payload.type === "turn_aborted") {
        if (turn === last) ended = true;
        if (found.has(turn)) {
          reading.kill();
          return true;
        }
      }
    }
    const code = await reading.exited;
    return !message && ended && code === 0;
  }

  try {
    await wire.request("initialize", initialize);
    wire.write({ method: "initialized" });
    if (options.session && !(await rollout(options.session))) throw new Error("Codex’s session is missing or cut off.");
    const [command = "", ...args] = tools.command;
    const config = {
      projects: { [folder]: { trust_level: "untrusted" } },
      mcp_servers: { [tools.name]: { command, args, default_tools_approval_mode: "approve", required: true } },
      ...(options.effort && { model_reasoning_effort: options.effort }),
    };
    const result = fields(
      await wire.request(options.session ? "thread/resume" : "thread/start", {
        ...(options.session && { threadId: options.session, excludeTurns: true }),
        ...(options.model && { model: options.model }),
        cwd: folder,
        approvalPolicy: options.permissions === "allow" ? "never" : "untrusted",
        approvalsReviewer: "user",
        sandbox: "danger-full-access",
        config,
      }),
    );
    session = text(fields(result.thread).id) ?? "";
    if (!sessionId.test(session)) throw new Error("Codex didn't return a session.");
    model = text(result.model);
    ready();
  } catch (error) {
    cli.kill();
    await over;
    throw error;
  }

  return {
    events: said.stream,
    async send(text, id) {
      ++sending;
      try {
        await wire.request("turn/start", { threadId: session, clientUserMessageId: uuidOf(id), input: [{ type: "text", text, text_elements: [] }] });
      } catch {
        // Spool already says it was handed over. Ending the process leaves the turn unclear.
        if (open) cli.kill();
      } finally {
        --sending;
      }
    },
    decide(id, allow) {
      const ask = asks.get(id);
      if (!open || !ask || ask.decision) return Promise.resolve({ taken: false });
      const { promise, resolve } = Promise.withResolvers<{ taken: boolean }>();
      ask.decision = { allow, taken: resolve };
      show({ ...ask.activity, status: allow ? "done" : "failed", end: Date.now(), result: allow ? "You allowed it." : "You refused it." });
      answer(ask.request, allow);
      return promise;
    },
    async interrupt() {
      if (!current || !open) return;
      interrupted = true;
      await wire.request("turn/interrupt", { threadId: session, turnId: current }).catch(() => {});
    },
    saved(message) {
      return rollout(session, uuidOf(message));
    },
    async close() {
      if (open) cli.closeInput();
      if (!(await Promise.race([over.then(() => true), Bun.sleep(10_000).then(() => false)]))) cli.kill();
      await over;
    },
  };
}

function resetAt(snapshots: unknown[]): number | undefined {
  const times = snapshots.flatMap((one) => {
    const state = fields(one);
    return [state.primary, state.secondary].flatMap((window) => {
      const { usedPercent, resetsAt } = fields(window);
      return typeof usedPercent === "number" && usedPercent >= 100 && typeof resetsAt === "number" && resetsAt * 1000 > Date.now() ? [resetsAt * 1000] : [];
    });
  });
  return times.length ? Math.max(...times) : undefined;
}

function ending(turn: Record<string, unknown>): Pick<End, "how" | "reason"> {
  if (turn.status === "completed") return { how: "normal" };
  if (turn.status === "interrupted") return { how: "error", reason: "It was interrupted." };
  const error = fields(turn.error);
  const tag = text(error.codexErrorInfo) ?? Object.keys(fields(error.codexErrorInfo))[0];
  const status = tag && fields(fields(error.codexErrorInfo)[tag]).httpStatusCode;
  if (tag === "usageLimitExceeded") return { how: "quota" };
  if (tag === "unauthorized" || status === 401) return { how: "sign_in", reason: "Sign in to Codex again." };
  if (tag === "serverOverloaded" || tag === "rateLimitExceeded" || status === 429 || status === 503 || status === 529) return { how: "error", reason: "Codex is busy. Try again later." };
  if (tag && ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"].includes(tag) && !status)
    return { how: "error", reason: "Codex couldn't reach its provider." };
  return { how: "error", reason: "Codex couldn't finish the turn." };
}
