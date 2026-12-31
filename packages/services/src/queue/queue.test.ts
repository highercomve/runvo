import { afterEach, expect, test } from "bun:test";
import type { ButtonName, ExecutionId, RunId } from "@runvo/core";
import type { Backend } from "@runvo/ports";
import {
  makeWorld,
  type Play,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "../runs/world.test";

const must = <T>(value: T | undefined, label: string): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};

const execOf = (world: ReturnType<typeof makeWorld>, run: RunId): ExecutionId =>
  must(world.rows().find((r) => r.run === run)?.id, `execution for ${run}`);

const worlds: ReturnType<typeof makeWorld>[] = [];
afterEach(() => {
  for (const world of worlds.splice(0))
    expect(world.broken().filter((problem) => problem.includes("at once"))).toEqual([]);
});

async function setup(
  mode: "queue" | "cancel_previous" | "skip",
  play: Play = () => "never",
  steps = script("one"),
  change?: (backend: Backend) => Partial<Backend>,
) {
  const yaml = `${pipeline(steps)}inputs:\n  pr: { type: string }\nconcurrency: { key: "\${{ inputs.pr }}", on_conflict: ${mode} }\n`;
  const world = makeWorld(play, change);
  const program = world.live();
  const id = await savePipeline(program, yaml);
  world.boot(program);
  const start = async (name: string, pr = "pr-1") =>
    program.services.starts["start.now"](who, { pipeline: id, inputs: { pr } }, request(name));

  const view = async (run: RunId) => {
    const answer = await program.services.runs["run.get"](who, { id: run }, request(`get-${run}`));
    if (!answer.ok) throw new Error("no view");
    return answer.value;
  };

  const run = async (name: string) => {
    const started = await start(name);
    return must(started.ok ? started.value.run : undefined, name);
  };

  const press = async (id: RunId, button: ButtonName, step?: string) => {
    const answer = await program.services.runs["run.press"](
      who,
      { id, button, basis: String(world.facts(id).basis), ...(step && { step }) },
      request(`${button}-${id}`),
    );
    expect(answer.ok).toBe(true);
  };

  /** The steps of a run that are live now. */
  const live = (id: RunId) =>
    world
      .rows()
      .filter((row) => row.run === id && row.facts?.state === "running")
      .map((row) => row.step);
  worlds.push(world);
  return { world, program, services: program.services, id, start, view, run, press, live };
}

test("queue mode runs first-come first-served and reports waitingFor", async () => {
  const { world, start, services, view } = await setup("queue");
  const s1 = await start("r1");
  const s2 = await start("r2");
  const s3 = await start("r3");
  if (!s1.ok || !s1.value.run || !s2.ok || !s2.value.run || !s3.ok || !s3.value.run)
    throw new Error("start failed");
  const [r1, r2, r3] = [s1.value.run, s2.value.run, s3.value.run];

  expect(await world.pass(100, () => world.runner.executions.size === 1)).toBe(true);
  expect((await view(r2)).waitingFor).toEqual({ id: r1, name: "pr-1" });
  expect((await view(r3)).waitingFor).toEqual({ id: r1, name: "pr-1" });
  const listed = await services.runs["run.list"](who, {}, request("list"));
  expect(listed.ok && listed.value.items.find((item) => item.id === r2)?.waitingFor).toEqual({
    id: r1,
    name: "pr-1",
  });

  // Finish r1 -> r2 runs (not r3).
  world.runner.end(execOf(world, r1), { success: true });
  expect(await world.pass(200, () => world.runner.executions.size === 2)).toBe(true);
  expect(world.rows().some((r) => r.run === r2)).toBe(true);
  expect(world.rows().some((r) => r.run === r3)).toBe(false);
  expect((await view(r3)).waitingFor).toEqual({ id: r2, name: "pr-1" });

  // Finish r2 -> r3 runs.
  world.runner.end(execOf(world, r2), { success: true });
  expect(await world.pass(200, () => world.runner.executions.size === 3)).toBe(true);
  expect(world.rows().some((r) => r.run === r3)).toBe(true);
});

test("cancel_previous stops holder until quiet and replaces waiting runs", async () => {
  const { world, start, view } = await setup("cancel_previous");
  const s1 = await start("r1");
  if (!s1.ok || !s1.value.run) throw new Error("start r1 failed");
  const r1 = s1.value.run;
  expect(await world.pass(100, () => world.runner.executions.size === 1)).toBe(true);

  const s2 = await start("r2");
  if (!s2.ok || !s2.value.run || !("user" in who.actor)) throw Error("Missing run or owner.");
  const r2 = s2.value.run;
  const user = who.actor.user;
  world.store.change((tx) => {
    const queued = tx.table("runs").get(r2);
    if (!queued) throw Error("Missing queued run.");
    tx.table("telegram_bot").add({
      id: "telegram",
      generation: "bot",
      on: true,
      account: { id: "one", name: "Owner", user },
      projects: "all",
      notices: [],
    });
    tx.table("settings").add({
      id: `project_notifications:${queued.project}:telegram`,
      value: ["stopped"],
    });
  });
  const s3 = await start("r3");
  if (!s3.ok || !s3.value.run) throw new Error("start failed");
  const r3 = s3.value.run;

  const replaced = await view(r2);
  expect(replaced.state).toBe("stopped");
  expect(replaced.stop).toContain("A newer start replaced it");
  expect(
    world.store.read((tx) =>
      tx
        .table("telegram_messages")
        .find()
        .flatMap(({ items }) => items),
    ),
  ).toContainEqual(
    expect.objectContaining({
      run: r2,
      state: "stopped",
      reason: replaced.stop,
    }),
  );
  expect((await view(r3)).waitingFor).toEqual({ id: r1, name: "pr-1" });

  expect(
    await world.pass(
      300,
      () => world.facts(r1).state === "stopped" && world.runner.executions.size === 2,
    ),
  ).toBe(true);
  expect(world.rows().some((r) => r.run === r2)).toBe(false);
  expect(world.rows().some((r) => r.run === r3)).toBe(true);
});

test("skip mode records skipped start_request and launches nothing", async () => {
  const { world, start } = await setup("skip");
  const s1 = await start("r1");
  if (!s1.ok || !s1.value.run) throw new Error("start r1 failed");
  expect(await world.pass(100, () => world.runner.executions.size === 1)).toBe(true);

  const s2 = await start("r2");
  expect(s2).toMatchObject({ ok: false, problems: [{ text: expect.stringContaining("Skipped") }] });
  // Repeating the same request gets the same skipped answer.
  expect(await start("r2")).toEqual(s2);
  expect(world.store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  const req = world.store.read((tx) => tx.table("start_requests").get("page:r2"));
  expect(req?.state).toBe("skipped");
});

test("resume of a finished run queues behind the current holder and never cancels a newer run", async () => {
  const { world, start, services, view } = await setup("cancel_previous", (_, time) =>
    time === 1 ? "never" : { success: true },
  );
  const s1 = await start("r1");
  if (!s1.ok || !s1.value.run) throw new Error("start r1 failed");
  const r1 = s1.value.run;
  expect(await world.pass(100, () => world.runner.executions.size === 1)).toBe(true);

  const s2 = await start("r2");
  if (!s2.ok || !s2.value.run) throw new Error("start r2 failed");
  const r2 = s2.value.run;
  // Wait until r1 is stopped and r2 is running.
  expect(
    await world.pass(
      300,
      () =>
        world.facts(r1).state === "stopped" &&
        world.rows().some((r) => r.run === r2 && r.facts?.state === "running"),
    ),
  ).toBe(true);

  // Resume r1 while r2 holds the key: r1 must queue and NOT stop r2.
  const resumed = await services.runs["run.press"](
    who,
    { id: r1, button: "resume_run", basis: String(world.facts(r1).basis) },
    request("resume-r1"),
  );
  expect(resumed.ok).toBe(true);
  expect((await view(r1)).waitingFor).toEqual({ id: r2, name: "pr-1" });
  expect(world.facts(r2).wantStop).toBe(false);

  // Once r2 finishes, r1 gets the key and completes.
  world.runner.end(execOf(world, r2), { success: true });
  expect(
    await world.pass(
      300,
      () => world.facts(r2).state === "succeeded" && world.facts(r1).state === "succeeded",
    ),
  ).toBe(true);
});

test("stop on a waiting run removes it from the queue without launching", async () => {
  const { world, start, services } = await setup("queue");
  const s1 = await start("r1");
  const s2 = await start("r2");
  const s3 = await start("r3");
  if (!s1.ok || !s1.value.run || !s2.ok || !s2.value.run || !s3.ok || !s3.value.run)
    throw new Error("start failed");
  const [r1, r2, r3] = [s1.value.run, s2.value.run, s3.value.run];
  expect(await world.pass(100, () => world.runner.executions.size === 1)).toBe(true);

  await services.runs["run.press"](
    who,
    { id: r2, button: "stop_run", basis: String(world.facts(r2).basis) },
    request("stop-r2"),
  );
  world.runner.end(execOf(world, r1), { success: true });
  expect(await world.pass(200, () => world.runner.executions.size === 2)).toBe(true);
  expect(world.rows().some((r) => r.run === r2)).toBe(false);
  expect(world.rows().some((r) => r.run === r3)).toBe(true);
});

test("item 6: concurrency keys are scoped per pipeline, not across the whole installation", async () => {
  const yaml = `${pipeline(script("one"))}concurrency: { key: main, on_conflict: cancel_previous }\n`;
  const world = makeWorld(() => "never");
  const program = world.live();
  const p1 = await program.services.projects["project.save"](
    who,
    { name: "proj-a" },
    request("pa"),
  );
  const p2 = await program.services.projects["project.save"](
    who,
    { name: "proj-b" },
    request("pb"),
  );
  if (!p1.ok || !p2.ok) throw new Error("no projects");
  const pipe1 = await program.services.pipelines["pipeline.save"](
    who,
    { project: p1.value.id, yaml },
    request("p1"),
  );
  const pipe2 = await program.services.pipelines["pipeline.save"](
    who,
    { project: p2.value.id, yaml },
    request("p2"),
  );
  if (!pipe1.ok || !pipe2.ok) throw new Error("no pipelines");
  world.boot(program);

  const s1 = await program.services.starts["start.now"](
    who,
    { pipeline: pipe1.value.id, inputs: {} },
    request("r1"),
  );
  const s2 = await program.services.starts["start.now"](
    who,
    { pipeline: pipe2.value.id, inputs: {} },
    request("r2"),
  );
  if (!s1.ok || !s1.value.run || !s2.ok || !s2.value.run) throw new Error("start failed");
  expect(await world.pass(100, () => world.runner.executions.size === 2)).toBe(true);
  expect(world.facts(s1.value.run).wantStop).toBe(false);
  expect(world.facts(s2.value.run).wantStop).toBe(false);
});

test("item 7: replaced waiting run is stopped in rules so Resume queues it instead of offering Stop", async () => {
  const { world, start, services, view } = await setup("cancel_previous", (_, time) =>
    time === 1 ? "never" : { success: true },
  );
  const s1 = await start("r1");
  if (!s1.ok || !s1.value.run) throw new Error("start r1 failed");
  const r1 = s1.value.run;
  expect(await world.pass(100, () => world.runner.executions.size === 1)).toBe(true);

  const s2 = await start("r2");
  const s3 = await start("r3");
  if (!s2.ok || !s2.value.run || !s3.ok || !s3.value.run) throw new Error("start failed");
  const [r2, r3] = [s2.value.run, s3.value.run];

  const v2 = await view(r2);
  expect(v2.state).toBe("stopped");
  expect(world.facts(r2).wantStop).toBe(true);
  expect(v2.buttons.map((b) => b.name)).toContain("resume_run");
  expect(v2.buttons.map((b) => b.name)).not.toContain("stop_run");

  // Resume r2 -> queues behind r3/r1 and runs cleanly once ahead runs finish.
  const resumed = await services.runs["run.press"](
    who,
    { id: r2, button: "resume_run", basis: v2.basis },
    request("resume-r2"),
  );
  expect(resumed.ok).toBe(true);
  expect((await view(r2)).waitingFor).toBeDefined();
  expect(
    await world.pass(
      400,
      () =>
        world.facts(r1).state === "stopped" &&
        world.facts(r3).state === "succeeded" &&
        world.facts(r2).state === "succeeded",
    ),
  ).toBe(true);
});

test("item 8: queueSeq is tracked in settings without scanning history", async () => {
  const { world, start, id } = await setup("queue");
  const s1 = await start("r1", "k1");
  const s2 = await start("r2", "k1");
  if (!s1.ok || !s1.value.run || !s2.ok || !s2.value.run) throw new Error("start failed");
  expect(world.store.read((tx) => tx.table("settings").get(`queue_seq:${id}:k1`)?.value)).toBe(2);
});

test("Continue anyway on a finished run waits for the run that has the key now", async () => {
  const { world, run, press, live, view } = await setup(
    "queue",
    (step, time) => (step === "one" && time === 1 ? { success: false } : "never"),
    script("one") + script("two"),
  );
  const a = await run("a");
  expect(await world.pass(100, () => world.facts(a).state === "failed")).toBe(true);
  const b = await run("b");
  expect(await world.pass(100, () => live(b).length === 1)).toBe(true);
  await press(a, "continue_anyway", "one");
  expect((await view(a)).waitingFor?.id).toBe(b);
  await world.pass(100, () => false);
  expect(live(a)).toEqual([]);
  await press(b, "stop_run");
  expect(await world.pass(100, () => live(a).length === 1)).toBe(true);
  expect(live(b)).toEqual([]);
});

test("Restart in a group that failed keeps the key until the step is over", async () => {
  const group = `  - id: pair\n    parallel:\n${(script("one") + script("two")).replace(/^ {2}/gm, "      ")}`;
  const { world, run, press, live } = await setup(
    "queue",
    (_, time) => (time === 1 ? { success: false } : "never"),
    group,
  );
  const a = await run("a");
  expect(await world.pass(200, () => world.facts(a).state === "failed")).toBe(true);
  await press(a, "restart_step", "one");
  const b = await run("b");
  expect(await world.pass(200, () => live(a).length === 1)).toBe(true);
  await world.pass(100, () => false);
  expect(live(a)).toEqual(["one"]);
  expect(live(b)).toEqual([]);
  await press(a, "stop_run");
  expect(await world.pass(200, () => live(b).length === 2)).toBe(true);
});

test("stopping a step of a waiting run starts nothing of that run", async () => {
  const group = `  - id: pair\n    parallel:\n${(script("one") + script("two")).replace(/^ {2}/gm, "      ")}`;
  const { world, run, press, live, view } = await setup("queue", undefined, group);
  const a = await run("a");
  expect(await world.pass(100, () => live(a).length === 2)).toBe(true);
  const b = await run("b");
  await press(b, "stop_step", "one");
  await world.pass(100, () => false);
  expect(live(b)).toEqual([]);
  expect((await view(b)).waitingFor?.id).toBe(a);
});

test("a try that was due earlier doesn't start a run that waits in line, and a run that is quiet at once gives the key away", async () => {
  let refuse = true;
  const { world, run, press, live, view } = await setup(
    "cancel_previous",
    undefined,
    script("one"),
    (backend) => ({
      launch: async (spec) =>
        refuse ? { admitted: false, why: "disk_full", again: true } : backend.launch(spec),
    }),
  );
  const a = await run("a");
  expect(await world.pass(100, () => world.facts(a).attempts.at(-1)?.nextTryAt !== undefined)).toBe(
    true,
  );
  refuse = false;
  const b = await run("b");
  // Long before the next try of `a` would be due.
  expect(await world.pass(20, () => live(b).length === 1)).toBe(true);
  expect((await view(a)).stop).toContain("A newer start replaced it");
  await press(a, "resume_run");
  await world.pass(300, () => false);
  expect(live(a)).toEqual([]);
});

test("row 60: a queued launch waits through an update and keeps the same attempt", async () => {
  let updating = true;
  let execution: ExecutionId | undefined;
  const { world, run, live, view } = await setup("queue", undefined, undefined, (backend) => ({
    async launch(spec) {
      if (!updating) return backend.launch(spec);
      execution ??= spec.execution;
      return { admitted: false, why: "update", again: true };
    },
  }));
  const a = await run("during-update");
  const b = await run("behind-first");
  const attempt = world.facts(a).attempts[0]?.id;
  await world.pass(30, () => false);
  expect(execution).toBeDefined();
  expect(live(a)).toEqual([]);
  expect((await view(b)).waitingFor?.id).toBe(a);
  expect(world.facts(a).attempts[0]?.tries).toBe(0);
  updating = false;
  expect(await world.pass(15, () => live(a).length === 1)).toBe(true);
  expect(execOf(world, a)).toBe(must(execution, "the waiting execution"));
  expect(world.facts(a).attempts[0]?.id).toBe(attempt);
  expect(live(b)).toEqual([]);
});
