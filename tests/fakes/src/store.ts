import { isCall, type RunId } from "@runvo/core";
import type { SavedEvent, Store, Table, Tables, Taken, Tx } from "@runvo/ports";

type Data = { tables: Record<string, Record<string, { id: string }>>; events: SavedEvent[]; jobs: (Taken & { until: number })[]; claims: Record<string, RunId>; count: number };
const same = (a: unknown, b: unknown): boolean => Bun.deepEquals(a, b);

/** A database in memory. `failNext` makes the next transaction fail after its work, like a crash just before saving. */
export function fakeStore(): Store & { failNext(): void; everything(): Data } {
  let data: Data = { tables: {}, events: [], jobs: [], claims: {}, count: 0 };
  let fail = false;
  let inside = false;
  const listeners = new Set<(upTo: number) => void>();

  const open = (d: Data, check: () => void): Tx => ({
    activityHistory(attempt) {
      check();
      const rows = Object.values(d.tables.activities ?? {}) as Tables["activities"][];
      const found = rows.filter((row) => row.attempt === attempt).sort((a, b) => (a.id < b.id ? 1 : -1));
      return {
        present: found.length > 0,
        calls: found.filter(({ activity }) => isCall(activity)).map(({ id, activity: { title, status } }) => ({ id, title, status })),
        details: {
          *[Symbol.iterator]() {
            for (const { id, activity } of found) {
              const call = isCall(activity);
              const { kind, result, title } = activity;
              if (!(kind === "message" || kind === "thinking" || (call && result !== undefined))) continue;
              yield {
                id,
                call,
                read: (limit: number) => (result === undefined ? title : typeof result === "string" ? result : JSON.stringify(result)).slice(0, limit + 1),
              };
            }
          },
        },
      };
    },
    table<N extends keyof Tables>(name: N): Table<Tables[N]> {
      check();
      type R = Tables[N];
      d.tables[name] ??= {};
      const rows = d.tables[name] as unknown as Record<string, R>;
      const get = (id: string): R | undefined => {
        check();
        return rows[id] ? structuredClone(rows[id]) : undefined;
      };
      return {
        get: (id) => get(id),
        find(where = {}, page) {
          check();
          let found = Object.values(rows).filter((row) => Object.entries(where).every(([field, wanted]) => wanted === undefined || same(row[field as keyof R], wanted)));
          found.sort((a, b) => (a.id < b.id ? 1 : -1));
          const next = page?.next;
          if (next) found = found.filter((row) => row.id < next);
          return structuredClone(page ? found.slice(0, page.limit) : found);
        },
        add(row) {
          check();
          if (rows[row.id]) throw new Error(`${name} ${row.id} exists`);
          rows[row.id] = structuredClone(row);
        },
        replace(was, row) {
          check();
          if (was.id !== row.id) throw new Error("a row keeps its id");
          if (!same(rows[was.id], was)) return false;
          rows[row.id] = structuredClone(row);
          return true;
        },
        remove(id) {
          check();
          delete rows[id];
        },
      };
    },
    events: {
      add(event) {
        check();
        const number = (d.events.at(-1)?.number ?? 0) + 1;
        d.events.push(structuredClone({ ...event, number }));
        return number;
      },
      after: (number, limit) => {
        check();
        return structuredClone(d.events.filter((e) => e.number > number).slice(0, limit));
      },
      last: () => {
        check();
        return d.events.at(-1)?.number ?? 0;
      },
    },
    jobs: {
      add(job) {
        check();
        if (!d.jobs.some((j) => j.key === job.key && !j.lease)) d.jobs.push({ ...structuredClone(job), id: String(++d.count), lease: "", tries: 0, until: 0 });
      },
      take(now, seconds) {
        check();
        const job = d.jobs.find((j) => j.until <= now && (j.notBefore ?? 0) <= now);
        if (!job) return undefined;
        Object.assign(job, { lease: String(++d.count), tries: job.tries + 1, until: now + seconds * 1000 });
        const { until: _, ...taken } = job;
        return structuredClone(taken);
      },
      done(id, lease) {
        check();
        const at = d.jobs.findIndex((j) => j.id === id && j.lease === lease);
        if (at < 0) return false;
        d.jobs.splice(at, 1);
        return true;
      },
      again(id, lease, at) {
        check();
        const job = d.jobs.find((j) => j.id === id && j.lease === lease);
        if (!job) return false;
        Object.assign(job, { lease: "", until: 0, notBefore: at });
        return true;
      },
    },
    claim(startKey, run) {
      check();
      d.claims[startKey] ??= run;
      return d.claims[startKey];
    },
  });

  function transaction<T>(copy: Data, work: (tx: Tx) => T): T {
    if (inside) throw new Error("A transaction cannot contain another transaction.");
    inside = true;
    let active = true;
    try {
      const answer = work(
        open(copy, () => {
          if (!active) throw new Error("The transaction has ended.");
        }),
      );
      if (answer && (typeof answer === "object" || typeof answer === "function") && "then" in answer && typeof answer.then === "function") {
        void Promise.resolve(answer).catch(() => {});
        throw new Error("A transaction cannot wait.");
      }
      return answer;
    } finally {
      active = false;
      inside = false;
    }
  }

  return {
    change(work) {
      const copy = structuredClone(data);
      const answer = transaction(copy, work);
      if (fail) {
        fail = false;
        throw new Error("crash before saving");
      }
      const before = data.events.length;
      data = copy;
      if (copy.events.length > before) queueMicrotask(() => listeners.forEach((tell) => void tell(copy.events.at(-1)?.number ?? 0)));
      return answer;
    },
    read: (work) =>
      transaction(structuredClone(data), (tx) =>
        work({
          activityHistory: tx.activityHistory,
          events: { last: tx.events.last, after: tx.events.after },
          table(name) {
            const { get, find } = tx.table(name);
            return { get, find };
          },
        }),
      ),
    saved(tell) {
      listeners.add(tell);
      return () => void listeners.delete(tell);
    },
    snapshot: async (to) => void (await Bun.write(to, JSON.stringify(data))),
    close() {},
    failNext() {
      fail = true;
    },
    everything: () => structuredClone(data),
  };
}
