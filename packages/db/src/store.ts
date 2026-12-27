import { constants, Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statfsSync, statSync } from "node:fs";
import { link } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type RunId, reached } from "@runvo/core";
import type { Job, Page, ReadTx, SavedEvent, Store, Table, Tables, Taken, Tx } from "@runvo/ports";
import { replaceFile } from "./disk";

const migrations = ["001.sql", "002.sql", "003.sql", "004.sql", "006.sql", "007.sql", "008.sql", "009.sql"];
const mib = 1024 * 1024;
type Query = <R = unknown>(sql: string) => Pick<Statement<R, SQLQueryBindings[]>, "all" | "get" | "run">;

function queries(db: Database, check: () => void = () => {}): Query {
  return <R>(sql: string) => {
    function use<T>(work: (statement: Statement<R, SQLQueryBindings[]>) => T): T {
      check();
      const statement = db.prepare<R, SQLQueryBindings[]>(sql);
      try {
        try {
          return work(statement);
        } finally {
          statement.finalize();
        }
      } catch (error) {
        if (db.inTransaction && error instanceof Error && "code" in error && error.code === "SQLITE_FULL") db.run("ROLLBACK");
        throw error;
      }
    }
    return {
      all: (...args) => use((statement) => statement.all(...args)),
      get: (...args) => use((statement) => statement.get(...args)),
      run: (...args) => use((statement) => statement.run(...args)),
    };
  };
}
type Body = { body: string };
type JobRow = Body & { id: number; due: number; tries: number };

function transact<T>(db: Database, work: () => T, write: boolean): T {
  if (db.inTransaction) throw new Error("A transaction cannot contain another transaction.");
  db.run(write ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const answer = syncAnswer(work());
    if (!db.inTransaction) throw new Error("The transaction has ended.");
    db.run("COMMIT");
    return answer;
  } catch (error) {
    if (db.inTransaction) db.run("ROLLBACK");
    throw error;
  }
}

function decode<T>(body: string): T {
  return JSON.parse(body);
}

const markOf = (installation: string): number => Bun.hash.crc32(installation) | 0;

/** Why this isn't the app database of this installation, if so. Writes nothing. */
export function storeProblem(database: string, installation: string): string | undefined {
  if (!existsSync(database)) return "The app's database is missing.";
  const header = Buffer.alloc(100);
  const file = openSync(database, "r");
  const length = readSync(file, header);
  closeSync(file);
  // SQLite keeps `application_id` at byte 68.
  const fits = length === header.length && header.toString("latin1", 0, 15) === "SQLite format 3" && header.readInt32BE(68) === markOf(installation);
  return fits ? undefined : "The app's database has no installation id or belongs to another installation.";
}

function migrate(db: Database, setup: boolean, installation?: string): void {
  const query = queries(db);
  const version = query<{ user_version: number }>("PRAGMA user_version").get()?.user_version ?? 0;
  if (version > migrations.length) throw new Error("This database needs a newer version of Runvo.");
  if (!version && (!setup || query("SELECT 1 FROM sqlite_schema LIMIT 1").get())) throw new Error("The database has not been set up.");
  transact(
    db,
    () => {
      for (const [index, file] of migrations.entries()) {
        if (index < version) continue;
        db.run(readFileSync(`${import.meta.dir}/migrations/${file}`, "utf8"));
        db.run(`PRAGMA user_version = ${index + 1}`);
      }
      if (setup && installation !== undefined) db.run(`PRAGMA application_id = ${markOf(installation)}`);
    },
    true,
  );
}

function reserve(db: Database, file: string, target: number, startup: boolean, setup = false): void {
  const query = queries(db);
  const release = () => {
    if (query("SELECT 1 FROM reserve LIMIT 1").get()) {
      db.run("DELETE FROM reserve");
      db.run("PRAGMA wal_checkpoint(PASSIVE)");
    }
  };
  try {
    // This may be padding left by a process killed before it could release it.
    release();
    if (!target) return;
    const pages = query<{ freelist_count: number }>("PRAGMA freelist_count").get()?.freelist_count ?? 0;
    const pageSize = query<{ page_size: number }>("PRAGMA page_size").get()?.page_size ?? 0;
    const room = pages * pageSize;
    const walSize = startup ? (statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) : target;
    if (room >= target / 4 && walSize >= target) return;

    const amount = Math.ceil(Math.max(target - room, walSize < target ? target : 0) / mib);
    if (!setup) {
      const disk = statfsSync(dirname(file));
      if (disk.bavail * disk.bsize < 2 * amount * mib) return;
    }
    // Commit the padding so that SQLite allocates both the database and WAL blocks.
    transact(
      db,
      () => {
        const add = query("INSERT INTO reserve VALUES (zeroblob(?))");
        for (let i = 0; i < amount; i++) add.run(mib);
      },
      true,
    );
    db.run("PRAGMA wal_checkpoint(PASSIVE)");
    release();
  } catch (error) {
    try {
      release();
    } catch {
      // A later change or open retries cleanup if the database still cannot write.
    }
    if (setup) throw error;
  }
}

function connect(file: string, setup: boolean, target: number, installation?: string): Database {
  const db = new Database(file, { readwrite: true, create: false, strict: true });
  try {
    db.run("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA journal_size_limit = -1");
    db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, new Int32Array([1]));
    migrate(db, setup, installation);
    reserve(db, file, target, true, setup);
    return db;
  } catch (error) {
    db.close(true);
    throw error;
  }
}

export function createStore(file: string, installation?: string, target = 256 * mib): void {
  try {
    closeSync(openSync(file, "wx", 0o600));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  connect(file, true, target, installation).close(true);
  const directory = openSync(dirname(file), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function find<R>(query: Query, name: keyof Tables, where: Partial<R>, page?: Page): R[] {
  if (page && page.limit <= 0) return [];
  const conditions: string[] = [];
  const params: SQLQueryBindings[] = [];
  const complex: [string, unknown][] = [];
  for (const [field, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(field) || (value !== null && !["string", "number", "boolean"].includes(typeof value))) {
      complex.push([field, value]);
      continue;
    }
    const path = `'$.${field}'`;
    const column = field === "id" ? "id" : `json_extract(body, ${path})`;
    if (typeof value === "string" || typeof value === "number") {
      conditions.push(`${column} = ?`);
      if (typeof value === "number" && field !== "id") conditions.push(`json_type(body, ${path}) IN ('integer', 'real')`);
      params.push(value);
    } else {
      conditions.push(`json_type(body, ${path}) = ?`);
      params.push(value === null ? "null" : value ? "true" : "false");
    }
  }
  if (page?.next !== undefined) {
    conditions.push("id < ?");
    params.push(page.next);
  }
  const filter = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
  const limit = page && !complex.length ? " LIMIT ?" : "";
  if (page && limit) params.push(Math.trunc(page.limit));
  const found = query<Body>(`SELECT body FROM ${name}${filter} ORDER BY id DESC${limit}`)
    .all(...params)
    .map(({ body }) => decode<R & Record<string, unknown>>(body))
    .filter((row) => complex.every(([field, value]) => Bun.deepEquals(row[field], value)));
  return page && complex.length ? found.slice(0, page.limit) : found;
}

function table<N extends keyof Tables>(query: Query, name: N, check: () => void): Table<Tables[N]> {
  check();
  type Row = Tables[N];
  const get = (id: Row["id"]): Row | undefined => {
    const row = query<Body>(`SELECT body FROM ${name} WHERE id = ?`).get(id);
    return row ? decode<Row>(row.body) : undefined;
  };
  return {
    get,
    find: (where = {}, page) => {
      check();
      return find<Row>(query, name, where, page);
    },
    add: (row) => void query(`INSERT INTO ${name} (id, body) VALUES (?, ?)`).run(row.id, JSON.stringify(row)),
    replace(was, row) {
      if (was.id !== row.id) throw new Error("A row keeps its id.");
      if (!Bun.deepEquals(get(was.id), decode<Row>(JSON.stringify(was)))) return false;
      query(`UPDATE ${name} SET body = ? WHERE id = ?`).run(JSON.stringify(row), row.id);
      return true;
    },
    remove: (id) => void query(`DELETE FROM ${name} WHERE id = ?`).run(id),
  };
}

function readTx(query: Query, check: () => void): ReadTx {
  return {
    table<N extends keyof Tables>(name: N) {
      const { get, find } = table(query, name, check);
      return { get, find };
    },
    events: {
      last: () => query<{ number: number }>("SELECT COALESCE(MAX(number), 0) AS number FROM events").get()?.number ?? 0,
      after: (number, limit) =>
        query<Body & { number: number }>("SELECT number, body FROM events WHERE number > ? ORDER BY number LIMIT ?")
          .all(number, Math.max(0, limit))
          .map((row) => ({ ...decode<Omit<SavedEvent, "number">>(row.body), number: row.number })),
    },
  };
}

function jobs(query: Query): Tx["jobs"] {
  return {
    add(job) {
      query("INSERT INTO jobs (key, body, due) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE key = ? AND lease IS NULL)").run(job.key, JSON.stringify(job), job.notBefore ?? 0, job.key);
    },
    take(now, seconds): Taken | undefined {
      const job = query<JobRow>("SELECT id, body, due, tries FROM jobs WHERE due <= ? AND until <= ? ORDER BY id LIMIT 1").get(now, now);
      if (!job) return;
      const tries = job.tries + 1;
      const lease = String(tries);
      query("UPDATE jobs SET lease = ?, until = ?, tries = ? WHERE id = ?").run(lease, now + seconds * 1000, tries, job.id);
      const body = decode<Job>(job.body);
      return { ...body, ...(body.notBefore !== undefined || job.due !== 0 ? { notBefore: job.due } : {}), id: String(job.id), lease, tries };
    },
    done: (id, lease) => query("DELETE FROM jobs WHERE id = ? AND lease = ?").run(id, lease).changes === 1,
    again: (id, lease, at) => query("UPDATE jobs SET lease = NULL, until = 0, due = ?, body = json_set(body, '$.notBefore', ?) WHERE id = ? AND lease = ?").run(at, at, id, lease).changes === 1,
  };
}

function changeTx(query: Query, check: () => void): Tx {
  const read = readTx(query, check);
  return {
    table: (name) => table(query, name, check),
    events: {
      ...read.events,
      add(event) {
        const { lastInsertRowid } = query("INSERT INTO events (body) VALUES (?)").run(JSON.stringify(event));
        return Number(lastInsertRowid);
      },
    },
    jobs: jobs(query),
    claim(key, run): RunId {
      query("INSERT INTO start_keys VALUES (?, ?) ON CONFLICT (key) DO NOTHING").run(key, run);
      const claimed = query<{ run: RunId }>("SELECT run FROM start_keys WHERE key = ?").get(key);
      if (!claimed) throw new Error("The start key was not saved.");
      return claimed.run;
    },
  };
}

export function openStore(database: string, target = 256 * mib, installation?: string): Store {
  if (installation !== undefined) {
    const problem = storeProblem(database, installation);
    if (problem) throw new Error(problem);
  }
  const file = realpathSync(database);
  const db = connect(file, false, target);
  const listeners = new Set<(upTo: number) => void>();

  let inside = false;

  function outside(): void {
    if (inside) throw new Error("A transaction cannot contain another transaction.");
  }

  function transaction<T>(work: (query: Query, check: () => void) => T, write: boolean): T {
    outside();
    inside = true;
    try {
      return transact(
        db,
        () => {
          let active = true;
          const check = () => {
            if (!active || !db.inTransaction) throw new Error("The transaction has ended.");
          };
          try {
            return work(queries(db, check), check);
          } finally {
            active = false;
          }
        },
        write,
      );
    } finally {
      inside = false;
    }
  }

  return {
    change(work) {
      outside();
      reserve(db, file, target, false);
      const saved = transaction((query, check) => {
        const tx = changeTx(query, check);
        const before = tx.events.last();
        const answer = work(tx);
        const last = tx.events.last();
        return { answer: syncAnswer(answer), upTo: last > before ? last : 0 };
      }, true);
      if (saved.upTo) {
        reached("server.event_saved");
        queueMicrotask(() => listeners.forEach((tell) => void tell(saved.upTo)));
      }
      return saved.answer;
    },
    read: (work) => transaction((query, check) => work(readTx(query, check)), false),
    readOffItems: () =>
      transaction((query) => {
        const items = (table: "secrets" | "connections") => {
          const exists = query<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
          if (!exists) return [];
          return query<{ id: string; body: string }>(`SELECT id, body FROM ${table} ORDER BY id`)
            .all()
            .flatMap(({ id, body }) => {
              const value: unknown = JSON.parse(body);
              if (typeof value !== "object" || value === null || !("on" in value) || value.on !== false) return [];
              const name = "name" in value && typeof value.name === "string" ? value.name : id;
              const problem = "problem" in value && typeof value.problem === "string" ? value.problem : undefined;
              return [{ id, name, ...(problem ? { problem } : {}) }];
            });
        };
        return { secrets: items("secrets"), connections: items("connections") };
      }, false),
    saved(tell) {
      listeners.add(tell);
      return () => void listeners.delete(tell);
    },
    async snapshot(to) {
      outside();
      const target = join(realpathSync(dirname(to)), basename(to));
      const vacant = () => {
        if (["", "-wal", "-shm", "-journal"].some((suffix) => lstatSync(target + suffix, { throwIfNoEntry: false }))) {
          throw new Error("A snapshot needs an unused destination.");
        }
      };
      vacant();
      await replaceFile(
        target,
        async (temporary) => {
          queries(db)("VACUUM INTO ?").run(temporary);
        },
        async (temporary, destination) => {
          vacant();
          await link(temporary, destination);
        },
      );
    },
    close() {
      outside();
      db.close(true);
      listeners.clear();
    },
  };
}

function syncAnswer<T>(answer: T): T {
  if (answer && (typeof answer === "object" || typeof answer === "function") && "then" in answer && typeof answer.then === "function") {
    void Promise.resolve(answer).catch(() => {});
    throw new Error("A transaction cannot wait.");
  }
  return answer;
}
