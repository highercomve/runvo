import { constants, Database } from "bun:sqlite";
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, statfsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type RunId, reached } from "@runvo/core";
import type { Job, Page, ReadTx, SavedEvent, Store, Table, Tables, Taken, Tx } from "@runvo/ports";
import { replaceFile } from "./disk";

const migrations = ["001.sql"];
const mib = 1024 * 1024;
type Query = Database["query"];
type Body = { body: string };
type JobRow = Body & { id: number; due: number; tries: number };

function transact<T>(db: Database, work: () => T, write: boolean): T {
  if (db.inTransaction) throw new Error("A transaction cannot contain another transaction.");
  db.run(write ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const answer = syncAnswer(work());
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

function migrate(db: Database, setup: boolean): void {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
  if (version > migrations.length) throw new Error("This database needs a newer version of Runvo.");
  if (!version && (!setup || db.query("SELECT 1 FROM sqlite_schema LIMIT 1").get())) throw new Error("The database has not been set up.");
  transact(
    db,
    () => {
      for (const [index, file] of migrations.entries()) {
        if (index < version) continue;
        db.run(readFileSync(`${import.meta.dir}/migrations/${file}`, "utf8"));
        db.run(`PRAGMA user_version = ${index + 1}`);
      }
    },
    true,
  );
}

function reserve(db: Database, file: string, startup: boolean, setup = false): void {
  // A process may have died between committing the padding and releasing it.
  if (startup && db.query("SELECT 1 FROM reserve LIMIT 1").get()) db.run("DELETE FROM reserve");
  const pages = db.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()?.freelist_count ?? 0;
  const pageSize = db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size ?? 0;
  const room = pages * pageSize;
  const target = 256 * mib;
  const walSize = startup ? (statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) : target;
  if (room >= target / 4 && walSize >= target) return;

  const amount = Math.ceil(Math.max(target - room, walSize < target ? target : 0) / mib);
  if (!setup) {
    const disk = statfsSync(dirname(file));
    if (disk.bavail * disk.bsize < 2 * amount * mib) return;
  }
  // The freelist and WAL keep the space after the padding rows are removed.
  transact(
    db,
    () => {
      const add = db.query("INSERT INTO reserve VALUES (zeroblob(?))");
      for (let i = 0; i < amount; i++) add.run(mib);
    },
    true,
  );
  db.run("PRAGMA wal_checkpoint(PASSIVE)");
  db.run("DELETE FROM reserve");
  db.run("PRAGMA wal_checkpoint(PASSIVE)");
}

function connect(file: string, setup: boolean): Database {
  const db = new Database(file, { readwrite: true, create: false, strict: true });
  try {
    db.run("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA journal_size_limit = -1");
    db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, new Int32Array([1]));
    migrate(db, setup);
    reserve(db, file, true, setup);
    return db;
  } catch (error) {
    db.close(true);
    throw error;
  }
}

export function createStore(file: string): void {
  try {
    closeSync(openSync(file, "wx", 0o600));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  connect(file, true).close(true);
  const directory = openSync(dirname(file), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function find<R>(query: Query, name: keyof Tables, where: Partial<R>, page?: Page): R[] {
  const next = page?.next;
  if (page && page.limit <= 0) return [];
  const rows = query<Body, [string | null, string | null]>(`SELECT body FROM ${name} WHERE (? IS NULL OR id < ?) ORDER BY id DESC`).iterate(next ?? null, next ?? null);
  const fields = Object.entries(where).filter(([, value]) => value !== undefined);
  const found: R[] = [];
  for (const { body } of rows) {
    const row = decode<R & Record<string, unknown>>(body);
    if (fields.every(([field, value]) => Bun.deepEquals(row[field], value))) found.push(row);
    if (page && found.length >= page.limit) break;
  }
  return found;
}

function table<N extends keyof Tables>(query: Query, name: N): Table<Tables[N]> {
  type Row = Tables[N];
  const get = (id: Row["id"]): Row | undefined => {
    const row = query<Body, [string]>(`SELECT body FROM ${name} WHERE id = ?`).get(id);
    return row ? decode<Row>(row.body) : undefined;
  };
  return {
    get,
    find: (where = {}, page) => find<Row>(query, name, where, page),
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

function readTx(query: Query): ReadTx {
  return {
    table<N extends keyof Tables>(name: N) {
      const { get, find } = table(query, name);
      return { get, find };
    },
    events: {
      last: () => query<{ number: number }, []>("SELECT COALESCE(MAX(number), 0) AS number FROM events").get()?.number ?? 0,
      after: (number, limit) =>
        query<Body & { number: number }, [number, number]>("SELECT number, body FROM events WHERE number > ? ORDER BY number LIMIT ?")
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
      const job = query<JobRow, [number, number]>("SELECT id, body, due, tries FROM jobs WHERE due <= ? AND until <= ? ORDER BY id LIMIT 1").get(now, now);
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

function changeTx(query: Query): Tx {
  const read = readTx(query);
  return {
    table: (name) => table(query, name),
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
      const claimed = query<{ run: RunId }, [string]>("SELECT run FROM start_keys WHERE key = ?").get(key);
      if (!claimed) throw new Error("The start key was not saved.");
      return claimed.run;
    },
  };
}

export function openStore(database: string): Store {
  const file = realpathSync(database);
  const db = connect(file, false);
  const listeners = new Set<(upTo: number) => void>();

  function transaction<T>(work: (query: Query) => T, write: boolean): T {
    return transact(
      db,
      () => {
        let active = true;
        const query: Query = (sql) => {
          if (!active) throw new Error("The transaction has ended.");
          return db.query(sql);
        };
        try {
          return work(query);
        } finally {
          active = false;
        }
      },
      write,
    );
  }

  return {
    change(work) {
      if (db.inTransaction) throw new Error("A transaction cannot contain another transaction.");
      reserve(db, file, false);
      const saved = transaction((query) => {
        const tx = changeTx(query);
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
    read: (work) => transaction((query) => work(readTx(query)), false),
    saved(tell) {
      listeners.add(tell);
      return () => void listeners.delete(tell);
    },
    async snapshot(to) {
      if (db.inTransaction) throw new Error("A snapshot cannot run in a transaction.");
      const target = join(realpathSync(dirname(to)), basename(to));
      if ([file, `${file}-wal`, `${file}-shm`, `${file}-journal`].includes(target)) throw new Error("A snapshot needs a separate file.");
      await replaceFile(target, async (temporary) => {
        db.query("VACUUM INTO ?").run(temporary);
      });
    },
    close() {
      if (db.inTransaction) throw new Error("The database cannot close in a transaction.");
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
