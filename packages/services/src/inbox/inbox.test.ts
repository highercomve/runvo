import { expect, test } from "bun:test";
import { makeWorld, pipeline, request, savePipeline, script, who } from "../runs/world.test";

test("an approval survives a server restart and one answer starts the follower", async () => {
  const world = makeWorld();
  const actor = who.actor;
  if ("user" in actor)
    world.store.change((tx) =>
      tx
        .table("users")
        .add({ id: actor.user, name: "Sam", secret: "", createdAt: world.clock.now() }),
    );
  const first = world.live();
  const id = await savePipeline(
    first,
    pipeline(
      script("prepare"),
      '  - { id: gate, type: approval, message: "Go on?", show: [steps.prepare.output] }\n',
      script("after"),
    ),
  );
  const started = await first.services.starts["start.now"](
    who,
    { pipeline: id, inputs: {} },
    request("approval"),
  );
  if (!started.ok || !started.value.run) throw new Error("Could not start the run");
  const run = started.value.run;
  world.boot(first);
  expect(
    await world.pass(
      150,
      () =>
        world.facts(run).attempts.find((entry) => entry.step === "gate")?.state === "waiting_input",
    ),
  ).toBe(true);
  const ask = world.store.read((tx) => tx.table("asks").find({ state: "open" })[0]);
  expect(ask?.text).toBe("Go on?");
  expect(ask?.parts?.results[0]).toMatchObject({
    name: "steps.prepare.output",
    value: "from prepare",
  });
  expect(world.launched("gate")).toHaveLength(0);
  first.dead = true;
  const second = world.live();
  world.boot(second);
  if (!ask) throw new Error("Missing approval");
  const decision = await second.services.inbox["inbox.approve"](
    who,
    { id: ask.id, approve: true, basis: ask.basis, comment: "Ready" },
    request("decide"),
  );
  expect(decision.ok).toBe(true);
  expect(await world.pass(150, () => world.facts(run).state === "succeeded")).toBe(true);
  const reader = {
    ...who,
    entry: "cli" as const,
    key: { id: "reader", name: "Deployer", may: "read" as const, projects: "all" as const },
  };
  expect(
    await second.services.runs["run.get"](reader, { id: run }, request("view-decision")),
  ).toMatchObject({
    ok: true,
    value: { steps: [expect.anything(), { approval: { answer: "approved" } }, expect.anything()] },
  });
  expect(world.launched("after")).toHaveLength(1);
  expect(
    await second.services.inbox["inbox.approve"](
      who,
      { id: ask.id, approve: false, basis: ask.basis },
      request("late"),
    ),
  ).toMatchObject({ ok: false });
  expect(world.store.read((tx) => tx.table("asks").get(ask.id))).toMatchObject({
    state: "answered",
    answer: "approved",
    comment: "Ready",
  });
});

test("a rejection with on_reject continue gives its answer to a later condition", async () => {
  const world = makeWorld();
  const actor = who.actor;
  if ("user" in actor)
    world.store.change((tx) =>
      tx
        .table("users")
        .add({ id: actor.user, name: "Sam", secret: "", createdAt: world.clock.now() }),
    );
  const program = world.live();
  const id = await savePipeline(
    program,
    pipeline(
      '  - { id: gate, type: approval, message: "Go on?", on_reject: continue }\n',
      script("after", "    when: { steps.gate.output.answer: rejected }\n"),
    ),
  );
  const started = await program.services.starts["start.now"](
    who,
    { pipeline: id, inputs: {} },
    request("reject"),
  );
  if (!started.ok || !started.value.run) throw new Error("Could not start the run");
  const run = started.value.run;
  world.boot(program);
  expect(await world.pass(50, () => world.facts(run).state === "waiting")).toBe(true);
  const ask = world.store.read((tx) => tx.table("asks").find({ state: "open" })[0]);
  if (!ask) throw new Error("Missing approval");
  expect(
    (
      await program.services.inbox["inbox.approve"](
        who,
        { id: ask.id, basis: ask.basis, approve: false },
        request("no"),
      )
    ).ok,
  ).toBe(true);
  expect(await world.pass(100, () => world.facts(run).state === "succeeded")).toBe(true);
  expect(world.launched("after")).toHaveLength(1);
  expect(world.facts(run).attempts[0]?.output).toContain('"answer":"rejected"');
});

test("expiry fails without a bypass, and Stop closes an open approval", async () => {
  const world = makeWorld();
  const actor = who.actor;
  if ("user" in actor)
    world.store.change((tx) =>
      tx
        .table("users")
        .add({ id: actor.user, name: "Sam", secret: "", createdAt: world.clock.now() }),
    );
  const program = world.live();
  const id = await savePipeline(
    program,
    pipeline('  - { id: gate, type: approval, message: "Go on?", interaction: { timeout: 1s } }\n'),
  );
  const first = await program.services.starts["start.now"](
    who,
    { pipeline: id, inputs: {} },
    request("expiry"),
  );
  if (!first.ok || !first.value.run) throw new Error("Could not start the run");
  const firstRun = first.value.run;
  world.boot(program);
  expect(await world.pass(20, () => world.facts(firstRun).state === "waiting")).toBe(true);
  expect(await world.pass(20, () => world.facts(firstRun).state === "failed")).toBe(true);
  const expired = world.store.read((tx) => tx.table("asks").find({ run: firstRun })[0]);
  expect(expired?.state).toBe("expired");
  const view = await program.services.runs["run.get"](who, { id: firstRun }, request("view"));
  expect(
    view.ok &&
      view.value.buttons.some(
        (button) => button.name === "continue_anyway" || button.name === "resume_run",
      ),
  ).toBe(false);
  const second = await program.services.starts["start.now"](
    who,
    { pipeline: id, inputs: {} },
    request("stop"),
  );
  if (!second.ok || !second.value.run) throw new Error("Could not start the second run");
  const secondRun = second.value.run;
  expect(await world.pass(20, () => world.facts(secondRun).state === "waiting")).toBe(true);
  const shown = await program.services.runs["run.get"](
    who,
    { id: secondRun },
    request("before-stop"),
  );
  if (!shown.ok) throw new Error("Could not read the run");
  const stopped = await program.services.runs["run.press"](
    who,
    { id: secondRun, button: "stop_run", basis: shown.value.basis },
    request("stop-run"),
  );
  expect(stopped.ok).toBe(true);
  const old = world.store.read((tx) => tx.table("asks").find({ run: secondRun })[0]);
  expect(old?.state).toBe("cancelled");
  if (!old || !stopped.ok) throw new Error("Could not stop approval");
  expect(stopped.value.buttons.some((button) => button.name === "resume_run")).toBe(true);
  const resumed = await program.services.runs["run.press"](
    who,
    { id: secondRun, button: "resume_run", basis: stopped.value.basis },
    request("resume-run"),
  );
  expect(resumed.ok).toBe(true);
  expect(
    await world.pass(30, () =>
      world.store.read(
        (tx) => tx.table("asks").find({ run: secondRun, state: "open" }).length === 1,
      ),
    ),
  ).toBe(true);
  const newer = world.store.read(
    (tx) => tx.table("asks").find({ run: secondRun, state: "open" })[0],
  );
  expect(newer?.id).not.toBe(old.id);
  expect(
    await program.services.inbox["inbox.approve"](
      who,
      { id: old.id, basis: old.basis, approve: true },
      request("old-page"),
    ),
  ).toMatchObject({ ok: false });
});

test("a parallel group waits for its approval before starting the next step", async () => {
  const world = makeWorld();
  const actor = who.actor;
  if ("user" in actor)
    world.store.change((tx) =>
      tx
        .table("users")
        .add({ id: actor.user, name: "Sam", secret: "", createdAt: world.clock.now() }),
    );
  const program = world.live();
  const yaml = pipeline(
    '  - id: pair\n    parallel:\n      - { id: gate, type: approval, message: "Go on?" }\n      - { id: work, type: script, image: alpine:3, run: ./work.sh }\n',
    script("after"),
  );
  const id = await savePipeline(program, yaml);
  const started = await program.services.starts["start.now"](
    who,
    { pipeline: id, inputs: {} },
    request("group"),
  );
  if (!started.ok || !started.value.run) throw new Error("Could not start the run");
  const run = started.value.run;
  world.boot(program);
  expect(
    await world.pass(
      100,
      () =>
        world.facts(run).attempts.find((attempt) => attempt.step === "work")?.state === "succeeded",
    ),
  ).toBe(true);
  expect(world.launched("after")).toHaveLength(0);
  const ask = world.store.read((tx) => tx.table("asks").find({ run, state: "open" })[0]);
  if (!ask) throw new Error("Missing approval");
  expect(
    (
      await program.services.inbox["inbox.approve"](
        who,
        { id: ask.id, basis: ask.basis, approve: true },
        request("group-yes"),
      )
    ).ok,
  ).toBe(true);
  expect(await world.pass(100, () => world.facts(run).state === "succeeded")).toBe(true);
  expect(world.launched("after")).toHaveLength(1);
});

test("large texts are shortened in the run view, and inbox.get gives all of it", async () => {
  const world = makeWorld(() => ({ success: true, output: "é".repeat(25_000) }));
  const actor = who.actor;
  if ("user" in actor)
    world.store.change((tx) =>
      tx
        .table("users")
        .add({ id: actor.user, name: "Sam", secret: "", createdAt: world.clock.now() }),
    );
  const program = world.live();
  const output = "steps.prepare.output";
  const gate = `  - { id: gate, type: approval, message: "Go \${{ ${output} }} to \${{ ${output}.where }}?", show: [${output}, ${output}.plan] }\n`;
  const id = await savePipeline(
    program,
    pipeline(
      script("prepare"),
      gate,
      `  - id: pair\n    parallel:\n${(script("x") + script("y")).replace(/^ {2}/gm, "      ")}`,
    ),
  );
  const started = await program.services.starts["start.now"](
    who,
    { pipeline: id, inputs: {} },
    request("big"),
  );
  if (!started.ok || !started.value.run) throw new Error("No run");
  const run = started.value.run;
  world.boot(program);
  expect(await world.pass(150, () => world.facts(run).state === "waiting")).toBe(true);
  const view = await program.services.runs["run.get"](who, { id: run }, request("big-view"));
  const approval = view.ok
    ? view.value.steps.find((step) => step.name === "gate")?.approval
    : undefined;
  if (!approval) throw new Error("No view");
  expect(approval.shortened).toBe(true);
  expect(JSON.stringify(approval).length).toBeLessThan(45_000);
  expect(approval.facts).toContainEqual({ name: "Next", value: "x, y" });
  expect(approval.facts.some((fact) => fact.name === "Expires")).toBe(false);
  const list = await program.services.inbox["inbox.list"](who, {}, request("list"));
  expect(list.ok && (list.value.items[0]?.text.length ?? 0) < 1000).toBe(true);
  const all = await program.services.inbox["inbox.get"](who, { id: approval.id }, request("all"));
  expect(all).toEqual({
    ok: true,
    value: {
      message: `Go ${"é".repeat(25_000)} to (empty)?`,
      shown: [
        { name: output, value: "é".repeat(25_000) },
        { name: `${output}.plan`, value: "(empty)" },
      ],
    },
  });
});

test("two pages racing across server deaths decide an approval only once", async () => {
  const world = makeWorld();
  const actor = who.actor;
  if ("user" in actor)
    world.store.change((tx) =>
      tx
        .table("users")
        .add({ id: actor.user, name: "Sam", secret: "", createdAt: world.clock.now() }),
    );
  const first = world.live();
  const id = await savePipeline(
    first,
    pipeline('  - { id: gate, type: approval, message: "Go?" }\n', script("after")),
  );
  const started = await first.services.starts["start.now"](
    who,
    { pipeline: id, inputs: {} },
    request("race"),
  );
  if (!started.ok || !started.value.run) throw new Error("No run");
  const run = started.value.run;
  world.boot(first);
  expect(await world.pass(30, () => world.facts(run).state === "waiting")).toBe(true);
  const ask = world.store.read((tx) => tx.table("asks").find({ run, state: "open" })[0]);
  if (!ask) throw new Error("No approval");
  first.dead = true; // Before an answer is saved.
  const second = world.live();
  world.boot(second);
  const answers = await Promise.all([
    second.services.inbox["inbox.approve"](
      who,
      { id: ask.id, basis: ask.basis, approve: true },
      request("page-a"),
    ),
    second.services.inbox["inbox.approve"](
      who,
      { id: ask.id, basis: ask.basis, approve: false },
      request("page-b"),
    ),
  ]);
  expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
  second.dead = true; // After the answer and next job are saved.
  const third = world.live();
  world.boot(third);
  expect(await world.pass(150, () => world.facts(run).state === "succeeded")).toBe(true);
  expect(world.launched("after")).toHaveLength(1);
});
