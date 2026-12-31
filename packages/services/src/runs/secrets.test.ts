import { expect, test } from "bun:test";
import type { ExecutionId, RunId } from "@runvo/core";
import { fakeVault } from "@runvo/fakes";
import type { Backend, Clock } from "@runvo/ports";
import { UNREADABLE } from "../connections";
import { DAY_MS, tidyUp } from "../retention";
import { makeWorld, type Play, pipeline, request, savePipeline, script, who } from "./world.test";

const withSecret = "    secrets: [HIDDEN]\n";

/**
 * A pipeline whose step "one" gets a secret. Its scripts run until the test ends them, unless
 * `play` says something else.
 */
async function begin(
  value: string,
  {
    play = () => "never",
    change,
    inputs,
    steps = [script("one", withSecret)],
  }: {
    inputs?: { title: string };
    play?: Play;
    change?: (backend: Backend, clock: Clock) => Partial<Backend>;
    steps?: string[];
  } = {},
) {
  const vault = fakeVault();
  const world = makeWorld(play, change, vault);
  const program = world.live();
  const { connections, starts } = program.services;
  let asked = 0;
  const save = async (next: string) => {
    const saved = await connections["secret.save"](
      who,
      { name: "HIDDEN", value: next },
      request(`save ${++asked}`),
    );
    if (!saved.ok) throw new Error("not saved");
    return saved.value.id;
  };
  const secret = await save(value);
  const id = await savePipeline(
    program,
    pipeline(...steps) + (inputs ? "inputs:\n  title: { type: string }\n" : ""),
  );
  world.boot(program);
  const start = async (): Promise<RunId> => {
    const started = await starts["start.now"](
      who,
      { pipeline: id, inputs: inputs ?? {} },
      request(`start ${++asked}`),
    );
    if (!started.ok || !started.value.run) throw new Error("not started");
    return started.value.run;
  };

  const running = async (step = "one", count = 1): Promise<ExecutionId> => {
    expect(await world.pass(300, () => world.launched(step).length === count)).toBe(true);
    const found = world.launched(step)[count - 1];
    if (!found) throw new Error("not launched");
    return found.spec.execution;
  };

  const until = async (run: RunId, state: string) => {
    await world.pass(
      400,
      () =>
        world.facts(run).state === state &&
        world.rows().every((row) => row.run !== run || row.logOver),
    );
    expect(world.facts(run).state).toBe(state as never);
  };
  const log = (execution: ExecutionId) => world.logs.lines(execution).map((line) => line.text);
  const row = () => world.store.read((tx) => tx.table("secrets").get(secret));
  /** The daily tidying, as it would be so many days later. */
  const tidyAfter = (days: number) =>
    tidyUp({
      ...world,
      backend: world.runner,
      clock: { ...world.clock, now: () => world.clock.now() + days * DAY_MS },
    });
  return {
    tidyAfter,
    world,
    vault,
    program,
    connections,
    secret,
    save,
    start,
    running,
    until,
    log,
    row,
  };
}

test("a secret cut in two by the log stays hidden, and nothing of it is in the database", async () => {
  const value = "verylonghiddenvalue";
  const { world, start, running, until, log } = await begin(value);
  const run = await start();
  const one = await running();
  world.runner.say(one, `it is ${value.slice(0, 9)}`);
  world.runner.say(one, "something else", "err");
  world.runner.say(one, `${value.slice(9)}, really`);
  world.runner.end(one, { success: true, output: `the output ${value}` });
  await until(run, "succeeded");
  expect(log(one)).toEqual(["it is *********", "something else", "**********, really"]);
  expect(JSON.stringify(world.store.everything())).not.toContain(value);
  expect(world.facts(run).attempts[0]?.output).toBe(`the output ${"*".repeat(value.length)}`);
});

test("a line that may begin a secret doesn't hold back the other lines for long, also after a restart in between", async () => {
  const value = "verylonghiddenvalue";
  const { world, program, start, running, until, log } = await begin(value);
  const run = await start();
  const one = await running();
  // The scripts of this world say three lines of their own first.
  await world.pass(6, () => false);
  const own = log(one).length;
  world.runner.say(one, "Password: very");
  world.runner.say(one, "a warning.", "err");
  expect(await world.pass(2, () => log(one).length > own)).toBe(false);
  expect(await world.pass(10, () => log(one).length === own + 2)).toBe(true);
  expect(log(one).slice(own)).toEqual(["Password: ****", "a warning."]);
  program.dead = true;
  world.boot(world.live());
  await world.pass(10, () => false);
  world.runner.say(one, value.slice(4));
  world.runner.end(one, { success: true });
  await until(run, "succeeded");
  expect(log(one).slice(own)).toEqual([
    "Password: ****",
    "a warning.",
    "*".repeat(value.length - 4),
  ]);
});

test("a log that breaks off in the middle of a secret doesn't show the half that was read", async () => {
  const value = "split-across-a-broken-read";
  let broken = false;
  const { world, start, running, until, log } = await begin(value, {
    change: (backend) => ({
      async *read_log(id, from) {
        for await (const line of backend.read_log(id, from)) {
          yield line;
          if (broken || line.text !== value.slice(0, 12)) continue;
          broken = true;
          throw new Error("the connection broke");
        }
      },
    }),
  });
  const run = await start();
  const one = await running();
  world.runner.say(one, value.slice(0, 12));
  world.runner.say(one, value.slice(12));
  world.runner.end(one, { success: true });
  await until(run, "succeeded");
  expect(broken).toBe(true);
  expect(log(one)).toEqual(["*".repeat(12), "*".repeat(14)]);
});

test("if a secret can't be opened any more, nothing of its run is shown", async () => {
  const value = "hidden-while-broken";
  const { world, program, vault, start, running, until, log } = await begin(value);
  const run = await start();
  const one = await running();
  program.dead = true;
  vault.damage();
  world.boot(world.live());
  world.runner.say(one, value);
  world.runner.end(one, { success: true, output: value });
  await until(run, "failed");
  expect(log(one)).toEqual([UNREADABLE]);
  expect(JSON.stringify(world.store.everything())).not.toContain(value);
});

test("a later step hides the secret of an earlier one", async () => {
  const value = "shared-from-an-earlier-step";
  const { world, start, running, until, log } = await begin(value, {
    play: (step) => (step === "one" ? { success: true } : "never"),
    steps: [script("one", withSecret), script("two")],
  });
  const run = await start();
  const two = await running("two");
  world.runner.say(two, `found ${value}`);
  world.runner.end(two, { success: true, output: value });
  await until(run, "succeeded");
  expect(log(two)).toEqual([`found ${"*".repeat(value.length)}`]);
  expect(JSON.stringify(world.store.everything())).not.toContain(value);
});

test("a step that waited for a slot gets the newest value; the old one is forgotten once no run needs it", async () => {
  const { tidyAfter, world, program, save, start, running, until, row } =
    await begin("first-value");
  await program.services.system["system.save_settings"](
    who,
    { maxScripts: 1 },
    request("one slot"),
  );
  const first = await start();
  const second = await start();
  const one = await running();
  expect(
    await world.pass(200, () =>
      world.rows().some((entry) => entry.run === second && entry.waitReason),
    ),
  ).toBe(true);
  await save("second-value");
  world.runner.end(one, { success: true });
  const two = await running("one", 2);
  expect(world.launched("one").map(({ spec }) => spec.secrets[0]?.value)).toEqual([
    "first-value",
    "second-value",
  ]);
  world.runner.end(two, { success: true });
  await until(first, "succeeded");
  await until(second, "succeeded");
  await tidyAfter(13);
  expect(row()?.old).toHaveLength(1);
  await tidyAfter(15);
  expect(row()?.old).toEqual([]);
});

test("freeing a script run keeps its inputs readable until the usual cutoff", async () => {
  const { tidyAfter, world, program, start, running, until, save, row } = await begin(
    "first-value",
    { inputs: { title: "release notes" } },
  );
  const run = await start();
  const one = await running();
  world.runner.end(one, { success: true });
  await until(run, "succeeded");
  await save("second-value");
  const { system, runs } = program.services;
  const preview = await system["system.space_to_free"](who, { id: run }, request("preview"));
  if (!preview.ok) throw new Error("No preview");
  expect(
    await system["system.free_up_space"](
      who,
      { id: run, basis: preview.value.basis },
      request("free"),
    ),
  ).toMatchObject({ ok: true, value: { runs: 1 } });
  await tidyAfter(1);
  expect(await runs["run.get"](who, { id: run }, request("read"))).toMatchObject({
    ok: true,
    value: { inputs: { title: "release notes" } },
  });
  await tidyAfter(15);
  expect(row()?.old).toEqual([]);
});

for (const how of ["deleted", "switched off"] as const)
  test(`a secret that is ${how} stops the step that has it, and is still hidden in what the step wrote`, async () => {
    const value = "a-value-to-take-back";
    const { tidyAfter, world, connections, secret, start, running, until, log, row } =
      await begin(value);
    const run = await start();
    const one = await running();
    world.runner.block = async () => ({ confirmed: true });
    world.runner.say(one, `using ${value}`);
    await (how === "deleted"
      ? connections["secret.delete"](who, { id: secret }, request("delete"))
      : connections["secret.switch"](who, { id: secret, on: false }, request("off")));
    await until(run, "failed");
    expect(log(one)).toEqual([`using ${"*".repeat(value.length)}`]);
    await tidyAfter(15);
    // A deleted one is gone for good; one that is only off can be switched on again.
    expect([row()?.old, Boolean(row()?.sealed)]).toEqual([[], how === "switched off"]);
  });

test("a deleted secret that no run has used is gone at once", async () => {
  const { connections, secret, row } = await begin("never-used-at-all");
  await connections["secret.delete"](who, { id: secret }, request("delete"));
  expect(row()).toMatchObject({ sealed: "", old: [] });
});

for (const when of ["before", "after"] as const)
  test(`the answer to a launch is lost ${when} it arrived, and the secret is replaced: the repeated launch is the same`, async () => {
    const { world, save, start, running, until, log } = await begin("first-value");
    world.runner.lose("launch", when);
    const run = await start();
    expect(
      await world.pass(100, () => world.runner.asked.some(({ request }) => request === "launch")),
    ).toBe(true);
    await save("second-value");
    const one = await running();
    expect(world.launched("one")[0]?.spec.secrets[0]?.value).toBe("first-value");
    world.runner.say(one, "it is first-value");
    world.runner.end(one, { success: true });
    await until(run, "succeeded");
    expect(log(one)).toEqual(["it is ***********"]);
  });

for (const when of ["before", "after"] as const)
  test(`the answer to a launch is lost ${when} it arrived, and the secret is deleted: the step ends and is followed to its end`, async () => {
    const value = "taken-back-at-launch";
    const { world, connections, secret, start, until, log } = await begin(value);
    // The job that stops every step with this secret gets no further than this, so the launch
    // itself has to do it.
    world.runner.block = async () => {
      throw new Error("not now");
    };
    world.runner.lose("launch", when);
    const run = await start();
    expect(
      await world.pass(100, () => world.runner.asked.some(({ request }) => request === "launch")),
    ).toBe(true);
    const started = world.launched("one")[0]?.spec.execution;
    expect(started !== undefined).toBe(when === "after");
    if (started) world.runner.say(started, value);
    await connections["secret.delete"](who, { id: secret }, request("delete"));
    await until(run, "failed");
    // Also when nothing seems to have started: the lost request may still be on its way.
    expect(world.runner.asked.some(({ request }) => request === "stop")).toBe(true);
    expect(world.launched("one").map(({ facts }) => facts.state)).toEqual(started ? ["over"] : []);
    if (started) expect(log(started)[0]).toBe("*".repeat(value.length));
    else expect(world.broken()).toEqual([]);
  });

test.each([false, true])(
  "a run without tools masks split token logs with secrets=%s",
  async (withSecrets) => {
    const value = "distinct-secret";
    const { world, start, running, until, log } = await begin(
      value,
      withSecrets ? {} : { steps: [script("one")] },
    );
    const run = await start();
    const execution = await running();
    const body = "x".repeat(160);
    world.runner.say(execution, "🛠 before gh");
    world.runner.say(execution, `p_${body.slice(0, 10)}`);
    world.runner.say(execution, `${body.slice(10)} after ${value}`);
    world.runner.end(execution, { success: true });
    await until(run, "succeeded");
    expect(log(execution).slice(-3)).toEqual([
      "🛠 before **",
      "*".repeat(12),
      `${"*".repeat(150)} after ${withSecrets ? "*".repeat(value.length) : value}`,
    ]);
  },
);
