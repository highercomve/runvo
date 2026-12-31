import type { RunId } from "@runvo/core";
import type { ReadTx, SavedEvent, Store, Table, Tables, Taken, Tx } from "@runvo/ports";

const learningReads: Pick<ReadTx, "learningRuns" | "learningReviews"> & ThisType<ReadTx> = {
  learningRuns(project, after, through, pipeline) {
    return this.table("runs")
      .find({ project, pipeline, trust: pipeline === undefined ? undefined : "trusted" })
      .filter(({ end }) => end !== undefined && end > after && end <= through);
  },
  learningReviews(project, after, through) {
    const recent = (at: number | undefined) => at !== undefined && at > after && at <= through;
    return {
      asks: this.table("asks")
        .find({ project, state: "answered" })
        .filter(({ at }) => recent(at)),
      explanations: this.table("executions")
        .find()
        .filter(
          ({ explanation, run }) =>
            recent(explanation?.acceptedAt) && this.table("runs").get(run)?.project === project,
        ),
      decisions: this.table("knowledge_decisions")
        .find()
        .filter(
          ({ item_id, at, decision }) =>
            recent(at) &&
            this.table("knowledge_items").get(item_id)?.project_id === project &&
            (decision === "approve" || decision === "reject" || decision === "edit"),
        ),
    };
  },
};

type Data = {
  tables: Record<string, Record<string, { id: string }>>;
  events: SavedEvent[];
  jobs: (Taken & { until: number })[];
  claims: Record<string, RunId>;
  count: number;
};

const same = (a: unknown, b: unknown): boolean =>
  typeof b === "object" && b !== null ? Bun.deepEquals(a, b) : Object.is(a, b);

/**
 * A database in memory. `failNext` makes the next transaction fail after its work, like a crash
 * just before saving.
 */
export function fakeStore(): Store & { failNext(): void; everything(): Data } {
  let data: Data = { tables: {}, events: [], jobs: [], claims: {}, count: 0 };
  let fail = false;
  let inside = false;
  const listeners = new Set<(upTo: number) => void>();

  const open = (d: Data, check: () => void): Tx => ({
    ...learningReads,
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
          // Tests with thousands of rows search on every step.
          const wanted = Object.entries(where).filter(([, value]) => value !== undefined);
          let found = Object.values(rows).filter((row) =>
            wanted.every(([field, value]) => same(row[field as keyof R], value)),
          );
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
      wake(job) {
        check();
        const waiting = d.jobs.find((item) => item.key === job.key && !item.lease);
        if (waiting) waiting.notBefore = Math.min(waiting.notBefore ?? 0, job.notBefore ?? 0);
        else this.add(job);
      },
      add(job) {
        check();
        if (!d.jobs.some((j) => j.key === job.key && !j.lease))
          d.jobs.push({
            ...structuredClone(job),
            id: String(++d.count),
            lease: "",
            tries: 0,
            until: 0,
          });
      },
      take(now, seconds) {
        check();
        const job = d.jobs.find((j) => j.until <= now && (j.notBefore ?? 0) <= now);
        if (!job) return undefined;
        Object.assign(job, {
          lease: String(++d.count),
          tries: job.tries + 1,
          until: now + seconds * 1000,
        });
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
      if (
        answer &&
        (typeof answer === "object" || typeof answer === "function") &&
        "then" in answer &&
        typeof answer.then === "function"
      ) {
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
      if (copy.events.length > before)
        queueMicrotask(() =>
          listeners.forEach((tell) => void tell(copy.events.at(-1)?.number ?? 0)),
        );
      return answer;
    },
    read: (work) =>
      transaction(structuredClone(data), (tx) =>
        work({
          ...learningReads,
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
