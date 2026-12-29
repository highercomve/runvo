import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Result } from "@runvo/core";
import { createStore, openStore } from "../../packages/db/src/store";
import { story } from "../../packages/services/src/agents/story.test";
import { makeKnowledge } from "../../packages/services/src/knowledge";
import { agent, who } from "../../packages/services/src/runs/world.test";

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
      const knowledge = makeKnowledge({ ...s.world, store, backend: s.world.runner }, () => s.services());
      const save = async (title: string, kind: "lesson" | "finding" = "finding", topic = "Tests") =>
        take(await knowledge["knowledge.save"](who, { project: null, kind, topic, entry: { title, appliesWhen: "During setup", body: "See setup notes." } }, s.next()));
      const best = await save("Start the redis service");
      for (let i = 0; i < 50; i++) await save(`Replace the cache ${i}`);
      const misses = [await save("Check setup"), await save("Start the redis service", "lesson"), await save("Start the redis service", "finding", "Build")];
      const retired = await save("Start the redis service");
      take(await knowledge["knowledge.decide"](who, { items: [{ id: retired.id, version: retired.version }], decision: "retire" }, s.next()));
      misses.push(retired);
      const allStates = take(await knowledge["knowledge.search"](who, { global: true, words: "redis" }, s.next()));
      expect(allStates.items.map(({ id }) => id)).toContain(retired.id);
      expect(allStates.items.map(({ id }) => id)).toContain(best.id);
      const filters = { global: true, kind: "finding", topic: "tests", state: "in_use" } as const;
      const search = async (words?: string, next?: string) => take(await knowledge["knowledge.search"](who, { ...filters, words, next }, s.next()));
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
