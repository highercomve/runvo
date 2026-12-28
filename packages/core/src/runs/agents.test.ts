import { expect, test } from "bun:test";
import { type AgentEvent, type AgentStep, type Compiled, type Given, id, type RunEvent, type RunJob } from "../types";
import { runRules } from "./index";

const uuid = (number: number) => `01890f3d-4f4a-7000-8000-${String(number).padStart(12, "0")}`;
const ask = id<"ask">().parse(uuid(1));
const secondAsk = id<"ask">().parse(uuid(2));

function run() {
  let number = 2;
  const given: Given = { now: 0, newId: () => uuid(++number) };
  const owner = { user: id<"user">().parse(given.newId()) };
  const step: AgentStep = { id: "review", type: "agent", prompt: "Review the result." };
  const plan: Compiled = { pipeline: { name: "Review", version: 1, steps: [step] }, steps: [{ step, after: [] }] };
  let { facts } = runRules.begin(id<"run">().parse(given.newId()), plan, {}, given);
  const attempt = () => {
    const value = facts.attempts.at(-1);
    if (!value) throw new Error("Missing attempt");
    return value;
  };
  function apply(event: RunEvent): RunJob[] {
    const result = runRules.next(facts, event, given);
    if (!result.ok) throw new Error(result.problems[0]?.text);
    facts = result.value.facts;
    return result.value.jobs;
  }
  const message = (event: Extract<AgentEvent, { is: "spool" | "gone" | "command_refused" | "output_checked" }>, launchVersion = attempt().launchVersion ?? 0) =>
    apply({ is: "agent", attempt: attempt().id, launchVersion, event });
  const action = (event: Extract<AgentEvent, { ask: unknown }>) => apply({ is: "agent", attempt: attempt().id, event });
  const tap = (button: "resume_step" | "restart_step", sendAgain?: boolean) => apply({ is: "tap", button, step: step.id, basis: facts.basis, by: owner, sendAgain });
  const time = () => apply({ is: "time" });
  function advanceEpoch() {
    time();
    apply({ is: "epoch_confirmed", attempt: attempt().id });
    time();
    time();
  }
  return { attempt, message, action, tap, time, advanceEpoch, apply, buttons: () => runRules.buttons(facts) };
}

function sent(jobs: RunJob[]) {
  const work = jobs.find((job) => job.do === "agent_command")?.command;
  if (work?.do !== "message") throw new Error("Missing agent message");
  return work;
}

for (const sendAgain of [false, true]) {
  test(`resuming an unclear agent takes its session and requests, sendAgain=${sendAgain}`, () => {
    const r = run();
    r.time();
    const original = r.attempt();
    expect(original.state).toBe("starting");
    expect(r.message({ is: "spool", event: { is: "ready", number: 1, at: 0, session: "wrong" } }, 0)).toEqual([]);
    const prompt = sent(r.message({ is: "spool", event: { is: "ready", number: 1, at: 0, session: "saved" } }));
    r.message({ is: "spool", event: { is: "turn_began", number: 2, at: 0, turn: 1, message: prompt.id } });
    r.message({ is: "spool", event: { is: "asks", number: 3, at: 0, ask, kind: "question", text: "What should I review?" } });
    r.message({ is: "spool", event: { is: "turn_ended", number: 4, at: 0, turn: 1, how: "normal", calls: { total: 0, open: [], failed: [] } } });
    expect(r.attempt().state).toBe("waiting_input");
    const answer = sent(r.action({ is: "answer", ask, text: "The first result." }));
    r.message({ is: "spool", event: { is: "turn_began", number: 5, at: 0, turn: 2, message: answer.id } });
    r.message({ is: "spool", event: { is: "asks", number: 6, at: 0, ask: secondAsk, kind: "question", text: "How far back?" } });
    r.message({ is: "gone", spool: "read" });
    expect(r.attempt().state).toBe("lost");
    expect(r.buttons()).toContainEqual(expect.objectContaining({ name: "resume_step", needsSendAgain: true }));
    expect(() => r.tap("resume_step")).toThrow("Choose whether to send the answer again.");
    expect(r.tap("resume_step", sendAgain)).toContainEqual(expect.objectContaining({ do: "look_again" }));
    r.advanceEpoch();
    expect(r.attempt().id).not.toBe(original.id);
    expect(r.attempt().epoch).toBe(original.epoch + 1);
    expect(r.attempt().resumeFrom).toBe(original.id);
    expect(r.attempt().agent?.session).toBe("saved");
    expect(r.attempt().state).toBe("waiting_input");
    r.action({ is: "answer", ask: secondAsk, text: "A week." });
    r.time();
    const next = sent(r.message({ is: "spool", event: { is: "ready", number: 1, at: 0 } }));
    expect(next.text).toBe(`${sendAgain ? "You asked: What should I review?\nAnswer: The first result.\n\n" : ""}Continue.\n\nYou asked: How far back?\nAnswer: A week.`);

    r.tap("restart_step");
    r.time();
    expect(r.attempt().agent).toBeUndefined();
    expect(r.attempt().resumeFrom).toBeUndefined();
  });
}
