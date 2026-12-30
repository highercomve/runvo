import { test } from "bun:test";
import { deepStrictEqual, equal, ok, throws } from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import {
  type AgentEvent,
  type AgentFacts,
  type AgentMessage,
  type AgentSettings,
  type AgentSpoolEvent,
  agentRules,
  agentText,
  type Given,
  id,
  type Wait,
} from "../../packages/core/src";
import { model, RULES, type S, SETUPS } from "../../plan/model/agent.model";
import { type Move, replay } from "./replay";

const settings: AgentSettings = {
  interactive: false,
  waitMs: 100,
  onTimeout: "fail",
  callLimit: 1,
};

const instant = 1_000;
const askId = id<"ask">();

const ask = (key: string) =>
  askId.parse(
    `01890f3d-4f4a-7000-8000-${(key.startsWith("p") ? "1" : "0") + key.replace(/^p/, "").padStart(11, "0")}`,
  );

function given(now = instant): Given {
  let count = 0;
  return { now, newId: () => `01890f3d-4f4a-7000-8001-${String(++count).padStart(12, "0")}` };
}

const texts = { P: "P", C: agentText("continue"), W: agentText("warning"), Q: agentText("closed") };

function stored(symbol: string, state: AgentMessage["state"]): AgentMessage {
  if (symbol === "P") return { id: symbol, kind: "prompt", text: texts.P, state };
  if (symbol === "C") return { id: symbol, kind: "continue", text: texts.C, state };
  if (symbol === "W") return { id: symbol, kind: "warning", text: texts.W, state };
  if (symbol === "Q") return { id: symbol, kind: "closed", text: texts.Q, state };
  return { id: symbol, kind: "answer", text: symbol, state };
}

function symbol(message: AgentMessage) {
  if (message.kind === "prompt") return "P";
  if (message.kind === "continue") return "C";
  if (message.kind === "warning") return "W";
  if (message.kind === "closed") return "Q";
  return message.text;
}

function before(v: S["v"]): AgentFacts {
  const facts: AgentFacts = {
    ...agentRules.begin(texts.P, given()),
    box: v.box ? "ready" : "off",
    turn: 1,
    active: v.turn,
    messages: [
      ...Array.from(new Set(v.due), (x) => stored(x, "due")),
      ...v.given.map((x) => stored(x, "handed")),
      ...v.doubt.map((x) => stored(x, "in_doubt")),
    ],
    waits: v.open.map(
      (key): Wait => ({
        for: "question",
        ask: ask(key),
        text: key,
        until: instant + settings.waitMs,
      }),
    ),
    ...(v.warn && { warn: true }),
    ...(v.closed && { closed: true }),
    ...(v.finished && { result: { output: "" } }),
  };
  if (v.perm) {
    const { id, dec } = v.perm;
    facts.waits.push({
      for: "permission",
      ask: ask(`p${id}`),
      text: String(id),
      until: instant + settings.waitMs,
      ...(dec && { decision: { allow: dec === "yes", until: instant + settings.waitMs } }),
    });
  }
  if (v.limit)
    facts.waits.push({
      for: "work_limit",
      ask: ask("0"),
      text: "",
      until: instant + settings.waitMs,
    });
  if (v.end || (v.st !== "live" && v.st !== "done")) {
    const state = v.end || v.st;
    if (state === "failed" || state === "stopped" || state === "lost")
      facts.ending = { state, reason: state };
  }
  if (v.st === "done") facts.result = { output: "" };
  if (v.cmd) {
    const { id, items, kind } = v.cmd;
    facts.command = {
      wire:
        kind === "message"
          ? { id: String(id), do: kind, text: items.join("\n\n") }
          : { id: String(id), do: kind, turn: 1 },
      messages: items,
    };
  }
  return facts;
}

function view(facts: AgentFacts) {
  const permission = facts.waits.find((wait) => wait.for === "permission");
  const command = facts.command;
  return {
    st: facts.box !== "off" ? "live" : facts.result ? "done" : (facts.ending?.state ?? "live"),
    box: facts.box !== "off",
    turn: facts.active,
    open: facts.waits.filter((wait) => wait.for === "question").map((wait) => wait.text),
    due: [...new Set(facts.messages.filter((item) => item.state === "due").map(symbol))],
    given: [...new Set(facts.messages.filter((item) => item.state === "handed").map(symbol))],
    doubt: facts.messages.filter((item) => item.state === "in_doubt").map(symbol),
    cmd: command
      ? {
          kind: command.wire.do,
          items: [
            ...new Set(
              facts.messages.filter((item) => command.messages.includes(item.id)).map(symbol),
            ),
          ],
        }
      : null,
    perm: permission
      ? {
          id: Number(permission.text),
          dec: permission.decision ? (permission.decision.allow ? "yes" : "no") : "",
        }
      : null,
    limit: facts.waits.some((wait) => wait.for === "work_limit"),
    end: facts.box !== "off" ? (facts.ending?.state ?? "") : "",
    finished: facts.result !== undefined && facts.box !== "off",
    warn: Boolean(facts.warn),
    closed: Boolean(facts.closed),
  };
}

function expected({ cmd, ...rest }: S["v"]) {
  const { end, finished, st } = rest;
  // The model uses the same symbol for every Continue; core gives each stored message an id.
  return {
    ...rest,
    given: [...new Set(rest.given)],
    due: [...new Set(rest.due)],
    cmd: cmd ? { kind: cmd.kind, items: [...new Set(cmd.items)] } : null,
    end: st === "live" ? end : "",
    finished: st === "live" && finished,
  };
}

type Spool = AgentSpoolEvent extends infer Event
  ? Event extends AgentSpoolEvent
    ? Omit<Event, "at" | "number">
    : never
  : never;

const spool = (event: Spool): AgentEvent => ({
  is: "spool",
  event: { ...event, at: instant, number: 1 },
});

function read(from: S): AgentEvent {
  const [what, arg = ""] = (from.news[0] ?? "").split(" ");
  switch (what) {
    case "handed":
      return spool({ is: "turn_began", turn: 2, message: String(from.v.cmd?.id) });
    case "self":
      return spool({ is: "turn_began", turn: 2 });
    case "refused":
      // The shim delivers its refusal after the spool covering the newer turn.
      return { is: "command_refused", id: String(from.v.cmd?.id), why: "newer_turn" };
    case "asked":
      return spool({ is: "asks", ask: ask(arg), kind: "question", text: arg });
    case "wants":
      return spool({ is: "asks", ask: ask(`p${arg}`), kind: "permission", text: arg });
    case "settled":
      return spool({ is: "settled", ask: ask(`p${from.v.perm?.id ?? 0}`) });
    case "end":
    case "paused":
      return spool({
        is: "turn_ended",
        turn: 1,
        how: what === "paused" ? "work_limit" : "normal",
        calls: { total: 1, failed: [], open: [] },
      });
    case "finished":
      return spool({ is: "finished", output: "" });
    case "gone":
      return { is: "gone", spool: "read" };
    default:
      throw new Error(`No spool event for ${what}`);
  }
}

function checkShim(from: S, { name, to }: Move<S>) {
  if (name.startsWith("shim: gets ") && !name.startsWith("shim: gets decision")) {
    const work = name.slice("shim: gets ".length).split(/[ ,]/)[0];
    const candidates = from.wire.filter(
      (item) =>
        item.kind === work &&
        "items" in item &&
        (!item.items.length || name.includes(item.items.join("+"))),
    );
    ok(
      candidates.some((copy) => {
        if (from.box.seen.includes(copy.id))
          return isDeepStrictEqual([to.box, to.news, to.g], [from.box, from.news, from.g]);
        if (from.box.turn || ("old" in copy && copy.old && copy.kind !== "message"))
          return to.news.at(-1) === "refused";
        if (copy.kind === "message")
          return to.news.at(-1) === "handed" && isDeepStrictEqual(to.g.got, from.g.got);
        return !to.box.up;
      }),
      "The shim must hand off once and close only the turn named by the command.",
    );
  }
  if (name === "shim: work limit, pauses the agent") equal(from.box.calls, 0);
}

function checkMove(from: S, move: Move<S>) {
  const { name, to } = move;
  let facts = before(from.v);
  let event: AgentEvent;
  let now = instant;
  if (name.startsWith("app: reads")) {
    event = read(from);
    if (event.is === "command_refused" && facts.command && "turn" in facts.command.wire)
      facts.command.wire.turn = 0;
  } else if (name === "app: starts a container") {
    const clock = given();
    // The model does not represent the interval when the container starts or backs off.
    facts = agentRules.next(facts, { is: "launch" }, settings, clock).facts;
    event = spool({ is: "ready" });
  } else if (name === "time: the container waited long enough") {
    event = { is: "checkpoint" };
  } else if (name.startsWith("time: nobody answered")) {
    now += settings.waitMs;
    const wait = facts.waits[0];
    if (wait) {
      // The model expires one question per move.
      facts.waits[0] = { ...wait, until: now };
      facts.waits = facts.waits.map((item, i) =>
        i ? { ...item, until: now + settings.waitMs } : item,
      );
    }
    event = { is: "time" };
  } else if (name.startsWith("OWNER: answers ")) {
    const answer = name.slice("OWNER: answers ".length);
    event = { is: "answer", ask: ask(answer), text: answer };
  } else if (name === "OWNER: allows it" || name === "OWNER: refuses it") {
    event = {
      is: "permission",
      ask: ask(`p${from.v.perm?.id ?? 0}`),
      allow: name === "OWNER: allows it",
    };
  } else if (name === "OWNER: Stop") {
    event = { is: "end", ending: { state: "stopped", reason: "Stopped." } };
  } else if (name === "OWNER: Go on") {
    event = { is: "work", ask: ask("0"), goOn: true };
  } else if (name.startsWith("OWNER: Resume")) {
    const resumed = agentRules.resume(facts, name.endsWith("again"), given());
    deepStrictEqual(view(resumed), expected(to.v));
    return;
  } else {
    checkShim(from, move);
    if (name !== "agent: starts to work by itself") deepStrictEqual(from.v, to.v);
    return;
  }
  const next = agentRules.next(facts, event, settings, given(now));
  const actual = view(next.facts);
  const wanted = expected(to.v);
  if (event.is === "time" && wanted.end === "failed") {
    // The real deadline closes that Inbox item immediately. The model closes all of them at gone.
    wanted.open = wanted.open.slice(1);
    wanted.closed = true;
  }
  deepStrictEqual(actual, wanted);
  if (wanted.cmd && (!from.v.cmd || event.is === "command_refused")) {
    ok(next.jobs.some((job) => job.do === "agent_command" && job.command.do === wanted.cmd?.kind));
  }
  if (event.is === "permission")
    ok(
      next.jobs.some(
        (job) =>
          job.do === "agent_command" &&
          job.command.do === "decide" &&
          job.command.ask === event.ask &&
          job.command.allow === event.allow,
      ),
    );
}

for (const [index, setup] of SETUPS.entries()) {
  test(`replays every agent-model move in setup ${index + 1}`, () => {
    const counts = replay(model(setup), checkMove);
    ok(counts.situations > 1);
  }, 120_000);
}

test("each rule left out of the agent model is caught by replay", () => {
  for (const name of Object.keys(RULES)) {
    let caught = false;
    for (const index of [1, 3, 0, 2]) {
      const setup = SETUPS[index];
      if (!setup) throw new Error("Missing setup");
      try {
        replay(model(setup, { ...RULES, [name]: false }), checkMove);
      } catch (error) {
        throws(() => {
          throw error;
        }, /from .*AssertionError/);
        caught = true;
        break;
      }
    }
    ok(caught, `Replay missed ${name}`);
  }
}, 240_000);
