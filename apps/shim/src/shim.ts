// Keeps the conversation with the agent. Everything that happens is in the spool before anybody
// hears of it.
import { timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join, relative } from "node:path";
import {
  type AgentDriver,
  type AgentProcess,
  type AgentSession,
  activityTitle,
  type GivenPicture,
  type Said,
  shortActivity,
} from "@runvo/agents";
import {
  ATTACHMENTS,
  CHAT_SECRET_WAIT,
  id,
  memoryText,
  REQUEST_LIMIT,
  reached,
  sessionTurn,
  suggestsKnowledge,
} from "@runvo/core";
import {
  AGENT_HOMES,
  explainerCredential,
  KNOWLEDGE_UNAVAILABLE,
  knowledgeReply,
  knowledgeRequest,
  mainReply,
  mainRequest,
  SHIM_FILES,
  type ShimAnswer,
  type ShimCommand,
  type ShimEvent,
  shimCommand,
  shimStart,
} from "@runvo/protocol";
import { z } from "zod";
import { turnSecrets } from "./chatSecrets";
import { maskCredentials } from "./credentials";
import { openLines } from "./files";
import { readLines } from "./lines";
import { endAll, type Running } from "./processes";
import { newProgress, questionKey } from "./progress";

export type ShimProcess = AgentProcess & {
  pid: number /** Asks it to end, while `kill` doesn't ask. */;
  end(): void;
};

export type Surroundings = {
  /** `SHIM_FOLDER`. */
  folder: string;
  workspace: string;
  /** The folder with the attachments. */
  attachments: string;
  drivers: Record<string, AgentDriver>;
  spawn(
    command: string[],
    options: { cwd: string; env: Record<string, string>; helper?: true; path?: string },
  ): ShimProcess;
  /** Every process of the agent's user. */
  processes(): Running[];
  /**
   * The command of `ask_human`, and the name of the socket (without a file) that it finds us at.
   */
  askCommand: string[];
  askSocket: string;
  /** False: this caller gets no answer at the control socket. */
  mayCall(caller: Socket): boolean;
  waits?: Partial<typeof WAITS>;
  spoolLimit?: number;
  credentialFile?: string;
  secretFiles?: { folder: string; user: number };
};

const WAITS = {
  /**
   * After the work limit: how long running calls may go on once the agent has started another one,
   * and how many more it may start.
   */
  overLimit: 120_000,
  callsOver: 25,
  /** How long the CLI may take to pause. */
  pause: 30_000,
  /** How long the CLI may take until it is ready for the first message. */
  ready: 180_000,
  checkpoint: 120_000,
  /** How long the main agent's container waits for the next message. */
  idle: 600_000,
  alive: 30_000,
};

/** As for every log of a step. */
const SPOOL_LIMIT = 200 * 1024 * 1024;
/** Kept free in the spool for its last event. */
const LAST_EVENT = 200;
const HANDED = "Handed over. It is used only if the owner approves it";

const suggestion = z.strictObject({
  remember: memoryText,
  delivery: z.string().regex(/^[a-f0-9]{64}$/),
});

/** As the program `timeout` says it. */
const TIMED_OUT = 124;

const SENT =
  "Your question was sent. Finish what you can, then end your turn. The answer will come as the next message.";

const hello = z.strictObject({ token: z.string(), after: z.int().min(0) });

const question = z.strictObject({
  question: z.string().trim().min(1).max(8_000),
  choices: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
});

const askId = id<"ask">();

type Decision = {
  id: string;
  answer: ShimAnswer /** After a message: the work limit from now on. */;
  callLimit?: number;
};

type Without<T> = T extends unknown ? Omit<T, "number" | "at"> : never;

const isEvent = (value: unknown, before: number): value is ShimEvent =>
  typeof value === "object" &&
  value !== null &&
  "is" in value &&
  typeof value.is === "string" &&
  "at" in value &&
  "number" in value &&
  value.number === before + 1;

const isDecision = (value: unknown): value is Decision =>
  typeof value === "object" && value !== null && "id" in value && "answer" in value;

/**
 * Works until the agent is finished or lost. `code` is for the end of the program: 0 only after
 * `finish` or `checkpoint`.
 */
export function startShim(around: Surroundings): { code: Promise<number>; stop(): void } {
  const { folder } = around;
  const waits = { ...WAITS, ...around.waits };
  const start = shimStart.parse(JSON.parse(readFileSync(join(folder, SHIM_FILES.start), "utf8")));
  const token = Buffer.from(readFileSync(join(folder, SHIM_FILES.token), "utf8").trim());
  const driver = around.drivers[start.agent];
  if (!driver) throw new Error(`There is no agent "${start.agent}" in this image.`);

  const home = AGENT_HOMES[start.agent];
  const credentials =
    (start.explainer || start.main) && home
      ? maskCredentials(
          around.credentialFile
            ? [around.credentialFile]
            : start.agent === "agy"
              ? [
                  "antigravity-cli/antigravity-oauth-token-unified",
                  "antigravity-cli/antigravity-oauth-token-unified-session",
                ].map((path) => join(home.config, path))
              : [join(home.config, explainerCredential(start.agent))],
          start.agent === "agy",
        )
      : undefined;
  const secrets = turnSecrets(around.secretFiles?.folder, around.secretFiles?.user);
  const spool = openLines(join(folder, SHIM_FILES.spool), isEvent);
  const progress = newProgress();
  const delivered = new Set(
    spool.old.flatMap((event) => (event.is === "remember" ? [event.delivery] : [])),
  );
  const mode = start.knowledge;
  const askCommand = start.main
    ? [...around.askCommand, "--main"]
    : mode && mode !== "off"
      ? [...around.askCommand, `--knowledge=${mode}`]
      : start.remember && mode === undefined
        ? [...around.askCommand, "--remember"]
        : around.askCommand;
  let sessionCheck = start.session ? start.sessionCheck : { turns: [] };
  let ownerAnswer = false;
  for (const event of spool.old) {
    if (
      event.is === "ready" &&
      event.session !== undefined &&
      event.session !== (progress.session ?? start.session)
    )
      sessionCheck = { turns: [] };
    if (sessionCheck) {
      if (event.is === "turn_began" && event.turn > progress.turn) {
        ownerAnswer = event.ownerAnswer === true;
        sessionCheck = {
          ...sessionCheck,
          turns: [...sessionCheck.turns, { message: event.message, ended: false }],
        };
      } else if (progress.active && event.is === "turn_ended" && event.turn === progress.turn)
        sessionCheck = sessionTurn(sessionCheck, event, ownerAnswer);
      else if (progress.active && event.is === "activity" && event.savedCall !== undefined)
        sessionCheck = { ...sessionCheck, call: event.savedCall };
    }
    progress.note(event);
  }
  // Whoever stopped in the middle of a turn doesn't know what the agent did. Only you may decide
  // how it goes on.
  if (progress.over || progress.active || progress.full)
    return { code: Promise.resolve(progress.over ? 0 : 1), stop() {} };

  const saved = openLines(join(folder, "decisions.ndjson"), isDecision);
  const decisions = new Map<string, Promise<ShimAnswer | undefined>>();
  for (const message of progress.handed) decisions.set(message, Promise.resolve({ done: true }));
  for (const { id, answer } of saved.old) decisions.set(id, Promise.resolve(answer));
  let callLimit = saved.old.findLast((one) => one.callLimit)?.callLimit ?? start.callLimit;

  const { promise: code, resolve: setCode } = Promise.withResolvers<number>();
  const ready = Promise.withResolvers<void>();
  const followers = new Set<() => void>();
  let session: AgentSession | undefined;
  let cli: ShimProcess | undefined;
  /** Processes that were there before the turn. */
  let quiet = new Set<string>();
  /** We paused the turn, and why. */
  let paused: "work_limit" | "timeout" | undefined;
  let overLimit: Timer | undefined;
  let mainTurn: Timer | undefined;
  let idleAt = Date.now();
  let closing = false;
  /** From here on nothing is written down any more: what the CLI still says is only its end. */
  let cut = false;

  let lastMask = secrets.mask;
  const fragments = new Map<string, (text: string) => string>();
  function record(event: Without<ShimEvent>) {
    if (cut) return;
    const about = { number: progress.number + 1, at: Date.now() };
    let whole: ShimEvent = { ...about, ...event };
    if (credentials) {
      const mask = credentials();
      if (whole.is === "turn_ended") {
        if (whole.text) whole.text = mask.text(whole.text);
        if (whole.reason) whole.reason = mask.text(whole.reason);
        whole.calls = {
          ...whole.calls,
          open: whole.calls.open.map(mask.text),
          failed: whole.calls.failed.map(mask.text),
        };
      } else if (whole.is === "activity") {
        const { kind, status, title, input, result } = whole.activity;
        const hidden =
          kind === "message" && status === "running" && typeof result === "string"
            ? mask.unfinished(result)
            : mask.hide(result);
        whole.activity = {
          ...whole.activity,
          title: mask.text(title),
          ...(input !== undefined && { input: mask.hide(input) }),
          ...(result !== undefined && { result: hidden }),
        };
      } else if (whole.is === "finished") whole.output = mask.text(whole.output);
    }
    const secretMask = secrets.mask;
    if (secretMask) {
      const text = (value: string) => secretMask.text(value);
      if (lastMask !== secretMask || whole.is === "turn_began") fragments.clear();
      lastMask = secretMask;
      const fragment = (key: string, value: string) => {
        if (!value) return value;
        const mask = fragments.get(key) ?? secretMask.fragments();
        fragments.set(key, mask);
        return mask(value);
      };

      const hide = (value: unknown, mask: (text: string) => string): unknown => {
        if (typeof value === "string") return mask(value);
        if (typeof value === "number") {
          const raw = String(value);
          const safe = mask(raw);
          return raw === safe ? value : safe;
        }
        if (Array.isArray(value)) return value.map((item) => hide(item, mask));
        if (value && typeof value === "object")
          return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [mask(key), hide(item, mask)]),
          );
        return value;
      };
      if (whole.is === "turn_ended") {
        whole = {
          ...whole,
          text: whole.text && fragment("message/result", whole.text),
          reason: whole.reason && text(whole.reason),
          nativeTurn: whole.nativeTurn && text(whole.nativeTurn),
          calls: {
            ...whole.calls,
            open: whole.calls.open.map(text),
            failed: whole.calls.failed.map(text),
          },
        };
      } else if (whole.is === "activity") {
        const { id, parent, kind, title, input, result, status } = whole.activity;
        // Running updates are cumulative. Completed chunks can come in separate events.
        const partial = (value: string) => secretMask.text(value, true);
        const field = (name: string) =>
          status === "running" ? partial : (value: string) => fragment(kind + "/" + name, value);
        const masked = hide(result, field("result"));
        whole = {
          ...whole,
          savedCall: whole.savedCall && text(whole.savedCall),
          activity: {
            ...whole.activity,
            id: text(id),
            parent: parent && text(parent),
            title: field("title")(title),
            input: hide(input, field("input")),
            result: masked,
          },
        };
      } else if (whole.is === "asks") {
        whole = {
          ...whole,
          text: secretMask.text(whole.text, true),
          choices: whole.choices?.map((choice) => secretMask.text(choice, true)),
        };
      } else if (whole.is === "remember") {
        const clean = memoryText.safeParse(
          hide(whole.text, (value) => secretMask.text(value, true)),
        );
        if (!clean.success) return false;
        whole = { ...whole, text: clean.data };
      } else if (whole.is === "finished") whole.output = text(whole.output);
      else if (whole.is === "ready")
        whole = {
          ...whole,
          session: whole.session && text(whole.session),
          model: whole.model && text(whole.model),
        };
    }
    if (start.main && whole.is === "activity") {
      const { title, input, result } = whole.activity;
      whole.activity = {
        ...whole.activity,
        title: activityTitle(title),
        input: shortActivity(input),
        result: shortActivity(result),
      };
    }
    if (start.main && whole.is === "turn_ended") {
      whole.calls = {
        ...whole.calls,
        open: whole.calls.open.map(activityTitle),
        failed: whole.calls.failed.map(activityTitle),
      };
      if (whole.reason) whole.reason = activityTitle(whole.reason);
    }
    if (!spool.add(whole, (around.spoolLimit ?? SPOOL_LIMIT) - LAST_EVENT)) {
      whole = { ...about, is: "log_limit" };
      spool.add(whole);
    }
    progress.note(whole);
    if (start.main && whole.is === "turn_began") {
      progress.worked = 0;
      mainTurn = setTimeout(() => void leave(TIMED_OUT), start.seconds * 1000);
    }
    if (whole.is === "turn_ended") {
      clearTimeout(mainTurn);
      secrets.clear();
      idleAt = Date.now();
    }
    // The agent may still have something to say about the end of what went on in the background.
    if (whole.is === "activity" && !progress.active) idleAt = Date.now();
    for (const follow of followers) follow();
    if (whole.is === "log_limit") void leave(1);
    return whole.is === event.is;
  }

  // Turns
  const processKeys = () => new Set(around.processes().map((one) => one.key));
  const isAskServer = (one: Running) =>
    one.parent === cli?.pid && one.command === `${askCommand.join("\0")}\0`;

  const endLeftovers = () =>
    endAll(() =>
      around
        .processes()
        .filter((one) => one.pid !== cli?.pid && !quiet.has(one.key) && !isAskServer(one)),
    );

  function pause(why: "work_limit" | "timeout") {
    if (paused) return;
    paused = why;
    clearTimeout(overLimit);
    void session?.interrupt();
    const { turn } = progress;
    setTimeout(() => progress.active && progress.turn === turn && cli?.kill(), waits.pause).unref();
  }

  function watchLimit() {
    const over = progress.calls - callLimit;
    if (!progress.active || paused || over < 0) return;
    if (start.explainer || !progress.running.size) return pause("work_limit");
    const now = () => {
      pause("work_limit");
      void endLeftovers();
    };
    if (over >= waits.callsOver) now();
    else if (over > 0) overLimit ??= setTimeout(now, waits.overLimit);
  }

  async function onEnded(said: Extract<Said, { is: "turn_ended" }>) {
    if (!progress.active) return;
    const privateTurn = start.main && secrets.mask !== undefined;
    if (privateTurn) closing = true;
    secrets.clear();
    clearTimeout(overLimit);
    overLimit = undefined;
    await endLeftovers();
    if (cut) return;
    const how = paused ?? said.how;
    paused = undefined;
    progress.pass(Date.now());
    record({
      ...said,
      turn: progress.turn,
      how,
      used: { calls: progress.calls, milliseconds: progress.worked },
    });
    // The CLI can hold a printed value in its native session. The next turn gets the masked record.
    if (privateTurn) record({ is: "checkpoint_failed" });
    if (how === "timeout") await leave(TIMED_OUT);
    else if (privateTurn) await leave(0);
  }

  async function listen(events: AsyncIterable<Said>) {
    for await (const said of events) {
      if (cut) return;
      if (said.is === "turn_ended") await onEnded(said);
      else if (said.is === "began_by_itself") {
        if (!progress.active) record({ is: "turn_began", turn: progress.turn + 1 });
      } else {
        record(said);
        if (said.is === "activity") watchLimit();
        if (said.is === "ready") {
          if (!progress.active) quiet = processKeys();
          clearTimeout(starting);
          ready.resolve();
        }
      }
    }
  }

  // Commands
  async function saveCheckpoint(
    session: AgentSession,
    turn: number,
  ): Promise<boolean | "newer_turn"> {
    const deadline = Promise.withResolvers<false>();
    const timer = setTimeout(() => deadline.resolve(false), waits.checkpoint);
    const save = async () => {
      await session.close();
      await listening;
      if (progress.turn !== turn) return "newer_turn" as const;
      return !cut && progress.message !== undefined && (await session.saved(progress.message));
    };
    try {
      return await Promise.race([save().catch(() => false), deadline.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function carryOut(
    command: ShimCommand,
  ): Promise<{ answer: ShimAnswer; callLimit?: number; leave?: number }> {
    const no = (why: Extract<ShimAnswer, { done: false }>["why"]) => ({
      answer: { done: false, why } as const,
    });
    await ready.promise;
    // After `cut` nothing is noted any more, so the server would send it once more.
    if (closing || cut || !session) return no("too_late");
    if (command.do === "decide") {
      if (!progress.permissions.has(command.ask)) return no("too_late");
      progress.pass(Date.now());
      progress.permissions.delete(command.ask);
      const { taken } = await session.decide(command.ask, command.allow);
      return taken ? { answer: { done: true } } : no("too_late");
    }
    if (command.do === "chat_secret") {
      return start.main &&
        progress.active &&
        progress.turnMessage === command.message &&
        secrets.put([command.secret])
        ? { answer: { done: true } }
        : no("too_late");
    }
    if (progress.active) return no("turn_active");
    if (command.do === "message") {
      let pictures: GivenPicture[];
      try {
        // Before the turn is noted, so that a picture that can't be read never costs a turn.
        pictures = (command.pictures ?? []).map((picture) => ({
          ...picture,
          bytes: readFileSync(join(around.attachments, relative(ATTACHMENTS, picture.path))),
        }));
      } catch {
        return no("no_picture");
      }
      if (command.chatSecrets && (!start.main || !secrets.put(command.chatSecrets)))
        return no("no_secret");
      if (start.main) callLimit = progress.calls + start.callLimit;
      else if (command.moreCalls) callLimit = progress.calls + command.moreCalls;
      quiet = processKeys();
      reached("shim.message_came");
      record({
        is: "turn_began",
        turn: progress.turn + 1,
        message: command.id,
        ...(command.ownerAnswer && { ownerAnswer: true }),
      });
      reached("shim.turn_noted");
      await session.send(credentials?.().text(command.text) ?? command.text, command.id, pictures);
      return { answer: { done: true }, callLimit };
    }
    if (command.turn < progress.turn) return no("newer_turn");
    closing = true;
    if (command.do === "checkpoint") {
      const saved = await saveCheckpoint(session, command.turn);
      if (saved === "newer_turn" || progress.turn !== command.turn)
        return { ...no("newer_turn"), leave: 1 };
      record({ is: saved ? "checkpointed" : "checkpoint_failed" });
      return { answer: { done: true }, leave: 0 };
    }
    await session.close();
    await listening;
    // It had begun something by itself, and the CLI ended after that: there is more to say than you
    // knew.
    if (progress.turn !== command.turn) return { ...no("newer_turn"), leave: 1 };
    await endLeftovers();
    record({ is: "finished", output: progress.text });
    return { answer: { done: true }, leave: 0 };
  }

  function onCommand(command: ShimCommand, tell: (answer: ShimAnswer) => void) {
    let decision = decisions.get(command.id);
    if (!decision) {
      const work = carryOut(command);
      decision = work.then(({ answer, callLimit }) => {
        if (cut) return undefined;
        if (command.do !== "chat_secret")
          saved.add({ id: command.id, answer, ...(callLimit && { callLimit }) });
        return answer;
      });
      decisions.set(command.id, decision);
      void decision.then(async () => {
        const { leave: code } = await work;
        if (code !== undefined) await leave(code);
      });
    }
    void decision.then((answer) => answer && tell(answer));
  }

  // Sockets
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  const controls = new Set<Socket>();
  const replies = new Map<string, (value: unknown) => void>();
  function listenAt(path: string, onSocket: (socket: Socket) => void) {
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      onSocket(socket);
    });
    servers.push(server);
    return new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(path, resolve),
    );
  }

  /**
   * Sends what is in the spool after that number, and then everything new. It reads the file, so
   * nobody hears of what isn't on disk.
   */
  function follow(socket: Socket, after: number) {
    let next = 0;
    let full = false;
    const send = () => {
      while (!full && !socket.destroyed) {
        const read = spool.read(next);
        if (!read.lines.length) return;
        next = read.next;
        for (const line of read.lines) {
          const event: ShimEvent = JSON.parse(line);
          if (event.number > after) full = !socket.write(`{"event":${line}}\n`);
        }
      }
    };
    socket.on("drain", () => {
      full = false;
      send();
    });
    followers.add(send);
    socket.on("close", () => followers.delete(send));
    send();
  }

  function onServer(socket: Socket) {
    if (!around.mayCall(socket)) return void socket.destroy();
    let known = false;
    readLines(socket, 16 * 1024 * 1024, (value) => {
      if (!known) {
        const first = hello.safeParse(value);
        const given = Buffer.from(first.data?.token ?? "");
        known = first.success && given.length === token.length && timingSafeEqual(given, token);
        if (!known || !first.data) return void socket.destroy();
        controls.add(socket);
        socket.on("close", () => controls.delete(socket));
        return follow(socket, first.data.after);
      }
      if (typeof value === "object" && value !== null && "knowledgeReply" in value) {
        const reply = knowledgeReply.safeParse(value.knowledgeReply);
        if (reply.success) replies.get(reply.data.id)?.(reply.data);
        return;
      }
      if (typeof value === "object" && value !== null && "mainReply" in value) {
        const reply = mainReply.safeParse(value.mainReply);
        if (start.main && reply.success) replies.get(reply.data.id)?.(reply.data);
        return;
      }
      const command = shimCommand.safeParse(value);
      if (!command.success) return void socket.destroy();
      onCommand(command.data, (answer) =>
        socket.write(`${JSON.stringify({ answer: { id: command.data.id, ...answer } })}\n`),
      );
    });
  }

  function ask(value: unknown): { sent: boolean; text: string } {
    const no = (text: string) => ({ sent: false, text });
    const asked = question.safeParse(value);
    if (!asked.success)
      return no(
        "Your question wasn't sent: it needs a text of at most 8,000 characters and at most 20 choices of 200 characters.",
      );
    const { question: text, choices } = asked.data;
    if (!progress.active || cut)
      return no("Your question wasn't sent: ask while you work on something.");
    const receipt = start.remember
      ? "Your question was handed over. End your turn to hear the answer or why it was refused."
      : SENT;
    if (progress.asked.has(questionKey(text, choices))) return { sent: true, text: receipt };
    if (progress.questions.all >= REQUEST_LIMIT.all)
      return no("Your question wasn't sent: this step has asked too often. Decide yourself.");
    if (progress.questions.open >= REQUEST_LIMIT.open)
      return no(
        "Your question wasn't sent: too many are open. End your turn; the answers will come as the next message.",
      );
    return record({
      is: "asks",
      ask: askId.parse(Bun.randomUUIDv7()),
      kind: "question",
      text,
      ...(choices?.length && { choices }),
    })
      ? { sent: true, text: receipt }
      : no("Your question wasn't sent.");
  }

  function handOver(value: unknown): { sent: boolean; text: string } {
    if (typeof value !== "object" || value === null || !("remember" in value)) return ask(value);
    const parsed = suggestion.safeParse(value);
    if (!start.remember || mode !== undefined || !parsed.success)
      return {
        sent: false,
        text: "This memory could not be handed over. Check the fields and their lengths.",
      };
    const { remember: text, delivery } = parsed.data;
    if (delivered.has(delivery)) return { sent: true, text: HANDED };
    if (
      cut ||
      !progress.active ||
      !record({ is: "remember", call: id<"knowledge">().parse(Bun.randomUUIDv7()), delivery, text })
    )
      return { sent: false, text: "This memory could not be handed over." };
    delivered.add(delivery);
    return { sent: true, text: HANDED };
  }

  /** Anything of the agent can talk here, so it can only ask or suggest. */
  function onAgent(socket: Socket) {
    if (sockets.size > 100) return void socket.destroy();
    let asked = false;
    readLines(socket, start.main ? 2 * 1024 * 1024 : 64 * 1024, (value) => {
      if (asked) return socket.destroy();
      asked = true;
      const data = z
        .object({ main: z.unknown().optional(), knowledge: z.unknown().optional() })
        .safeParse(value).data;
      const no = (text: string) => socket.end(JSON.stringify({ sent: false, text }) + "\n");
      const active = !cut && !closing && progress.active;
      const details = mainRequest.safeParse(data?.main).data;
      const main =
        details && progress.turnMessage ? { ...details, message: progress.turnMessage } : undefined;
      if (
        main &&
        credentials &&
        JSON.stringify(credentials().hide(main.args)) !== JSON.stringify(main.args)
      )
        return no("Remove the secret from the request first.");
      const args = main && JSON.stringify(main.args);
      if (args && secrets.mask && secrets.mask.text(args) !== args)
        return no("Remove the secret from the request first.");
      const knowledge = knowledgeRequest.safeParse(data?.knowledge).data;
      const request = start.main
        ? active && main && { main }
        : knowledge &&
          active &&
          mode &&
          mode !== "off" &&
          (mode === "suggest" || !suggestsKnowledge(knowledge.tool)) && { knowledge };
      if (!request) {
        if (!start.main && data?.knowledge === undefined)
          return socket.end(JSON.stringify(handOver(value)) + "\n");
        return no("This tool is unavailable for this turn.");
      }
      const id = request.main?.id ?? request.knowledge?.id;
      if (!id) return no(KNOWLEDGE_UNAVAILABLE);
      if (!controls.size || replies.has(id)) return no(KNOWLEDGE_UNAVAILABLE);
      const timer = setTimeout(
        () => replies.get(id)?.({ sent: false, text: KNOWLEDGE_UNAVAILABLE }),
        request.main?.tool === "request_secret" ? CHAT_SECRET_WAIT : start.main ? 54_000 : 10_000,
      );
      const send = (reply: unknown) => {
        replies.delete(id);
        clearTimeout(timer);
        socket.end(`${JSON.stringify(reply)}\n`);
      };
      replies.set(id, send);
      socket.once("close", () => {
        if (replies.get(id) === send) replies.delete(id);
        clearTimeout(timer);
      });
      for (const control of controls) control.write(`${JSON.stringify(request)}\n`);
    });
  }

  const alive = () => {
    try {
      writeFileSync(join(folder, SHIM_FILES.alive), `${Date.now()}\n`, { mode: 0o640 });
    } catch (error) {
      console.error(`Can't write the sign of life: ${error}`);
    }
  };
  alive();
  const timers = [
    setInterval(alive, waits.alive),
    setInterval(() => {
      progress.pass(Date.now());
      if (!start.main && progress.active && progress.worked >= start.seconds * 1000)
        pause("timeout");
      if (
        start.main &&
        !closing &&
        !progress.active &&
        !progress.background.size &&
        Date.now() - idleAt >= waits.idle
      ) {
        onCommand({ do: "checkpoint", id: "main-idle", turn: progress.turn }, () => {});
      }
    }, 1000),
  ];

  const starting = setTimeout(() => {
    record({
      is: "activity",
      activity: {
        id: "not ready",
        kind: "error",
        status: "failed",
        title: "The agent didn't get ready in time.",
        begin: Date.now(),
      },
    });
    void leave(1);
  }, waits.ready);

  let left: Promise<void> | undefined;
  /** Ends everything of the agent, tells the last events, and lets the program end. */
  function leave(code: number): Promise<void> {
    left ??= (async () => {
      cut = true;
      for (const timer of timers) clearInterval(timer);
      clearTimeout(starting);
      clearTimeout(mainTurn);
      secrets.clear();
      await endAll(around.processes);
      for (const server of servers) server.close();
      const last = [...sockets].map(
        (socket) => new Promise<void>((resolve) => socket.once("close", () => resolve()).end()),
      );
      await Promise.race([Promise.all(last), Bun.sleep(2000)]);
      for (const socket of sockets) socket.destroy();
      setCode(code);
    })();
    return left;
  }

  let listening: Promise<void> = Promise.resolve();
  async function run(agent: AgentDriver) {
    const control = join(folder, SHIM_FILES.socket);
    rmSync(control, { force: true });
    await Promise.all([
      listenAt(control, onServer),
      ...(!start.explainer ? [listenAt(`\0${around.askSocket}`, onAgent)] : []),
    ]);
    chmodSync(control, 0o660);
    const { agent: name, model, effort, permissions } = start;
    const resume = progress.turn ? progress.session : start.session;
    if (resume && !sessionCheck) {
      console.error("The saved conversation has no verification record.");
      await leave(1);
      return;
    }
    const started = await agent.start({
      agent: name,
      model,
      effort,
      permissions,
      // After a restart the conversation goes on where it was, if it had begun.
      session: resume,
      sessionCheck,
      noProviderWebSearch: start.noProviderWebSearch,
      main: start.main,
      folder: start.explainer ? "/tmp" : around.workspace,
      ...(start.explainer
        ? {
            explainer: true,
            ...(start.learner ? { learner: true } : { explainerWorkspace: around.workspace }),
          }
        : { tools: { name: "runvo", command: askCommand } }),
      ...(start.memoryIndex && { memoryIndex: start.memoryIndex }),
      ...(start.knowledgeNotes && { knowledgeNotes: start.knowledgeNotes }),
      spawn(command, options) {
        if (cut) throw new Error("The shim has stopped.");
        const started = around.spawn(command, {
          ...options,
          env: { ...start.env, ...options.env },
          path: start.toolPath,
        });
        if (options.helper || cli) return started;
        cli = started;
        // What it leaves behind could hold its output open.
        return {
          ...started,
          exited: started.exited.then((code) => endAll(around.processes).then(() => code)),
        };
      },
    });
    if (cut) return;
    if (!started.ok) {
      console.error(started.problems[0]?.text ?? "The agent could not start.");
      await leave(1);
      return;
    }
    session = started.value;
    listening = listen(session.events);
    await listening;
    // The CLI has ended. Unless we wanted that, somebody else must see how it goes on.
    if (!closing && !cut) await leave(1);
  }
  run(driver).catch((error) => {
    if (cut) return;
    console.error(
      start.explainer
        ? "The explainer could not continue."
        : start.main
          ? "The main agent could not continue."
          : error,
    );
    void leave(1);
  });

  return {
    code,
    /** No event says how the turn ended: it was cut off. */
    stop() {
      cut = true;
      secrets.clear();
      cli?.end();
      void Promise.race([cli?.exited, Bun.sleep(3000)]).then(() => leave(143));
    },
  };
}
