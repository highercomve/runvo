import { expect, test } from "bun:test";
import type { ExecutionId, FileId, PipelineId, RunId } from "@runvo/core";
import { id, ok, refuse } from "@runvo/core";
import { type Backend, type Clock, RUNNER_PROTOCOL_VERSION, type Vault } from "@runvo/ports";
import { DAY_MS, tidyUp } from "../retention";
import { apply } from "./change";
import { launchSpec } from "./launch";
import { makeWorld, type Play, pipeline, request, savePipeline, script, who } from "./world.test";

const FILE = "01900000-0000-7000-8000-00000000000f" as FileId;
type World = ReturnType<typeof makeWorld>;

async function start(
  yaml: string,
  play?: Play,
  change?: (backend: Backend, clock: Clock) => Partial<Backend>,
  inputs = {},
) {
  const world = makeWorld(play, change);
  const program = world.live();
  const { services } = program;
  const id = await savePipeline(program, yaml);
  world.boot(program);
  const started = await services.starts["start.now"](
    who,
    { pipeline: id, inputs },
    request("start"),
  );
  if (!started.ok || !started.value.run) throw new Error(JSON.stringify(started));
  const run = started.value.run;
  const until = async (state: string) => {
    if (!(await world.pass(400, () => world.facts(run).state === state)))
      throw new Error(`still ${world.facts(run).state}`);
  };

  const press = async (
    button: "stop_run" | "resume_run" | "restart_run" | "restart_step" | "continue_anyway",
    step?: string,
  ) =>
    services.runs["run.press"](
      who,
      { id: run, button, basis: String(world.facts(run).basis), ...(step && { step }) },
      request(`press ${button}`),
    );

  const view = async ({ runs } = services, id: RunId = run) => {
    const answer = await runs["run.get"](who, { id }, request("get"));
    if (!answer.ok) throw new Error("no view");
    return answer.value;
  };
  return { world, services, program, pipeline: id, run, until, press, view };
}

const execution = (world: World, step: string) =>
  world.rows().find((row) => row.step === step)?.id as ExecutionId;

test("a run can free its files after restarting an unclear step", async () => {
  const { world, services, run, until, press, view } = await start(
    pipeline(script("one")),
    (_step, count) => (count === 1 ? "unknown" : { success: true }),
  );
  await until("failed");
  expect((await view()).steps[0]?.state).toBe("lost");
  expect(await press("restart_step", "one")).toMatchObject({ ok: true });
  await until("succeeded");
  expect(world.facts(run).attempts[0]?.state).toBe("lost");
  expect(
    await services.system["system.space_to_free"](who, { id: run }, request("preview")),
  ).toMatchObject({ ok: true, value: { runs: 1 } });
});

test("each step gets its values, and the files of the step before it", async () => {
  const env = (name: string, value: string) => `    env:\n      ${name}: \${{ ${value} }}\n`;
  const one = script("one", `${env("WHO", "inputs.who")}    timeout: 5m\n`);
  const two = script(
    "two",
    `${env("SAID", "steps.one.output")}    resources: { memory: 512m, cpu: 1 }\n`,
  );
  const yaml = `${pipeline(one, two, script("three", "    workspace: none\n"))}inputs:\n  who: { type: string, default: Ada }\n`;
  const { world, until, view } = await start(yaml);
  await until("succeeded");
  const [first, second, third] = ["one", "two", "three"].map((step) => world.launched(step)[0]);
  expect(first?.spec).toMatchObject({
    env: { WHO: "Ada" },
    files: { from: "empty" },
    hosts: "any_public",
    limits: { seconds: 300 },
    image: `alpine@sha256:${"a".repeat(64)}`,
  });
  expect(second?.spec).toMatchObject({
    env: { SAID: "from one" },
    files: { from: first?.files },
    limits: { memoryMb: 512, cpu: 1 },
  });
  expect(third?.spec).toMatchObject({ files: { from: "none" } });
  expect(await view()).toMatchObject({
    state: "succeeded",
    end: expect.any(Number),
    steps: [
      { state: "succeeded", executions: [first?.spec.execution] },
      { state: "succeeded" },
      { state: "succeeded" },
    ],
    buttons: expect.arrayContaining([{ name: "restart_run", runsAgain: [] }]),
  });
});

test("a lost answer changes nothing", async () => {
  for (const name of ["launch", "collect", "publish", "cleanup"] as const) {
    for (const when of ["before", "after"] as const) {
      const { world, until } = await start(pipeline(script("one"), script("two")));
      world.runner.lose(name, when);
      await until("succeeded");
      await world.pass(100, world.idle);
      expect(world.runner.executions.size).toBe(2);
      expect(world.broken()).toEqual([]);
    }
  }
});

test("a read-only step reads the current generation and passes it to its follower", async () => {
  const { world, run, until } = await start(
    pipeline(script("build"), script("inspect", "    workspace: read_only\n"), script("next")),
  );
  await until("succeeded");
  const [build, inspect] = world.facts(run).attempts;
  expect(build?.files).toBeDefined();
  expect(world.launched("inspect")[0]?.spec.files).toMatchObject({
    from: build?.files,
    readOnly: true,
  });
  expect(inspect?.files).toBeUndefined();
  expect(world.launched("next")[0]?.spec.files.from).toBe(build?.files);
  expect(world.runner.asked.filter(({ request }) => request === "publish")).toHaveLength(2);
});

test("while the runner is away nothing changes, and then it goes on", async () => {
  const { world, run, until, press } = await start(
    pipeline(script("one"), script("two")),
    (step) => (step === "one" ? { success: true } : "never"),
  );
  await world.pass(400, () => world.facts(run).attempts[1]?.state === "running");
  world.runner.power(false);
  await press("stop_run");
  await world.pass(200, () => false);
  expect(world.facts(run)).toMatchObject({
    state: "running",
    attempts: [{ state: "succeeded" }, { state: "running" }],
  });
  const before = world.runner.asked.length;
  world.runner.power(true);
  await until("stopped");
  // Every open Stop is sent before anything else that could start something (after the read-only
  // version/lock check).
  expect(world.runner.asked.slice(before).find((one) => one.request !== "usage")?.request).toBe(
    "stop",
  );
  expect(world.broken()).toEqual([]);
});

test("files that a power cut may have shortened are no success, and nothing runs again without a tap", async () => {
  const cut = (runner: Backend): Partial<Backend> => ({
    async inspect(id) {
      const facts = await runner.inspect(id);
      return facts?.state === "over" ? { ...facts, log: "lost", result: "lost" } : facts;
    },
  });
  const { world, run, services, until, press, view } = await start(
    pipeline(script("one"), script("two")),
    undefined,
    cut,
  );
  await until("failed");
  await world.pass(50, () => false);
  expect((await view()).steps).toMatchObject([{ state: "lost" }, { state: "waiting" }]);
  expect(world.runner.executions.size).toBe(1);
  expect(
    await services.runs["run.log"](
      who,
      { execution: execution(world, "one"), from: 0 },
      request("log"),
    ),
  ).toMatchObject({ ok: true, value: { over: true, missing: expect.any(String) } });
  // Its files stay for Resume, and only a person may accept it.
  expect(
    world.runner.asked.filter((asked) => asked.request === "cleanup").map((asked) => asked.what[2]),
  ).toEqual(["files"]);
  expect(await press("continue_anyway", "one")).toMatchObject({ ok: true });
  await world.pass(400, () => world.facts(run).attempts[1]?.state === "lost");
  expect(world.launched("two")).toHaveLength(1);
});

test("a step that the runner has forgotten is unclear, and fenced first", async () => {
  const { world, run, until } = await start(
    pipeline(script("one")),
    () => "never",
    (runner) => ({ inspect: async (id) => (await runner.inspect(id)) && null }),
  );
  await until("failed");
  expect(world.facts(run).attempts[0]?.state).toBe("lost");
  expect(world.runner.asked.some((asked) => asked.request === "stop")).toBe(true);
});

const withArtifact = (pieces: string[], size: number) => (runner: Backend) => ({
  collect: async (id: ExecutionId) => {
    const found = await runner.collect(id);
    return found.ok
      ? ok({ ...found.value, artifacts: [{ id: FILE, name: "report.txt", size }] })
      : found;
  },
  async *read_artifact() {
    for (const piece of pieces) yield Buffer.from(piece).toString("base64");
  },
});

test("artifacts are kept before the result counts", async () => {
  const { world, services, run, until } = await start(
    pipeline(script("one")),
    undefined,
    withArtifact(["all ", "good"], 8),
  );
  await until("succeeded");
  expect(await services.runs["run.files"](who, { id: run }, request("files"))).toEqual(
    ok([{ id: FILE, step: "one", name: "report.txt", size: 8, preview: "text" }]),
  );
  const kept: Uint8Array[] = [];
  for await (const piece of world.files.read(FILE)) kept.push(piece);
  expect(Buffer.concat(kept).toString()).toBe("all good");
});

test("an artifact that isn't whole fails the step", async () => {
  const { until, view, services, run } = await start(
    pipeline(script("one")),
    undefined,
    withArtifact(["all "], 8),
  );
  await until("failed");
  expect((await view()).steps).toMatchObject([
    { state: "failed", reason: "The file report.txt can't be saved." },
  ]);
  expect(await services.runs["run.files"](who, { id: run }, request("files"))).toEqual(ok([]));
});

test("files that can't be published go back, and the step has failed", async () => {
  const { world, until, view } = await start(
    pipeline(script("one"), script("two")),
    undefined,
    () => ({ publish: async () => refuse("unavailable", "The disk is full.") }),
  );
  await until("failed");
  expect((await view()).steps).toMatchObject([
    { state: "failed", reason: "The disk is full." },
    { state: "waiting" },
  ]);
  expect(world.runner.asked.some((asked) => asked.request === "take_back")).toBe(true);
  expect(Object.values(world.store.everything().tables.generations ?? {})).toMatchObject([
    { state: "taken_back" },
  ]);
});

test("a refusal during an update is tried again and uses up no try", async () => {
  let full = true;
  const { world, until } = await start(pipeline(script("one")), undefined, (runner) => ({
    async launch(spec) {
      if (!full) return runner.launch(spec);
      full = false;
      return { admitted: false, why: "update", again: true };
    },
  }));
  await until("succeeded");
  expect(world.runner.executions.size).toBe(1);
});

test("a step tells why it cannot start until its next try succeeds", async () => {
  let full = true;
  const { world, run, view, until } = await start(pipeline(script("one")), undefined, (runner) => ({
    async launch(spec) {
      return full ? { admitted: false, why: "disk_full", again: true } : runner.launch(spec);
    },
  }));
  await world.pass(40, () => false);
  expect((await view()).steps[0]).toMatchObject({
    state: "waiting",
    reason: "The disk is full.",
    couldntCheck: true,
    retryAt: expect.any(Number),
  });
  expect(world.rows().filter((row) => row.run === run)).toHaveLength(1);
  full = false;
  await until("succeeded");
  expect((await view()).steps[0]?.reason).toBeUndefined();
});

test("a step that the runner couldn't start tells why, also while it waits for its next try", async () => {
  const why = "Runvo doesn't know this computer's outside address yet.";
  let unknown = true;
  const { world, view, until } = await start(pipeline(script("one")), undefined, (runner) => ({
    async launch(spec) {
      if (!unknown) return runner.launch(spec);
      return {
        admitted: true,
        facts: {
          execution: spec.execution,
          state: "never_started",
          why,
          log: "complete",
          result: "none",
          spool: "complete",
        },
      };
    },
    inspect: async (id) =>
      (await runner.inspect(id)) ??
      ({
        execution: id,
        state: "never_started",
        why,
        log: "complete",
        result: "none",
        spool: "complete",
      } as const),
  }));
  await world.pass(40, () => false);
  expect((await view()).steps[0]).toMatchObject({ state: "waiting", reason: why });
  unknown = false;
  await until("succeeded");
  expect((await view()).steps[0]?.reason).toBeUndefined();
});

test("a step waits for its image, and one that can't be fetched is refused with its reason", async () => {
  let arrived = () => {};
  const fetched = new Promise<void>((done) => (arrived = done));
  const { world, run, until } = await start(pipeline(script("one")), undefined, (runner) => ({
    prepare_image: (name) => fetched.then(() => runner.prepare_image(name)),
  }));
  await world.pass(50, () => false);
  expect(world.facts(run).attempts[0]?.state).toBe("starting");
  expect(world.runner.executions.size).toBe(0);
  arrived();
  await until("succeeded");

  const other = makeWorld();
  const program = other.live();
  other.boot(program);
  const id = await savePipeline(program, pipeline(script("one")).replace("alpine", "missing"));
  await other.pass(20, () => false);
  expect(
    await program.services.starts["start.now"](who, { pipeline: id, inputs: {} }, request("a")),
  ).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("There is no image missing:3.") }],
  });
});

test("a job that takes longer than its lease is still done once", async () => {
  let asked = 0;
  const { until } = await start(pipeline(script("one")), undefined, (runner, clock) => ({
    async collect(id) {
      asked++;
      await new Promise<void>((done) => void clock.after(25_000, done));
      return runner.collect(id);
    },
  }));
  await until("succeeded");
  // Once to collect, once to publish.
  expect(asked).toBe(2);
});

test("a log opens at its end, and pages hear about each new line and each change", async () => {
  const { world, services, run, until } = await start(pipeline(script("one")));
  await until("succeeded");
  const log = (from: number) =>
    services.runs["run.log"](who, { execution: execution(world, "one"), from }, request("log"));
  expect(await log(0)).toMatchObject({
    ok: true,
    value: {
      lines: [{ text: "one 1" }, { text: "one 2" }, { text: "one 3" }],
      next: 3,
      over: true,
    },
  });
  expect(await log(-1)).toMatchObject({ ok: true, value: { lines: [{ text: "one 3" }], next: 3 } });
  expect(await log(-1000)).toMatchObject({ ok: true, value: { lines: [{ position: 0 }, {}, {}] } });
  const events = world.store.everything().events;
  const lines = events
    .filter((event) => event.is === "log" && event.about.execution === execution(world, "one"))
    .map((event) => event.data as { from: number; to: number });
  expect(lines[0]?.from).toBe(0);
  expect(lines.at(-1)?.to).toBe(3);
  expect(lines.slice(1).every((next, i) => next.from === lines[i]?.to)).toBe(true);
  expect(events.some((event) => event.is === "run" && event.about.run === run)).toBe(true);
});

test("a database that is older than a log locks the app, and nothing starts", async () => {
  const { world, program, run } = await start(
    pipeline(script("one"), script("two")),
    () => "never",
  );
  await world.pass(400, () => (world.rows()[0]?.position ?? 0) > 1);
  program.dead = true;
  world.store.change((tx) => {
    const row = tx.table("executions").find()[0];
    if (row) tx.table("executions").replace(row, { ...row, position: 0 });
  });
  const next = world.live();
  world.boot(next);
  await world.pass(50, () => false);
  expect(next.services.system.locked()).toBe("The database is older than the log.");
  expect(world.runner.asked.some((asked) => asked.request === "lock")).toBe(true);
  expect(world.runner.executions.size).toBe(1);
  expect(world.facts(run).attempts[1]?.state).toBe("pending");
});

test("Stop everything stops each run", async () => {
  const {
    world,
    services,
    pipeline: id,
    until,
  } = await start(pipeline(script("one")), () => "never");
  await services.starts["start.now"](who, { pipeline: id, inputs: {} }, request("second"));
  await world.pass(400, () => world.runner.executions.size === 2);
  await services.system["system.stop_everything"](who, {}, request("all"));
  await until("stopped");
  await world.pass(50, () => false);
  expect(await services.runs["run.list"](who, {}, request("list"))).toMatchObject({
    ok: true,
    value: {
      items: ["one", "two"].map(() => ({
        state: "stopped",
        stop: expect.stringContaining("Stop everything"),
      })),
    },
  });
});

test("a list of runs says which run it is, how far it is and where it broke", async () => {
  const yaml = `${pipeline(script("one"), script("two"), script("three"))}inputs:\n  branch: { type: string }\n  title: { type: string }\n`;
  const { services, until } = await start(
    yaml,
    (step) => ({ success: step !== "two" }),
    undefined,
    { branch: "blue", title: "Paint it blue\nand more" },
  );
  await until("failed");
  const line = {
    title: "Paint it blue",
    startedBy: "somebody who was removed",
    progress: [
      { name: "one", state: "succeeded" },
      { name: "two", state: "failed", reason: expect.any(String) },
      { name: "three", state: "waiting" },
    ],
  };
  expect(await services.runs["run.list"](who, {}, request("list"))).toMatchObject({
    ok: true,
    value: { items: [line] },
  });
  // A run that is over needs no times, and most runs of a list are over.
  expect(JSON.stringify(await services.runs["run.list"](who, {}, request("again")))).not.toContain(
    '"attempt"',
  );
  expect(await services.pipelines["pipeline.list"](who, {}, request("pipelines"))).toMatchObject({
    ok: true,
    value: { items: [{ lastRun: line }] },
  });
});

test("a run that is over can be started as a new one, with the same inputs and version", async () => {
  const yaml = `${pipeline(script("one"))}inputs:\n  who: { type: string }\n`;
  const {
    world,
    services,
    run,
    pipeline: id,
    press,
    view,
    until,
  } = await start(yaml, undefined, undefined, { who: "Ada" });
  expect(await press("restart_run")).toMatchObject({ ok: false });
  await until("succeeded");
  const saved = await services.pipelines["pipeline.get"](who, { id }, request("g"));
  if (!saved.ok) throw new Error("no pipeline");
  await services.pipelines["pipeline.save"](
    who,
    { project: saved.value.project, id, basedOn: 1, yaml: pipeline(script("other")) },
    request("s2"),
  );
  const again = await press("restart_run");
  if (!again.ok) throw new Error("not started");
  expect(again.value).toMatchObject({
    version: 1,
    inputs: { who: "Ada" },
    steps: [{ name: "one" }],
  });
  expect(again.value.id).not.toBe(run);
  // The same tap, sent twice, is one run.
  expect(await press("restart_run")).toMatchObject({ ok: true, value: { id: again.value.id } });
  await world.pass(400, () => world.facts(again.value.id).state === "succeeded");
  expect((await view(services, again.value.id)).state).toBe("succeeded");
});

test("a button of an old page is refused, Stop never is", async () => {
  const { world, services, run, until } = await start(pipeline(script("one")), () => "never");
  await world.pass(400, () => world.facts(run).attempts[0]?.state === "running");
  const press = (button: "restart_step" | "stop_run", basis: string) =>
    services.runs["run.press"](
      who,
      { id: run, button, basis, ...(button === "restart_step" && { step: "one" }) },
      request(button),
    );
  expect(await press("restart_step", "")).toMatchObject({
    ok: false,
    problems: [{ code: "changed_meanwhile" }],
  });
  expect(await press("stop_run", "old")).toMatchObject({ ok: true });
  await until("stopped");
});

test("kept files are given up after 14 days", async () => {
  const { world, program, until, view } = await start(pipeline(script("one")), () => ({
    success: false,
  }));
  await until("failed");
  await world.pass(20, world.idle);
  const cleaned = () =>
    world.runner.asked.filter((asked) => asked.request === "cleanup").map((asked) => asked.what[2]);
  // The container doesn't wait, the files do.
  expect(cleaned()).toEqual(["files"]);
  // Off for two weeks, since the clock would call a living program every half second.
  program.dead = true;
  world.clock.pass(14 * 24 * 60 * 60_000);
  const next = world.live();
  world.boot(next);
  await world.pass(50, () => cleaned().length > 1);
  expect(cleaned()).toEqual(["files", "nothing"]);
  expect((await view(next.services)).buttons.map((button) => button.name)).not.toContain(
    "resume_run",
  );
});

test("after the end of the program nothing is saved any more", async () => {
  const world = makeWorld(() => "never");
  const program = world.live();
  const id = (await savePipeline(program, pipeline(script("one")))) as PipelineId;
  await program.services.runs.reconcile();
  const work = program.services.runs.work();
  await program.services.starts["start.now"](who, { pipeline: id, inputs: {} }, request("start"));
  await world.pass(20, () => false);
  await work.stop();
  const before = JSON.stringify(world.store.everything());
  await world.pass(20, () => false);
  expect(JSON.stringify(world.store.everything())).toBe(before);
});

test("while its log is still being read a finished step is collecting, and the next one waits", async () => {
  let goOn = () => {};
  const gate = new Promise<void>((done) => (goOn = done));
  const { world, run, until } = await start(
    pipeline(script("one"), script("two")),
    undefined,
    (runner) => ({
      async *read_log(id, from) {
        const over = (await runner.inspect(id))?.state === "over";
        for await (const line of runner.read_log(id, from)) {
          if (over && line.position === 2) await gate;
          yield line;
        }
        if (over) await gate;
      },
    }),
  );
  await world.pass(100, () => false);
  expect(world.facts(run).attempts.map((attempt) => attempt.state)).toEqual([
    "collecting",
    "pending",
  ]);
  expect(
    world.runner.asked.some((asked) => asked.request === "collect" || asked.request === "publish"),
  ).toBe(false);
  goOn();
  await until("succeeded");
  expect(world.broken()).toEqual([]);
});

const gate = () => {
  let open = () => {};
  const passed = new Promise<void>((done) => (open = done));
  return { open, passed };
};

const started = async (
  services: Awaited<ReturnType<typeof start>>["services"],
  id: PipelineId,
  name: string,
) => {
  const answer = await services.starts["start.now"](
    who,
    { pipeline: id, inputs: {} },
    request(name),
  );
  if (!answer.ok || !answer.value.run) throw new Error("not started");
  return answer.value.run;
};

test("a launch that the runner has cleaned up long ago locks the app, and the step is unclear", async () => {
  const { world, services, until } = await start(
    pipeline(script("one"), script("two")),
    undefined,
    () => ({
      launch: async ({ execution }) => ({
        admitted: true,
        facts: {
          execution,
          state: "over",
          ending: { known: true, success: true, endedBeforeSignal: true },
          log: "lost",
          result: "lost",
          spool: "lost",
          cleaned: true,
        },
      }),
    }),
  );
  await until("failed");
  expect(services.system.locked()).toContain("cleaned up");
  expect(world.rows()).toHaveLength(1);
  expect(world.rows()[0]).toMatchObject({ logOver: true, logMissing: expect.any(String) });
});

test("a start key or a round that belongs to something else locks the app, but not when the step isn't wanted any more", async () => {
  for (const why of ["other_run", "old_epoch"] as const) {
    for (const wanted of [true, false]) {
      const answer = gate();
      const { world, run, services, press, until } = await start(
        pipeline(script("one")),
        undefined,
        () => ({
          launch: () => answer.passed.then(() => ({ admitted: false, why, again: false })),
        }),
      );
      await world.pass(
        50,
        () =>
          world.runner.asked.some((asked) => asked.request === "set_allowed_images") &&
          world.facts(run).attempts[0]?.state === "starting",
      );
      await world.pass(10, () => false);
      if (!wanted) await press("stop_run");
      answer.open();
      await until(wanted ? "failed" : "stopped");
      expect(services.system.locked() !== undefined).toBe(wanted);
    }
  }
});

test("at boot every kept log is compared, also of a finished step and of one that the database doesn't know", async () => {
  for (const change of ["older", "unknown", "same"] as const) {
    const { world, program, until } = await start(pipeline(script("one")));
    await until("succeeded");
    await world.pass(50, world.idle);
    program.dead = true;
    world.store.change((tx) => {
      const [row] = tx.table("executions").find();
      if (!row || change === "same") return;
      if (change === "older")
        tx.table("executions").replace(row, { ...row, position: row.position - 1 });
      else tx.table("executions").remove(row.id);
    });
    const next = world.live();
    world.boot(next);
    await world.pass(20, () => false);
    expect(next.services.system.locked()).toBe(
      change === "same" ? undefined : "The database is older than the log.",
    );
  }
});

test("a comparison that began before the connection broke doesn't allow a launch", async () => {
  const [first, second] = [gate(), gate()];
  let asked = 0;
  const { world } = await start(pipeline(script("one")), undefined, () => ({
    set_allowed_images: () => (asked++ ? second : first).passed.then(() => null),
  }));
  await world.pass(10, () => false);
  world.runner.power(false);
  world.runner.power(true);
  first.open();
  await world.pass(30, () => false);
  expect(world.runner.executions.size).toBe(0);
  second.open();
  await world.pass(30, () => world.runner.executions.size > 0);
  expect(world.runner.executions.size).toBe(1);
});

test("a launch that was being prepared when the connection broke waits for the next comparison", async () => {
  const [created, compared] = [gate(), gate()];
  let asked = 0;
  const world = makeWorld(undefined, () => ({
    set_allowed_images: () => (asked++ ? compared.passed.then(() => null) : Promise.resolve(null)),
  }));
  const { create } = world.logs;
  let creating = false;
  world.logs.create = async (execution) => {
    creating = true;
    await created.passed;
    await create(execution);
  };
  const program = world.live();
  // Fetched before, so that the next list of images is sent only after the connection broke.
  const id = await savePipeline(program, pipeline(script("one")));
  world.store.change((tx) => {
    const [row] = tx.table("pipeline_versions").find();
    if (row)
      tx.table("pipeline_versions").replace(row, {
        ...row,
        images: { "alpine:3": { digest: `alpine@sha256:${"a".repeat(64)}` } },
      });
    const job = tx.jobs.take(world.clock.now(), 1);
    if (job) tx.jobs.done(job.id, job.lease);
  });
  world.boot(program);
  await started(program.services, id, "start");
  expect(await world.pass(50, () => creating)).toBe(true);
  world.runner.power(false);
  world.runner.power(true);
  created.open();
  await world.pass(30, () => false);
  expect(world.runner.executions.size).toBe(0);
  compared.open();
  await world.pass(30, () => world.runner.executions.size > 0);
  expect(world.runner.executions.size).toBe(1);
});

test("a Stop goes ahead while any number of other jobs hang", async () => {
  const {
    world,
    services,
    pipeline: id,
    run,
    until,
    press,
  } = await start(
    pipeline(script("one")),
    (_, time) => (time === 1 ? "never" : { success: true }),
    () => ({ collect: () => new Promise<never>(() => {}) }),
  );
  await world.pass(50, () => world.facts(run).attempts[0]?.state === "running");
  for (let i = 0; i < 70; i++) await started(services, id, `more ${i}`);
  await world.pass(60, () => false);
  await press("restart_step", "one");
  await world.pass(
    40,
    () =>
      (world.facts(run).attempts.at(-1)?.epochConfirmed ?? false) &&
      world.facts(run).restarting === undefined,
  );
  expect(world.facts(run).attempts.at(-1)).toMatchObject({ epoch: 2, epochConfirmed: true });
  await press("stop_run");
  await until("stopped");
});

test("steps whose long log is still read don't hold up the others", async () => {
  const seen: ExecutionId[] = [];
  const {
    world,
    services,
    pipeline: id,
  } = await start(pipeline(script("one")), undefined, (runner) => ({
    async *read_log(execution, from) {
      if (!seen.includes(execution)) seen.push(execution);
      yield* runner.read_log(execution, from);
      if (seen.indexOf(execution) < 60 && (await runner.inspect(execution))?.state === "over")
        await new Promise<never>(() => {});
    },
  }));
  for (let i = 0; i < 59; i++) await started(services, id, `more ${i}`);
  await world.pass(100, () => world.runner.executions.size === 60);
  await world.pass(30, () => false);
  const last = await started(services, id, "last");
  await world.pass(200, () => world.facts(last).state === "succeeded");
  expect(world.facts(last).state).toBe("succeeded");
});

test("an artifact that the runner can't read fails the step after three tries, a broken connection doesn't", async () => {
  for (const broken of [false, true]) {
    let tries = 0;
    let power = (_on: boolean) => {};
    const { world, until, view } = await start(pipeline(script("one")), undefined, (runner) => ({
      ...withArtifact(["all ", "good"], 8)(runner),
      async *read_artifact() {
        tries++;
        if (broken && tries > 4) {
          yield Buffer.from("all good").toString("base64");
          return;
        }
        if (broken) {
          power(false);
          power(true);
        }
        throw new Error('The runner answered "read_artifact" with 500: it is damaged');
      },
    }));
    power = (on) => world.runner.power(on);
    await until(broken ? "succeeded" : "failed");
    if (!broken) expect((await view()).steps[0]?.reason).toContain("report.txt");
    expect(tries).toBe(broken ? 5 : 3);
  }
});

test("a gap in a log is shown in the runner's words, and the lines that are left are saved", async () => {
  for (const log of ["complete", "lost"] as const) {
    const { world, services, until } = await start(
      pipeline(script("one")),
      undefined,
      (runner) => ({
        async inspect(id) {
          const facts = await runner.inspect(id);
          return facts?.state === "over"
            ? { ...facts, log, logGap: "The first lines were too many." }
            : facts;
        },
      }),
    );
    await until("succeeded");
    expect(
      await services.runs["run.log"](
        who,
        { execution: execution(world, "one"), from: 0 },
        request("log"),
      ),
    ).toMatchObject({
      ok: true,
      value: {
        lines: [{ text: "one 1" }, { text: "one 2" }, { text: "one 3" }],
        over: true,
        missing: "The first lines were too many.",
      },
    });
  }
});

test("item 2c: a locked runner reported via usage locks the app with its reason", async () => {
  const world = makeWorld(undefined, () => ({
    usage: async () => ({
      diskFreeMb: 0,
      memoryFreeMb: 0,
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      locked: "runner db mismatch",
    }),
  }));
  const program = world.live();
  await program.services.runs.reconcile();
  expect(program.services.system.locked()).toBe("runner db mismatch");
});

test("item 4: a log that keeps failing after the step ended finishes with saved lines and gap shown", async () => {
  let reads = 0;
  const { world, services, until } = await start(pipeline(script("one")), undefined, () => ({
    async *read_log(_id, from) {
      if (from === 0 && reads++ === 0) {
        yield { at: 0, stream: "out" as const, text: "saved line", position: 0 };
      }
      throw new Error('The runner answered "read_log" with 500: damaged');
    },
  }));
  await until("succeeded");
  const log = await services.runs["run.log"](
    who,
    { execution: execution(world, "one"), from: 0 },
    request("log"),
  );
  expect(log).toMatchObject({
    ok: true,
    value: { lines: [{ text: "saved line" }], over: true, missing: expect.any(String) },
  });
});

test("item 6: a final preparation refusal fails the step with the runner reason", async () => {
  const { world, view, until } = await start(pipeline(script("one")), undefined, (runner) => ({
    async inspect(id) {
      const facts = await runner.inspect(id);
      return facts
        ? {
            ...facts,
            state: "never_started" as const,
            final: true as const,
            why: "No such image",
            log: "complete" as const,
            result: "none" as const,
            spool: "complete" as const,
          }
        : null;
    },
  }));
  await until("failed");
  expect((await view()).steps[0]?.reason).toBe("No such image");
  expect(world.runner.executions.size).toBe(1);
});

test("item 7: a script that succeeded is unclear when its files couldn't be saved safely", async () => {
  const { world, view, until } = await start(pipeline(script("one")), undefined, (runner) => ({
    async inspect(id) {
      const facts = await runner.inspect(id);
      if (facts?.state === "over") return { ...facts, filesUnsafe: true as const };
      return facts;
    },
  }));
  await until("failed");
  expect((await view()).steps[0]?.state).toBe("lost");
  expect(world.rows()[0]?.facts?.filesUnsafe).toBe(true);
});

test("item 9: a runner protocol version mismatch prevents starting and shows the problem", async () => {
  const world = makeWorld(undefined, () => ({
    usage: async () => ({ diskFreeMb: 1000, memoryFreeMb: 1000, protocolVersion: 999 }),
  }));
  const program = world.live();
  await program.services.runs.reconcile();
  const status = await program.services.system["system.status"](who, {}, request("status"));
  expect(status.ok && status.value.problems.map((p) => p.text)).toContain(
    "The parts of Runvo have different versions. Run ./setup, then ./start.",
  );
});

test("system status explains a low disk and clears the warning after recovery", async () => {
  let disk: "low" | undefined = "low";
  const world = makeWorld(undefined, () => ({
    usage: async () => ({
      diskFreeMb: 1000,
      disk,
      memoryFreeMb: 1000,
      protocolVersion: RUNNER_PROTOCOL_VERSION,
    }),
  }));
  const program = world.live();
  await program.services.runs.reconcile();
  const status = () => program.services.system["system.status"](who, {}, request("disk-status"));
  expect(await status()).toMatchObject({
    ok: true,
    value: {
      problems: [{ text: "The disk is nearly full. No new steps start until there is room." }],
    },
  });
  disk = undefined;
  await program.services.runs.reconcile();
  expect(await status()).toMatchObject({ ok: true, value: { problems: [] } });
});

test("concurrent installs save one reusable layer and a manual Restart replaces it", async () => {
  const key = "b".repeat(64);
  const reused = new Map<ExecutionId, FileId>();
  const neverStarted = new Set<ExecutionId>();
  const seen: Parameters<Backend["launch"]>[0][] = [];
  let missNextStart = false;
  const {
    world,
    services,
    pipeline: pipelineId,
    run: first,
    press,
  } = await start(
    pipeline(
      script("checkout"),
      script("install", "    reuse: { files: [bun.lock] }\n    retry: 1\n"),
      script("use"),
    ),
    (step) => (step === "install" ? "never" : { success: true, output: "" }),
    (backend) => ({
      async launch(spec) {
        if (spec.reuse) seen.push(spec);
        if (spec.reuse && missNextStart) {
          missNextStart = false;
          neverStarted.add(spec.execution);
          return { admitted: true };
        }
        const source = spec.reuse?.candidates[key];
        if (source) reused.set(spec.execution, source);
        return backend.launch(spec);
      },
      async inspect(execution) {
        if (neverStarted.has(execution))
          return {
            execution,
            state: "never_started",
            log: "complete",
            result: "none",
            spool: "complete",
          };
        return backend.inspect(execution);
      },
      async publish(execution, file, epoch, candidates) {
        const published = await backend.publish(execution, file, epoch);
        if (!published.ok || !epoch.owner.endsWith("/install")) return published;
        const from = reused.get(execution);
        const winner = candidates?.[key];
        return ok({
          ...published.value,
          reuse: from
            ? { from }
            : winner
              ? { from: winner, installed: true as const }
              : { key, bytes: 30 },
        });
      },
    }),
  );
  const again = async (name: string) => {
    const started = await services.starts["start.now"](
      who,
      { pipeline: pipelineId, inputs: {} },
      request(name),
    );
    if (!started.ok || !started.value.run) throw new Error(JSON.stringify(started));
    return started.value.run;
  };
  const second = await again("second");
  const started = (run: RunId, count = 1) =>
    world
      .launched("install")
      .filter(({ spec }) => spec.run === run)
      .at(count - 1);

  const end = async (run: RunId, count = 1) => {
    expect(await world.pass(400, () => !!started(run, count))).toBe(true);
    const execution = started(run, count)?.spec.execution;
    if (!execution) throw new Error("Install did not begin.");
    world.runner.end(execution, { success: true, output: "" });
    expect(await world.pass(400, () => world.facts(run).state === "succeeded")).toBe(true);
    const file = world.facts(run).attempts.findLast(({ step }) => step === "install")?.files;
    if (!file) throw new Error("Install did not publish.");
    return { file, layer: id<"file">().parse(execution) };
  };
  expect(await world.pass(400, () => !!started(first) && !!started(second))).toBe(true);
  expect(started(first)?.spec.reuse?.candidates).toEqual({});
  expect(started(second)?.spec.reuse?.candidates).toEqual({});
  const { layer: winner } = await end(second);
  const losing = await end(first);
  expect(world.store.read((tx) => tx.table("generations").get(losing.file)?.layer)).toBe(winner);
  const active = () =>
    world.store.read((tx) =>
      tx
        .table("generations")
        .find()
        .filter(({ reuse }) => reuse && !reuse.retired)
        .map(({ id }) => id),
    );
  expect(active()).toEqual([winner]);
  expect((await press("restart_step", "install")).ok).toBe(true);
  expect(await world.pass(400, () => !!started(first, 2))).toBe(true);
  expect(started(first, 2)?.spec.reuse?.candidates).toEqual({});
  const restarted = started(first, 2)?.spec.execution;
  if (!restarted) throw new Error("Install did not restart.");
  missNextStart = true;
  world.runner.end(restarted, { success: false });
  const { layer: replacement } = await end(first, 3);
  expect(started(first, 3)?.spec.reuse?.candidates).toEqual({});
  expect(neverStarted.size).toBe(1);
  expect(seen.find(({ execution }) => neverStarted.has(execution))?.reuse?.candidates).toEqual({});
  expect(active()).toEqual([replacement]);
  const fourth = await again("after-restart");
  expect(await world.pass(400, () => !!started(fourth))).toBe(true);
  expect(started(fourth)?.spec.reuse?.candidates).toEqual({ [key]: replacement });
  world.store.change((tx) => {
    const table = tx.table("generations");
    const layer = table.get(replacement);
    if (!layer?.reuse) throw new Error("The reusable layer is missing.");
    table.replace(layer, {
      ...layer,
      reuse: { ...layer.reuse, lastUsed: world.clock.now() - 14 * DAY_MS },
    });
  });
  await tidyUp({ ...world, backend: world.runner });
  expect(world.store.read((tx) => tx.table("generations").get(replacement))).toMatchObject({
    state: "published",
    reuse: { retired: true },
  });
  await end(fourth);
  const view = await services.runs["run.get"](who, { id: fourth }, request("reused run"));
  expect(view).toMatchObject({
    ok: true,
    value: {
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: "install",
          state: "succeeded",
          reason: expect.stringContaining(`Reused from ${first}, `),
        }),
      ]),
    },
  });
  expect(world.store.read((tx) => tx.table("generations").get(replacement)?.reuse)).toMatchObject({
    bytes: 30,
    usedBy: [first, fourth],
  });
});

test("the server sends the full reuse definition and uses repository trust", async () => {
  const { world, run, until } = await start(
    pipeline(
      script("checkout"),
      script(
        "install",
        "    reuse: { files: [bun.lock] }\n    network: [example.com]\n    env: { MODE: ci }\n    resources: { cpu: 1 }\n",
      ),
    ),
    () => ({ success: true, output: "" }),
  );
  await until("succeeded");
  const builds = world.store.read((tx) => {
    const row = tx.table("runs").get(run);
    const attempt = row?.facts.attempts.find(({ step }) => step === "install");
    const execution = tx.table("executions").find({ run, step: "install" })[0];
    if (!row || !attempt || !execution) throw new Error("The install is missing.");
    return (["trusted", "run_as_trusted", "untrusted"] as const).map((trust) => {
      const result = launchSpec(
        tx,
        { ...row, trust, approvedHosts: ["example.com"] },
        attempt,
        execution,
      );
      if (result === "wait" || !result.ok) throw new Error("The install could not be prepared.");
      return result.value;
    });
  });
  const [trusted, approved, outside] = builds;
  expect(trusted).toMatchObject({
    hosts: ["example.com"],
    env: { MODE: "ci" },
    limits: { cpu: 1 },
    image: `alpine@sha256:${"a".repeat(64)}`,
    reuse: { trusted: true, files: ["bun.lock"] },
  });
  expect(approved).toMatchObject({ hosts: trusted?.hosts, reuse: { trusted: false } });
  expect(outside).toMatchObject({ hosts: ["example.com"], secrets: [], tools: [] });
  expect(outside?.reuse).toBeUndefined();
  expect(outside?.login).toBeUndefined();
  expect(JSON.parse(trusted?.reuse?.definition ?? "{}")).toEqual(
    world.facts(run).compiled.steps.find(({ step }) => step.id === "install")?.step,
  );
});

test("an install whose publication reply was lost becomes reusable only with its saved success", async () => {
  const key = "c".repeat(64);
  let replyLost = false;
  let replyAvailable = false;
  const { world, run, until } = await start(
    pipeline(script("checkout"), script("install", "    reuse: { files: [bun.lock] }\n")),
    () => ({ success: true, output: "" }),
    (backend) => ({
      async publish(execution, file, epoch) {
        const result = await backend.publish(execution, file, epoch);
        if (!result.ok || !epoch.owner.endsWith("/install")) return result;
        if (!replyAvailable) {
          replyLost = true;
          throw new Error("The runner disconnected after moving the layer.");
        }
        return ok({ ...result.value, reuse: { key, bytes: 30 } });
      },
    }),
  );
  const reusable = () =>
    world.store.read((tx) =>
      tx
        .table("generations")
        .find()
        .filter(({ reuse }) => reuse?.key === key),
    );
  expect(await world.pass(400, () => replyLost)).toBe(true);
  expect(world.facts(run).attempts.at(-1)).toMatchObject({
    state: "collecting",
    publication: "publishing",
  });
  expect(reusable()).toEqual([]);
  replyAvailable = true;
  await until("succeeded");
  expect(reusable()).toHaveLength(1);
  const file = world.facts(run).attempts.at(-1)?.files;
  expect(file && world.store.read((tx) => tx.table("generations").get(file)?.layer)).toBe(
    reusable()[0]?.id,
  );
});

test("a later script can require evidence from artifacts saved by earlier steps", async () => {
  const yaml = pipeline(
    script("one"),
    script("verify", '    workspace: none\n    env: { RUNVO_ARTIFACT_STEPS: "one" }\n'),
  );
  let taking: ExecutionId | undefined;
  // A tester takes many pictures, and none may be missing without a word.
  const names = Array.from({ length: 130 }, (_, index) => `picture-${index}.png`);
  const fileId = (index: number) =>
    id<"file">().parse(`00000000-0000-7000-8000-${String(index).padStart(12, "0")}`);
  const { world, until, run } = await start(yaml, undefined, (runner) => {
    const artifact = withArtifact(["all ", "good"], 8)(runner);
    return {
      ...artifact,
      collect(execution) {
        taking ??= execution;
        if (taking !== execution) return runner.collect(execution);
        return artifact.collect(execution).then((found) =>
          found.ok
            ? ok({
                ...found.value,
                artifacts: names.map((name, index) => ({ id: fileId(index), name, size: 8 })),
              })
            : found,
        );
      },
    };
  });
  await until("succeeded");
  const env = world.launched("verify")[0]?.spec.env;
  expect(env?.RUNVO_RUN_ID).toBe(run);
  // Another step has the same variables in every run, so that a saved install fits the next one.
  expect(world.launched("one")[0]?.spec.env).not.toHaveProperty("RUNVO_RUN_ID");
  const files: { step: string; name: string }[] = JSON.parse(env?.RUNVO_RUN_ARTIFACTS ?? "[]");
  expect(files.map(({ name }) => name).toSorted()).toEqual(names.toSorted());
  expect(new Set(files.map(({ step }) => step))).toEqual(new Set(["one"]));
});

test.each([
  ["Docker command over its deadline", "Docker command timed out after 12 seconds."],
  ["Docker scratch volumes in use", "The step's scratch volumes are still in use."],
  ["Docker workspace in use", "The step's workspace is still in use."],
  [
    "No answer from Docker",
    "ECONNREFUSED: Unable to connect. Is the computer able to access the url?",
  ],
  ["No free network", "No execution network subnets available"],
  ["Taken port", "Bind for 127.0.0.1:8080 failed: port is already allocated"],
  ["Taken address", "listen tcp 127.0.0.1:8080: bind: address already in use"],
])("%s shows the reason and needs no code explanation", async (_case, reason) => {
  const { world, run, view } = await start(pipeline(script("one")), undefined, (runner) => ({
    async launch(spec) {
      if (spec.kind !== "script") return runner.launch(spec);
      return {
        admitted: true,
        facts: {
          execution: spec.execution,
          state: "never_started",
          why: reason,
          log: "complete",
          result: "none",
          spool: "complete",
        },
      };
    },
    async inspect(execution) {
      return (
        (await runner.inspect(execution)) ?? {
          execution,
          state: "never_started",
          why: reason,
          log: "complete",
          result: "none",
          spool: "complete",
        }
      );
    },
  }));
  expect(await world.pass(1600, () => world.facts(run).state === "failed")).toBe(true);
  expect(await view()).toMatchObject({
    ending: "couldnt_check",
    steps: [{ couldntCheck: true, reason, failureHelp: expect.stringContaining("computer") }],
  });
});

test.each([
  ["no space left on device", "couldnt_check"],
  ["failed to set up container networking: network runvo-1 not found", "couldnt_check"],
  ["cannot allocate memory", "couldnt_check"],
  ['exec: "missing": executable file not found in $PATH', "failed"],
])("a start that Docker refuses with “%s” ends as %s", async (reason, ending) => {
  const { world, run, view } = await start(pipeline(script("one")), undefined, (runner) => {
    const facts = (execution: ExecutionId) => ({
      execution,
      state: "over" as const,
      final: true as const,
      why: reason,
      ending: { known: true as const, success: false as const, endedBeforeSignal: false, reason },
      log: "complete" as const,
      result: "none" as const,
      spool: "complete" as const,
    });
    const refused = new Set<ExecutionId>();
    return {
      async launch(spec) {
        if (spec.kind !== "script") return runner.launch(spec);
        refused.add(spec.execution);
        return { admitted: true, facts: facts(spec.execution) };
      },
      inspect: async (execution) =>
        refused.has(execution) ? facts(execution) : runner.inspect(execution),
    };
  });
  expect(await world.pass(1600, () => world.facts(run).state === "failed")).toBe(true);
  expect(await view()).toMatchObject({ ending, steps: [{ reason }] });
});

test("the runner's disk brake reports an unavailable check", async () => {
  const { world, run, view } = await start(pipeline(script("one")), undefined, (runner) => ({
    launch: (spec) =>
      spec.kind === "script"
        ? Promise.resolve({ admitted: false, why: "disk_full", again: true })
        : runner.launch(spec),
  }));
  expect(await world.pass(1600, () => world.facts(run).state === "failed")).toBe(true);
  expect(await view()).toMatchObject({
    ending: "couldnt_check",
    steps: [{ couldntCheck: true, reason: "The disk is full." }],
  });
});

test.each(["before recording the ending", "during backoff"] as const)(
  "a crash %s preserves the retry and starts it once",
  async (when) => {
    const { world, run, program, view } = await start(
      pipeline(script("one", "    retry: 1\n")),
      () => "never",
    );
    expect(await world.pass(100, () => world.launched("one").length === 1)).toBe(true);
    const first = execution(world, "one");
    world.runner.say(first, "Chromium is missing.", "err");
    world.runner.end(first, { success: false, reason: "exit code 75" });
    const scheduled = () => world.facts(run).attempts.some((item) => item.nextTryAt !== undefined);
    if (when === "during backoff") expect(await world.pass(100, scheduled)).toBe(true);
    program.dead = true;
    const recovered = world.live();
    world.boot(recovered);
    expect(await world.pass(100, scheduled)).toBe(true);
    // Its log stays in reach while it waits.
    expect(await view(recovered.services)).toMatchObject({
      steps: [
        {
          couldntCheck: true,
          retryAt: expect.any(Number),
          reason: "Chromium is missing.",
          currentExecution: first,
        },
      ],
    });
    expect(world.launched("one")).toHaveLength(1);
    expect(await world.pass(330, () => world.launched("one").length === 2)).toBe(true);
    expect(await world.pass(50, () => world.launched("one").length > 2)).toBe(false);
  },
);

test("a named key can stop a run with a short reason shown on the run and in its list", async () => {
  const { world, run, services, until, view } = await start(pipeline(script("one")), () => "never");
  await until("running");
  const pressed = await services.runs["run.press"](
    {
      ...who,
      entry: "cli",
      key: { id: "k", name: "Workstation", may: "use_everything", projects: "all" },
    },
    {
      id: run,
      basis: String(world.facts(run).basis),
      button: "stop_run",
      stopReason: "Maintenance",
    },
    request("stop with reason"),
  );
  expect(pressed.ok).toBe(true);
  await until("stopped");
  const stopped = await view();
  expect(stopped.stop).toContain("Key Workstation");
  expect(stopped.stop).toContain("Maintenance");
  expect(stopped.steps[0]?.reason).toBe(stopped.stop);
  expect(await services.runs["run.list"](who, {}, request("list"))).toMatchObject({
    ok: true,
    value: { items: [{ stop: stopped.stop }] },
  });
});

test("a retry fetches the image again after the first fetch failed", async () => {
  let fail = () => {};
  let calls = 0;
  const failing = new Promise<void>((resolve) => {
    fail = resolve;
  });
  const { world, run, until, view } = await start(
    pipeline(script("one", "    retry: 1\n")),
    undefined,
    (runner) => ({
      async prepare_image(image) {
        if (++calls !== 1) return runner.prepare_image(image);
        await failing;
        return refuse("unavailable", "Registry unavailable.");
      },
    }),
  );
  expect(await world.pass(100, () => world.facts(run).attempts[0]?.state === "starting")).toBe(
    true,
  );
  fail();
  expect(await world.pass(100, () => world.facts(run).attempts.length === 2)).toBe(true);
  expect((await view()).steps[0]).toMatchObject({
    couldntCheck: true,
    reason: expect.stringContaining("Registry unavailable"),
    retryAt: expect.any(Number),
  });
  await until("succeeded");
  expect(calls).toBe(2);
  expect(world.launched("one")).toHaveLength(1);
});

test.each(["continue_on_error", "Continue anyway"])(
  "an unavailable check tolerated by %s leaves a successful run",
  async (decision) => {
    const options = decision === "continue_on_error" ? "    continue_on_error: true\n" : "";
    const { until, press, view } = await start(
      pipeline(script("one", options), script("after")),
      (step) => (step === "one" ? { success: false, reason: "exit code 75" } : { success: true }),
    );
    if (decision === "Continue anyway") {
      await until("failed");
      expect((await view()).ending).toBe("couldnt_check");
      expect(await press("continue_anyway", "one")).toMatchObject({ ok: true });
    }
    await until("succeeded");
    expect(await view()).toMatchObject({
      ending: "succeeded",
      steps: [{ couldntCheck: true, continuedAnyway: true }, { state: "succeeded" }],
    });
  },
);

test("an unavailable required check stops its fail-fast group after its retry", async () => {
  const group = `  - id: pair\n    fail_fast: true\n    parallel:\n${(script("one", "    retry: 1\n") + script("two")).replace(/^ {2}/gm, "      ")}`;
  const { world, until, view } = await start(pipeline(group), () => "never");
  expect(await world.pass(100, () => world.launched("two").length === 1)).toBe(true);
  const fail = () => {
    const current = world.launched("one").at(-1);
    if (!current) throw Error("Missing check execution.");
    world.runner.end(current.spec.execution, { success: false, reason: "exit code 75" });
  };
  fail();
  expect(await world.pass(330, () => world.launched("one").length === 2)).toBe(true);
  expect((await view()).steps[1]?.state).toBe("running");
  fail();
  await until("failed");
  expect(await view()).toMatchObject({
    ending: "couldnt_check",
    groups: { pair: { state: "failed", couldntCheck: true } },
    steps: [{ couldntCheck: true }, { state: "stopped" }],
  });
});
