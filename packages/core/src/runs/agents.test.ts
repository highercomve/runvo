import { expect, test } from "bun:test";
import {
  type AgentEvent,
  type AgentStep,
  type ButtonName,
  type Compiled,
  type Given,
  id,
  type RunEvent,
  type RunJob,
} from "../types";
import { runRules } from "./index";

const uuid = (number: number) => `01890f3d-4f4a-7000-8000-${String(number).padStart(12, "0")}`;
const ask = id<"ask">().parse(uuid(1));
const secondAsk = id<"ask">().parse(uuid(2));

function run(parallel = false) {
  let number = 2;
  const given: Given = { now: 0, newId: () => uuid(++number) };
  const owner = { user: id<"user">().parse(given.newId()) };
  const step: AgentStep = { id: "review", type: "agent", prompt: "Review the result." };
  const sibling: AgentStep = { ...step, id: "sibling" };
  const plan: Compiled = parallel
    ? {
        pipeline: {
          name: "Review",
          version: 1,
          steps: [{ id: "both", parallel: [step, sibling] }],
        },
        steps: [step, sibling].map((step) => ({ step, group: "both", after: [] })),
      }
    : { pipeline: { name: "Review", version: 1, steps: [step] }, steps: [{ step, after: [] }] };
  let { facts } = runRules.begin(id<"run">().parse(given.newId()), plan, {}, given);
  const attempt = (name = step.id) => {
    const value = facts.attempts.findLast((entry) => entry.step === name);
    if (!value) throw new Error("Missing attempt");
    return value;
  };

  function apply(event: RunEvent): RunJob[] {
    const result = runRules.next(facts, event, given);
    if (!result.ok) throw new Error(result.problems[0]?.text);
    facts = result.value.facts;
    return result.value.jobs;
  }

  const message = (
    event: Extract<AgentEvent, { is: "spool" | "gone" | "command_refused" | "output_checked" }>,
    launchVersion = attempt().launchVersion ?? 0,
  ) => apply({ is: "agent", attempt: attempt().id, launchVersion, event });

  const action = (event: Extract<AgentEvent, { ask: unknown }>) =>
    apply({ is: "agent", attempt: attempt().id, event });

  const tap = (button: ButtonName, sendAgain?: boolean, basis = facts.basis, name = step.id) =>
    apply({ is: "tap", button, step: name, basis, by: owner, sendAgain });
  const time = () => apply({ is: "time" });
  function advanceEpoch() {
    time();
    apply({ is: "epoch_confirmed", attempt: attempt().id });
    time();
    time();
  }
  return {
    attempt,
    message,
    action,
    tap,
    time,
    advanceEpoch,
    apply,
    given,
    basis: () => facts.basis,
    buttons: () => runRules.buttons(facts),
  };
}

function sent(jobs: RunJob[]) {
  const work = jobs.find((job) => job.do === "agent_command")?.command;
  if (work?.do !== "message") throw new Error("Missing agent message");
  return work;
}

function quotaRun({ question = false, parallel = false } = {}) {
  const r = run(parallel);
  r.time();
  const prompt = sent(
    r.message({ is: "spool", event: { is: "ready", number: 1, at: 0, session: "saved" } }),
  );
  r.message({
    is: "spool",
    event: { is: "turn_began", number: 2, at: 0, turn: 1, message: prompt.id },
  });
  if (question)
    r.message({
      is: "spool",
      event: { is: "asks", number: 3, at: 0, ask, kind: "question", text: "Which result?" },
    });
  const until = 900_000;
  const jobs = r.message({
    is: "spool",
    event: {
      is: "turn_ended",
      number: 4,
      at: 0,
      turn: 1,
      how: "quota",
      calls: { total: 1, open: [], failed: [] },
      until,
    },
  });
  const checkpoint = jobs.find((job) => job.do === "agent_command")?.command;
  const saved = () => {
    r.message({ is: "spool", event: { is: "checkpointed", number: 5, at: 0 } });
    r.message({ is: "gone", spool: "read" });
  };

  const ready = () =>
    sent(r.message({ is: "spool", event: { is: "ready", number: 1, at: r.given.now } }));
  return { ...r, until, checkpoint, saved, ready };
}

test("Try now keeps the attempt and lets only one tap end each quota wait", () => {
  const r = quotaRun();
  const original = r.attempt();
  const basis = r.basis();
  expect(r.buttons()).toContainEqual({ name: "try_now", step: "review", runsAgain: [] });
  r.saved();
  r.tap("try_now");
  expect(r.time()).toContainEqual(expect.objectContaining({ do: "launch", attempt: original.id }));
  const command = r.ready();
  expect(command.text).toBe("Continue.");
  expect(r.attempt()).toMatchObject({
    id: original.id,
    epoch: original.epoch,
    agent: { session: "saved", goingOn: 0 },
  });
  expect(() => r.tap("try_now", undefined, basis)).toThrow("The run changed.");
  r.message({
    is: "spool",
    event: { is: "turn_began", number: 2, at: 0, turn: 1, message: command.id },
  });
  r.message({
    is: "spool",
    event: {
      is: "turn_ended",
      number: 3,
      at: 0,
      turn: 1,
      how: "quota",
      calls: { total: 1, open: [], failed: [] },
      until: r.until + 60_000,
    },
  });
  expect(r.buttons()).toContainEqual({ name: "try_now", step: "review", runsAgain: [] });
  expect(r.attempt().agent?.waits).toMatchObject([{ for: "quota", until: r.until + 60_000 }]);
  expect(() => r.tap("try_now", undefined, basis)).toThrow("The run changed.");
  r.tap("try_now");
  expect(r.attempt().agent?.waits).toEqual([]);
});

test("Try now leaves a question open and sends the due messages after the answer", () => {
  const r = quotaRun({ question: true });
  r.saved();
  expect(r.tap("try_now")).toEqual([]);
  expect(r.attempt().state).toBe("waiting_input");
  expect(r.attempt().agent?.waits).toMatchObject([{ for: "question", ask }]);
  r.action({ is: "answer", ask, text: "The first." });
  r.time();
  expect(r.ready().text).toBe("Continue.\n\nYou asked: Which result?\nAnswer: The first.");
});

test.each(["tap", "timer"] as const)(
  "a quota %s wakes a checkpointed session in the same attempt",
  (wake) => {
    const r = quotaRun();
    const original = r.attempt();
    expect(r.checkpoint).toMatchObject({ do: "checkpoint", turn: 1 });
    if (wake === "tap") r.tap("try_now");
    else {
      r.given.now = r.until;
      r.apply({ is: "agent", attempt: original.id, event: { is: "time" } });
    }
    r.saved();
    expect(r.attempt().quiet).toBe(true);
    expect(r.time()).toContainEqual(
      expect.objectContaining({ do: "launch", attempt: original.id }),
    );
    expect(r.attempt()).toMatchObject({
      id: original.id,
      epoch: original.epoch,
      agent: { session: "saved" },
    });
    expect(r.ready().text).toBe("Continue.");
  },
);

test.each(["reset", "stop", "restart"] as const)(
  "a Try now tap after %s changes nothing",
  (after) => {
    const r = quotaRun();
    const basis = r.basis();
    if (after === "reset") r.given.now = r.until;
    if (after === "stop") r.tap("stop_step");
    if (after === "restart") {
      r.tap("restart_step");
      r.time();
    }
    const before = r.attempt();
    expect(() => r.tap("try_now", undefined, basis)).toThrow(
      after === "reset" ? "The quota wait has changed or ended." : "The run changed.",
    );
    expect(r.attempt()).toBe(before);
    if (after === "reset") {
      r.apply({ is: "agent", attempt: before.id, event: { is: "time" } });
      r.saved();
      r.time();
      expect(r.ready().text).toBe("Continue.");
    }
  },
);

test("Try now goes on after the quota container was lost without spending a provider retry", () => {
  const r = quotaRun();
  const original = r.attempt();
  r.message({ is: "gone", spool: "read" });
  expect(r.attempt().agent?.goingOn).toBe(0);
  expect(r.attempt().agent?.tryAt).toBeUndefined();
  r.tap("try_now");
  expect(r.time()).toContainEqual(expect.objectContaining({ do: "launch", attempt: original.id }));
  expect(r.ready().text).toBe("Continue.");
});

test("a quota retry can launch after its wait closed even when the old deadline has passed", () => {
  const r = quotaRun();
  r.saved();
  r.tap("try_now");
  r.given.now = 7 * 86_400_000;
  expect(r.time()).toContainEqual(
    expect.objectContaining({ do: "launch", attempt: r.attempt().id }),
  );
  expect(r.ready().text).toBe("Continue.");
});

test("one Try now closes overlapping quota waits and an older basis cannot clear them", () => {
  const r = quotaRun();
  const basis = r.basis();
  r.message({ is: "spool", event: { is: "turn_began", number: 5, at: 0, turn: 2 } });
  r.message({
    is: "spool",
    event: {
      is: "turn_ended",
      number: 6,
      at: 0,
      turn: 2,
      how: "quota",
      calls: { total: 1, open: [], failed: [] },
      until: r.until + 60_000,
    },
  });
  expect(r.attempt().agent?.waits).toHaveLength(2);
  expect(() => r.tap("try_now", undefined, basis)).toThrow("The run changed.");
  r.given.now = r.until;
  const latest = r.basis();
  r.tap("try_now");
  expect(r.attempt().agent?.waits).toEqual([]);
  expect(() => r.tap("try_now", undefined, latest)).toThrow("The run changed.");
});

test.each(["requested", "in progress"] as const)(
  "Try now stays available when a parallel restart is %s",
  (stage) => {
    const r = quotaRun({ parallel: true });
    r.saved();
    r.time(); // launch the sibling
    const basis = r.basis();
    r.tap("restart_step", undefined, basis, "sibling");
    if (stage === "in progress") r.time();
    expect(r.buttons()).toContainEqual({ name: "try_now", step: "review", runsAgain: [] });
    expect(() => r.tap("try_now", undefined, basis)).toThrow("The run changed.");
    r.tap("try_now");
    expect(r.attempt().state).toBe("pending");
    expect(r.time()).not.toContainEqual(
      expect.objectContaining({ do: "launch", attempt: r.attempt().id }),
    );
  },
);

for (const sendAgain of [false, true]) {
  test(`resuming an unclear agent takes its session and requests, sendAgain=${sendAgain}`, () => {
    const r = run();
    r.time();
    const original = r.attempt();
    expect(original.state).toBe("starting");
    expect(
      r.message({ is: "spool", event: { is: "ready", number: 1, at: 0, session: "wrong" } }, 0),
    ).toEqual([]);
    const prompt = sent(
      r.message({ is: "spool", event: { is: "ready", number: 1, at: 0, session: "saved" } }),
    );
    r.message({
      is: "spool",
      event: { is: "turn_began", number: 2, at: 0, turn: 1, message: prompt.id },
    });
    r.message({
      is: "spool",
      event: { is: "asks", number: 3, at: 0, ask, kind: "question", text: "What should I review?" },
    });
    r.message({
      is: "spool",
      event: {
        is: "turn_ended",
        number: 4,
        at: 0,
        turn: 1,
        how: "normal",
        calls: { total: 0, open: [], failed: [] },
      },
    });
    expect(r.attempt().state).toBe("waiting_input");
    const answer = sent(r.action({ is: "answer", ask, text: "The first result." }));
    r.message({
      is: "spool",
      event: { is: "turn_began", number: 5, at: 0, turn: 2, message: answer.id },
    });
    r.message({
      is: "spool",
      event: {
        is: "asks",
        number: 6,
        at: 0,
        ask: secondAsk,
        kind: "question",
        text: "How far back?",
      },
    });
    r.message({ is: "gone", spool: "read" });
    expect(r.attempt().state).toBe("lost");
    expect(r.buttons()).toContainEqual(
      expect.objectContaining({ name: "resume_step", needsSendAgain: true }),
    );
    expect(() => r.tap("resume_step")).toThrow("Choose whether to send the answer again.");
    expect(r.tap("resume_step", sendAgain)).toContainEqual(
      expect.objectContaining({ do: "look_again" }),
    );
    r.advanceEpoch();
    expect(r.attempt().id).not.toBe(original.id);
    expect(r.attempt().epoch).toBe(original.epoch + 1);
    expect(r.attempt().resumeFrom).toBe(original.id);
    expect(r.attempt().agent?.session).toBe("saved");
    expect(r.attempt().state).toBe("waiting_input");
    r.action({ is: "answer", ask: secondAsk, text: "A week." });
    r.time();
    const next = sent(r.message({ is: "spool", event: { is: "ready", number: 1, at: 0 } }));
    expect(next.text).toBe(
      `${sendAgain ? "You asked: What should I review?\nAnswer: The first result.\n\n" : ""}Continue.\n\nYou asked: How far back?\nAnswer: A week.`,
    );

    r.tap("restart_step");
    r.time();
    expect(r.attempt().agent).toBeUndefined();
    expect(r.attempt().resumeFrom).toBeUndefined();
  });
}

test.each([
  ["secret", { secrets: ["NEEDED"] }],
  ["tool login", { tools: [{ use: "github", login: "work" }] }],
] satisfies [string, Partial<AgentStep>][])(
  "a step with a %s asks before starting on clean files",
  (_name, risk) => {
    let number = 10;
    const given = { now: 0, newId: () => uuid(++number) };
    const selected = { agent: "claude", model: "opus" };
    const nextModel = { agent: "codex", model: "gpt" };
    const step: AgentStep = {
      id: "review",
      type: "agent",
      prompt: "Review",
      pick_from: [[selected, nextModel]],
      on_limit: "next",
      ...risk,
    };
    const compiled: Compiled = {
      pipeline: { name: "Review", version: 1, steps: [step] },
      steps: [{ step, after: [] }],
    };
    let { facts } = runRules.begin(id<"run">().parse(given.newId()), compiled, {}, given);
    const attempt = facts.attempts[0]?.id;
    if (!attempt) throw new Error("No attempt");
    function apply(event: RunEvent) {
      const result = runRules.next(facts, event, given);
      if (!result.ok) throw new Error(JSON.stringify(result));
      facts = result.value.facts;
      return result.value.jobs;
    }
    const pick = apply({ is: "time" }).find(({ do: job }) => job === "pick_model");
    if (pick?.do !== "pick_model") throw new Error("No pick requested");
    apply({ is: "model_picked", attempt, at: pick.at, pick: { choice: selected, reasons: [] } });
    apply({ is: "time" });
    const login = id<"login">().parse(given.newId());
    const spool = (event: Extract<AgentEvent, { is: "spool" }>["event"]) =>
      apply({
        is: "agent",
        attempt,
        launchVersion: 1,
        quotaLogin: login,
        event: { is: "spool", event },
      });
    const prompt = sent(spool({ is: "ready", number: 1, at: given.now }));
    spool({ is: "turn_began", number: 2, at: given.now, turn: 1, message: prompt.id });
    const quota = spool({
      is: "turn_ended",
      number: 3,
      at: given.now,
      turn: 1,
      how: "quota",
      until: 3_600_000,
      calls: { total: 1, open: [], failed: [] },
    });
    expect(quota.some(({ do: job }) => job === "quota_pick")).toBe(false);
    expect(
      apply({ is: "agent", attempt, launchVersion: 1, event: { is: "gone", spool: "read" } }),
    ).toContainEqual({ do: "quota_pick", attempt, launchVersion: 1, at: given.now });
    expect(
      apply({
        is: "quota_choices",
        attempt,
        choices: [nextModel],
        pick: { choice: nextModel, reasons: [] },
      }),
    ).toContainEqual(
      expect.objectContaining({
        do: "agent_open",
        wait: expect.objectContaining({
          text: expect.stringContaining("1 tool call"),
          choices: ["Go on with gpt on clean files", "Wait"],
        }),
      }),
    );
    expect(facts.attempts).toHaveLength(1);
  },
);
