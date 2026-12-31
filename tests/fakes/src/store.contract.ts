import { expect, test } from "bun:test";
import type { ProjectId } from "@runvo/core";
import type { Store, Tables } from "@runvo/ports";

/** What every `Store` must do. Run for the fake here, and by packages/db for the real one. */
export function storeContract(name: string, open: () => Store): void {
  const project = (n: number, called = "one"): Tables["projects"] => ({
    id: `01900000-0000-7000-8000-${String(n).padStart(12, "0")}` as ProjectId,
    name: called,
    createdBy: { service: "app", id: "test" },
    createdAt: n,
  });

  const check = (what: string, work: (store: Store) => void | Promise<void>) =>
    test(`${name}: ${what}`, async () => {
      const store = open();
      await work(store);
      store.close();
    });

  check("keeps nothing of a transaction that throws", (store) => {
    expect(() =>
      store.change((tx) => {
        tx.table("projects").add(project(1));
        tx.events.add({ at: 1, about: {}, is: "made", data: null });
        tx.jobs.add({ key: "a", job: { do: "tidy_up" } });
        tx.claim("key", "run" as never);
        throw new Error("stop");
      }),
    ).toThrow("stop");
    store.change((tx) => {
      expect(tx.table("projects").find()).toEqual([]);
      expect(tx.events.last()).toBe(0);
      expect(tx.jobs.take(1, 10)).toBeUndefined();
      expect(tx.claim("key", "other" as never)).toBe("other" as never);
    });
  });
  check("replaces a row only if it is still the same", (store) => {
    store.change((tx) => tx.table("projects").add(project(1)));
    const was = project(1);
    expect(store.change((tx) => tx.table("projects").replace(was, project(1, "two")))).toBe(true);
    expect(store.change((tx) => tx.table("projects").replace(was, project(1, "three")))).toBe(
      false,
    );
    expect(store.read((tx) => tx.table("projects").get(was.id)?.name)).toBe("two");
  });
  check("refuses the same id twice", (store) => {
    store.change((tx) => tx.table("projects").add(project(1)));
    expect(() => store.change((tx) => tx.table("projects").add(project(1)))).toThrow();
  });
  check("finds the newest first, by fields and in pages", (store) => {
    store.change((tx) => {
      for (const n of [1, 2, 3, 4]) tx.table("projects").add(project(n, n % 2 ? "odd" : "even"));
    });
    const find = (where?: Partial<Tables["projects"]>, page?: { limit: number; next?: string }) =>
      store.read((tx) =>
        tx
          .table("projects")
          .find(where, page)
          .map((p) => p.createdAt),
      );
    expect(find()).toEqual([4, 3, 2, 1]);
    expect(find({ name: "odd" })).toEqual([3, 1]);
    expect(find({}, { limit: 2, next: project(4).id })).toEqual([3, 2]);
  });
  check("reads two pages then saves a write", (store) => {
    store.change((tx) => {
      for (const n of [1, 2, 3]) tx.table("projects").add(project(n));
    });
    expect(store.read((tx) => tx.table("projects").find({}, { limit: 1 }))).toEqual([project(3)]);
    expect(
      store.read((tx) => tx.table("projects").find({}, { limit: 1, next: project(3).id })),
    ).toEqual([project(2)]);
    store.change((tx) => tx.table("projects").add(project(4)));
    expect(store.read((tx) => tx.table("projects").get(project(4).id))).toEqual(project(4));
  });
  check("rejects nested transactions and escaped transaction handles", (store) => {
    const table = store.change((tx) => {
      expect(() => store.read(() => 1)).toThrow();
      expect(() => store.change(() => 1)).toThrow();
      return tx.table("projects");
    });
    expect(() => table.get(project(1).id)).toThrow();
    expect(() => table.add(project(1))).toThrow();
    const read = store.read((tx) => tx.events);
    expect(() => read.last()).toThrow();
  });
  check("closes after many different queries", (store) => {
    store.change((tx) => {
      tx.table("projects").add(project(1));
      tx.events.add({ at: 1, about: {}, is: "made", data: null });
      tx.jobs.add({ key: "close", job: { do: "tidy_up" } });
    });
    store.read((tx) => {
      tx.table("projects").find({}, { limit: 1 });
      tx.events.after(0, 5);
      tx.table("settings").get("missing");
    });
  });
  check("gives a job to one taker, and again when the lease has ended", (store) => {
    const take = (now: number) => store.change((tx) => tx.jobs.take(now, 10));
    store.change((tx) => {
      tx.jobs.add({ key: "a", notBefore: 100, job: { do: "tidy_up" } });
      tx.jobs.add({ key: "a", notBefore: 100, job: { do: "tidy_up" } });
    });
    expect(take(99)).toBeUndefined();
    const first = take(100);
    expect(first?.tries).toBe(1);
    expect(take(101)).toBeUndefined();
    const second = take(100 + 10_000);
    expect(second?.tries).toBe(2);
    if (!first || !second) throw new Error("no job");
    expect(store.change((tx) => tx.jobs.done(first.id, first.lease))).toBe(false);
    expect(store.change((tx) => tx.jobs.again(second.id, second.lease, 50_000))).toBe(true);
    expect(take(49_999)).toBeUndefined();
    const third = take(50_000);
    if (!third) throw new Error("no job");
    expect(store.change((tx) => tx.jobs.done(third.id, third.lease))).toBe(true);
    expect(take(1e9)).toBeUndefined();
  });
  check("waking one delayed job leaves other jobs at their original time", (store) => {
    store.change((tx) => {
      tx.jobs.add({ key: "one", notBefore: 100, job: { do: "tidy_up" } });
      tx.jobs.add({ key: "two", notBefore: 100, job: { do: "tidy_up" } });
      tx.jobs.wake({ key: "one", notBefore: 10, job: { do: "tidy_up" } });
    });
    const take = (at: number) => store.change((tx) => tx.jobs.take(at, 10));
    expect(take(9)).toBeUndefined();
    const first = take(10);
    expect(first?.key).toBe("one");
    if (first) store.change((tx) => tx.jobs.done(first.id, first.lease));
    expect(take(99)).toBeUndefined();
    expect(take(100)?.key).toBe("two");
    expect(take(100)).toBeUndefined();
  });
  check("a job added while the same one is worked on is done again", (store) => {
    store.change((tx) => tx.jobs.add({ key: "a", job: { do: "tidy_up" } }));
    const first = store.change((tx) => tx.jobs.take(1, 10));
    store.change((tx) => tx.jobs.add({ key: "a", job: { do: "tidy_up" } }));
    if (!first) throw new Error("no job");
    store.change((tx) => tx.jobs.done(first.id, first.lease));
    expect(store.change((tx) => tx.jobs.take(1, 10))).toBeDefined();
  });
  check("numbers events without a gap and tells after saving", async (store) => {
    const told: number[] = [];
    store.saved((upTo) => void told.push(upTo));
    for (const is of ["a", "b"])
      store.change((tx) => tx.events.add({ at: 1, about: {}, is, data: { is } }));
    await Bun.sleep(1);
    expect(told.at(-1)).toBe(2);
    expect(store.read((tx) => tx.events.after(1, 10).map((e) => [e.number, e.is]))).toEqual([
      [2, "b"],
    ]);
  });
  check("one start key belongs to one run for good", (store) => {
    expect(store.change((tx) => tx.claim("k", "r1" as never))).toBe("r1" as never);
    expect(store.change((tx) => tx.claim("k", "r2" as never))).toBe("r1" as never);
  });
  check("doesn't take work that waits", (store) => {
    // @ts-expect-error a transaction may not wait
    expect(() => store.change(async () => 1)).toThrow();
  });
}

export { logsContract } from "./logs.contract";
