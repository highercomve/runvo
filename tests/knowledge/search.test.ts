import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id, type Result } from "@runvo/core";
import { createStore, openStore } from "../../packages/db/src/store";
import { story } from "../../packages/services/src/agents/story.test";
import { makeKnowledge } from "../../packages/services/src/knowledge";
import { knowledgeCall } from "../../packages/services/src/knowledge/tools";
import {
  addOwner,
  agent,
  makeWorldOnStore,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "../../packages/services/src/runs/world.test";

const take = <T>(result: Result<T>) => {
  if (!result.ok) throw new Error(result.problems[0]?.text);
  return result.value;
};

test("Knowledge ranks word matches and keeps words and filters across pages", async () => {
  const s = await story([agent("one")]);
  const owner = s.world.store.read((tx) => tx.table("users").find()[0]);
  if (!owner) throw new Error("No owner");
  const folder = mkdtempSync(join(tmpdir(), "runvo-knowledge-"));
  try {
    const file = join(folder, "app.db");
    createStore(file, undefined, 1024 * 1024);
    const store = openStore(file, 1024 * 1024);
    try {
      store.change((tx) => tx.table("users").add(owner));
      const knowledge = makeKnowledge({ ...s.world, store, backend: s.world.runner }, () =>
        s.services(),
      );
      const save = async (title: string, kind: "lesson" | "finding" = "finding", topic = "Tests") =>
        take(
          await knowledge["knowledge.save"](
            who,
            {
              project: null,
              kind,
              topic,
              entry: { title, appliesWhen: "During setup", body: "See setup notes." },
            },
            s.next(),
          ),
        );
      const best = await save("Start the redis service");
      for (let i = 0; i < 50; i++) await save(`Replace the cache ${i}`);
      const misses = [
        await save("Check setup"),
        await save("Start the redis service", "lesson"),
        await save("Start the redis service", "finding", "Build"),
      ];
      const retired = await save("Start the redis service");
      take(
        await knowledge["knowledge.decide"](
          who,
          { items: [{ id: retired.id, version: retired.version }], decision: "retire" },
          s.next(),
        ),
      );
      misses.push(retired);
      const allStates = take(
        await knowledge["knowledge.search"](who, { global: true, words: "redis" }, s.next()),
      );
      expect(allStates.items.map(({ id }) => id)).toContain(retired.id);
      expect(allStates.items.map(({ id }) => id)).toContain(best.id);
      const filters = { global: true, kind: "finding", topic: "tests", state: "in_use" } as const;
      const search = async (words?: string, next?: string) =>
        take(await knowledge["knowledge.search"](who, { ...filters, words, next }, s.next()));
      expect((await search()).items).toHaveLength(50);
      const first = await search("start the redis service");
      expect(first.items).toHaveLength(50);
      expect(first.items[0]?.id).toBe(best.id);
      expect(first.next).toBeDefined();
      const second = await search("start the redis service", first.next);
      expect(second.items).toHaveLength(1);
      expect(second.next).toBeUndefined();
      const found = [...first.items, ...second.items].map(({ id }) => id);
      expect(new Set(found).size).toBe(51);
      for (const { id } of misses) expect(found).not.toContain(id);
    } finally {
      store.close();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a learned idea compares the chosen pipeline at Done and its answer appears in agent search", async () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo-idea-"));
  const file = join(folder, "app.db");
  createStore(file, undefined, 1024 * 1024);
  const store = openStore(file, 1024 * 1024);
  const world = makeWorldOnStore(store, undefined, undefined, undefined, () => ({
    asks: ["Wait?"],
  }));
  const program = world.live();
  try {
    addOwner(world);
    const agentPipeline = await savePipeline(
      program,
      pipeline(agent("one", "    knowledge: suggest\n")),
    );
    const { knowledge, pipelines, starts, live } = program.services;
    const project = store.read((tx) => tx.table("pipelines").get(agentPipeline)?.project);
    if (!project) throw new Error("Missing project.");
    const monitored = take(
      await pipelines["pipeline.save"](
        who,
        { project, yaml: pipeline(script("one")).replace("name: Build", "name: Measured builds") },
        request("monitor"),
      ),
    );
    world.boot(program);
    const origin = id<"run">().parse(
      take(
        await starts["start.now"](who, { pipeline: agentPipeline, inputs: {} }, request("learn")),
      ).run,
    );
    expect(
      await world.pass(100, () => world.facts(origin).attempts[0]?.state === "waiting_input"),
    ).toBe(true);
    const idea = take(
      await knowledge["knowledge.save"](
        who,
        {
          project,
          kind: "idea",
          entry: {
            title: "Restore cache",
            body: "Reuse downloaded packages.",
            appliesWhen: "When building",
          },
        },
        request("idea"),
      ),
    );
    expect(
      await knowledge["knowledge.idea_compare"](
        who,
        { id: idea.id, pipeline: monitored.id, days: 7 },
        request("early"),
      ),
    ).toMatchObject({ ok: false });
    const done = world.clock.now();
    take(await knowledge["knowledge.idea_done"](who, { id: idea.id, done: true }, request("done")));
    store.change((tx) => {
      tx.table("idea_answers").add({
        id: "imported-old-answer",
        item_id: idea.id,
        version: 1,
        verdict: "no",
        sentence: "An earlier answer.",
        at: done - 1,
      });
    });
    take(
      await knowledge["knowledge.idea_answer"](
        who,
        { id: idea.id, verdict: "yes", sentence: "The next build was faster." },
        request("feedback"),
      ),
    );
    const week = 7 * 86_400_000;
    store.change((tx) => {
      const run = tx.table("runs").get(origin);
      const exec = tx.table("executions").find({ run: origin })[0];
      const attempt = run?.facts.attempts[0];
      if (!run || !exec || !attempt) throw new Error("Missing learning step.");
      const searched = knowledgeCall(
        tx,
        world.clock,
        { id: "search", tool: "search_knowledge", args: { words: "restore cache", kind: "idea" } },
        exec,
        run,
        attempt,
        () => false,
      );
      const reply = JSON.parse(searched.text.slice(searched.text.indexOf("\n") + 1));
      expect(reply).toMatchObject([
        { entry: idea.id, did_it_help: { verdict: "yes", sentence: "The next build was faster." } },
      ]);
      for (const begin of [
        done - week,
        done - 4,
        done - 3,
        done - 2,
        done - 1,
        done,
        done + 1,
        done + 2,
        done + 3,
        done + week,
      ]) {
        const runId = id<"run">().parse(world.clock.newId());
        const state = begin < done ? "failed" : "succeeded";
        const end = begin + (begin < done ? 2000 : 1000);
        tx.table("runs").add({
          ...run,
          id: runId,
          pipeline: monitored.id,
          state,
          begin,
          end,
          facts: { ...run.facts, id: runId, state, endedAt: end },
        });
      }
    });
    let elapsed = 0;
    const impact = makeKnowledge(
      {
        ...world,
        store,
        backend: world.runner,
        clock: { ...world.clock, now: () => done + elapsed },
      },
      () => program.services,
    );
    const compare = async (days: 7 | 14 | 30) =>
      take(
        await impact["knowledge.idea_compare"](
          who,
          { id: idea.id, pipeline: monitored.id, days },
          request("compare"),
        ),
      );
    expect(await compare(30)).toMatchObject({
      before: { runs: 0 },
      after: { runs: 0 },
      enough: false,
      comparedMs: 0,
    });
    elapsed = 2 * 86_400_000;
    expect(await compare(30)).toMatchObject({
      before: { runs: 4 },
      after: { runs: 4 },
      enough: false,
      comparedMs: 2 * 86_400_000,
    });
    elapsed = 30 * 86_400_000;
    expect(await compare(7)).toEqual({
      before: { runs: 5, succeeded: 0, medianMs: 2000, neededPerson: 0 },
      after: { runs: 4, succeeded: 4, medianMs: 1000, neededPerson: 0 },
      enough: false,
      comparedMs: week,
    });
    expect(await compare(14)).toMatchObject({ after: { runs: 5 }, enough: true });
    expect(await compare(30)).toMatchObject({ after: { runs: 5 }, enough: true });

    take(
      await knowledge["knowledge.idea_done"](
        who,
        { id: idea.id, done: false },
        request("take-back"),
      ),
    );
    const linked = id<"run">().parse(
      take(
        await knowledge["knowledge.idea_start"](
          who,
          { id: idea.id, pipeline: monitored.id, version: 1, inputs: {} },
          request("build"),
        ),
      ).run,
    );
    const events = live.follow(who, ["overview"])[Symbol.asyncIterator]();
    try {
      store.change((tx) => {
        tx.table("runs").remove(linked);
        tx.events.add({
          at: world.clock.now(),
          about: {},
          is: "changed",
          data: { what: "system" },
        });
      });
      expect((await events.next()).value).toMatchObject({ is: "changed", what: "knowledge" });
      expect(
        take(await knowledge["knowledge.ideas"](who, { project }, request("board"))),
      ).toMatchObject([{ runs: [{ id: linked, removed: true }] }]);
    } finally {
      await events.return?.();
    }
  } finally {
    program.dead = true;
    store.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
