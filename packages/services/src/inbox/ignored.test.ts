import { expect, test } from "bun:test";
import type { Operations } from "@runvo/api";
import { type Caller, id, type Result } from "@runvo/core";
import {
  addOwner,
  makeWorld,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "../runs/world.test";

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.value;
}

async function setup() {
  const world = makeWorld(() => "unknown");
  addOwner(world);
  let program = world.live();
  const pipe = await savePipeline(program, pipeline(script("build")));
  world.boot(program);
  let sequence = 0;
  const next = () => request(`inbox-${++sequence}`);
  const start = async () => {
    const started = value(
      await program.services.starts["start.now"](who, { pipeline: pipe, inputs: {} }, next()),
    );
    if (!started.run) throw new Error("Missing run");
    const run = started.run;
    expect(await world.pass(200, () => world.facts(run).state === "failed")).toBe(true);
    return run;
  };

  const list = async (input: Operations["inbox.list"]["in"] = {}) =>
    value(await program.services.inbox["inbox.list"](who, input, next()));

  const first = async () => {
    const entry = (await list()).items[0];
    if (!entry) throw new Error("Missing Inbox entry");
    return entry;
  };
  return {
    world,
    start,
    list,
    first,
    next,
    get services() {
      return program.services;
    },
    ignore: async (...ids: Operations["inbox.ignore"]["in"]["ids"]) =>
      value(await program.services.inbox["inbox.ignore"](who, { ids }, next())),
    move: async (entries: Operations["inbox.move_back"]["in"]["entries"]) =>
      value(await program.services.inbox["inbox.move_back"](who, { entries }, next())),
    reboot() {
      program.dead = true;
      program = world.live();
      world.boot(program);
    },
  };
}

test("two devices see the same Inbox, and stale Undo cannot move a later ignore back", async () => {
  const s = await setup();
  const run = await s.start();
  const old = await s.first();
  const facts = structuredClone(s.world.facts(run));
  const view = async () => value(await s.services.runs["run.get"](who, { id: run }, s.next()));
  const before = await view();
  const inspect = async () =>
    value(await s.services.runs["run.inspect"](who, { id: run }, s.next()));

  const project = async () =>
    value(await s.services.projects["project.list"](who, {}, s.next())).find(
      ({ id }) => id === before.project,
    );
  expect(await inspect()).toMatchObject({ needsOwner: true, questions: [{ id: old.id }] });
  expect((await project())?.asks).toBe(1);
  expect(old).toMatchObject({ kind: "unclear", runName: "Build", step: "build", canIgnore: true });
  expect(old.text).toContain("last action took effect");
  expect(old.text).toContain("Restart build does the step again from the beginning.");
  expect(old.text).toContain("Resume run goes on with the saved files");
  expect(old.text).not.toContain("Ignore");
  const beforeCount = s.world.store.read((tx) => tx.events.last());
  const secondDevice = s.services.live
    .follow(who, ["overview"], beforeCount)
    [Symbol.asyncIterator]();
  const [a, b] = await Promise.all([s.ignore(old.id), s.ignore(old.id)]);
  expect(a.length + b.length).toBe(1);
  expect((await secondDevice.next()).value).toMatchObject({ is: "asks", open: 0 });
  expect(await s.list({ focus: old.id })).toEqual({ items: [] });
  expect(await s.list({ group: old.id })).toEqual({ items: [] });
  expect(await view()).toEqual(before);
  expect(await inspect()).toMatchObject({ needsOwner: false, questions: [] });
  expect((await project())?.asks).toBe(0);
  expect(s.world.facts(run)).toEqual(facts);
  const [entry] = [...a, ...b];
  if (!entry) throw new Error("No undo");
  s.reboot();
  expect(await s.list()).toEqual({ items: [] });
  expect((await s.list({ ignored: true })).items).toMatchObject([
    { id: old.id, ignored: { token: entry.token } },
  ]);
  expect(await s.move([entry])).toEqual([old.id]);
  expect((await project())?.asks).toBe(1);
  const again = await s.ignore(old.id);
  expect(await s.move([entry])).toEqual([]);
  expect(await s.move(again)).toEqual([old.id]);
  expect(await s.list()).toMatchObject({ items: [{ id: old.id }] });
  await secondDevice.return?.();
});

test("bulk ignore applies to a snapshot and leaves questions visible", async () => {
  const s = await setup();
  await s.start();
  await s.start();
  const shown = (await s.list()).items.map(({ id }) => id);
  expect(shown).toHaveLength(2);
  const later = await s.start();
  const actor = who.actor;
  if (!("user" in actor)) throw new Error("No owner");
  const question = s.world.store.change((tx) =>
    s.services.inbox.ask(tx, { kind: "question", text: "Which way?", mayAnswer: [actor.user] }),
  );
  const changed = await s.ignore(...shown, question);
  expect(changed.map(({ id }) => id)).toEqual(shown);
  const open = await s.list();
  expect(open.openCount ?? open.items.length).toBe(2);
  expect(open.items).toMatchObject([{ id: question, kind: "question" }, { run: later }]);
  expect(open.items[0]?.canIgnore).toBeUndefined();
  expect(await s.move(changed)).toEqual(shown);
  const restored = await s.list();
  expect(restored.openCount ?? restored.items.length).toBe(4);

  const [newer, older] = shown;
  if (!older || !newer) throw new Error("Missing unclear entries");
  await s.ignore(newer);
  s.world.clock.pass(1);
  await s.ignore(older);
  expect((await s.list({ ignored: true })).items.map(({ id }) => id)).toEqual([older, newer]);
});

test("a new attempt has a new entry and Restart run ignores only its own predecessor", async () => {
  const s = await setup();
  const old = await s.start();
  const first = await s.first();
  const sameTitle = await s.start();
  const press = async (
    id: typeof old,
    button: "restart_step" | "restart_run" | "continue_anyway",
  ) =>
    value(
      await s.services.runs["run.press"](
        who,
        {
          id,
          basis: String(s.world.facts(id).basis),
          button,
          ...(button !== "restart_run" && { step: "build" }),
        },
        s.next(),
      ),
    );
  await s.ignore(first.id);
  await press(old, "restart_step");
  expect(
    await s.world.pass(
      200,
      () => s.world.facts(old).state === "failed" && s.world.facts(old).attempts.length === 2,
    ),
  ).toBe(true);
  const second = (await s.list()).items.find(({ run }) => run === old);
  expect(second?.id).toBeDefined();
  expect(second?.id).not.toBe(first.id);
  expect((await s.list({ ignored: true })).items).toEqual([]);
  const facts = structuredClone(s.world.facts(old));
  const cli = {
    ...who,
    entry: "cli" as const,
    key: {
      id: "testing",
      name: "Automation",
      may: "use_everything" as const,
      projects: "all" as const,
    },
  };
  const newRun = value(
    await s.services.runs["run.press"](
      cli,
      { id: old, basis: String(facts.basis), button: "restart_run" },
      s.next(),
    ),
  );
  expect(newRun.id).not.toBe(old);
  expect(s.world.facts(old)).toEqual(facts);
  expect((await s.list()).items).toMatchObject([{ run: sameTitle }]);
  expect((await s.list({ ignored: true })).items).toMatchObject([
    { id: second?.id, run: old, ignored: { startedAgain: newRun.id } },
  ]);
  await press(old, "continue_anyway");
  expect((await s.list({ ignored: true })).items).toEqual([]);
});

test("the Inbox service enforces the owner and the run-state rule", async () => {
  const s = await setup();
  const run = await s.start();
  const { id: ask } = await s.first();
  const callers: Caller[] = [
    { ...who, actor: { user: id<"user">().parse(s.world.clock.newId()) } },
    { ...who, entry: "main_agent" },
    ...(["read", "read_and_run", "use_everything"] as const).map((may) => ({
      ...who,
      entry: "cli" as const,
      key: { id: "testing", name: "Program", projects: "all" as const, may },
    })),
  ];
  for (const caller of callers) {
    expect(await s.services.inbox["inbox.ignore"](caller, { ids: [ask] }, s.next())).toMatchObject({
      ok: false,
      problems: [{ code: "not_allowed" }],
    });
  }
  const key = callers.find((caller) => caller.key?.may === "use_everything");
  if (!key) throw new Error("Missing program caller.");
  const visitor = { caller: key, listener: "local" as const, address: "local" };
  expect(
    await s.services.door.handle(visitor, "inbox.ignore", { ids: [ask] }, s.next()),
  ).toMatchObject({ ok: false, problems: [{ url: `/inbox?ask=${ask}` }] });
  const ignored = await s.ignore(ask);
  expect(ignored).toHaveLength(1);
  expect(
    await s.services.door.handle(visitor, "inbox.move_back", { entries: ignored }, s.next()),
  ).toMatchObject({ ok: false, problems: [{ url: `/inbox?ask=${ask}#ignored` }] });
  for (const caller of callers) {
    expect(
      await s.services.inbox["inbox.move_back"](caller, { entries: ignored }, s.next()),
    ).toMatchObject({ ok: false, problems: [{ code: "not_allowed" }] });
  }
  expect(await s.move(ignored)).toEqual([ask]);
  s.world.store.change((tx) => {
    const table = tx.table("runs");
    const row = table.get(run);
    if (!row) throw new Error("Missing run.");
    table.replace(row, {
      ...row,
      state: "running",
      facts: { ...row.facts, state: "running" },
      trust: "run_as_trusted",
    });
  });
  expect(await s.ignore(ask)).toEqual([]);
  const active = await s.first();
  expect(active.canIgnore).toBeUndefined();
  expect(active.text).not.toContain("Restart build");
});

test("the open total includes visible entries beyond the page and excludes ignored entries", async () => {
  const s = await setup();
  const run = await s.start();
  const entry = await s.first();
  const actor = who.actor;
  if (!("user" in actor)) throw new Error("No owner");
  s.world.store.change((tx) => {
    for (let index = 0; index < 52; index++)
      s.services.inbox.ask(tx, { kind: "question", text: "Which way?", mayAnswer: [actor.user] });
  });
  const page = await s.list();
  expect(page.items).toHaveLength(50);
  expect(page.openCount).toBe(53);
  expect(page.next).toBeDefined();
  expect((await s.list({ next: page.next })).items.at(-1)).toMatchObject({ run });
  await s.ignore(entry.id);
  expect((await s.list()).openCount).toBe(52);
  expect((await s.list({ next: page.next })).items).toHaveLength(2);
});
