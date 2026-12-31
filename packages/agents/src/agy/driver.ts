// Talks to the Antigravity CLI in the Agent Client Protocol (`agy acp`). What it does was seen in
// M0 and with a fake provider, version 1.6.4.

import { randomUUID } from "node:crypto";
import { extname, join } from "node:path";
import {
  type Activity,
  type AskId,
  id as idType,
  isMemoryRead,
  MEMORY_FOLDER,
  ok,
  refuse,
  type SessionCheck,
} from "@runvo/core";
import { AGENT_HOMES } from "@runvo/protocol";
import { short as clip, title as heading } from "../claude/activity";
import { queue } from "../claude/driver";
import { linesOf, parse } from "../claude/messages";
import type { AgentDriver, AgentSession, Said, StartOptions } from "../interfaces";
import { checkFile, unreadableSession } from "../saved";
import { describeCall, permissionText } from "./activity";
import { ended, type Message, message, opened, type ToolCall, type Update } from "./messages";

/**
 * An empty folder in the image that belongs to root. agy runs the hooks and tool servers of the
 * folder it starts in without asking (M0).
 */
const START = "/opt/runvo/start";
/** Its own question tool only writes the question into the conversation and ends the turn. */
const OWN_QUESTION = "ask_question";

/** Updates that say nothing for the activity view. */
const QUIET = [
  "user_message_chunk",
  "available_commands_update",
  "config_option_update",
  "current_mode_update",
  "session_info_update",
  "usage_update",
];

const NOT_SIGNED_IN = -32_000;
/** How long the CLI may take to end once nothing goes on in it. */
const LAST_WORDS = 10_000;
/** How long its output is still read once it has ended: something else may hold it open. */
const LAST_READING = 2_000;
/** How long `agy usage` may take to say when the quota comes back. */
const ASKING = 15_000;
const LARGEST_RULES = 64 * 1024;

// A refused call ends agy's turn without a word (M0), and it isn't told why. So the driver goes on
// with one of these in the same turn.
const REFUSED = "The owner refused that permission. Continue without it.";

const TOO_LARGE =
  "That request is too large to show to the owner, who must see all of it (at most 32 KB). It was refused. Do it in smaller parts.";

const NOBODY_SEES =
  "Nobody sees that question. If you need the owner's answer, ask with the tool ask_human. Otherwise go on.";

const env = AGENT_HOMES.agy?.env ?? {};
const askId = idType<"ask">();
type End = Extract<Said, { is: "turn_ended" }>;
type Call = { activity: Activity; open: boolean };

type Ask = {
  request: string | number;
  options: { optionId: string; kind: string }[];
  tool: string;
  activity: Activity;
  answered?: { allow: boolean; tell(taken: boolean): void };
};

/** What agy says in pieces, until it is whole. */
type Speech = {
  activity?: Activity;
  emittedAt?: number;
  kind: "message" | "thinking";
  id: string | undefined;
  text: string;
};

class Failed extends Error {
  constructor(
    readonly code: number,
    text: string,
  ) {
    super(text);
  }
}

const isSignIn = (error: Error) => error instanceof Failed && error.code === NOT_SIGNED_IN;

export const agy: AgentDriver = {
  agent: "agy",
  async start(options) {
    if (
      options.session &&
      !(await inspect(options, options.session, options.sessionCheck ?? { turns: [] }))
    )
      return unreadableSession();
    return !options.explainer && !options.noProviderWebSearch && (options.tools || options.main)
      ? ok(conversation(options))
      : refuse("invalid", "Antigravity needs its web search and cannot run as an explainer.");
  },
};

function conversation(options: StartOptions): AgentSession {
  const title = options.main ? (text: string) => text : heading;
  const short = options.main ? (value: unknown) => value : clip;
  const describe = (name: string, input: unknown) => describeCall(name, input, title);
  const { tools } = options;
  const [command = "", ...args] = tools?.command ?? [];
  const notes = [options.memoryIndex, options.knowledgeNotes].filter(Boolean).join("\n\n");
  const ownTool = `mcp_${tools?.name}_`;
  let wanted = options.model && [options.model, options.effort].filter(Boolean).join("-");
  const cli = options.spawn(
    ["agy", "acp", ...(options.memoryIndex ? ["--add-dir", MEMORY_FOLDER] : [])],
    { cwd: START, env },
  );
  const said = queue<Said>();
  let session = options.session;
  /** Until the conversation is open, agy only tells the old one again. */
  let isOpen = false;
  let working = false;
  let open = true;
  let lastWords = "";
  let indexSent = false;
  /** The conversation has had its first message, with what agy must know about the project. */
  let briefed = false;
  let modelSet = !wanted;
  let speech: Speech | undefined;
  let number = 0;
  const answers = new Map<
    number,
    { resolve(result: unknown): void; reject(error: Failed): void }
  >();
  const asks = new Map<AskId, Ask>();
  const completed = new Map<string, SessionCheck["turns"][number]>();
  let turn = newTurn();

  const write = (value: object) => cli.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
  const request = (method: string, params: object) => {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    answers.set(++number, { resolve, reject });
    write({ id: number, method, params });
    return promise;
  };

  const show = (activity: Activity, savedCall?: string) =>
    said.push({ is: "activity", activity: { ...activity }, ...(savedCall && { savedCall }) });

  const once = (kind: Activity["kind"], name: string, more: Partial<Activity> = {}) => {
    const now = Date.now();
    show({
      id: randomUUID(),
      kind,
      status: "done",
      title: title(name),
      begin: now,
      end: now,
      ...more,
    });
  };

  const choose = (ask: Pick<Ask, "request" | "options">, allow: boolean) => {
    const optionId = ask.options.find(
      (one) => one.kind === (allow ? "allow_once" : "reject_once"),
    )?.optionId;
    write({
      id: ask.request,
      result: { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } },
    });
  };

  function end(
    how: End["how"],
    more: Pick<End, "until" | "reason" | "text" | "cutOff" | "promptRefused" | "couldntCheck"> = {},
  ) {
    for (const [id, ask] of asks) if (!ask.answered?.allow) settle(id);
    // What you allowed and what never told its end isn't settled: its call is in `open`, and nobody
    // knows what became of it.
    for (const ask of asks.values()) ask.answered?.tell(false);
    asks.clear();
    const calls = [...turn.calls.values()];
    const open = calls.filter((call) => call.open);
    for (const { activity } of open)
      show({
        ...activity,
        status: "failed",
        end: Date.now(),
        result: "It gave no result before the turn ended.",
      });
    working = false;
    const nativeTurn = turn.prompts ? String(turn.prompts) : undefined;
    if (turn.message)
      completed.set(turn.message, { message: turn.message, ended: !more.cutOff, nativeTurn });
    said.push({
      is: "turn_ended",
      how,
      ...(nativeTurn && { nativeTurn }),
      ...more,
      calls: {
        total: calls.length,
        open: open.map((call) => call.activity.title),
        failed: calls
          .filter(
            (call) =>
              !call.open &&
              call.activity.status === "failed" &&
              !turn.refused.has(call.activity.id),
          )
          .map((call) => call.activity.title),
      },
    });
  }

  function settle(id: AskId, taken = false) {
    const ask = asks.get(id);
    if (!ask) return;
    asks.delete(id);
    if (!ask.answered)
      show({
        ...ask.activity,
        status: "failed",
        end: Date.now(),
        result: "Closed without an answer.",
      });
    ask.answered?.tell(taken);
    said.push({ is: "settled", ask: id });
  }

  function onSpeech(kind: Speech["kind"], { messageId, content }: Update) {
    const text: unknown =
      typeof content === "object" && content !== null ? Reflect.get(content, "text") : undefined;
    if (typeof text !== "string") return;
    if (speech?.kind !== kind || speech.id !== messageId) finishSpeech();
    speech ??= { kind, id: messageId, text: "" };
    const current = speech;
    current.text += text;
    if (!options.main || kind !== "message" || !messageId) return;
    if (!current.activity && (!current.text.trim() || current.text.trimStart().startsWith("⚠")))
      return;
    const now = Date.now();
    const previous = current.activity;
    // The spool stores snapshots. Space them further apart as the answer grows.
    if (
      previous &&
      (now - (current.emittedAt ?? previous.begin) < 180 ||
        current.text.length - String(previous.result).length < current.text.length / 16)
    )
      return;
    current.activity = {
      id: previous?.id ?? randomUUID(),
      kind,
      status: "running",
      title: "Writing",
      begin: previous?.begin ?? now,
      result: current.text,
    };
    current.emittedAt = now;
    show(current.activity);
  }

  function finishSpeech() {
    if (!speech) return;
    const { kind, id, text, activity } = speech;
    speech = undefined;
    // An error comes as if the agent had said it, always in this form.
    const problem = kind === "message" ? /^\n⚠ ([\s\S]+)\n$/.exec(text)?.[1] : undefined;
    turn.problem = problem;
    if (problem) return once("error", problem, { status: "failed" });
    if (activity)
      show({ ...activity, status: "done", end: Date.now(), title: "Message", result: text.trim() });
    if (!text.trim()) return;
    // Without an id it isn't from the agent, but its own question tool.
    if (kind === "message" && id) {
      turn.text = text.trim();
      turn.tell = undefined;
    }
    if (!activity) once(kind, text, { result: short(text.trim()) });
  }

  const isOurs = ({ name = "", args }: ToolCall) =>
    !!tools &&
    (name.startsWith(ownTool) ||
      (name === "call_mcp_tool" &&
        typeof args === "object" &&
        args !== null &&
        Reflect.get(args, "ServerName") === tools.name));

  function onCall(from: ToolCall) {
    const { toolCallId: id, name = from.kind ?? "tool" } = from;
    if (!id) return;
    finishSpeech();
    turn.problem = undefined;
    let call = turn.calls.get(id) ?? turn.others.get(id);
    if (!call) {
      const other = isOurs(from) || name === OWN_QUESTION;
      if (name === OWN_QUESTION)
        turn.tell = options.main ? NOBODY_SEES.replace("ask_human", "ask_owner") : NOBODY_SEES;
      const nameOfTool = name.startsWith(ownTool)
        ? name.slice(ownTool.length)
        : typeof from.args === "object" && from.args !== null
          ? Reflect.get(from.args, "ToolName")
          : undefined;
      const runvo =
        isOurs(from) && typeof nameOfTool === "string" && nameOfTool.startsWith("runvo_");
      const remember =
        isOurs(from) &&
        typeof nameOfTool === "string" &&
        !runvo &&
        nameOfTool !== "ask_human" &&
        nameOfTool !== "ask_owner";
      const about = remember
        ? {
            kind: "memory" as const,
            title: typeof nameOfTool === "string" ? nameOfTool : "Knowledge",
          }
        : runvo
          ? { kind: "mcp_call" as const, title: nameOfTool }
          : other
            ? { kind: "question" as const, title: describe("question", from.args).title }
            : describe(name, from.args);
      call = {
        activity: {
          id,
          ...about,
          status: "running",
          begin: Date.now(),
          ...(!remember && {
            input: short(
              runvo && name === "call_mcp_tool"
                ? Reflect.get(Object(from.args), "Arguments")
                : from.args,
            ),
          }),
        },
        open: true,
      };
      (other ? turn.others : turn.calls).set(id, call);
      show(call.activity);
    }
    if (from.status === "pending") return;
    const isOver = from.status === "completed" || from.status === "failed";
    if (isOver && call.open) {
      const code: unknown =
        typeof from.rawOutput === "object" && from.rawOutput !== null
          ? Reflect.get(from.rawOutput, "exit_code")
          : undefined;
      const output: unknown =
        code === undefined ? from.rawOutput : Reflect.get(Object(from.rawOutput), "output");
      call.open = false;
      call.activity = {
        ...call.activity,
        status: from.status === "failed" || (code !== undefined && code !== 0) ? "failed" : "done",
        end: Date.now(),
        result: short(output),
      };
      show(call.activity, from.rawOutput != null ? id : undefined);
    }
    for (const [ask, { tool, answered }] of asks) {
      if (tool !== id) continue;
      // It goes on with the call, so it has our answer. What you allowed is over only with its
      // result (agent.model.ts), so that a crash until then is noticed.
      if (answered) answered.tell(true);
      if (isOver || (answered && !answered.allow)) settle(ask, true);
    }
  }

  function onPermission(from: Message) {
    const { toolCall: call, options: choices = [] } = from.params ?? {};
    if (from.id === undefined) return;
    if (!call?.toolCallId || !call.name)
      return choose({ request: from.id, options: choices }, false);
    onCall({ ...call, status: "pending" });
    const ask = { request: from.id, options: choices, tool: call.toolCallId };
    if (call.name === OWN_QUESTION) return choose(ask, false);
    const path: unknown =
      typeof call.args === "object" && call.args !== null
        ? (Reflect.get(call.args, "AbsolutePath") ??
          Reflect.get(call.args, "DirectoryPath") ??
          Reflect.get(call.args, "Path"))
        : undefined;
    const readMemory = options.memoryIndex && isMemoryRead(call.name, path);
    if (options.permissions === "allow" || isOurs(call) || readMemory) return choose(ask, true);
    const text = permissionText(call.name, call.args);
    const id = askId.parse(Bun.randomUUIDv7());
    const activity: Activity = {
      id,
      kind: "permission",
      status: "running",
      title: title(text ?? describe(call.name, call.args).title),
      begin: Date.now(),
      input: short(call.args),
      parent: call.toolCallId,
    };
    if (text === undefined) {
      turn.refused.add(call.toolCallId);
      turn.tell = TOO_LARGE;
      show({ ...activity, status: "failed", end: Date.now(), result: TOO_LARGE });
      return choose(ask, false);
    }
    asks.set(id, { ...ask, activity });
    show(activity);
    said.push({ is: "asks", ask: id, kind: "permission", text });
  }

  function on(from: Message) {
    if (!open) return;
    if (from.method === undefined) {
      const answer = answers.get(Number(from.id));
      answers.delete(Number(from.id));
      return from.error
        ? answer?.reject(new Failed(from.error.code, from.error.message))
        : answer?.resolve(from.result);
    }
    const { update } = from.params ?? {};
    if (update && !isOpen) {
      if (update.sessionUpdate === "user_message_chunk") briefed = true;
      return;
    }
    const isWork =
      from.method === "session/request_permission" || update?.sessionUpdate === "tool_call";
    if (isWork && !working) {
      // M0 never saw it. Nothing would tell the end of such a turn, so it is cut off here, and you
      // decide how to go on.
      open = false;
      working = true;
      turn = newTurn();
      said.push({ is: "began_by_itself" });
      cli.kill();
      return;
    }
    if (from.method === "session/request_permission") return onPermission(from);
    if (update?.sessionUpdate === "agent_message_chunk") return onSpeech("message", update);
    if (update?.sessionUpdate === "agent_thought_chunk") return onSpeech("thinking", update);
    if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update")
      return onCall(update);
    if (from.id !== undefined)
      write({ id: from.id, error: { code: -32_601, message: "Runvo doesn't support this." } });
    if (!update || !QUIET.includes(update.sessionUpdate))
      once("unknown", `Antigravity: ${update?.sessionUpdate ?? from.method}`, {
        result: short(from.params),
      });
  }

  async function read() {
    for await (const line of linesOf(cli.output)) {
      if (!line.trim()) continue;
      const whole = message.safeParse(parse(line));
      if (whole.success) on(whole.data);
      else
        once("unknown", "Antigravity said something that can't be read", { result: short(line) });
    }
  }

  async function listen() {
    const reading = Promise.all([read(), listenToErrors()]);
    const code = await cli.exited;
    await Promise.race([reading, Bun.sleep(LAST_READING)]);
    open = false;
    finishSpeech();
    const reason = `Antigravity ended in the middle of its work (code ${code}).${lastWords && ` ${lastWords}`}`;
    if (working && turn.interrupted) end("error", { reason, cutOff: true });
    else if (working) once("error", reason, { status: "failed" });
    else if (code)
      once("error", `Antigravity ended (code ${code}). ${lastWords}`, { status: "failed" });
    said.close();
  }

  async function listenToErrors() {
    for await (const line of linesOf(cli.errors)) {
      if (!options.main) console.error(line);
      // The rest is its log, where every line begins with a letter and the date.
      if (line.trim() && !/^[IWEF]\d{4} /.test(line)) lastWords = title(line);
    }
  }
  const over = listen();

  async function openConversation() {
    const about = {
      cwd: START,
      mcpServers: tools ? [{ name: tools.name, command, args, env: [] }] : [],
      // Otherwise the agent only finds our tool if it looks for it.
      ...(tools && { _meta: { antigravity: { eagerMcpServers: [tools.name] } } }),
    };
    const found = opened.safeParse(
      await request(
        session ? "session/load" : "session/new",
        session ? { ...about, sessionId: session } : about,
      ),
    ).data;
    session ??= found?.sessionId;
    isOpen = true;
    // ACP can expose only the model-and-level ids, even when the owner leaves reasoning at the CLI
    // default.
    if (
      wanted &&
      !options.effort &&
      found?.models &&
      !found.models.availableModels.some(({ modelId }) => modelId === wanted)
    ) {
      const variants = found.models.availableModels.filter(({ modelId }) =>
        modelId.startsWith(`${wanted}-`),
      );
      wanted =
        variants.find(({ modelId }) => modelId === found.models?.currentModelId)?.modelId ??
        variants[0]?.modelId ??
        wanted;
    }
    const model = wanted || found?.models?.currentModelId;
    said.push({ is: "ready", ...(session && { session }), ...(model && { model }) });
  }

  async function begin() {
    await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "runvo", version: "1" },
    });
    await openConversation();
  }
  begin().catch((error: Error) => {
    // Only a turn can wait for a sign-in, so the first one tries again and says so.
    if (isSignIn(error)) return said.push({ is: "ready", ...(session && { session }) });
    once("error", `Antigravity can't open the conversation: ${error.message}`, {
      status: "failed",
    });
    cli.closeInput();
  });

  /** One of our small programs, or a CLI command, as the agent's user. */
  async function ask(
    command: string[],
    cwd: string,
  ): Promise<{ output: string; errors: string; code: number }> {
    const asked = options.spawn(command, { cwd, env });
    asked.closeInput();
    const tooLong = setTimeout(asked.kill, ASKING);
    const [output, errors, code] = await Promise.all([
      Array.fromAsync(asked.output),
      Array.fromAsync(asked.errors),
      asked.exited,
    ]);
    clearTimeout(tooLong);
    return {
      output: Buffer.concat(output).toString("utf8"),
      errors: Buffer.concat(errors).toString("utf8"),
      code,
    };
  }

  /** What agy would read by itself if it started in the project. */
  async function briefing(): Promise<string> {
    const script = `for f in AGENTS.md GEMINI.md; do if [ -f "$f" ] && [ ! -L "$f" ]; then printf '\\n%s:\\n' "$f"; cat "$f"; fi; done | head -c ${LARGEST_RULES + 1}`;
    const { output } = await ask(["sh", "-c", script], options.folder);
    const rules =
      Buffer.byteLength(output) > LARGEST_RULES
        ? `${Buffer.from(output).subarray(0, LARGEST_RULES).toString("utf8")}\n[cut here: only the first 64 KB]`
        : output;
    return [
      `The project is in ${options.folder}. Work there, although you start in another folder: begin every shell command with \`cd ${options.folder} && \`, and give whole paths to your file tools.`,
      `If you need an answer from the owner, ask with the tool ${options.main ? "ask_owner" : "ask_human"}, never with ${OWN_QUESTION}.`,
      ...(rules.trim()
        ? [
            `These are the project's own rules for agents. Follow them.\n<project-rules>${rules}\n</project-rules>`,
          ]
        : []),
      ...(notes ? [notes] : []),
      "Your task:",
    ].join("\n\n");
  }

  /** When the quota comes back: agy leaves that out of its error. */
  async function quotaReset(): Promise<number | undefined> {
    const { output } = await ask(["agy", "usage"], START);
    const isGemini = !/^(claude|gpt)/.test(wanted || "gemini");
    const resets = output.split("\n").flatMap((line) => {
      const [group = "", , left, at = ""] = line.split("\t");
      return left === "0%" && group.startsWith("Gemini") === isGemini ? [Date.parse(at)] : [];
    });
    const last = Math.max(...resets.filter(Number.isFinite));
    return Number.isFinite(last) ? last : undefined;
  }

  async function prompt(text: string) {
    const result = ended.parse(
      await request("session/prompt", { sessionId: session, prompt: [{ type: "text", text }] }),
    );
    finishSpeech();
    const { usage } = result;
    if (usage)
      once(
        "usage",
        `${(usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0)} tokens read, ${usage.outputTokens ?? 0} written`,
        { result: usage },
      );
    return result.stopReason;
  }

  async function work(text: string, id: string) {
    if (!isOpen) await openConversation();
    if (wanted && !modelSet) {
      await request("session/set_model", { sessionId: session, modelId: wanted }).catch(
        (error: Error) => {
          throw new Error(
            `${error.message}. Either this login can't use that model, or there was no connection to the provider.`,
          );
        },
      );
      modelSet = true;
    }
    // Our id comes first, so that `saved` finds the message, and so that a text with "/" at its
    // beginning is no command.
    const mark = `[message ${id}]\n\n`;
    const intro = briefed ? (indexSent ? undefined : notes) : await briefing();
    let next: string | undefined = intro ? `${intro}\n\n${text}` : text;
    let stopReason = "cancelled";
    while (next && !turn.interrupted) {
      briefed = true;
      indexSent = true;
      turn.tell = undefined;
      turn.submitted = true;
      stopReason = await prompt(mark + next);
      turn.prompts++;
      next = stopReason === "end_turn" && !turn.problem ? turn.tell : undefined;
    }
    const said = turn.text ? { text: turn.text } : {};
    const { problem } = turn;
    if (problem && /\bcode 401\b|UNAUTHENTICATED|not (signed|logged) in/i.test(problem))
      return end("sign_in", { ...said, reason: problem });
    if (problem && /exhausted your quota/i.test(problem)) {
      const until = await quotaReset();
      return end("quota", { ...said, reason: problem, ...(until && { until }) });
    }
    if (problem)
      return end("error", {
        ...said,
        ...(/\b(?:code (?:429|50[0234]|529)|UNAVAILABLE|DEADLINE_EXCEEDED|ECONNREFUSED|ECONNRESET|ETIMEDOUT)\b/i.test(
          problem,
        ) && { couldntCheck: true as const }),
        reason: /plan model not specified/.test(problem)
          ? "Antigravity got no models. Maybe there was no connection to the provider."
          : problem,
      });
    if (stopReason === "end_turn" && !next) return end("normal", said);
    end("error", {
      ...said,
      reason:
        stopReason === "cancelled" || turn.interrupted
          ? "It was interrupted."
          : `Antigravity stopped: ${stopReason}.`,
    });
  }

  return {
    events: said.values,
    async send(text, id) {
      const sending = newTurn();
      sending.message = id;
      turn = sending;
      working = true;
      work(text, id).catch(async (error: Error) => {
        finishSpeech();
        // agy says the same when it can't renew the login because there is no connection.
        const offline =
          isSignIn(error) &&
          (await ask(["agy", "login", "--status"], START)).errors.includes(
            "could not verify saved credentials",
          );
        const reason = offline
          ? "Antigravity couldn't check its login. Maybe there was no connection to the provider."
          : error.message;
        if (!open || turn !== sending) return;
        const promptRefused =
          !turn.submitted ||
          (isSignIn(error) && !turn.prompts && !turn.calls.size && !turn.others.size && !turn.text);
        end(isSignIn(error) && !offline ? "sign_in" : "error", {
          ...(turn.text && { text: turn.text }),
          reason,
          ...(promptRefused ? { promptRefused: true } : { cutOff: true }),
        });
      });
    },
    decide(id, allow) {
      const ask = asks.get(id);
      if (!ask || ask.answered || !open) return Promise.resolve({ taken: false });
      const { promise, resolve } = Promise.withResolvers<{ taken: boolean }>();
      ask.answered = { allow, tell: (taken) => resolve({ taken }) };
      if (!allow) {
        turn.refused.add(ask.tool);
        turn.tell = REFUSED;
      }
      show({
        ...ask.activity,
        status: allow ? "done" : "failed",
        end: Date.now(),
        result: allow ? "You allowed it." : "You refused it.",
      });
      choose(ask, allow);
      return promise;
    },
    async interrupt() {
      turn.interrupted = true;
      if (open) write({ method: "session/cancel", params: { sessionId: session } });
    },
    saved(id) {
      return session
        ? inspect(options, session, { turns: [completed.get(id) ?? { message: id, ended: true }] })
        : Promise.resolve(false);
    },
    async close() {
      if (open) cli.closeInput();
      while (
        !(await Promise.race([over.then(() => true), Bun.sleep(LAST_WORDS).then(() => false)]))
      )
        if (!working) cli.kill();
    },
  };
}

/**
 * `others` are questions: they are neither counted nor in doubt. `tell` is what agy must hear
 * before its turn is really over.
 */
type Turn = {
  calls: Map<string, Call>;
  others: Map<string, Call>;
  refused: Set<string>;
  interrupted?: true;
  text?: string;
  problem?: string;
  tell?: string;
  message?: string;
  submitted?: true;
  prompts: number;
};

const newTurn = (): Turn => ({
  calls: new Map(),
  others: new Map(),
  refused: new Set(),
  prompts: 0,
});

async function inspect(
  options: StartOptions,
  session: string,
  check: SessionCheck,
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(session)) return false;
  const program = join(import.meta.dir, `saved${extname(import.meta.path)}`);
  const code = await checkFile(
    options,
    [process.execPath, program, session],
    START,
    env,
    (reader) => {
      reader.write(JSON.stringify(check));
      reader.closeInput();
      return reader.exited;
    },
  );
  return code === 0;
}
