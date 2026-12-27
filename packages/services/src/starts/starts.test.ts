import { expect, test } from "bun:test";
import { makeWorld, pipeline, request, savePipeline, script, who } from "../runs/world.test";

async function start(yaml: string, inputs = {}) {
  const world = makeWorld();
  const program = world.live();
  const id = await savePipeline(program, yaml);
  const now = (name = "one") => program.services.starts["start.now"](who, { pipeline: id, inputs }, request(name));
  const runs = () => world.store.read((tx) => tx.table("runs").find());
  return { ...world, services: program.services, id, now, runs };
}

test("the same tap, sent again, is the same run; another tap is another one", async () => {
  const { now, runs } = await start(pipeline(script("one")));
  const first = await now();
  expect(first.ok).toBe(true);
  expect(await now()).toEqual(first);
  expect(runs()).toHaveLength(1);
  expect(await now("two")).not.toEqual(first);
  expect(runs()).toHaveLength(2);
  expect(runs()[0]).toMatchObject({ trust: "trusted", version: 1, by: who.actor });
});

test("what the engine can't do yet is refused in words, and leaves nothing behind", async () => {
  const group = "  - id: both\n    parallel:\n      - { id: a, type: script, image: a, run: ls }\n      - { id: b, type: script, image: a, run: ls }\n";
  const cases = {
    "Parallel steps": pipeline(group),
    concurrency: `${pipeline(script("one"))}concurrency: { key: x, on_conflict: queue }\n`,
    repository: `${pipeline(script("one"))}workspace: { connection: a, repo: b, ref: c }\n`,
    Approval: pipeline("  - { id: ask, type: approval, message: Go on }\n"),
    "secrets or tools": pipeline(script("one", "    secrets: [KEY]\n")),
    memory: pipeline(script("one", "    resources: { memory: lots }\n")),
  };
  for (const [words, yaml] of Object.entries(cases)) {
    const { now, runs, store } = await start(yaml);
    expect(await now()).toMatchObject({ ok: false, problems: [{ text: expect.stringContaining(words) }] });
    expect(runs()).toEqual([]);
    expect(store.everything().claims).toEqual({});
  }
});

test("wrong inputs and unknown pipelines are refused", async () => {
  const { now, services } = await start(pipeline(script("one")), { nobody: "asked" });
  expect(await now()).toMatchObject({ ok: false, problems: [{ text: 'Unknown input "nobody"' }] });
  expect(await services.starts["start.now"](who, { pipeline: "no" as never, inputs: {} }, request("x"))).toMatchObject({ ok: false, problems: [{ code: "not_found" }] });
});

test("a pause holds what nobody tapped, and a stranger's start is refused", async () => {
  const { now, services, store, id } = await start(pipeline(script("one")));
  await services.system["system.pause"](who, { on: true }, request("pause"));
  const origin = { starter: "owner" as const, code: { none: true as const }, text: [] };
  const base = { pipeline: id, inputs: {}, by: who.actor, startKey: "schedule/1", origin, tapped: false };
  expect(store.change((tx) => services.starts.request(tx, base))).toMatchObject({ ok: false, problems: [{ code: "paused" }] });
  expect(store.change((tx) => services.starts.request(tx, { ...base, tapped: true, origin: { ...origin, starter: "stranger" } }))).toMatchObject({ ok: false });
  expect(await now()).toMatchObject({ ok: true });
});
