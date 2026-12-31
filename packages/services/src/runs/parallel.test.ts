import { expect, test } from "bun:test";
import { type FileId, type RunId, refuse } from "@runvo/core";
import type { Backend, Clock } from "@runvo/ports";
import { DAY_MS, tidyUp } from "../retention";
import {
  makeWorld,
  type Play,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "../runs/world.test";
import { apply } from "./change";

const must = <T>(value: T | undefined, label: string): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};

const publishedFile = (value: "none" | "copy" | FileId | undefined): FileId => {
  if (!value || value === "none" || value === "copy")
    throw new Error(`expected published file, got ${String(value)}`);
  return value;
};

async function setup(
  yaml: string,
  play: Play = () => ({ success: true }),
  settings?: Record<string, unknown>,
  change?: (backend: Backend, clock: Clock) => Partial<Backend>,
) {
  const world = makeWorld(play, change);
  const program = world.live();
  const id = await savePipeline(program, yaml);
  if (settings)
    await program.services.system["system.save_settings"](who, settings, request("settings"));
  world.boot(program);
  const start = async (name: string, inputs: Record<string, string | number | boolean> = {}) =>
    program.services.starts["start.now"](who, { pipeline: id, inputs }, request(name));

  const view = async (run: RunId) => {
    const answer = await program.services.runs["run.get"](who, { id: run }, request(`get-${run}`));
    if (!answer.ok) throw new Error("no view");
    return answer.value;
  };
  return { world, program, services: program.services, id, start, view };
}

const groupYaml = (extra = "") =>
  pipeline(
    script("prep"),
    `  - id: checks\n    parallel:\n      - id: a\n        type: script\n        image: alpine:3\n        run: ./a.sh\n${extra}      - id: b\n        type: script\n        image: alpine:3\n        run: ./b.sh\n`,
    script("after"),
  );

test("parallel members get the group input files, and the next step gets them as base plus siblings", async () => {
  const { world, start, view } = await setup(groupYaml());
  const started = await start("r1");
  if (!started.ok || !started.value.run) throw new Error(JSON.stringify(started));
  const run = started.value.run;
  expect(await world.pass(400, () => world.facts(run).state === "succeeded")).toBe(true);

  const prep = publishedFile(world.launched("prep")[0]?.files);
  const a = publishedFile(world.launched("a")[0]?.files);
  const b = publishedFile(world.launched("b")[0]?.files);
  const after = world.launched("after")[0];
  expect(world.launched("a")[0]?.spec.files).toEqual({ from: prep, siblings: {} });
  expect(world.launched("b")[0]?.spec.files).toEqual({ from: prep, siblings: {} });
  expect(after?.spec.files).toEqual({ from: prep, siblings: { a, b } });
  expect(after?.spec.env.RUNVO_FAILED_SIBLINGS).toBeUndefined();

  const v = await view(run);
  expect(v.groups).toEqual({ checks: { state: "succeeded" } });
});

for (const gates of ["one", "a group of"]) {
  test(`${gates} approval between a group and its follower keeps sibling files`, async () => {
    const gate = '{ id: gate, type: approval, message: "Go?" }';
    const yaml = pipeline(
      script("prep"),
      `  - id: checks\n    parallel:\n      - { id: a, type: script, image: alpine:3, run: ./a.sh, continue_on_error: true }\n      - { id: b, type: script, image: alpine:3, run: ./b.sh }\n`,
      gates === "one"
        ? `  - ${gate}\n`
        : `  - id: people\n    parallel:\n      - ${gate}\n      - ${gate.replace("gate", "gate2")}\n`,
      script("after"),
    );
    const { world, start, services } = await setup(yaml, (step) => ({ success: step !== "a" }));
    const actor = who.actor;
    if ("user" in actor)
      world.store.change((tx) =>
        tx
          .table("users")
          .add({ id: actor.user, name: "Sam", secret: "", createdAt: world.clock.now() }),
      );
    const started = await start("through-gate");
    if (!started.ok || !started.value.run) throw new Error("No run");
    const run = started.value.run;
    const open = () => world.store.read((tx) => tx.table("asks").find({ run, state: "open" }));
    expect(await world.pass(200, () => open().length === (gates === "one" ? 1 : 2))).toBe(true);
    for (const ask of open())
      expect(
        (
          await services.inbox["inbox.approve"](
            who,
            { id: ask.id, basis: ask.basis, approve: true },
            request(`yes-${ask.step}`),
          )
        ).ok,
      ).toBe(true);
    expect(await world.pass(200, () => world.facts(run).state === "succeeded")).toBe(true);
    const a = publishedFile(world.launched("a")[0]?.files);
    const b = publishedFile(world.launched("b")[0]?.files);
    expect(world.launched("after")[0]?.spec.files.siblings).toEqual({ a, b });
    expect(world.launched("after")[0]?.spec.env.RUNVO_FAILED_SIBLINGS).toBe("a");
  });
}

test("publish: true promotes that member's files to base; failed publisher keeps group input", async () => {
  const okWorld = await setup(groupYaml("        publish: true\n"));
  const s1 = await okWorld.start("r1");
  if (!s1.ok || !s1.value.run) throw new Error(JSON.stringify(s1));
  const r1 = s1.value.run;
  expect(await okWorld.world.pass(400, () => okWorld.world.facts(r1).state === "succeeded")).toBe(
    true,
  );
  const a1 = publishedFile(okWorld.world.launched("a")[0]?.files);
  const b1 = publishedFile(okWorld.world.launched("b")[0]?.files);
  const after1 = okWorld.world.launched("after")[0];
  expect(after1?.spec.files).toEqual({ from: a1, siblings: { a: a1, b: b1 } });

  const failWorld = await setup(
    groupYaml("        publish: true\n        continue_on_error: true\n"),
    (step) => (step === "a" ? { success: false } : { success: true }),
  );
  const s2 = await failWorld.start("r2");
  if (!s2.ok || !s2.value.run) throw new Error(JSON.stringify(s2));
  const r2 = s2.value.run;
  expect(
    await failWorld.world.pass(400, () => failWorld.world.facts(r2).state === "succeeded"),
  ).toBe(true);
  const prep2 = publishedFile(failWorld.world.launched("prep")[0]?.files);
  const a2 = publishedFile(failWorld.world.launched("a")[0]?.files);
  const b2 = publishedFile(failWorld.world.launched("b")[0]?.files);
  const after2 = failWorld.world.launched("after")[0];
  expect(after2?.spec.files.from).toBe(prep2);
  expect(after2?.spec.files.siblings).toEqual({ a: a2, b: b2 });
  expect(after2?.spec.env.RUNVO_FAILED_SIBLINGS).toBe("a");
  const failed = failWorld.world.facts(r2).attempts.findLast((attempt) => attempt.step === "a");
  expect(failed).toMatchObject({
    state: "failed",
    reason: "The script failed.",
    files: a2,
    toleratedBy: { service: "app", id: "continue_on_error" },
  });
  expect(failed?.output).toBeUndefined();
  const pins = failWorld.world.store.read((tx) => tx.table("pins").find({ run: r2, by: "after" }));
  expect(pins.map(({ file, reason }) => ({ file, reason }))).toContainEqual({
    file: a2,
    reason: "sibling",
  });
});

test("a tolerated failed member shares its copy without replacing the group input", async () => {
  const { world, start } = await setup(groupYaml("        continue_on_error: true\n"), (step) =>
    step === "a" ? { success: false, output: "ignored" } : { success: true },
  );
  const started = await start("r3");
  if (!started.ok || !started.value.run) throw new Error(JSON.stringify(started));
  const run = started.value.run;
  expect(await world.pass(400, () => world.facts(run).state === "succeeded")).toBe(true);
  const prep = publishedFile(world.launched("prep")[0]?.files);
  const a = publishedFile(world.launched("a")[0]?.files);
  expect(world.launched("after")).toHaveLength(1);
  expect(world.launched("after")[0]?.spec.files).toMatchObject({ from: prep, siblings: { a } });
  expect(world.launched("after")[0]?.spec.env.RUNVO_FAILED_SIBLINGS).toBe("a");
});

test("a failed sibling copy falls back to no files and still starts the follower", async () => {
  const { world, start } = await setup(
    groupYaml("        continue_on_error: true\n"),
    (step) => (step === "a" ? { success: false } : { success: true }),
    undefined,
    (backend) => ({
      publish: (execution, file, epoch) =>
        epoch.owner.endsWith("/a")
          ? Promise.resolve(refuse("unavailable", "Copy failed."))
          : backend.publish(execution, file, epoch),
    }),
  );
  const started = await start("r4");
  if (!started.ok || !started.value.run) throw new Error(JSON.stringify(started));
  const run = started.value.run;
  expect(await world.pass(400, () => world.facts(run).state === "succeeded")).toBe(true);
  expect(world.launched("after")).toHaveLength(1);
  expect(world.launched("after")[0]?.spec.files.siblings).toHaveProperty("b");
  expect(world.launched("after")[0]?.spec.files.siblings.a).toBeUndefined();
  expect(world.launched("after")[0]?.spec.env.RUNVO_FAILED_SIBLINGS).toBe("a");
  expect(world.facts(run).attempts.findLast((attempt) => attempt.step === "a")).toMatchObject({
    state: "failed",
    reason: "The script failed.",
    toleratedBy: { service: "app", id: "continue_on_error" },
  });
});

test("Resume of the failed member and Restart of its sibling or follower rerun only their dependents", async () => {
  const { world, start, services } = await setup(
    groupYaml("        continue_on_error: true\n"),
    (step, time) => (step === "a" && time === 2 ? "never" : { success: step !== "a" || time > 1 }),
  );
  const started = await start("restart");
  if (!started.ok || !started.value.run) throw new Error(JSON.stringify(started));
  const run = started.value.run;
  expect(await world.pass(400, () => world.facts(run).state === "succeeded")).toBe(true);
  const oldFile = publishedFile(world.launched("a")[0]?.files);
  const pinsForOld = () => world.store.read((tx) => tx.table("pins").find({ file: oldFile }));
  expect(pinsForOld().map((pin) => pin.reason)).toContain("resume");
  const press = async (button: "resume_step" | "restart_step", step: string) => {
    const answer = await services.runs["run.press"](
      who,
      { id: run, button, step, basis: String(world.facts(run).basis) },
      request(`${button}-${step}`),
    );
    expect(answer.ok).toBe(true);
  };
  await press("resume_step", "a");
  expect(
    await world.pass(
      400,
      () =>
        world.launched("a").length === 2 &&
        world.facts(run).attempts.findLast((attempt) => attempt.step === "a")?.state === "running",
    ),
  ).toBe(true);
  expect(pinsForOld().map((pin) => pin.reason)).toContain("resume");
  const resumed = world.launched("a")[1];
  if (!resumed) throw new Error("missing resumed execution");
  expect(resumed.spec.files).toMatchObject({ from: oldFile });
  expect(resumed.spec.files.goOnWith).toBeUndefined();
  world.runner.end(resumed.spec.execution, { success: true });
  expect(
    await world.pass(
      400,
      () => world.facts(run).state === "succeeded" && world.launched("after").length === 2,
    ),
  ).toBe(true);
  expect(pinsForOld()).toHaveLength(0);
  expect([
    world.launched("a").length,
    world.launched("b").length,
    world.launched("after").length,
  ]).toEqual([2, 1, 2]);
  await press("restart_step", "b");
  expect(
    await world.pass(
      400,
      () => world.facts(run).state === "succeeded" && world.launched("after").length === 3,
    ),
  ).toBe(true);
  expect([
    world.launched("a").length,
    world.launched("b").length,
    world.launched("after").length,
  ]).toEqual([2, 2, 3]);
  await press("restart_step", "after");
  expect(
    await world.pass(
      400,
      () => world.facts(run).state === "succeeded" && world.launched("after").length === 4,
    ),
  ).toBe(true);
  expect([
    world.launched("a").length,
    world.launched("b").length,
    world.launched("after").length,
  ]).toEqual([2, 2, 4]);
});

test("failed sibling copy pins expire after 14 days and release_copy frees them early", async () => {
  for (const early of [false, true]) {
    const { world, start } = await setup(
      groupYaml("        continue_on_error: true\n"),
      (step) => ({ success: step !== "a" }),
    );
    const started = await start(`pin-${early}`);
    if (!started.ok || !started.value.run) throw new Error(JSON.stringify(started));
    const run = started.value.run;
    expect(
      await world.pass(400, () => world.facts(run).state === "succeeded" && world.idle()),
    ).toBe(true);
    const file = publishedFile(world.launched("a")[0]?.files);
    const pins = () => world.store.read((tx) => tx.table("pins").find({ file }));
    expect(pins().map((pin) => pin.reason)).toContain("resume");
    expect(pins().map((pin) => pin.reason)).toContain("sibling");
    if (early) {
      const attempt = world.facts(run).attempts.findLast((entry) => entry.step === "a");
      if (!attempt) throw new Error("missing failed attempt");
      world.store.change((tx) =>
        apply(tx, world.clock, run, {
          is: "release_copy",
          attempt: attempt.id,
          reason: "retention",
        }),
      );
    } else {
      const later = { ...world.clock, now: () => world.clock.now() + 14 * DAY_MS };
      await tidyUp({
        store: world.store,
        backend: world.runner,
        files: world.files,
        logs: world.logs,
        clock: later,
      });
    }
    expect(pins()).toHaveLength(0);
  }
});

test("generations are pinned by syncPins while a step needs them", async () => {
  const { world, start } = await setup(groupYaml(), (step) =>
    step === "after" ? "never" : { success: true },
  );
  const s = await start("r1");
  if (!s.ok || !s.value.run) throw new Error(JSON.stringify(s));
  const run = s.value.run;
  expect(
    await world.pass(
      400,
      () => world.facts(run).attempts.findLast((x) => x.step === "after")?.state === "running",
    ),
  ).toBe(true);

  const afterExec = must(world.launched("after")[0], "after execution");
  const pinsWhileLive = world.store.read((tx) => tx.table("pins").find({ run, by: "after" }));
  expect(pinsWhileLive.map((p) => p.reason).sort()).toEqual(["input", "sibling", "sibling"]);

  world.runner.end(afterExec.spec.execution, { success: true });
  expect(await world.pass(400, () => world.facts(run).state === "succeeded" && world.idle())).toBe(
    true,
  );
  // While the run can still be restarted, syncPins keeps the input and sibling pins for `after`.
  const pinsAfter = world.store.read((tx) => tx.table("pins").find({ run, by: "after" }));
  expect(pinsAfter.map((p) => p.reason).sort()).toEqual(["input", "sibling", "sibling"]);
});

test("when condition and groups view fields are exposed in exact shapes", async () => {
  const yaml = `${pipeline(
    script("one", "    when: { inputs.go: true }\n"),
    `  - id: pair\n    parallel:\n      - { id: x, type: script, image: alpine:3, run: ./x.sh }\n      - { id: y, type: script, image: alpine:3, run: ./y.sh }\n`,
  )}inputs:\n  go: { type: boolean }\n`;
  const { world, start, view } = await setup(yaml);
  const s = await start("r1", { go: false });
  if (!s.ok || !s.value.run) throw new Error(JSON.stringify(s));
  const run = s.value.run;
  expect(await world.pass(400, () => world.facts(run).state === "succeeded")).toBe(true);

  const v = await view(run);
  expect(v.steps[0]).toMatchObject({
    name: "one",
    state: "skipped",
    when: { run: false, saw: { inputs: { go: false }, steps: {} } },
  });
  expect(v.groups).toEqual({ pair: { state: "succeeded" } });
});

test("global script limit defaults to 4, respects server setting, shows wait reason, starts oldest first, and Stop acts on a waiting step", async () => {
  const { world, start, services, view } = await setup(pipeline(script("one")), () => "never", {
    maxScripts: 2,
  });
  const runs: RunId[] = [];
  for (let i = 1; i <= 4; i++) {
    const s = await start(`r${i}`);
    if (!s.ok || !s.value.run) throw new Error(JSON.stringify(s));
    runs.push(s.value.run);
  }
  const [r1, , r3, r4] = runs;
  const run1 = must(r1, "run 1");
  const run3 = must(r3, "run 3");
  const run4 = must(r4, "run 4");
  expect(await world.pass(100, () => world.runner.executions.size === 2)).toBe(true);
  await world.pass(20, () => false);
  expect(world.runner.executions.size).toBe(2);

  // The 3rd and 4th runs wait with a plain-language reason.
  const waitingView = await view(run3);
  expect(waitingView.steps[0]?.reason).toBe("Waiting for a free script slot (2 run at a time).");

  // Stop acts on a waiting step (4th run) without ever launching it.
  await services.runs["run.press"](
    who,
    { id: run4, button: "stop_run", basis: String(world.facts(run4).basis) },
    request("stop4"),
  );
  expect(await world.pass(100, () => world.facts(run4).state === "stopped")).toBe(true);

  // Finishing the 1st run starts the 3rd (oldest waiting), never the stopped 4th.
  const firstExec = must(
    world.rows().find((r) => r.run === run1),
    "first execution",
  );
  world.runner.end(firstExec.id, { success: true });
  expect(await world.pass(200, () => world.runner.executions.size === 3)).toBe(true);
  expect(world.rows().some((r) => r.run === run3 && r.facts?.state === "running")).toBe(true);
  expect(world.rows().some((r) => r.run === run4 && r.facts?.state === "running")).toBe(false);

  // A stopped step that had a slot gives it to the next one, too.
  const fifth = await start("r5");
  if (!fifth.ok || !fifth.value.run) throw new Error(JSON.stringify(fifth));
  const run5 = fifth.value.run;
  await world.pass(20, () => false);
  expect(world.runner.executions.size).toBe(3);
  await services.runs["run.press"](
    who,
    { id: run3, button: "stop_run", basis: String(world.facts(run3).basis) },
    request("stop3"),
  );
  expect(
    await world.pass(40, () =>
      world.rows().some((r) => r.run === run5 && r.facts?.state === "running"),
    ),
  ).toBe(true);
});
