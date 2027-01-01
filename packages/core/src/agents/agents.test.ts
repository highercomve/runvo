import { expect, test } from "bun:test";
import {
  type AgentEvent,
  type AgentHistory,
  type AgentJob,
  type AgentSettings,
  type AgentSpoolEvent,
  id,
} from "../types";
import { agentLeft, agentRules, agentText, quotaDelay } from "./index";

const minute = 60_000;
const uuid = (number: number) => `01890f3d-4f4a-7000-8000-${String(number).padStart(12, "0")}`;
const ask = (number: number) => id<"ask">().parse(uuid(number));

type Spool = AgentSpoolEvent extends infer Event
  ? Event extends AgentSpoolEvent
    ? Omit<Event, "at" | "number">
    : never
  : never;

function agent(options: Partial<AgentSettings> = {}, nobodyToAsk = false) {
  const settings: AgentSettings = {
    interactive: false,
    waitMs: 5_000,
    onTimeout: "fail",
    callLimit: 3,
    ...options,
  };
  let generated = 1_000;
  let sequence = 0;
  let now = 0;
  const clock = () => ({ now, newId: () => uuid(++generated), nobodyToAsk });
  let facts = agentRules.begin("Initial prompt", clock());
  function next(event: AgentEvent) {
    const result = agentRules.next(facts, event, settings, clock());
    facts = result.facts;
    return result.jobs;
  }

  const spool = (event: Spool, at = now) =>
    next({ is: "spool", event: { ...event, number: ++sequence, at } });

  const launch = () => {
    sequence = 0;
    next({ is: "launch" });
    return spool({ is: "ready", session: "session-1" });
  };

  const begin = (turn: number) =>
    spool({ is: "turn_began", turn, message: facts.command?.wire.id });

  const ended = (
    turn: number,
    how: "normal" | "error" | "work_limit" | "quota" | "sign_in",
    total: number,
    open: string[] = [],
    failed: string[] = [],
    until?: number,
  ) =>
    spool({
      is: "turn_ended",
      turn,
      how,
      calls: { total, open, failed },
      ...(until !== undefined && { until }),
    });
  return {
    get facts() {
      return facts;
    },
    get state() {
      return agentRules.state(facts);
    },
    next,
    spool,
    launch,
    begin,
    ended,
    advance(to: number) {
      now = to;
    },
    time(to: number) {
      now = to;
      return next({ is: "time" });
    },
    gone: (readable = true) => next({ is: "gone", spool: readable ? "read" : "unreadable" }),
  };
}

function command(jobs: AgentJob[]) {
  return jobs.find((job) => job.do === "agent_command")?.command;
}

test("a full lifetime request budget refuses questions and denies permissions without opening either", () => {
  const a = agent();
  a.launch();
  a.begin(1);
  const memories = { open: 0, all: 200 };
  expect(
    a.spool({ is: "asks", ask: ask(1), kind: "question", text: "One more?", memories }),
  ).toEqual([]);
  expect(a.facts.waits).toEqual([]);
  const jobs = a.spool({
    is: "asks",
    ask: ask(2),
    kind: "permission",
    text: "Run one more command?",
    memories,
  });
  expect(jobs.some(({ do: action }) => action === "agent_open")).toBe(false);
  expect(command(jobs)).toMatchObject({ do: "decide", ask: ask(2), allow: false });
  a.spool({ is: "settled", ask: ask(2) });
  expect(command(a.ended(1, "normal", 0))).toMatchObject({
    do: "message",
    text: expect.stringContaining("this attempt has reached its request limit"),
  });
  expect(a.facts.ending).toBeUndefined();
});

test("a live execution that never takes its message stops before going on", () => {
  const a = agent();
  expect(command(a.launch())).toMatchObject({ do: "message", text: "Initial prompt" });
  expect(a.time(5 * minute - 1)).toEqual([]);
  expect(a.time(5 * minute)).toEqual([{ do: "agent_stop" }]);
  expect(a.time(5 * minute)).toEqual([]);
  expect(a.gone()).toEqual([{ do: "agent_time", at: 6 * minute }]);
  a.advance(6 * minute);
  expect(a.state).toBe("waiting_input");
  a.time(6 * minute);
  expect(a.state).toBe("pending");
  expect(a.facts.session).toBe("session-1");
  expect(command(a.launch())).toMatchObject({ do: "message", text: "Initial prompt" });
});

test("five going-on delays are counted only once each, and a normal turn resets the count", () => {
  const a = agent();
  a.launch();
  a.begin(1);
  let now = 0;
  for (const [index, minutes] of [1, 5, 15, 30, 60].entries()) {
    const at = now + minutes * minute;
    expect(a.ended(index + 1, "error", 0)).toEqual([{ do: "agent_time", at }]);
    expect(a.time(at - 1)).toEqual([]);
    expect(command(a.time(at))).toMatchObject({ do: "message", text: "Initial prompt" });
    now = at;
    a.begin(index + 2);
  }
  expect(a.ended(6, "error", 0)).toEqual([{ do: "agent_stop" }]);
  a.gone();
  expect(a.state).toBe("failed");

  const b = agent();
  b.launch();
  b.begin(1);
  b.ended(1, "error", 1, [], ["Write report"]);
  expect(command(b.time(minute))).toMatchObject({ text: agentText("continue", ["Write report"]) });
  b.begin(2);
  b.ended(2, "normal", 0);
  expect(b.facts.goingOn).toBe(0);
  expect(command(b.spool({ is: "turn_began", turn: 3 }))).toBeUndefined();
  b.next({ is: "command_refused", id: b.facts.command?.wire.id ?? "", why: "newer_turn" });
  expect(b.ended(3, "error", 0)).toEqual([{ do: "agent_time", at: 2 * minute }]);
});

test("an unreadable spool puts the sent answer in doubt", () => {
  const a = agent();
  a.launch();
  a.begin(1);
  a.spool({ is: "asks", ask: ask(1), kind: "question", text: "Which one?" });
  a.ended(1, "normal", 0);
  a.next({ is: "answer", ask: ask(1), text: "The red one." });
  a.gone(false);
  expect(a.state).toBe("lost");
  expect(a.facts.messages).toContainEqual(
    expect.objectContaining({ text: "The red one.", state: "in_doubt" }),
  );
});

test("a late answer expires in its transaction, and a permission decision times out after two minutes", () => {
  const a = agent({ onTimeout: "continue" });
  a.launch();
  a.begin(1);
  a.spool({ is: "asks", ask: ask(1), kind: "question", text: "Which one?" });
  a.ended(1, "normal", 0);
  a.advance(5_000);
  const late = a.next({ is: "answer", ask: ask(1), text: "Too late" });
  expect(late).toContainEqual({ do: "agent_close", ask: ask(1), outcome: "expired" });
  expect(command(late)).toMatchObject({
    do: "message",
    text: "You asked: Which one?\nAnswer: No answer in time. Decide yourself.",
  });
  a.begin(2);
  a.spool({ is: "asks", ask: ask(2), kind: "permission", text: "Save the report?" });
  expect(command(a.time(10_000))).toMatchObject({ do: "decide", ask: ask(2), allow: false });
  expect(a.time(10_000 + 2 * minute - 1)).toEqual([]);
  expect(a.time(10_000 + 2 * minute)).toEqual([{ do: "agent_stop" }]);
  a.gone();
  expect(a.state).toBe("lost");
});

test("interactive finish waits for questions, and finish names the last known turn", () => {
  const a = agent({ interactive: true });
  a.launch();
  a.begin(1);
  expect(a.spool({ is: "asks", ask: ask(1), kind: "question", text: "Which one?" })).toContainEqual(
    { do: "agent_time", at: 10 * minute },
  );
  a.ended(1, "normal", 0);
  expect(command(a.next({ is: "answer", ask: ask(1), text: "Red" }))).toMatchObject({
    do: "message",
    text: "You asked: Which one?\nAnswer: Red",
  });
  a.begin(2);
  const wait = a.ended(2, "normal", 0).find((job) => job.do === "agent_open")?.wait;
  expect(wait?.for).toBe("finish");
  if (!wait) throw new Error("Missing finish wait");
  expect(command(a.next({ is: "finish", ask: wait.ask }))).toMatchObject({ do: "finish", turn: 2 });
  const obsolete = a.facts.command?.wire.id ?? "";
  a.spool({ is: "turn_began", turn: 3 });
  a.spool({ is: "finished", output: "obsolete" });
  expect(a.facts.result).toBeUndefined();
  expect(a.next({ is: "command_refused", id: obsolete, why: "turn_active" })).toEqual([]);
  expect(command(a.ended(3, "normal", 0))).toMatchObject({ do: "finish", turn: 3 });
  a.spool({ is: "finished", output: "current" });
  expect(a.state).toBe("running");
  a.gone();
  expect(a.state).toBe("collecting");
});

test("the 21st open or 201st total question or permission stops the attempt", () => {
  for (const [limit, settle] of [
    [20, false],
    [200, true],
  ] satisfies [number, boolean][]) {
    const a = agent();
    a.launch();
    a.begin(1);
    for (let i = 1; i <= limit; i++) {
      const kind = i % 2 ? "question" : "permission";
      expect(a.spool({ is: "asks", ask: ask(i), kind, text: "Request" })).toContainEqual(
        expect.objectContaining({ do: "agent_open" }),
      );
      expect(a.spool({ is: "asks", ask: ask(i), kind, text: "Request" })).toEqual([]);
      if (!settle) continue;
      if (kind === "question") a.next({ is: "answer", ask: ask(i), text: "Answer" });
      else a.spool({ is: "settled", ask: ask(i) });
    }
    expect(
      a.spool({ is: "asks", ask: ask(limit + 1), kind: "permission", text: "Request" }),
    ).toEqual([{ do: "agent_stop" }]);
    a.gone();
    expect(a.state).toBe("failed");
  }
});

test("checking output can ask for one correction and cannot finish a newer turn", () => {
  const a = agent({ checkOutput: true });
  a.launch();
  a.begin(1);
  expect(a.ended(1, "normal", 0)).toEqual([{ do: "agent_check_output", turn: 1, text: "" }]);
  a.spool({ is: "turn_began", turn: 2 });
  expect(a.next({ is: "output_checked", turn: 1, valid: true })).toEqual([]);
  expect(a.ended(2, "normal", 0)).toEqual([{ do: "agent_check_output", turn: 2, text: "" }]);
  expect(command(a.next({ is: "output_checked", turn: 2, valid: false }))).toMatchObject({
    do: "message",
    text: agentText("correct_output"),
  });
  expect(a.next({ is: "output_checked", turn: 2, valid: false })).toEqual([]);
  a.begin(3);
  a.spool({
    is: "turn_ended",
    turn: 3,
    how: "normal",
    text: "Still invalid",
    calls: { total: 0, open: [], failed: [] },
  });
  expect(a.next({ is: "output_checked", turn: 3, valid: false })).toEqual([{ do: "agent_stop" }]);
  a.gone();
  expect(a.state).toBe("failed");
});

test("answers on both sides of a checkpoint name their questions in answer order", () => {
  const a = agent({ waitMs: 30 * minute });
  a.launch();
  a.begin(1);
  a.spool({ is: "asks", ask: ask(1), kind: "question", text: "Which colour?" });
  a.spool({ is: "asks", ask: ask(2), kind: "question", text: "Which animal?" });
  a.ended(1, "normal", 2);
  expect(command(a.next({ is: "answer", ask: ask(2), text: "otter" }))).toBeUndefined();
  expect(command(a.time(10 * minute))).toMatchObject({ do: "checkpoint", turn: 1 });
  a.spool({ is: "checkpointed" });
  a.gone();
  expect(a.state).toBe("waiting_input");
  expect(command(a.next({ is: "answer", ask: ask(1), text: "teal" }))).toBeUndefined();
  expect(command(a.launch())).toMatchObject({
    text: "You asked: Which animal?\nAnswer: otter\n\nYou asked: Which colour?\nAnswer: teal",
  });
});

function waiting(onTimeout: AgentSettings["onTimeout"] = "fail", deliveredAt = minute) {
  const a = agent({ waitMs: 30 * minute, onTimeout });
  a.launch();
  a.begin(1);
  a.spool({ is: "asks", ask: ask(1), kind: "question", text: "Which way?" });
  a.advance(deliveredAt);
  expect(
    a.spool(
      { is: "turn_ended", turn: 1, how: "normal", calls: { total: 1, open: [], failed: [] } },
      minute,
    ),
  ).toContainEqual({ do: "agent_time", at: 11 * minute });
  return a;
}

test("a turn end read late gives grace from when the turn ended", () => {
  const a = waiting("fail", 8 * minute);
  expect(a.time(10 * minute)).toEqual([]);
  expect(command(a.time(11 * minute))).toMatchObject({ do: "checkpoint", turn: 1 });
});

test("a turn begun during a checkpoint gets a new grace period after the refusal", () => {
  const a = waiting();
  const checkpoint = command(a.time(11 * minute));
  if (!checkpoint) throw new Error("No checkpoint command");
  a.spool({ is: "turn_began", turn: 2 });
  a.spool({ is: "asks", ask: ask(2), kind: "question", text: "Which colour?" });
  a.advance(12 * minute);
  a.ended(2, "normal", 0);
  expect(
    command(a.next({ is: "command_refused", id: checkpoint.id, why: "newer_turn" })),
  ).toBeUndefined();
  expect(a.time(22 * minute - 1)).toEqual([]);
  expect(command(a.time(22 * minute))).toMatchObject({ do: "checkpoint", turn: 2 });
});

test("an idle container's grace period moves with the newest wait", () => {
  const a = waiting();
  a.advance(3 * minute);
  expect(
    a.spool({ is: "asks", ask: ask(2), kind: "question", text: "Which colour?" }, 2 * minute),
  ).toContainEqual({ do: "agent_time", at: 12 * minute });
  expect(a.time(11 * minute)).toEqual([]);
  expect(command(a.time(12 * minute))).toMatchObject({ do: "checkpoint", turn: 1 });
});

test.each(["before", "saving", "saved", "gone"] as const)(
  "an answer arrives once when the checkpoint is %s",
  (when) => {
    const a = waiting();
    const answer = { is: "answer", ask: ask(1), text: "Left" } as const;
    const expected = { do: "message", text: "You asked: Which way?\nAnswer: Left" };
    a.advance(11 * minute - 1);
    if (when === "before") {
      expect(command(a.next(answer))).toMatchObject(expected);
      expect(a.time(11 * minute)).toEqual([]);
    } else {
      expect(command(a.time(11 * minute))).toMatchObject({ do: "checkpoint", turn: 1 });
      if (when === "saved" || when === "gone") a.spool({ is: "checkpointed" });
      if (when === "gone") {
        a.gone();
        expect(a.state).toBe("waiting_input");
      }
      expect(command(a.next(answer))).toBeUndefined();
      if (when === "saving") a.spool({ is: "checkpointed" });
      if (when !== "gone") a.gone();
      expect(a.state).toBe("pending");
      expect(a.facts.session).toBe("session-1");
      expect(command(a.launch())).toMatchObject(expected);
    }
    expect(a.next(answer)).toEqual([]);
    a.begin(when === "before" ? 2 : 1);
    expect(
      a.facts.messages.filter((item) => item.kind === "answer").map(({ state }) => state),
    ).toEqual(["handed"]);
  },
);

test.each(["fail", "continue"] as const)(
  "a question can expire with %s after the container is gone",
  (onTimeout) => {
    const a = waiting(onTimeout);
    a.time(11 * minute);
    a.spool({ is: "checkpointed" });
    a.gone();
    expect(a.time(30 * minute)).toEqual([{ do: "agent_close", ask: ask(1), outcome: "expired" }]);
    expect(a.next({ is: "answer", ask: ask(1), text: "Late" })).toEqual([]);
    expect(a.state).toBe(onTimeout === "fail" ? "failed" : "pending");
    if (onTimeout === "continue") {
      expect(command(a.launch())).toMatchObject({
        text: "You asked: Which way?\nAnswer: No answer in time. Decide yourself.",
      });
    }
  },
);

test("a lost container during a checkpoint leaves an open question answerable", () => {
  const a = waiting();
  a.time(11 * minute);
  expect(a.gone()).toEqual([]);
  expect(a.state).toBe("waiting_input");
  a.next({ is: "answer", ask: ask(1), text: "Left" });
  expect(a.state).toBe("pending");
  expect(a.facts.session).toBe("session-1");
  expect(command(a.launch())).toMatchObject({ text: "You asked: Which way?\nAnswer: Left" });
});

test("a permission keeps the container open even with another wait due to be checkpointed", () => {
  const a = waiting();
  a.spool({ is: "asks", ask: ask(2), kind: "permission", text: "Remove file?" });
  expect(a.time(11 * minute)).toEqual([]);
  expect(a.next({ is: "checkpoint" })).toEqual([]);
  a.spool({ is: "settled", ask: ask(2) });
  expect(command(a.time(11 * minute))).toMatchObject({ do: "checkpoint" });
});

test("a work-limit checkpoint is due immediately", () => {
  const a = agent({ waitMs: 30 * minute });
  a.launch();
  a.begin(1);
  a.advance(minute);
  expect(a.ended(1, "work_limit", 3)).toContainEqual({ do: "agent_time", at: minute });
  expect(command(a.time(minute))).toMatchObject({ do: "checkpoint", turn: 1 });
  a.spool({ is: "checkpointed" });
  a.gone();
  const wait = a.facts.waits[0];
  if (!wait?.ask) throw new Error("No work-limit request");
  a.next({ is: "work", ask: wait.ask, goOn: true });
  expect(command(a.launch())).toMatchObject({ do: "message", text: "Continue.", moreCalls: 3 });
});

test("Go on before the checkpoint job leaves an open question its full grace period", () => {
  const a = agent({ waitMs: 30 * minute });
  a.launch();
  a.begin(1);
  a.spool({ is: "asks", ask: ask(1), kind: "question", text: "Which way?" });
  a.advance(minute);
  a.ended(1, "work_limit", 3);
  const wait = a.facts.waits.find((item) => item.for === "work_limit");
  if (!wait?.ask) throw new Error("No work-limit request");
  a.next({ is: "work", ask: wait.ask, goOn: true });
  expect(a.time(minute)).toEqual([]);
  expect(command(a.time(11 * minute))).toMatchObject({ do: "checkpoint", turn: 1 });
});

test("an interactive step can finish in a new container with its last output", () => {
  const a = agent({ interactive: true, waitMs: 30 * minute });
  a.launch();
  a.begin(1);
  a.spool({
    is: "turn_ended",
    turn: 1,
    how: "normal",
    text: "Ready",
    calls: { total: 0, open: [], failed: [] },
  });
  a.spool({ is: "turn_began", turn: 2 });
  a.ended(2, "normal", 0);
  const wait = a.facts.waits[0];
  if (!wait?.ask) throw new Error("No finish request");
  expect(command(a.time(10 * minute))).toMatchObject({ do: "checkpoint", turn: 2 });
  a.spool({ is: "checkpointed" });
  a.gone();
  a.next({ is: "finish", ask: wait.ask });
  expect(command(a.launch())).toMatchObject({ do: "finish", turn: 0 });
  a.spool({ is: "finished", output: "" });
  a.gone();
  expect(a.facts.result).toEqual({ output: "Ready" });
});

test.each([true, false])(
  "Finish keeps the record when the save has failed (Finish first: %s)",
  (finishFirst) => {
    const a = agent({ interactive: true, checkOutput: true, waitMs: 30 * minute });
    a.launch();
    a.begin(1);
    a.ended(1, "normal", 0);
    const wait = a.facts.waits[0];
    if (!wait?.ask) throw new Error("No finish request");
    const finish = { is: "finish", ask: wait.ask } as const;
    a.time(10 * minute);
    if (finishFirst) a.next(finish);
    a.spool({ is: "checkpoint_failed" });
    a.gone();
    if (!finishFirst) a.next(finish);
    expect(a.state).toBe("pending");
    expect(a.facts.session).toBeUndefined();
    expect(command(a.launch())).toMatchObject({
      do: "message",
      text: expect.stringContaining("Initial prompt"),
    });
  },
);

test("a checkpointed Finish backs off and eventually fails when no container can start", () => {
  const a = agent({ interactive: true, waitMs: 30 * minute });
  a.launch();
  a.begin(1);
  a.ended(1, "normal", 0);
  const wait = a.facts.waits[0];
  if (!wait?.ask) throw new Error("No finish request");
  let now = 10 * minute;
  a.time(now);
  a.spool({ is: "checkpointed" });
  a.gone();
  a.next({ is: "finish", ask: wait.ask });
  a.next({ is: "launch" });
  expect(a.gone()).toContainEqual({ do: "agent_time", at: now + minute });
  now += minute;
  a.time(now);
  a.next({ is: "launch" });
  a.gone();
  expect(a.facts.session).toBeUndefined();
  expect(a.facts.messages).toContainEqual(
    expect.objectContaining({
      kind: "record",
      state: "due",
      text: expect.stringContaining("Initial prompt"),
    }),
  );
  for (const delay of [15, 30, 60]) {
    a.next({ is: "launch" });
    expect(a.gone()).toContainEqual({ do: "agent_time", at: now + delay * minute });
    expect(a.state).toBe("waiting_input");
    now += delay * minute;
    a.time(now);
  }
  a.next({ is: "launch" });
  a.gone();
  expect(a.state).toBe("failed");
});

test("a lost login ends the container, and the step goes on in a new one after the sign-in", () => {
  const a = agent();
  a.launch();
  a.begin(1);
  expect(a.ended(1, "sign_in", 1)).toContainEqual({ do: "agent_stop" });
  expect(a.gone()).toEqual([]);
  expect(a.state).toBe("waiting_input");
  a.next({ is: "signed_in" });
  expect(a.state).toBe("pending");
  expect(command(a.launch())).toMatchObject({ do: "message", text: "Continue." });
});

const quotaTimeout = 7 * 24 * 60 * minute;

function quotaTurn(a: ReturnType<typeof agent>, reset?: number) {
  expect(command(a.launch())).toMatchObject({ do: "message" });
  a.begin(1);
  const jobs = a.ended(1, "quota", 1, [], [], reset);
  expect(command(jobs)).toMatchObject({ do: "checkpoint", turn: 1 });
  a.spool({ is: "checkpointed" });
  a.gone();
  return jobs;
}

test("quota waits follow the reset and double their minimum independently of provider retries", () => {
  const a = agent({ waitMs: quotaTimeout });
  a.launch();
  a.begin(1);
  a.ended(1, "error", 1);
  expect(a.facts.goingOn).toBe(1);
  a.time(minute);
  a.begin(2);
  a.ended(2, "quota", 1, [], [], 20 * minute);
  a.spool({ is: "checkpointed" });
  a.gone();
  expect(a.facts.waits).toMatchObject([{ for: "quota", until: 20 * minute }]);
  let now = 20 * minute;
  a.time(now);
  for (const delay of [10, 20, 40]) {
    quotaTurn(a);
    a.time(now + delay * minute - 1);
    expect(a.state).toBe("waiting_input");
    now += delay * minute;
    a.time(now);
    expect(a.state).toBe("pending");
  }
  expect(a.facts.goingOn).toBe(1);
  a.launch();
  a.begin(1);
  a.ended(1, "normal", 0);
  expect(a.facts.goingOn).toBe(0);
  a.begin(2);
  a.ended(2, "quota", 1);
  expect(a.facts.waits).toMatchObject([{ for: "quota", until: now + 5 * minute }]);
});

test("quota backoff is capped at 6 hours", () => {
  expect(quotaDelay(6)).toBe(320 * minute);
  expect(quotaDelay(7)).toBe(360 * minute);
  expect(quotaDelay(10)).toBe(360 * minute);
});

function quotaQuestion(reset?: number, onTimeout: AgentSettings["onTimeout"] = "fail") {
  const a = agent({ waitMs: quotaTimeout, onTimeout });
  let now = 0;
  for (const delay of [5, 10, 20, 40]) {
    const jobs = quotaTurn(a);
    expect(jobs.some((job) => job.do === "agent_open")).toBe(false);
    now += delay * minute;
    a.time(now);
  }
  const jobs = quotaTurn(a, reset);
  const wait = a.facts.waits[0];
  if (!wait?.ask) throw new Error("Missing quota question");
  expect(jobs).toContainEqual({ do: "agent_open", wait: { ...wait, ask: wait.ask } });
  expect(wait).toMatchObject({ until: quotaTimeout, choices: ["Try again", "Stop"] });
  expect(a.state).toBe("waiting_input");
  expect(a.facts.box).toBe("off");
  return { a, ask: wait.ask, now };
}

test.each(["future", "past", "unknown"] as const)(
  "Try again uses a %s reset exactly once and starts the count at zero",
  (reset) => {
    const until =
      reset === "future" ? quotaTimeout + 120 * minute : reset === "past" ? minute : undefined;
    const { a, ask, now } = quotaQuestion(until);
    expect(a.next({ is: "try_quota_now" })).toEqual([]);
    const work = { is: "work", ask, goOn: true } as const;
    expect(a.next(work)).toContainEqual({ do: "agent_close", ask, outcome: "answered" });
    expect(a.next(work)).toEqual([]);
    if (until !== undefined && until > now) {
      a.time(quotaTimeout);
      expect(a.state).toBe("waiting_input");
      a.time(until);
    }
    expect(a.state).toBe("pending");
    quotaTurn(a);
    expect(a.facts.waits).toMatchObject([
      { for: "quota", until: Math.max(now, until ?? now) + 5 * minute },
    ]);
    expect(a.facts.grant).toBeUndefined();
  },
);

test("Stop at the quota question ends the step", () => {
  const { a, ask } = quotaQuestion();
  a.next({ is: "work", ask, goOn: false });
  expect(a.state).toBe("stopped");
  expect(a.facts.ending?.force).toBe(true);
  expect(a.next({ is: "work", ask, goOn: true })).toEqual([]);
});

test("a late quota answer fails at the first wait's deadline even with on_timeout continue", () => {
  const { a, ask } = quotaQuestion(undefined, "continue");
  a.advance(quotaTimeout);
  expect(a.next({ is: "work", ask, goOn: true })).toContainEqual({
    do: "agent_close",
    ask,
    outcome: "expired",
  });
  expect(a.state).toBe("failed");
  expect(a.facts.ending?.reason).toBe("The usage limit wait expired.");
});

test("the interaction deadline takes precedence over the provider reset", () => {
  const a = agent({ waitMs: 16 * minute, onTimeout: "continue" });
  quotaTurn(a);
  a.time(5 * minute);
  quotaTurn(a);
  a.time(15 * minute);
  quotaTurn(a, 100 * minute);
  a.time(16 * minute);
  expect(a.state).toBe("failed");
});

test.each([20, 70])(
  "a resumed turn ending at %i minutes succeeds when read after the quota deadline",
  (endedAt) => {
    const a = agent({ waitMs: 60 * minute });
    quotaTurn(a);
    a.time(5 * minute);
    a.launch();
    const message = a.facts.command?.wire.id;
    a.advance(70 * minute);
    a.spool({ is: "turn_began", turn: 1, message }, 6 * minute);
    expect(a.time(70 * minute)).toEqual([]);
    expect(
      command(
        a.spool(
          { is: "turn_ended", turn: 1, how: "normal", calls: { total: 1, open: [], failed: [] } },
          endedAt * minute,
        ),
      ),
    ).toMatchObject({ do: "finish" });
    a.spool({ is: "finished", output: "Done" });
    a.gone();
    expect(a.state).toBe("collecting");
  },
);

test.each(["work_limit", "sign_in"] as const)(
  "a %s wait keeps its own deadline after quota",
  (how) => {
    const a = agent({ waitMs: 60 * minute });
    quotaTurn(a);
    a.time(5 * minute);
    a.advance(50 * minute);
    a.launch();
    a.begin(1);
    a.ended(1, how, 1);
    a.gone();
    a.time(60 * minute);
    expect(a.state).toBe("waiting_input");
    expect(a.facts.waits).toMatchObject([{ for: how, until: 110 * minute }]);
  },
);

test("a question can time out and continue after a quota wait", () => {
  const a = agent({ waitMs: 60 * minute, onTimeout: "continue" });
  a.launch();
  a.begin(1);
  a.spool({ is: "asks", ask: ask(1), kind: "question", text: "Which one?" });
  a.advance(minute);
  a.ended(1, "quota", 1);
  a.spool({ is: "checkpointed" });
  a.gone();
  a.time(6 * minute);
  a.time(60 * minute);
  expect(a.state).toBe("pending");
  a.time(61 * minute);
  expect(command(a.launch())).toMatchObject({
    do: "message",
    text: expect.stringContaining("Decide yourself."),
  });
});

test("a quota error after the series deadline expires the wait", () => {
  const a = agent({ waitMs: 60 * minute });
  quotaTurn(a);
  a.time(5 * minute);
  a.launch();
  a.begin(1);
  a.time(60 * minute);
  expect(a.state).toBe("running");
  expect(a.ended(1, "quota", 0)).toContainEqual({ do: "agent_stop" });
  a.gone();
  expect(a.state).toBe("failed");
  expect(a.facts.ending?.reason).toBe("The usage limit wait expired.");
});

test("a readable quota turn keeps its wait when the container disappears before checkpoint confirmation", () => {
  const a = agent({ waitMs: quotaTimeout });
  a.facts.goingOn = 5;
  a.launch();
  a.begin(1);
  a.ended(1, "quota", 1);
  a.gone();
  expect(a.state).toBe("waiting_input");
  expect(a.facts.goingOn).toBe(5);
  a.time(5 * minute);
  expect(a.state).toBe("pending");
});

test("an old stored quota wait keeps its reset and contributes one known quota wait", () => {
  const a = agent({ waitMs: quotaTimeout });
  a.facts.waits.push({ for: "quota", until: 20 * minute, text: "" });
  a.facts.goingOn = 4;
  a.time(20 * minute - 1);
  expect(a.state).toBe("waiting_input");
  a.time(20 * minute);
  expect(a.state).toBe("pending");
  quotaTurn(a);
  expect(a.facts.waits).toMatchObject([{ for: "quota", until: 30 * minute }]);
  expect(a.facts.goingOn).toBe(3);
});

test("a turn that takes too long fails the step, also after a Stop, and Resume goes on", () => {
  for (const stopped of [false, true]) {
    const a = agent();
    a.launch();
    a.begin(1);
    if (stopped) a.next({ is: "end", ending: { state: "stopped", reason: "stopped" } });
    a.spool({
      is: "turn_ended",
      turn: 1,
      how: "timeout",
      text: "Half of it",
      calls: { total: 1, open: ["npm test"], failed: [] },
    });
    a.gone();
    expect(a.state).toBe(stopped ? "stopped" : "failed");
    expect(a.facts.result).toBeUndefined();
    expect(a.facts.inDoubt.map((item) => item.text)).toEqual(["npm test"]);
    expect(
      agentRules
        .resume(a.facts, false, { now: 0, newId: () => uuid(1) })
        .messages.filter((item) => item.state === "due")
        .map((item) => item.text),
    ).toEqual(["Continue."]);
  }
});

test("a full log fails the step and says what was still going on", () => {
  const a = agent();
  a.launch();
  a.begin(1);
  a.spool({
    is: "activity",
    activity: { id: "1", kind: "command", status: "running", title: "npm test", begin: 0 },
  });
  a.spool({ is: "log_limit" });
  a.gone();
  expect(a.state).toBe("failed");
  expect(a.facts.ending?.reason).toBe("log_limit");
  expect(a.facts.inDoubt.map((item) => item.text)).toEqual(["npm test"]);
});

test("an allowed command may work for half an hour; a crash before its end is warned about", () => {
  const a = agent({ waitMs: 100 * minute });
  a.launch();
  a.begin(1);
  a.spool({ is: "asks", ask: ask(1), kind: "permission", text: "npm test" });
  a.next({ is: "permission", ask: ask(1), allow: true });
  a.next({ is: "decision_taken", ask: ask(1) });
  a.time(30 * minute);
  expect(a.state).not.toBe("lost");
  a.gone();
  expect(a.state).toBe("lost");
  expect(a.facts.warn).toBe(true);

  const never = agent({ waitMs: 100 * minute });
  never.launch();
  never.begin(1);
  never.spool({ is: "asks", ask: ask(1), kind: "permission", text: "npm test" });
  never.next({ is: "permission", ask: ask(1), allow: true });
  never.time(3 * minute);
  expect(never.facts.ending?.state).toBe("lost");
});

test("more work is allowed with the next message, also when that is an answer", () => {
  const a = agent();
  a.launch();
  a.begin(1);
  a.spool({ is: "asks", ask: ask(1), kind: "question", text: "Which way?" });
  a.ended(1, "work_limit", 3);
  const limit = a.facts.waits.find((wait) => wait.for === "work_limit")?.ask;
  if (!limit) throw new Error("no limit");
  expect(command(a.next({ is: "work", ask: limit, goOn: true }))).toBeUndefined();
  const sent = command(a.next({ is: "answer", ask: ask(1), text: "left" }));
  expect(sent).toMatchObject({ do: "message", moreCalls: 3 });
  expect(sent && "text" in sent && sent.text).toContain("Answer: left");
  a.begin(2);
  a.ended(2, "work_limit", 3);
  const again = a.facts.waits.find((wait) => wait.for === "work_limit")?.ask;
  if (again)
    expect(command(a.next({ is: "work", ask: again, goOn: true }))).toMatchObject({ moreCalls: 3 });
});

function recordOf(history: AgentHistory): string {
  const a = agent();
  a.launch();
  a.begin(1);
  a.spool({ is: "asks", ask: ask(1), kind: "question", text: "Which way?" });
  a.ended(1, "normal", 1);
  a.gone();
  a.next({ is: "answer", ask: ask(1), text: "left" });
  for (let tries = 0; tries < 2; tries++) {
    expect(a.facts.session).toBe("session-1");
    a.time((tries + 1) * 60 * minute);
    a.next({ is: "launch" });
    a.next({ is: "gone", spool: "read", history });
  }
  expect(a.facts.session).toBeUndefined();
  return a.facts.messages.find((item) => item.kind === "record")?.text ?? "";
}

test("a new conversation hears what the old one did and said, in its order", () => {
  const text = recordOf({
    items: [
      { text: "I look first." },
      { call: "- ls", text: "a.ts" },
      { call: "- rm a.ts (no result)" },
      { text: "Gone." },
    ],
    missing: false,
  });
  expect(text).toContain("Initial prompt");
  expect(text).toEndWith(
    "What you did:\nYou said: I look first.\n- ls\n  Result: a.ts\n- rm a.ts (no result)\nYou said: Gone.",
  );
  expect(recordOf({ items: [], missing: true })).toEndWith(
    "Some of what you did is no longer known.",
  );
});

test("a record has at most 200,000 characters: every call before any result, and the newest first", () => {
  const items = Array.from({ length: 1000 }, (_, i) => ({
    call: `- call ${i}.`,
    text: `result ${i}. ${"x".repeat(i === 999 ? 500_000 : 1000)}`,
  }));
  const text = recordOf({ items, missing: false });
  expect(text.length).toBeLessThanOrEqual(200_000);
  expect(text.length).toBeGreaterThan(190_000);
  for (const part of [
    "Initial prompt",
    "- call 0.",
    "- call 999.",
    "result 999.",
    "result 998.",
    "result 900.",
    "left out or shortened",
  ])
    expect(text).toContain(part);
  expect(text).not.toContain("result 0.");
});

test("when not even the calls fit, the oldest are left out", () => {
  const text = recordOf({
    items: Array.from({ length: 5000 }, (_, i) => ({
      call: `- call ${i}. ${"x".repeat(80)}`,
      text: "result",
    })),
    missing: false,
  });
  expect(text.length).toBeLessThanOrEqual(200_000);
  expect(text).toContain("- call 4999.");
  expect(text).not.toContain("- call 0.");
  expect(text).toContain("left out or shortened");
});

test("a container that never started uses up no try", () => {
  const a = agent();
  for (let i = 1; i < 20; i++) {
    a.next({ is: "launch" });
    a.next({ is: "gone", spool: "read", again: true });
    a.time(i * 2 * minute);
  }
  expect(a.state).not.toBe("failed");
  expect(a.facts.goingOn).toBe(0);
});

test("a stopped step whose agent had just got an answer isn't complete when that turn ended at once", () => {
  const a = agent();
  a.launch();
  a.begin(1);
  a.spool({ is: "asks", ask: ask(1), kind: "question", text: "Which way?" });
  a.ended(1, "normal", 1);
  a.next({ is: "answer", ask: ask(1), text: "left" });
  a.begin(2);
  a.next({ is: "end", ending: { state: "stopped", reason: "Stopped." } });
  a.ended(2, "error", 0);
  a.gone();
  expect(a.state).toBe("stopped");
  expect(a.facts.messages.find((item) => item.kind === "answer")?.state).toBe("in_doubt");
});

test("what is left counts every container of the attempt, and starts anew with each Go on", () => {
  const settings = { callLimit: 3, workMs: 100 };
  const a = agent(settings);
  /** One container with one turn: it does so much, asks, and is ended while it waits. */
  const container = (number: number, calls: number) => {
    const sent = command(a.launch());
    a.begin(1);
    a.spool({ is: "asks", ask: ask(number), kind: "question", text: "Which way?" });
    a.spool({
      is: "turn_ended",
      turn: 1,
      how: "normal",
      calls: { total: calls, open: [], failed: [] },
      used: { calls, milliseconds: 20 },
    });
    a.gone();
    a.next({ is: "answer", ask: ask(number), text: "left" });
    return sent;
  };
  container(1, 1);
  container(2, 1);
  expect(agentLeft(a.facts, settings)).toEqual({ calls: 1, milliseconds: 60 });
  container(3, 1);
  const limit = a.facts.waits[0];
  if (limit?.for !== "work_limit" || !limit.ask) throw new Error("it didn't ask");
  expect(a.state).toBe("waiting_input");
  a.next({ is: "work", ask: limit.ask, goOn: true });
  expect(container(4, 2)).toMatchObject({ moreCalls: 3 });
  expect(agentLeft(a.facts, settings)).toEqual({ calls: 1, milliseconds: 20 });
});

test.each([75, undefined])(
  "an expired tool-call limit says how many calls were available (%s)",
  (callLimit) => {
    const a = agent({ callLimit });
    a.launch();
    a.begin(1);
    a.ended(1, "work_limit", callLimit ?? 500);
    a.time(5001);
    expect(a.facts.ending?.reason).toBe(
      `Used all ${callLimit ?? 500} tool calls, and nobody allowed more in time.`,
    );
  },
);

test("an expired question keeps the question in the ending", () => {
  const a = waiting("fail");
  a.time(30 * minute);
  expect(a.facts.ending?.reason).toBe("Nobody answered its question in time: Which way?");
});

test("a step with nobody to ask ends at its tool-call limit", () => {
  const a = agent({ callLimit: 75 }, true);
  a.launch();
  a.begin(1);
  a.ended(1, "work_limit", 75);
  expect(a.facts.waits).toEqual([]);
  expect(a.facts.ending?.reason).toBe("Used all 75 tool calls. Nobody can allow more.");
});

test("a busy provider backs off twice in the same conversation", () => {
  const a = agent();
  a.launch();
  const error = (turn: number) => {
    a.begin(turn);
    a.spool({
      is: "turn_ended",
      turn,
      how: "error",
      reason: "Codex is busy. Try again later.",
      calls: { total: 0, open: [], failed: [] },
    });
  };
  error(1);
  expect(a.facts.tryAt).toBe(minute);
  expect(a.facts.ending).toBeUndefined();
  a.time(minute);
  error(2);
  expect(a.facts.tryAt).toBe(6 * minute);
  expect(a.facts.session).toBe("session-1");
  a.time(6 * minute);
  error(3);
  expect(a.facts.ending).toMatchObject({ state: "failed", couldntCheck: true });
});
