// The server is killed after every single transaction, and before and after every request to the runner and every write to a log.
// Whatever the moment: the run ends as plan/model/run.model.ts and files.model.ts say, and laws 1 to 6 of LAWS.md hold.
import { expect, test } from "bun:test";
import type { ButtonName, RunFacts, RunId } from "@runvo/core";
import type { Backend, Clock } from "@runvo/ports";
import { makeWorld, type Play, pipeline, request, savePipeline, script, who } from "./world.test";

type Tap = { when(facts: RunFacts): boolean; button: ButtonName; step?: string; took(facts: RunFacts): boolean };
type Story = { yaml: string; play?: Play; taps?: Tap[]; slow?: boolean; state: RunFacts["state"]; steps: string[]; launches: Record<string, number> };
const latest = (facts: RunFacts, step: string) => facts.attempts.findLast((attempt) => attempt.step === step);
const over = (facts: RunFacts) => facts.state !== "queued" && facts.state !== "running";

/** Requests that take so long that a tap comes in between. */
const slow = (runner: Backend, clock: Clock): Partial<Backend> => {
  const wait = (milliseconds: number) => new Promise<void>((done) => void clock.after(milliseconds, done));
  return {
    prepare_image: (name) => wait(1000).then(() => runner.prepare_image(name)),
    stop: (execution, reason) => wait(2000).then(() => runner.stop(execution, reason)),
    collect: (execution) => wait(400).then(() => runner.collect(execution)),
  };
};

/** Lives the story, where each program dies after so many points. Answers how many points the first one had. */
async function tell(story: Story, kills: (life: number) => number): Promise<{ points: number; lives: number }> {
  const world = makeWorld(story.play, story.slow ? slow : undefined);
  const yaml = await savePipeline(world.live(), story.yaml);
  let lives = 0;
  let program = world.live(kills(lives++));
  const first = program;
  world.boot(program);
  let run: RunId | undefined;
  const taps = [...(story.taps ?? [])];
  const owner = async () => {
    if (program.dead) {
      program = world.live(kills(lives++));
      world.boot(program);
    }
    const { runs, starts } = program.services;
    // The page sends the same request again until it gets an answer. A dead program never answers.
    if (!run) {
      void starts["start.now"](who, { pipeline: yaml, inputs: {} }, request("start")).then(
        (answer) => (run = answer.ok ? answer.value.run : undefined),
        () => {},
      );
      return;
    }
    const [tap] = taps;
    const facts = world.facts(run);
    if (tap?.took(facts)) taps.shift();
    else if (tap?.when(facts)) await runs["run.press"](who, { id: run, button: tap.button, basis: String(facts.basis), ...(tap.step && { step: tap.step }) }, request("tap")).catch(() => {});
  };
  const ended = await world.pass(1500, () => run !== undefined && !taps.length && over(world.facts(run)) && world.idle(), owner);
  if (!ended || !run) throw new Error(`it hangs: ${JSON.stringify(run && world.facts(run).attempts)} ${JSON.stringify(world.store.everything().jobs)}`);
  const facts = world.facts(run);
  expect(world.broken()).toEqual([]);
  expect({ state: facts.state, steps: story.steps.map((_, i) => latest(facts, facts.compiled.steps[i]?.step.id ?? "")?.state) }).toEqual({ state: story.state, steps: story.steps as never });
  expect(Object.fromEntries(Object.keys(story.launches).map((step) => [step, world.launched(step).length]))).toEqual(story.launches);
  expect(world.store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  return { points: first.points, lives };
}

const yaml = pipeline(script("one"), script("two"));
const running = (step: string) => (facts: RunFacts) => latest(facts, step)?.state === "running";
const stopRun: Tap = { when: running("one"), button: "stop_run", took: (facts) => facts.wantStop };
const stories: Record<string, Story> = {
  "two steps, one after the other": { yaml, state: "succeeded", steps: ["succeeded", "succeeded"], launches: { one: 1, two: 1 } },
  "a step that fails is tried again once": {
    yaml: pipeline(script("one", "    retry: 1\n"), script("two")),
    play: (step, time) => ({ success: step !== "one" || time > 1 }),
    state: "succeeded",
    steps: ["succeeded", "succeeded"],
    launches: { one: 2, two: 1 },
  },
  "nobody knows how a step ended": { yaml, play: (step) => (step === "one" ? "unknown" : { success: true }), state: "failed", steps: ["lost", "pending"], launches: { one: 1, two: 0 } },
  Stop: { yaml, play: () => "never", taps: [stopRun], state: "stopped", steps: ["stopped", "pending"], launches: { one: 1, two: 0 } },
  "Stop before the step runs": {
    yaml,
    slow: true,
    play: () => "never",
    taps: [{ ...stopRun, when: (facts) => latest(facts, "one")?.state === "starting" }],
    state: "stopped",
    steps: ["stopped", "pending"],
    launches: { one: 0, two: 0 },
  },
  "Stop just as the step ends": {
    yaml,
    slow: true,
    taps: [{ ...stopRun, when: (facts) => latest(facts, "one")?.state === "collecting" }],
    state: "stopped",
    steps: ["succeeded", "pending"],
    launches: { one: 1, two: 0 },
  },
  "Stop, then Resume": {
    yaml,
    play: (step, time) => (step === "one" && time === 1 ? "never" : { success: true }),
    taps: [stopRun, { when: over, button: "resume_run", took: (facts) => !facts.wantStop }],
    state: "succeeded",
    steps: ["succeeded", "succeeded"],
    launches: { one: 2, two: 1 },
  },
  "Restart of the first step while the second one runs": {
    yaml,
    play: (step, time) => (step === "two" && time === 1 ? "never" : { success: true }),
    taps: [{ when: running("two"), button: "restart_step", step: "one", took: (facts) => (latest(facts, "one")?.epoch ?? 0) > 1 || facts.restart !== undefined }],
    state: "succeeded",
    steps: ["succeeded", "succeeded"],
    launches: { one: 2, two: 2 },
  },
};

for (const [name, story] of Object.entries(stories)) {
  test(`${name}: killed at every point`, async () => {
    const { points } = await tell(story, () => Number.POSITIVE_INFINITY);
    expect(points).toBeGreaterThan(20);
    for (let at = 1; at <= points; at++) {
      try {
        await tell(story, (life) => (life === 0 ? at : Number.POSITIVE_INFINITY));
      } catch (cause) {
        throw new Error(`killed at point ${at} of ${points}: ${cause}`, { cause });
      }
    }
  }, 60_000);
  test(`${name}: killed again and again`, async () => {
    for (const each of [25, 31, 40]) expect((await tell(story, (life) => (life < 12 ? each + life : Number.POSITIVE_INFINITY))).lives).toBeGreaterThan(1);
  }, 60_000);
}
