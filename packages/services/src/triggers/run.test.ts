import { expect, test } from "bun:test";
import { onPoint, type PipelineId, type Result, type RunId } from "@runvo/core";
import { addOwner, makeWorld, type Play, pipeline, request, script, who } from "../runs/world.test";
import { trustedReposKey } from "../starts/check";

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.problems.map(({ text }) => text).join(", "));
  return result.value;
}

async function setup(play?: Play, think?: Parameters<typeof makeWorld>[3]) {
  const world = makeWorld(play, undefined, undefined, think);
  addOwner(world);
  const program = world.live();
  const { services } = program;
  const project = value(
    await services.projects["project.save"](who, { name: "Pipelines" }, request("project")),
  ).id;
  const save = async (step: string, extra = "", inProject = project) =>
    value(
      await services.pipelines["pipeline.save"](
        who,
        { project: inProject, yaml: pipeline(script(step)) + extra },
        request(step),
      ),
    ).id;

  const trigger = (source: PipelineId, target: PipelineId, settings = {}, on = true) =>
    services.triggers["trigger.save"](
      who,
      { pipeline: target, kind: "run", on, settings: { source, ...settings } },
      request(target),
    );

  const start = async (id: PipelineId, inputs = {}) => {
    const { run } = value(
      await services.starts["start.now"](who, { pipeline: id, inputs }, request(id)),
    );
    if (!run) throw new Error("Expected a run");
    return run;
  };

  const press = async (
    id: RunId,
    button: "restart_step" | "stop_run" | "stop_step",
    step?: string,
  ) =>
    value(
      await services.runs["run.press"](
        who,
        { id, button, step, basis: String(world.facts(id).basis) },
        request(button),
      ),
    );

  const list = async (id: PipelineId) =>
    value(
      await services.triggers["trigger.list"](
        who,
        { project, pipeline: id, kind: "run" },
        request("list"),
      ),
    ).items;

  const settled = () =>
    world.idle() &&
    world.store.read((tx) =>
      tx
        .table("runs")
        .find()
        .every((run) => ["succeeded", "failed", "stopped", "interrupted"].includes(run.state)),
    );
  const finish = async () => expect(await world.pass(300, settled)).toBe(true);
  return { world, program, services, project, save, trigger, start, press, finish, list };
}

test("a follow-up maps all inputs and links both runs, even when dispatch is delivered again", async () => {
  const url = "https://example.org/pulls/42";
  const output = JSON.stringify({ url, number: 42 });
  const { world, program, save, trigger, start, finish } = await setup((step) => ({
    success: true,
    output: step === "pr" ? output : "",
  }));
  const source = await save("pr", "inputs:\n  title: { type: string, required: true }\n");
  const target = await save(
    "validate",
    `inputs:
  pull_request: { type: number, required: true }
  address: { type: string, required: true }
  raw: { type: string, required: true }
  source_id: { type: string, required: true }
  ending: { type: string, required: true }
  title: { type: string, required: true }
  merge: { type: boolean, default: false }
`,
  );
  const rule = value(
    await trigger(source, target, {
      inputs: {
        pull_request: { from: "steps.pr.output.number" },
        address: { from: "steps.pr.output.url" },
        raw: { from: "steps.pr.output" },
        source_id: { from: "id" },
        ending: { from: "state" },
        title: { from: "inputs.title" },
        merge: true,
      },
    }),
  );
  expect(rule.settings.endings).toEqual(["succeeded"]);
  const parent = await start(source, { title: "Feature" });
  const key = `run:${rule.id}:${parent}`;
  onPoint((point) => {
    if (point === "server.run_trigger_saved") {
      program.dead = true;
      throw new Error("killed before dispatch");
    }
  });
  try {
    world.boot(program);
    expect(await world.pass(150, () => program.dead)).toBe(true);
    const [ended, pending] = world.store.read(
      (tx) => [tx.table("runs").get(parent), tx.table("start_requests").get(key)] as const,
    );
    expect(ended?.state).toBe("succeeded");
    expect(pending).toMatchObject({ state: "pending", startKey: key });
    expect(world.launched("validate")).toHaveLength(0);
  } finally {
    onPoint(() => {});
  }
  const restarted = world.live();
  world.boot(restarted);
  await finish();
  world.store.change((tx) =>
    tx.jobs.add({ key: "redelivered", job: { do: "run_dispatch", start: key } }),
  );
  await finish();
  expect(world.launched("validate")).toHaveLength(1);
  const runs = restarted.services.runs;
  const followed = value(await runs["run.get"](who, { id: parent }, request("parent")));
  const child = followed.startedRuns?.[0];
  if (!child) throw new Error("Missing link to the started run");
  expect(value(await runs["run.get"](who, { id: child }, request("child")))).toMatchObject({
    follows: parent,
    state: "succeeded",
    inputs: {
      pull_request: 42,
      address: url,
      raw: output,
      source_id: parent,
      ending: "succeeded",
      title: "Feature",
      merge: true,
    },
  });
});

test("a restarted step can reach a newly matching ending; an earlier matching ending uses up the trigger", async () => {
  const { world, program, save, trigger, start, press, list, finish } = await setup(
    (step, time) => ({ success: step !== "build" || time === 2 }),
  );
  const source = await save("build");
  const onSuccess = await save("success");
  const onEither = await save("either");
  value(await trigger(source, onSuccess));
  value(await trigger(source, onEither, { endings: ["failed", "succeeded"] }));
  const parent = await start(source);
  world.boot(program);
  await finish();
  expect(world.facts(parent).state).toBe("failed");
  expect((await list(onSuccess))[0]?.runStarts).toEqual([]);
  expect((await list(onEither))[0]?.runStarts).toHaveLength(1);
  await press(parent, "restart_step", "build");
  await finish();
  expect(world.facts(parent).state).toBe("succeeded");
  expect((await list(onSuccess))[0]?.runStarts).toHaveLength(1);
  expect((await list(onEither))[0]?.runStarts).toHaveLength(1);
});

test("unclear and stopped are distinct endings and can both be selected", async () => {
  const story: Play = (step) =>
    step === "uncertain" ? "unknown" : step === "stop_me" ? "never" : { success: true };
  const { world, program, save, trigger, start, press, list, finish } = await setup(story);
  const unknown = await save("uncertain");
  const stopping = await save("stop_me");
  const target = await save("after", "inputs:\n  state: { type: string, required: true }\n");
  const unclear = value(
    await trigger(unknown, target, { endings: ["unclear"], inputs: { state: { from: "state" } } }),
  );
  const stopped = value(
    await trigger(stopping, target, { endings: ["stopped"], inputs: { state: { from: "state" } } }),
  );
  await start(unknown);
  const parent = await start(stopping);
  world.boot(program);
  expect(await world.pass(80, () => world.launched("stop_me").length === 1)).toBe(true);
  await press(parent, "stop_run");
  await finish();
  const items = await list(target);
  expect(items.find((row) => row.id === unclear.id)?.runStarts?.[0]?.state).toBe("started");
  expect(items.find((row) => row.id === stopped.id)?.runStarts?.[0]).toMatchObject({
    follows: parent,
    state: "started",
  });
});

test("loops and cross-project sources are refused, and a chain stops after five follows", async () => {
  const { services, world, program, save, trigger, start, list, finish } = await setup();
  const ids: PipelineId[] = [];
  for (let i = 0; i < 7; i++) {
    const next = await save(`stage_${i}`);
    const previous = ids.at(-1);
    if (previous) value(await trigger(previous, next, {}, i !== 6));
    ids.push(next);
  }
  const [first, second, third, , , , last] = ids;
  if (!first || !second || !third || !last) throw new Error("Expected the seven stages");
  for (const source of [first, second, third, last])
    expect(await trigger(source, first)).toMatchObject({
      ok: false,
      problems: [{ text: expect.stringContaining("loop") }],
    });
  const other = value(
    await services.projects["project.save"](who, { name: "Other" }, request("other")),
  ).id;
  expect(await trigger(await save("external", "", other), first)).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("this project") }],
  });
  const off = (await list(last))[0];
  if (!off) throw new Error("Expected a run trigger");
  value(await services.triggers["trigger.switch"](who, { id: off.id, on: true }, request("on")));
  await start(first);
  world.boot(program);
  await finish();
  for (let i = 0; i < 6; i++) expect(world.launched(`stage_${i}`)).toHaveLength(1);
  expect(world.launched("stage_6")).toHaveLength(0);
  expect((await list(last))[0]?.runStarts?.[0]).toMatchObject({
    state: "refused",
    reason: expect.stringContaining("five"),
  });
});

test("the trigger shows missing fields and wrong types, including numbers in URLs", async () => {
  const { world, program, save, trigger, start, list, finish } = await setup(() => ({
    success: true,
    output: JSON.stringify({ url: "https://example.org/pulls/42" }),
  }));
  const source = await save("build");
  const target = await save(
    "validate",
    "inputs:\n  pull_request: { type: number, required: true }\n",
  );
  const wrong = value(
    await trigger(source, target, { inputs: { pull_request: { from: "steps.build.output.url" } } }),
  );
  const missing = value(
    await trigger(source, target, {
      inputs: { pull_request: { from: "steps.build.output.number" } },
    }),
  );
  await start(source);
  world.boot(program);
  await finish();
  const items = await list(target);
  expect(items.find((row) => row.id === wrong.id)?.runStarts?.[0]).toMatchObject({
    state: "refused",
    reason: expect.stringContaining("put the number in a JSON field"),
  });
  expect(items.find((row) => row.id === missing.id)?.runStarts?.[0]).toMatchObject({
    state: "refused",
    reason: expect.stringContaining('No value was available for input "pull_request"'),
  });
  expect(world.launched("validate")).toHaveLength(0);
});

test.each(["untrusted", "run_as_trusted"] as const)(
  "text from a %s run holds its follow-up",
  async (trust) => {
    const { services, world, program, save, trigger, start, list, finish } = await setup();
    const source = await save("build");
    const target = await save("validate", "inputs:\n  text: { type: string, required: true }\n");
    value(await trigger(source, target, { inputs: { text: { from: "steps.build.output" } } }));
    const run = await start(source);
    world.store.change((tx) => {
      const row = tx.table("runs").get(run);
      if (row) tx.table("runs").replace(row, { ...row, trust });
    });
    world.boot(program);
    await finish();
    const saved = (await list(target))[0];
    const held = saved?.runStarts?.[0];
    expect(
      world.store
        .read((tx) => tx.table("audit").find())
        .filter(({ action }) => action === "trigger.trust"),
    ).toMatchObject([{ about: saved?.id, allowed: false }]);
    expect(held).toMatchObject({
      state: "held",
      canStart: false,
      reason: expect.stringContaining("untrusted"),
    });
    if (!held) throw new Error("Expected a held start");
    expect(
      await services.starts["start.release"](
        who,
        { ids: [held.id], start: true },
        request("release"),
      ),
    ).toMatchObject({ ok: false });
    expect(world.launched("validate")).toHaveLength(0);
  },
);

test("Pause everything holds an ending across unpause, and an owner can start it", async () => {
  const { services, world, program, save, trigger, start, list, finish } = await setup();
  const source = await save("build");
  const target = await save("validate");
  value(await trigger(source, target));
  await start(source);
  value(await services.system["system.pause"](who, { on: true }, request("pause")));
  world.boot(program);
  await finish();
  const held = (await list(target))[0]?.runStarts?.[0];
  expect(held).toMatchObject({ state: "held", reason: "Runvo was paused.", canStart: true });
  if (!held) throw new Error("Expected a held start");
  value(await services.system["system.pause"](who, { on: false }, request("continue")));
  await finish();
  expect(world.launched("validate")).toHaveLength(0);
  value(
    await services.starts["start.release"](
      who,
      { ids: [held.id], start: true },
      request("release"),
    ),
  );
  await finish();
  expect(world.launched("validate")).toHaveLength(1);
});

test("Stop everything cancels a saved start that has not dispatched", async () => {
  const { world, program, save, trigger, start, list, finish, services } = await setup();
  const source = await save("build");
  const target = await save("validate");
  value(await trigger(source, target));
  await start(source);
  let pending = false;
  onPoint((point) => {
    if (point === "server.run_trigger_saved") {
      pending = true;
      throw new Error("dispatch interrupted");
    }
  });
  try {
    world.boot(program);
    expect(await world.pass(150, () => pending)).toBe(true);
    value(await services.system["system.stop_everything"](who, {}, request("stop")));
  } finally {
    onPoint(() => {});
  }
  value(await services.system["system.pause"](who, { on: false }, request("continue")));
  await finish();
  expect((await list(target))[0]?.runStarts?.[0]).toMatchObject({
    state: "refused",
    reason: "Stopped.",
  });
  expect(world.launched("validate")).toHaveLength(0);
});

test("a follow-up with a workspace checks and checks out the trusted commit before starting", async () => {
  const repo = "https://github.com/example/project";
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const { services, world, program, project, save, trigger, start, list } = await setup();
  const source = await save("build");
  const target = await save(
    "validate",
    `workspace: { connection: public, repo: "${repo}", ref: main }\n`,
  );
  value(await trigger(source, target));
  world.store.change((tx) =>
    tx.table("settings").add({ id: trustedReposKey(project), value: [repo] }),
  );
  const parent = await start(source);
  world.boot(program);
  const ended = () => world.launched("validate").length === 1;
  expect(
    await world.pass(300, ended, () => {
      for (const { spec, facts } of world.runner.executions.values()) {
        if (facts.state !== "running") continue;
        if (spec.kind === "source_check")
          world.runner.say(spec.execution, JSON.stringify({ commit, onBranch: true }));
        if (spec.kind === "source_check" || spec.kind === "checkout")
          world.runner.end(spec.execution, { success: true });
      }
    }),
  ).toBe(true);
  const started = (await list(target))[0]?.runStarts?.[0];
  expect(started).toMatchObject({ follows: parent, state: "started" });
  if (!started?.run) throw new Error("Expected a run");
  expect(
    value(await services.runs["run.get"](who, { id: started.run }, request("view"))),
  ).toMatchObject({ follows: parent, commit, trust: "trusted" });
  expect([...world.runner.executions.values()].map(({ spec }) => spec.kind)).toEqual([
    "script",
    "source_check",
    "checkout",
    "script",
  ]);
});

test("stopping a step keeps the trust of the stopped run", async () => {
  const { world, program, save, trigger, start, press, list, finish } = await setup((step) =>
    step === "build" ? "never" : { success: true },
  );
  const source = await save("build");
  const target = await save("validate");
  value(await trigger(source, target, { endings: ["stopped"] }));
  const parent = await start(source);
  world.boot(program);
  expect(await world.pass(80, () => world.launched("build").length === 1)).toBe(true);
  await press(parent, "stop_step", "build");
  await finish();
  expect((await list(target))[0]?.runStarts?.[0]).toMatchObject({
    follows: parent,
    state: "started",
  });
  expect(world.launched("validate")).toHaveLength(1);
});

test("a successful step without output cannot supply a mapped text input", async () => {
  const { world, program, save, trigger, start, list, finish } = await setup(() => ({
    success: true,
  }));
  const source = await save("build");
  const target = await save("validate", "inputs:\n  text: { type: string, required: true }\n");
  value(await trigger(source, target, { inputs: { text: { from: "steps.build.output" } } }));
  await start(source);
  world.boot(program);
  await finish();
  expect((await list(target))[0]?.runStarts?.[0]).toMatchObject({
    state: "refused",
    reason: expect.stringContaining('No value was available for input "text"'),
  });
  expect(world.launched("validate")).toHaveLength(0);
});

test("the ending and its follow-up survive a crash at every point", async () => {
  async function play(killedAt: number) {
    const { world, save, trigger, start, finish, list } = await setup();
    const source = await save("build");
    const target = await save("validate");
    const rule = value(await trigger(source, target));
    const parent = await start(source);
    const first = world.live(killedAt);
    world.boot(first);
    if (Number.isFinite(killedAt)) {
      expect(await world.pass(300, () => first.dead)).toBe(true);
      const [ending, saved] = world.store.read((tx) => [
        tx.table("runs").get(parent)?.state,
        tx.table("start_requests").get(`run:${rule.id}:${parent}`),
      ]);
      if (ending === "succeeded") expect(saved?.follows).toBe(parent);
      world.boot(world.live());
    }
    await finish();
    expect((await list(target))[0]?.runStarts).toMatchObject([
      { follows: parent, state: "started" },
    ]);
    expect(world.launched("validate")).toHaveLength(1);
    return first.points;
  }

  const points = await play(Infinity);
  for (let point = 1; point <= points; point++) await play(point);
}, 30_000);

test("a follow-up reads the last check that ran after a fix", async () => {
  const { world, program, project, save, trigger, start, services, list, finish } = await setup(
    (step, time) => ({
      success: step !== "check" || time > 1,
      output: step === "check" && time > 1 ? '{"n":2}' : "",
    }),
    () => ({ says: '{"fixed":true,"why":"Repaired the check."}' }),
  );
  const source = value(
    await services.pipelines["pipeline.save"](
      who,
      { project, yaml: pipeline(script("check", "    fix: { agent: claude }\n")) },
      request("fix-source"),
    ),
  ).id;
  const target = await save("validate", "inputs:\n  n: { type: number, required: true }\n");
  value(await trigger(source, target, { inputs: { n: { from: "steps.check.output.n" } } }));
  const parent = await start(source);
  world.boot(program);
  await finish();
  expect(world.facts(parent).state).toBe("succeeded");
  const follow = (await list(target))[0]?.runStarts?.[0];
  if (!follow?.run) throw new Error(JSON.stringify(follow));
  expect(
    value(await services.runs["run.get"](who, { id: follow.run }, request("follow"))).inputs,
  ).toEqual({ n: 2 });
});

test("Restart run carries all prior endings to its new run", async () => {
  const { world, program, services, save, trigger, start, list, finish } = await setup(
    (step, time) => ({ success: step !== "build" || time !== 2 }),
  );
  const source = await save("build");
  const onSuccess = await save("success");
  const onFailure = await save("failure");
  const onEither = await save("either");
  value(await trigger(source, onSuccess));
  value(await trigger(source, onFailure, { endings: ["failed"] }));
  value(await trigger(source, onEither, { endings: ["succeeded", "failed"] }));
  const restart = async (id: RunId, label: string) =>
    value(
      await services.runs["run.press"](
        who,
        { id, button: "restart_run", basis: String(world.facts(id).basis) },
        request(label),
      ),
    ).id;
  const parent = await start(source);
  world.boot(program);
  await finish();
  const failed = await restart(parent, "restart to failure");
  await finish();
  const succeeded = await restart(failed, "restart to success");
  await finish();
  expect(new Set([parent, failed, succeeded]).size).toBe(3);
  expect((await list(onSuccess))[0]?.runStarts?.map(({ follows }) => follows)).toEqual([parent]);
  expect((await list(onFailure))[0]?.runStarts?.map(({ follows }) => follows)).toEqual([failed]);
  expect((await list(onEither))[0]?.runStarts?.map(({ follows }) => follows)).toEqual([parent]);
});

test("a refused Stop leaves the queued run waiting and saves no follow-up", async () => {
  const { world, program, services, save, trigger, start, press, list, finish } = await setup(
    (step) => (step === "build" ? "never" : { success: true }),
  );
  const source = await save("build", 'concurrency: { key: "one", on_conflict: queue }\n');
  const target = await save("validate");
  value(await trigger(source, target, { endings: ["stopped"] }));
  const holder = await start(source);
  const queued = await start(source);
  const view = () => services.runs["run.get"](who, { id: queued }, request("queued"));
  expect(value(await view()).state).toBe("queued");
  expect(
    await services.runs["run.press"](
      who,
      { id: queued, button: "stop_run", step: "build", basis: String(world.facts(queued).basis) },
      request("bad stop"),
    ),
  ).toMatchObject({ ok: false });
  expect(value(await view()).state).toBe("queued");
  expect((await list(target))[0]?.runStarts ?? []).toEqual([]);
  await press(queued, "stop_run");
  world.boot(program);
  await press(holder, "stop_run");
  await finish();
  expect((await list(target))[0]?.runStarts).toContainEqual(
    expect.objectContaining({ follows: queued, state: "started" }),
  );
});

test("saving settings keeps the switched state and requires mappings for required inputs", async () => {
  const { services, save, trigger } = await setup();
  const source = await save("build");
  const target = await save("validate", "inputs:\n  n: { type: number, required: true }\n");
  expect(await trigger(source, target)).toMatchObject({
    ok: false,
    problems: [{ text: 'Choose a value or source field for input "n".' }],
  });
  const saved = value(await trigger(source, target, { inputs: { n: 1 } }));
  const write = services.triggers;
  value(await write["trigger.switch"](who, { id: saved.id, on: false }, request("switch off")));
  expect(
    value(
      await write["trigger.save"](
        who,
        { id: saved.id, kind: "run", pipeline: target, settings: { source, inputs: { n: 2 } } },
        request("edit"),
      ),
    ),
  ).toMatchObject({
    on: false,
    settings: { inputs: { n: 2 } },
  });
  value(await write["trigger.delete"](who, { id: saved.id }, request("delete")));
  const missing = { ok: false, problems: [{ text: "This trigger no longer exists." }] };
  expect(
    await write["trigger.switch"](who, { id: saved.id, on: true }, request("switch removed")),
  ).toMatchObject(missing);
  expect(
    await write["trigger.delete"](who, { id: saved.id }, request("delete removed")),
  ).toMatchObject(missing);
});

test("a check that could not run triggers only its own ending", async () => {
  const { world, program, save, trigger, start, finish } = await setup((step) =>
    step === "check"
      ? {
          known: true,
          success: false,
          endedBeforeSignal: true,
          reason: "exit code 75",
        }
      : { success: true },
  );
  const source = await save("check");
  const fixer = await save("fix");
  const ownerNotice = await save("unavailable");
  value(await trigger(source, fixer, { endings: ["failed"] }));
  value(await trigger(source, ownerNotice, { endings: ["couldnt_check"] }));
  await start(source);
  world.boot(program);
  await finish();
  expect(world.launched("fix")).toHaveLength(0);
  expect(world.launched("unavailable")).toHaveLength(1);
});
