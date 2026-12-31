// The server is killed after every single transaction, and before and after every request to the runner and every write to a log.
// Whatever the moment: the run ends as plan/model/run.model.ts and files.model.ts say, and laws 1
// to 6 of LAWS.md hold.
import { expect, test } from "bun:test";
import type { ButtonName, RunFacts, RunId } from "@runvo/core";
import type { Backend, Clock } from "@runvo/ports";
import { makeWorld, type Play, pipeline, request, savePipeline, script, who } from "./world.test";

type Tap = {
  when(facts: RunFacts): boolean;
  button: ButtonName;
  step?: string;
  took(facts: RunFacts): boolean;
};

type Story = {
  yaml: string;
  play?: Play;
  taps?: Tap[];
  slow?: boolean;
  state: RunFacts["state"];
  steps: string[];
  launches: Record<string, number>;
  toleratedSibling?: string;
};

const latest = (facts: RunFacts, step: string) =>
  facts.attempts.findLast((attempt) => attempt.step === step);

const over = (facts: RunFacts) => facts.state !== "queued" && facts.state !== "running";

/** Requests that take so long that a tap comes in between. */
const slow = (runner: Backend, clock: Clock): Partial<Backend> => {
  const wait = (milliseconds: number) =>
    new Promise<void>((done) => void clock.after(milliseconds, done));
  return {
    prepare_image: (name) => wait(1000).then(() => runner.prepare_image(name)),
    stop: (execution, reason) => wait(2000).then(() => runner.stop(execution, reason)),
    collect: (execution) => wait(400).then(() => runner.collect(execution)),
  };
};

/**
 * Lives the story, where each program dies after so many points. Answers how many points the first
 * one had.
 */
async function tell(
  story: Story,
  kills: (life: number) => number,
): Promise<{ points: number; lives: number }> {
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
    else if (tap?.when(facts))
      await runs["run.press"](
        who,
        {
          id: run,
          button: tap.button,
          basis: String(facts.basis),
          ...(tap.step && { step: tap.step }),
        },
        request("tap"),
      ).catch(() => {});
  };
  const ended = await world.pass(
    1500,
    () => run !== undefined && !taps.length && over(world.facts(run)) && world.idle(),
    owner,
  );
  if (!ended || !run)
    throw new Error(
      `it hangs: ${JSON.stringify(run && world.facts(run).attempts)} ${JSON.stringify(world.store.everything().jobs)}`,
    );
  const facts = world.facts(run);
  expect(world.broken()).toEqual([]);
  expect({
    state: facts.state,
    steps: story.steps.map((_, i) => latest(facts, facts.compiled.steps[i]?.step.id ?? "")?.state),
  }).toEqual({ state: story.state, steps: story.steps as never });
  expect(
    Object.fromEntries(
      Object.keys(story.launches).map((step) => [step, world.launched(step).length]),
    ),
  ).toEqual(story.launches);
  if (story.toleratedSibling) {
    const file = world.launched(story.toleratedSibling).at(-1)?.files;
    if (!file || file === "none" || file === "copy")
      throw new Error("missing published sibling copy");
    expect(world.launched("after")[0]?.spec.files.siblings[story.toleratedSibling]).toBe(file);
  }
  expect(world.store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  return { points: first.points, lives };
}

const yaml = pipeline(script("one"), script("two"));
const running = (step: string) => (facts: RunFacts) => latest(facts, step)?.state === "running";
const stopRun: Tap = { when: running("one"), button: "stop_run", took: (facts) => facts.wantStop };

const stories: Record<string, Story> = {
  "tolerated parallel failure after retry": {
    yaml: pipeline(
      `  - id: checks\n    parallel:\n      - { id: a, type: script, image: alpine:3, run: ./a.sh, retry: 1, continue_on_error: true }\n      - { id: b, type: script, image: alpine:3, run: ./b.sh }\n`,
      script("after"),
    ),
    play: (step) => ({ success: step !== "a" }),
    state: "succeeded",
    steps: ["failed", "succeeded", "succeeded"],
    launches: { a: 2, b: 1, after: 1 },
    toleratedSibling: "a",
  },
  "two steps, one after the other": {
    yaml,
    state: "succeeded",
    steps: ["succeeded", "succeeded"],
    launches: { one: 1, two: 1 },
  },
  "a step that fails is tried again once": {
    yaml: pipeline(script("one", "    retry: 1\n"), script("two")),
    play: (step, time) => ({ success: step !== "one" || time > 1 }),
    state: "succeeded",
    steps: ["succeeded", "succeeded"],
    launches: { one: 2, two: 1 },
  },
  "nobody knows how a step ended": {
    yaml,
    play: (step) => (step === "one" ? "unknown" : { success: true }),
    state: "failed",
    steps: ["lost", "pending"],
    launches: { one: 1, two: 0 },
  },
  Stop: {
    yaml,
    play: () => "never",
    taps: [stopRun],
    state: "stopped",
    steps: ["stopped", "pending"],
    launches: { one: 1, two: 0 },
  },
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
    taps: [
      {
        when: running("two"),
        button: "restart_step",
        step: "one",
        took: (facts) => (latest(facts, "one")?.epoch ?? 0) > 1 || facts.restart !== undefined,
      },
    ],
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
    for (const each of [25, 31, 40])
      expect(
        (await tell(story, (life) => (life < 12 ? each + life : Number.POSITIVE_INFINITY))).lives,
      ).toBeGreaterThan(1);
  }, 60_000);
}

/**
 * Multi-run / limit kill harness: kills the server at `killedAt`, restarts, and verifies final
 * state and invariants.
 */
async function tellMany(
  yaml: string,
  count: number,
  expected: { states: RunFacts["state"][]; launches: number },
  kills: (life: number) => number,
  settings?: Record<string, unknown>,
): Promise<{ points: number }> {
  const world = makeWorld();
  const setupProgram = world.live();
  const id = await savePipeline(setupProgram, yaml);
  if (settings)
    await setupProgram.services.system["system.save_settings"](who, settings, request("settings"));
  let lives = 0;
  let program = world.live(kills(lives++));
  const first = program;
  world.boot(program);
  const runs: (RunId | undefined)[] = Array.from({ length: count }, () => undefined);
  const owner = async () => {
    if (program.dead) {
      program = world.live(kills(lives++));
      world.boot(program);
    }
    for (let i = 0; i < count; i++) {
      if (runs[i]) continue;
      void program.services.starts["start.now"](
        who,
        { pipeline: id, inputs: {} },
        request(`start-${i}`),
      ).then(
        (answer) => {
          if (answer.ok && answer.value.run) runs[i] = answer.value.run;
        },
        () => {},
      );
    }
  };
  const ended = await world.pass(
    1500,
    () =>
      runs.every((r): r is RunId => r !== undefined) &&
      runs.every((r) => r !== undefined && over(world.facts(r))) &&
      world.idle(),
    owner,
  );
  if (!ended)
    throw new Error(
      `it hangs: ${JSON.stringify(runs.map((r) => (r ? world.facts(r).state : "none")))}`,
    );
  expect(world.broken()).toEqual([]);
  const finalStates = runs
    .map((r) => (r ? world.store.read((tx) => tx.table("runs").get(r))?.state : undefined))
    .sort();
  expect(finalStates).toEqual([...expected.states].sort());
  expect(world.runner.executions.size).toBe(expected.launches);
  return { points: first.points };
}

const groupStory: Story = {
  yaml: pipeline(
    `  - id: checks\n    parallel:\n      - { id: a, type: script, image: alpine:3, run: ./a.sh }\n      - { id: b, type: script, image: alpine:3, run: ./b.sh }\n`,
    script("after"),
  ),
  state: "succeeded",
  steps: ["succeeded", "succeeded", "succeeded"],
  launches: { a: 1, b: 1, after: 1 },
};

test("parallel group: killed at every point", async () => {
  const { points } = await tell(groupStory, () => Number.POSITIVE_INFINITY);
  expect(points).toBeGreaterThan(20);
  for (let at = 1; at <= points; at++) {
    try {
      await tell(groupStory, (life) => (life === 0 ? at : Number.POSITIVE_INFINITY));
    } catch (cause) {
      throw new Error(`group killed at point ${at} of ${points}: ${cause}`, { cause });
    }
  }
}, 60_000);

const queueYaml = (mode: "queue" | "cancel_previous") =>
  `${pipeline(script("one"))}concurrency: { key: shared, on_conflict: ${mode} }\n`;

test("queue mode (2 runs): killed at every point", async () => {
  const expected = { states: ["succeeded", "succeeded"] as RunFacts["state"][], launches: 2 };
  const { points } = await tellMany(
    queueYaml("queue"),
    2,
    expected,
    () => Number.POSITIVE_INFINITY,
  );
  expect(points).toBeGreaterThan(10);
  for (let at = 1; at <= points; at++) {
    try {
      await tellMany(queueYaml("queue"), 2, expected, (life) =>
        life === 0 ? at : Number.POSITIVE_INFINITY,
      );
    } catch (cause) {
      throw new Error(`queue killed at point ${at} of ${points}: ${cause}`, { cause });
    }
  }
}, 60_000);

test("replace mode (2 runs): killed at every point", async () => {
  const yaml = queueYaml("cancel_previous");
  const check = async (at: number) => {
    const world = makeWorld();
    const setupProgram = world.live();
    const id = await savePipeline(setupProgram, yaml);
    let lives = 0;
    let program = world.live(lives++ === 0 ? at : Number.POSITIVE_INFINITY);
    const first = program;
    world.boot(program);
    let r1: RunId | undefined;
    let r2: RunId | undefined;
    const owner = async () => {
      if (program.dead) {
        program = world.live(Number.POSITIVE_INFINITY);
        world.boot(program);
      }
      if (!r1) {
        void program.services.starts["start.now"](
          who,
          { pipeline: id, inputs: {} },
          request("start-1"),
        ).then(
          (answer) => {
            if (answer.ok && answer.value.run) r1 = answer.value.run;
          },
          () => {},
        );
      } else if (!r2 && world.runner.executions.size >= 1) {
        void program.services.starts["start.now"](
          who,
          { pipeline: id, inputs: {} },
          request("start-2"),
        ).then(
          (answer) => {
            if (answer.ok && answer.value.run) r2 = answer.value.run;
          },
          () => {},
        );
      }
    };
    const ended = await world.pass(
      1500,
      () =>
        r1 !== undefined &&
        r2 !== undefined &&
        over(world.facts(r1)) &&
        over(world.facts(r2)) &&
        world.idle(),
      owner,
    );
    if (!ended || !r1 || !r2) throw new Error("replace hangs");
    expect(world.broken()).toEqual([]);
    const run2 = r2;
    const s2 = world.store.read((tx) => tx.table("runs").get(run2))?.state;
    expect(s2).toBe("succeeded");
    return first.points;
  };
  const points = await check(Number.POSITIVE_INFINITY);
  expect(points).toBeGreaterThan(10);
  for (let at = 1; at <= points; at++) {
    try {
      await check(at);
    } catch (cause) {
      throw new Error(`replace killed at point ${at} of ${points}: ${cause}`, { cause });
    }
  }
}, 60_000);

test("script limit (maxScripts: 1 with parallel group): killed at every point", async () => {
  const expected = { states: ["succeeded"] as RunFacts["state"][], launches: 3 };
  const { points } = await tellMany(groupStory.yaml, 1, expected, () => Number.POSITIVE_INFINITY, {
    maxScripts: 1,
  });
  expect(points).toBeGreaterThan(10);
  for (let at = 1; at <= points; at++) {
    try {
      await tellMany(
        groupStory.yaml,
        1,
        expected,
        (life) => (life === 0 ? at : Number.POSITIVE_INFINITY),
        { maxScripts: 1 },
      );
    } catch (cause) {
      throw new Error(`limit killed at point ${at} of ${points}: ${cause}`, { cause });
    }
  }
}, 60_000);
