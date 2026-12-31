import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id, type Result } from "@runvo/core";
import { createStore, openStore } from "../../packages/db/src/store";
import type { Row } from "../../packages/ports/src";
import { addVersion } from "../../packages/services/src/knowledge";
import {
  addOwner,
  agent,
  makeWorldOnStore,
  pipeline,
  request,
  savePipeline,
  who,
} from "../../packages/services/src/runs/world.test";

function take<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.problems[0]?.text);
  return result.value;
}

test("the launch gives at most three fitting notes plus existing memories, and records versioned uses", async () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo-knowledge-launch-"));
  const file = join(folder, "app.db");
  createStore(file, undefined, 1024 * 1024);
  const store = openStore(file, 1024 * 1024);
  try {
    const world = makeWorldOnStore(store);
    addOwner(world);
    const program = world.live();
    const prompt = `Review the ${Array.from({ length: 50 }, (_, i) => `detail${i}`).join(" ")} replication`;
    const saved = await savePipeline(
      program,
      pipeline(
        agent("redis").replace("Do redis.", prompt),
        agent("without", "    knowledge: off\n"),
      ),
    );
    const row = store.read((tx) => tx.table("pipelines").get(saved));
    if (!row) throw new Error("No pipeline");
    const privateProject = id<"project">().parse(world.clock.newId());
    const seeds = [
      { title: "Log shipping", project: row.project, state: "in_use" },
      { title: "Redis buffers", project: row.project, state: "in_use" },
      { title: "Redis tuning", project: null, state: "in_use" },
      { title: "Shipping the mobile app", project: row.project, state: "in_use" },
      { title: "Redis private", project: privateProject, state: "in_use" },
      { title: "Redis suggested", project: row.project, state: "suggested" },
      { title: "Redis stale", project: row.project, state: "still_true" },
      { title: "Redis rejected", project: row.project, state: "rejected" },
      { title: "Redis old file", project: null, state: "in_use" },
    ] as const;
    store.change((tx) => {
      for (const { title, project, state } of seeds) {
        const item: Row<"knowledge_items"> = {
          id: id<"knowledge">().parse(world.clock.newId()),
          project_id: project,
          kind: "lesson",
          state,
          version: 1,
          created_at: world.clock.now(),
          always_given: title === "Redis old file" ? 1 : 0,
        };
        tx.table("knowledge_items").add(item);
        addVersion(
          tx,
          world.clock,
          item,
          {
            title,
            appliesWhen:
              title === "Log shipping" ? "When verifying replication." : "When tuning caching.",
            body: "Use local caching.",
          },
          who.actor,
        );
      }
    });
    world.boot(program);
    const started = take(
      await program.services.starts["start.now"](
        who,
        { pipeline: saved, inputs: {} },
        request("launch"),
      ),
    );
    expect(
      await world.pass(
        100,
        () =>
          [...world.runner.executions.values()].filter(({ spec }) => spec.kind === "agent")
            .length === 2,
      ),
    ).toBe(true);
    const launches = [...world.runner.executions.values()].filter(
      ({ spec }) => spec.kind === "agent",
    );
    const first = launches[0]?.spec;
    const off = launches[1]?.spec;
    const notes = first?.agent?.knowledgeNotes ?? "";
    expect(first?.agent?.knowledge).toBe("read");
    expect(notes.match(/"title"/g)).toHaveLength(3);
    expect(notes).toContain("Use local caching.");
    expect(notes).toContain("Log shipping");
    for (const excluded of [
      "private",
      "suggested",
      "stale",
      "rejected",
      "the mobile app",
      "old file",
    ])
      expect(notes).not.toContain(excluded);
    expect(first?.memories?.files[0]?.text).toContain("Redis old file");
    expect(off?.agent?.knowledge).toBe("off");
    expect(off?.agent?.knowledgeNotes).toBeUndefined();
    expect(off?.memories).toBeUndefined();
    expect(
      await world.pass(100, () =>
        store.read(
          (tx) =>
            tx.table("knowledge_uses").find({ run_id: started.run, how: "given" }).length === 4,
        ),
      ),
    ).toBe(true);
    const uses = store.read((tx) =>
      tx.table("knowledge_uses").find({ run_id: started.run, how: "given" }),
    );
    expect(uses).toHaveLength(4);
    expect(uses.every(({ step_id, version }) => step_id === "redis" && version === 1)).toBe(true);
    program.dead = true;
  } finally {
    store.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("launch checks scope before sending, keeps accepted notes on retry, and waits for the agent before recording use", async () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo-knowledge-retry-"));
  const file = join(folder, "app.db");
  createStore(file, undefined, 1024 * 1024);
  const store = openStore(file, 1024 * 1024);
  try {
    const moved = id<"knowledge">().parse(Bun.randomUUIDv7());
    const kept = id<"knowledge">().parse(Bun.randomUUIDv7());
    const privateProject = id<"project">().parse(Bun.randomUUIDv7());
    let sends = 0;
    const move = (id: typeof moved) =>
      store.change((tx) => {
        const table = tx.table("knowledge_items");
        const item = table.get(id);
        if (!item) throw new Error("Missing note");
        table.replace(item, { ...item, project_id: privateProject });
      });
    const world = makeWorldOnStore(store, undefined, (backend) => ({
      async launch(spec) {
        const result = await backend.launch(spec);
        if (spec.kind === "agent" && result.admitted && ++sends === 1) {
          const execution = world.runner.executions.get(spec.execution);
          if (!execution) throw new Error("Missing launch");
          execution.facts = { ...execution.facts, state: "possibly_started" };
          move(kept);
          throw new Error("Launch reply was lost");
        }
        return result;
      },
    }));
    const openLog = world.logs.create;
    world.logs.create = async (id) => {
      move(moved);
      await openLog(id);
    };
    addOwner(world);
    const program = world.live();
    const saved = await savePipeline(program, pipeline(agent("redis")));
    store.change((tx) => {
      for (const [id, title, always_given] of [
        [kept, "Redis approved note", 0],
        [moved, "Redis moved memory", 1],
      ] as const) {
        const item: Row<"knowledge_items"> = {
          id,
          kind: "lesson",
          project_id: null,
          state: "in_use",
          version: 1,
          created_at: world.clock.now(),
          always_given,
        };
        tx.table("knowledge_items").add(item);
        addVersion(
          tx,
          world.clock,
          item,
          { title, appliesWhen: "When using Redis.", body: "Use a local cache." },
          who.actor,
        );
      }
    });
    world.boot(program);
    take(
      await program.services.starts["start.now"](
        who,
        { pipeline: saved, inputs: {} },
        request("retry"),
      ),
    );
    expect(
      await world.pass(100, () =>
        store.read((tx) =>
          tx
            .table("executions")
            .find()
            .some(({ facts }) => facts?.state === "possibly_started"),
        ),
      ),
    ).toBe(true);
    const execution = [...world.runner.executions.values()].find(
      ({ spec }) => spec.kind === "agent",
    );
    if (!execution) throw new Error("Missing accepted launch");
    expect(sends).toBe(1);
    expect(execution.spec.memories).toBeUndefined();
    expect(execution.spec.agent?.knowledgeNotes).toContain("Redis approved note");
    expect(execution.spec.agent?.knowledgeNotes).not.toContain("Redis moved memory");
    expect(store.read((tx) => tx.table("knowledge_uses").find())).toEqual([]);
    execution.facts = { ...execution.facts, state: "running" };
    expect(
      await world.pass(100, () =>
        store.read(
          (tx) => tx.table("knowledge_uses").find({ item_id: kept, how: "given" }).length === 1,
        ),
      ),
    ).toBe(true);
    program.dead = true;
  } finally {
    store.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
