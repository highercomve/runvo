// Talks to Claude Code in its own language, stream-json. What it does was seen in M0 and with a
// fake provider, version 2.1.358.
import { createHash, randomUUID } from "node:crypto";
import {
  type Activity,
  type AskId,
  id as idType,
  isMemoryFile,
  ok,
  type SessionCheck,
} from "@runvo/core";
import { AGENT_HOMES } from "@runvo/protocol";
import { checkoutPath } from "../explainer";
import type { AgentDriver, AgentSession, Said, StartOptions } from "../interfaces";
import { checkFile, unreadableSession } from "../saved";
import { transcript } from "../transcript";
import { short as clip, describeCall, title as heading, permissionText } from "./activity";
import { type Block, greeting, linesOf, type Message, message, parse } from "./messages";

/** Its own question tool, and tools that start work later or by themselves. */
const OFF = [
  "AskUserQuestion",
  "ScheduleWakeup",
  "Monitor",
  "RemoteTrigger",
  "CronCreate",
  "CronDelete",
  "CronList",
];

/** Messages that say nothing for the activity view. */
const QUIET = [
  "command_lifecycle",
  "stream_event",
  "keep_alive",
  "tool_progress",
  "tool_use_summary",
  "auth_status",
  "prompt_suggestion",
  "control_response",
  "rate_limit_event",
];

const QUIET_SYSTEM = [
  "init",
  "ui_invalidate",
  "thinking_tokens",
  "status",
  "session_state_changed",
  "task_started",
  "task_progress",
  "task_updated",
  "task_notification",
];

/** How long the CLI may take to end once nothing goes on in it. */
const LAST_WORDS = 10_000;
/** How long its output is still read once it has ended: something else may hold it open. */
const LAST_READING = 2_000;

const TOO_LARGE =
  "This request is too large to show to the owner, who must see all of it (at most 32 KB). It was refused. Do it in smaller parts.";

const env = AGENT_HOMES.claude?.env ?? {};
const askId = idType<"ask">();
type End = Extract<Said, { is: "turn_ended" }>;
type Call = { activity: Activity; open: boolean };

type Ask = {
  request: string;
  tool?: string;
  input: unknown;
  activity: Activity;
  answered?: { allow: boolean; tell(taken: boolean): void };
};

/** Claude Code wants a UUID for each message; the same message always gets the same one. */
const uuidOf = (id: string): string => {
  const hex = createHash("sha256").update(id).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export const claude: AgentDriver = {
  agent: "claude",
  async start(options) {
    if (
      options.session &&
      !(await inspect(options, options.session, options.sessionCheck ?? { turns: [] }))
    )
      return unreadableSession();
    return ok(conversation(options));
  },
};

function conversation(options: StartOptions): AgentSession {
  const title = options.main ? (text: string) => text : heading;
  const short = options.main ? (value: unknown) => value : clip;
  const describe = (name: string, input: unknown) => describeCall(name, input, title);
  const session = options.session ?? randomUUID();
  const notes = [options.memoryIndex, options.knowledgeNotes].filter(Boolean).join("\n\n");
  const ownTool = options.tools && `mcp__${options.tools.name}__`;
  const [command = "", ...args] = options.tools?.command ?? [];
  const mcpServers = options.tools ? { [options.tools.name]: { command, args } } : {};
  const cli = options.spawn(
    [
      ...[
        "claude",
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--replay-user-messages",
      ],
      ...(options.main ? ["--include-partial-messages"] : []),
      // Only our settings count, at every start (M0: the managed settings alone aren't enough). In
      // "allow" the answer comes from below.
      ...["--permission-prompt-tool", "stdio", "--setting-sources", "", "--strict-mcp-config"],
      ...[
        "--mcp-config",
        JSON.stringify({ mcpServers }),
        "--disallowedTools",
        [
          ...OFF,
          ...(options.explainer || options.noProviderWebSearch ? ["WebSearch", "WebFetch"] : []),
          ...(options.explainer ? ["mcp__*"] : []),
        ].join(","),
      ],
      ...(options.explainer
        ? [
            "--disable-slash-commands",
            "--permission-mode",
            "default",
            "--tools",
            options.learner ? "" : "Read,Grep,Glob",
          ]
        : []),
      ...(notes ? ["--append-system-prompt", notes] : []),
      ...(options.model ? ["--model", options.model] : []),
      ...(options.effort ? ["--effort", options.effort] : []),
      ...(options.session ? ["--resume", session] : ["--session-id", session]),
    ],
    {
      cwd: options.folder,
      env: options.explainer ? { ...env, CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" } : env,
    },
  );
  const said = queue<Said>();
  let ready = false;
  let working = false;
  let open = true;
  let lastWords = "";
  /**
   * Messages whose turn hasn't ended. That the CLI repeats one says only that it has it, maybe
   * while it works on something else.
   */
  const waiting = new Map<string, string>();
  const asks = new Map<AskId, Ask>();
  const completed = new Map<string, SessionCheck["turns"][number]>();
  let turn = newTurn();
  const partial = new Map<number, { activity: Activity; emitted: number }>();
  /**
   * What goes on after its call has given a result, also after the turn, until the CLI tells its
   * end.
   */
  const background = new Map<string, Activity>();

  const write = (value: unknown) => cli.write(`${JSON.stringify(value)}\n`);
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

  const answer = (request: string, response: object) =>
    write({
      type: "control_response",
      response: { subtype: "success", request_id: request, response },
    });
  const allowed = (input: unknown) => ({ behavior: "allow", updatedInput: input });

  function begin() {
    if (working) return;
    working = true;
    turn = newTurn();
    said.push({ is: "began_by_itself" });
  }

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
    const nativeTurn = more.cutOff
      ? undefined
      : (turn.entry ?? (turn.interrupted ? "interrupted" : "empty"));
    for (const [uuid, message] of waiting)
      completed.set(uuid, { message, ended: !more.cutOff, nativeTurn });
    waiting.clear();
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

  function onPart(part: Block, from: Message) {
    const parent = from.parent_tool_use_id;
    const child = parent ? { parent } : {};
    if (part.type === "text") {
      // The stream numbers the blocks of the whole answer, but a message holds only one of them.
      // They end in the order they began.
      const [index, draft] = (!parent && partial.entries().next().value) || [];
      if (index !== undefined) partial.delete(index);
      if (!part.text) return;
      if (from.is_api_error_message)
        return once("error", part.text, { ...child, status: "failed" });
      if (!parent) turn.text = part.text;
      if (draft)
        show({ ...draft.activity, status: "done", end: Date.now(), result: short(part.text) });
      else once("message", part.text, { ...child, result: short(part.text) });
    } else if (part.type === "thinking") {
      if (part.thinking)
        once("thinking", part.thinking, { ...child, result: short(part.thinking) });
    } else if (part.type === "tool_use" && part.id && part.name) {
      const mine = ownTool !== undefined && part.name.startsWith(ownTool);
      const tool = mine ? part.name.slice(ownTool?.length) : part.name;
      const runvo = mine && tool.startsWith("runvo_");
      const remember = mine && !runvo && tool !== "ask_human" && tool !== "ask_owner";
      const about = remember
        ? { kind: "memory" as const, title: part.name.slice(ownTool?.length) }
        : runvo
          ? { kind: "mcp_call" as const, title: tool }
          : mine
            ? { kind: "question" as const, title: describe("question", part.input).title }
            : describe(part.name, part.input);
      const activity: Activity = {
        id: part.id,
        ...child,
        ...about,
        status: "running",
        begin: Date.now(),
        ...(!remember && { input: short(part.input) }),
      };
      (mine ? turn.ours : turn.calls).set(part.id, { activity, open: true });
      show(activity);
    } else once("unknown", `Claude Code: ${part.type}`, { ...child, result: short(part) });
  }

  function onResult(part: Block) {
    const id = part.tool_use_id;
    const call = id ? (turn.calls.get(id) ?? turn.ours.get(id)) : undefined;
    if (!id || !call) return;
    call.open = false;
    call.activity = {
      ...call.activity,
      status: part.is_error ? "failed" : "done",
      end: Date.now(),
      result: short(part.content),
    };
    if (
      options.main &&
      !part.is_error &&
      field(call.activity.input, "run_in_background") === true
    ) {
      call.activity = { ...call.activity, status: "running", end: undefined };
      background.set(id, call.activity);
    }
    show(call.activity, call.activity.parent ? `subagent:${id}` : id);
    for (const [ask, { tool }] of asks) if (tool === id) settle(ask, true);
  }

  function onBackgroundEnd({ tool_use_id: id = "", status, summary }: Message) {
    const activity = background.get(id);
    if (!activity) return;
    background.delete(id);
    show({
      ...activity,
      status: status === "completed" ? "done" : "failed",
      end: Date.now(),
      ...(summary && { result: short(summary) }),
    });
  }

  function checkoutTool(name: unknown, input: unknown) {
    if (
      typeof input !== "object" ||
      input === null ||
      (name !== "Read" && name !== "Grep" && name !== "Glob")
    )
      return undefined;
    const key = name === "Read" ? "file_path" : "path";
    const path = checkoutPath(options.explainerWorkspace, Reflect.get(input, key));
    const pattern = Reflect.get(input, "pattern");
    if (
      !path ||
      (name === "Glob" &&
        (typeof pattern !== "string" ||
          pattern.startsWith("/") ||
          pattern.includes("..") ||
          pattern.includes("~")))
    )
      return undefined;
    return { ...input, [key]: path };
  }

  function onPermission(from: Message) {
    const { request, request_id: id } = from;
    if (!id) return;
    if (
      options.explainer &&
      request?.subtype === "hook_callback" &&
      request.callback_id === "checkout"
    ) {
      const input = request.input;
      const updatedInput =
        typeof input === "object" &&
        input !== null &&
        checkoutTool(Reflect.get(input, "tool_name"), Reflect.get(input, "tool_input"));
      return answer(id, {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          ...(updatedInput
            ? { permissionDecision: "allow", updatedInput }
            : {
                permissionDecision: "deny",
                permissionDecisionReason: "Only read and search in the checkout are allowed.",
              }),
        },
      });
    }
    if (request?.subtype !== "can_use_tool" || !request.tool_name) {
      write({
        type: "control_response",
        response: { subtype: "error", request_id: id, error: "Runvo doesn't support this." },
      });
      return once("unknown", `Claude Code asks: ${request?.subtype}`);
    }
    if (options.explainer) {
      const input = checkoutTool(request.tool_name, request.input);
      return answer(
        id,
        input
          ? allowed(input)
          : { behavior: "deny", message: "Only read and search in the checkout are allowed." },
      );
    }
    const readMemory =
      options.memoryIndex &&
      request.tool_name === "Read" &&
      typeof request.input === "object" &&
      request.input !== null &&
      isMemoryFile(Reflect.get(request.input, "file_path"));
    if (
      options.permissions === "allow" ||
      (ownTool && request.tool_name.startsWith(ownTool)) ||
      readMemory
    )
      return answer(id, allowed(request.input));
    begin();
    const text = permissionText(request.tool_name, request.input);
    const ask = askId.parse(Bun.randomUUIDv7());
    const activity: Activity = {
      id: ask,
      kind: "permission",
      status: "running",
      title: title(text ?? describe(request.tool_name, request.input).title),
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
      // What you allowed is over only with its result (agent.model.ts), so that a crash until then
      // is noticed.
      if (!ask.answered.allow || !ask.tool) settle(id, true);
    }
  }

  function onEnd(from: Message) {
    const reason = from.terminal_reason?.startsWith("aborted")
      ? "It was interrupted."
      : (from.result ??
        from.errors?.join(" ") ??
        "Claude Code reported an error without a reason.");
    if (from.is_error) lastWords = reason;
    // It can't load the conversation. No turn has begun, and it ends now.
    if (!ready) return;
    // The end of something that it had begun by itself just before our message came. The result of
    // a message always names it.
    if (waiting.size && !from.user_message_uuids?.some((uuid) => waiting.has(uuid))) return;
    begin();
    const { usage } = from;
    if (usage) {
      const read =
        (usage.input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0);
      once("usage", `${read} tokens read, ${usage.output_tokens ?? 0} written`, { result: usage });
    }
    const text = from.result || turn.text;
    if (!from.is_error) return end("normal", { ...(text && { text }) });
    const said = { reason, ...(turn.text && { text: turn.text }) };
    if (from.api_error_status === 401 || from.api_error === "no_credential")
      return end("sign_in", said);
    // A bare 429 is temporary overload. A subscription error may omit the reset.
    if (from.api_error_status === 429 && (turn.until || from.api_error === "usage_limit_reached"))
      return end("quota", { ...said, ...(turn.until && { until: turn.until }) });
    const status = from.api_error_status;
    end("error", {
      ...said,
      ...((status === 429 || (status !== undefined && status >= 500 && status < 600)) && {
        couldntCheck: true,
      }),
    });
  }

  function on(from: Message) {
    const parts = from.message?.content ?? [];
    switch (from.type) {
      case "stream_event": {
        if (!options.main || from.parent_tool_use_id) return;
        const event = from.event;
        const index = event?.index ?? 0;
        if (event?.type === "message_start") partial.clear();
        if (event?.type === "content_block_start" && event.content_block?.type === "text") {
          partial.set(index, {
            activity: {
              id: randomUUID(),
              kind: "message",
              title: "Message",
              status: "running",
              begin: Date.now(),
              result: "",
            },
            emitted: 0,
          });
        }
        const draft = partial.get(index);
        if (
          draft &&
          event?.type === "content_block_delta" &&
          event.delta?.type === "text_delta" &&
          event.delta.text
        ) {
          draft.activity.result = (String(draft.activity.result) + event.delta.text).slice(
            0,
            96_000,
          );
          const now = Date.now();
          if (now - draft.emitted >= 180) {
            draft.emitted = now;
            show(draft.activity);
          }
        }
        if (draft && event?.type === "content_block_stop") show(draft.activity);
        return;
      }
      case "assistant":
        begin();
        if (!from.parent_tool_use_id && from.uuid) turn.entry = from.uuid;
        for (const part of parts) onPart(part, from);
        return;
      case "user":
        if (from.isReplay) return;
        if (working && !from.parent_tool_use_id && from.uuid && !waiting.has(from.uuid))
          turn.entry = from.uuid;
        for (const part of parts) if (part.type === "tool_result") onResult(part);
        return;
      case "control_request":
        return onPermission(from);
      case "control_cancel_request":
        // What you allowed may run already: only its result or the end of the turn says more.
        for (const [id, ask] of asks)
          if (ask.request === from.request_id && !ask.answered?.allow) settle(id);
        return;
      case "control_response": {
        if (from.response?.request_id !== "initialize")
          return onTaken(from.response?.request_id ?? "");
        const models = greeting.safeParse(from.response.response).data?.models;
        const model =
          models?.find((one) => one.value === (options.model ?? "default"))?.resolvedModel ??
          options.model;
        ready = true;
        return said.push({ is: "ready", session, ...(model && { model }) });
      }
      case "rate_limit_event":
        if (from.rate_limit_info?.status === "rejected" && from.rate_limit_info.resetsAt)
          turn.until = from.rate_limit_info.resetsAt * 1000;
        return;
      case "result":
        return onEnd(from);
      case "system":
        // Every turn begins with it, also one that no message asked for.
        if (from.subtype === "init") return begin();
        if (from.subtype === "task_notification") return onBackgroundEnd(from);
        if (from.subtype === "api_retry")
          return once(
            "error",
            `The provider gave an error${from.error_status ? ` (${from.error_status})` : ""}. Claude Code tries again.`,
            { status: "failed" },
          );
        if (from.subtype && QUIET_SYSTEM.includes(from.subtype)) return;
    }
    if (!QUIET.includes(from.type))
      once("unknown", `Claude Code: ${from.type}${from.subtype ? ` ${from.subtype}` : ""}`, {
        result: short(from),
      });
  }

  async function read() {
    for await (const line of linesOf(cli.output)) {
      if (!line.trim()) continue;
      const whole = message.safeParse(parse(line));
      if (whole.success) on(whole.data);
      else
        once("unknown", "Claude Code said something that can't be read", { result: short(line) });
    }
  }

  async function listen() {
    const reading = Promise.all([read(), listenToErrors()]);
    const code = await cli.exited;
    await Promise.race([reading, Bun.sleep(LAST_READING)]);
    open = false;
    const reason = `Claude Code ended in the middle of its work (code ${code}).${lastWords && ` ${lastWords}`}`;
    if (working && turn.interrupted) end("error", { reason, cutOff: true });
    else if (working) once("error", reason, { status: "failed" });
    else if (code)
      once("error", `Claude Code ended (code ${code}). ${lastWords}`, { status: "failed" });
    said.close();
  }

  async function listenToErrors() {
    for await (const line of linesOf(cli.errors)) {
      if (!options.explainer && !options.main) console.error(line);
      if (line.trim()) lastWords = title(line);
    }
  }
  const over = listen();
  // Answered before the first message, so we know that it runs and which model it takes.
  write({
    type: "control_request",
    request_id: "initialize",
    request: {
      subtype: "initialize",
      ...(options.explainer && {
        hooks: { PreToolUse: [{ hookCallbackIds: ["checkout"], onFailure: "block" }] },
      }),
    },
  });

  return {
    events: said.values,
    async send(text, id, pictures = []) {
      const shown = pictures.map(({ type, bytes }) => ({
        type: "image",
        source: { type: "base64", media_type: type, data: Buffer.from(bytes).toString("base64") },
      }));
      const uuid = uuidOf(id);
      if (!working) turn = newTurn();
      working = true;
      waiting.set(uuid, id);
      write({
        type: "user",
        uuid,
        session_id: "",
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "text", text }, ...shown] },
      });
    },
    decide(id, allow) {
      const ask = asks.get(id);
      if (!ask || ask.answered || !open) return Promise.resolve({ taken: false });
      const { promise, resolve } = Promise.withResolvers<{ taken: boolean }>();
      ask.answered = { allow, tell: (taken) => resolve({ taken }) };
      if (!allow && ask.tool) turn.refused.add(ask.tool);
      show({
        ...ask.activity,
        status: allow ? "done" : "failed",
        end: Date.now(),
        result: allow ? "You allowed it." : "You refused it.",
      });
      answer(
        ask.request,
        allow ? allowed(ask.input) : { behavior: "deny", message: "The owner said no." },
      );
      return promise;
    },
    async interrupt() {
      turn.interrupted = true;
      if (open)
        write({
          type: "control_request",
          request_id: `interrupt-${randomUUID()}`,
          request: { subtype: "interrupt" },
        });
    },
    saved(id) {
      return inspect(
        options,
        session,
        { turns: [completed.get(uuidOf(id)) ?? { message: id, ended: true }] },
        true,
      );
    },
    async close() {
      if (open) cli.closeInput();
      // It may just have begun something by itself: that may end first.
      while (
        !(await Promise.race([over.then(() => true), Bun.sleep(LAST_WORDS).then(() => false)]))
      )
        if (!working) cli.kill();
    },
  };
}

/** `ours` are calls of our own tools: they are neither counted nor in doubt. */
type Turn = {
  calls: Map<string, Call>;
  ours: Map<string, Call>;
  refused: Set<string>;
  interrupted?: true;
  entry?: string;
  text?: string;
  until?: number;
};

const newTurn = (): Turn => ({ calls: new Map(), ours: new Map(), refused: new Set() });

async function inspect(
  options: StartOptions,
  session: string,
  check: SessionCheck,
  checkpoint = false,
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(session)) return false;
  const nested = check.call?.startsWith("subagent:") ?? false;
  const callId = nested ? check.call?.slice("subagent:".length) : check.call;
  const script =
    'f=$(find "$CLAUDE_CONFIG_DIR/projects" -type f -name "$0.jsonl" -print -quit) && [ -n "$f" ] && sync "$f" && cat "$f"' +
    (nested
      ? ` && find "\${f%.jsonl}/subagents" -type f -name "agent-*.jsonl" -exec sh -c 'sync "$@" && cat "$@"' sh {} +`
      : "");
  const turns = check.turns
    .filter(({ message, ended }) => message !== undefined || ended)
    .map((turn) => ({
      ...turn,
      uuid: turn.message === undefined ? undefined : uuidOf(turn.message),
    }));
  return (
    (await checkFile(
      options,
      ["sh", "-c", script, session],
      options.folder,
      env,
      async (reader) => {
        reader.closeInput();
        let next = 0;
        let seen = false;
        let call = false;
        let result = callId === undefined;
        for await (const entry of transcript(reader.output, {
          type: true,
          uuid: true,
          isMeta: true,
          isCompactSummary: true,
          isSidechain: true,
          message: {
            role: true,
            stop_reason: true,
            content: [
              { type: true, id: true, tool_use_id: true, text: true },
              (block) => {
                const type = field(block, "type");
                if (type === "text")
                  return interruptedText(field(block, "text")) ? "interrupted" : "text";
                if (type === "tool_use" && callId && field(block, "id") === callId) return type;
                if (type === "tool_result")
                  return callId && field(block, "tool_use_id") === callId
                    ? "required result"
                    : type;
              },
            ],
          },
        })) {
          const type = field(entry, "type");
          if (typeof type !== "string") return false;
          const sidechain = Boolean(field(entry, "isSidechain"));
          const body = field(entry, "message");
          const content = field(body, "content");
          const blocks = Array.isArray(content) ? content : [];
          if (!result && sidechain === nested) {
            if (
              type === "assistant" &&
              blocks.some(
                (block) => field(block, "type") === "tool_use" && field(block, "id") === callId,
              )
            )
              call = true;
            if (
              call &&
              type === "user" &&
              blocks.some(
                (block) =>
                  field(block, "type") === "tool_result" && field(block, "tool_use_id") === callId,
              )
            )
              result = true;
          }
          const turn = turns[next];
          if (!turn || sidechain) continue;
          const uuid = field(entry, "uuid");
          const interrupted =
            type === "user" &&
            (interruptedText(content) ||
              blocks.some((block) => interruptedText(field(block, "text"))));
          if (type === "user" && turn.uuid !== undefined && uuid === turn.uuid) {
            if (turn.ended && turn.nativeTurn !== "empty") seen = true;
            else next++;
          } else if (
            seen &&
            type === "user" &&
            !field(entry, "isMeta") &&
            !field(entry, "isCompactSummary") &&
            field(body, "role") === "user" &&
            !blocks.some((block) => field(block, "type") === "tool_result") &&
            !interrupted
          ) {
            return false;
          } else if (seen || turn.uuid === undefined) {
            const reason = field(body, "stop_reason");
            const finalText =
              type === "assistant" &&
              typeof reason === "string" &&
              reason !== "tool_use" &&
              reason !== "max_tokens" &&
              (typeof content === "string" ||
                blocks.some((block) => field(block, "type") === "text"));
            const ended =
              turn.nativeTurn === "interrupted"
                ? interrupted
                : turn.nativeTurn !== undefined
                  ? uuid === turn.nativeTurn
                  : seen && (interrupted || finalText);
            if (ended) {
              next++;
              seen = false;
            }
          }
          if (checkpoint && next === turns.length) return true;
        }
        return (await reader.exited) === 0 && next === turns.length && result;
      },
    )) ?? false
  );
}

const interruptedText = (text: unknown) =>
  typeof text === "string" && text.startsWith("[Request interrupted by user");

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;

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
