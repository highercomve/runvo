import { constants, Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statfsSync, statSync } from "node:fs";
import { link } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type RunId, reached } from "@runvo/core";
import type { Job, Page, ReadTx, SavedEvent, Store, Table, Tables, Taken, Tx } from "@runvo/ports";
import { replaceFile } from "./disk";

const migrationsDir = join(import.meta.dir, "migrations");
const migrations = readdirSync(migrationsDir)
  .filter((name) => /^\d{3}\.sql$/.test(name))
  .sort();
const appSchema = migrations.length;
const versionOf = (db: Database) => queries(db)<{ user_version: number }>("PRAGMA user_version").get()?.user_version ?? 0;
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

function appliedMigrations(db: Database, version: number): string[] {
  const query = queries(db);
  const hasTable = (name: string) => !!query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
  if (hasTable("app_migrations"))
    return query<{ name: string }>("SELECT name FROM app_migrations")
      .all()
      .map(({ name }) => name);
  // Older databases counted files. 020 may already be present while 019 is still missing.
  const has020 = hasTable("trigger_events");
  const legacyCount = version - Number(has020);
  const legacy = migrations.filter((name) => name < "020.sql").slice(0, legacyCount);
  if (legacy.length !== legacyCount) throw new Error("This database needs a newer version of Runvo.");
  return has020 ? [...legacy, "020.sql"] : legacy;
}

function migrate(db: Database, setup: boolean, installation?: string, beforeCommit?: () => void): void {
  transact(
    db,
    () => {
      const version = versionOf(db);
      const pending = pendingMigrations(db, true);
      if (!version && (!setup || queries(db)("SELECT 1 FROM sqlite_schema LIMIT 1").get())) throw new Error("The database has not been set up.");
      const applied = appliedMigrations(db, version);
      db.run("CREATE TABLE IF NOT EXISTS app_migrations (name TEXT PRIMARY KEY) WITHOUT ROWID");
      const record = queries(db)("INSERT OR IGNORE INTO app_migrations VALUES (?)");
      for (const file of applied) record.run(file);
      for (const file of pending) {
        db.run(readFileSync(join(migrationsDir, file), "utf8"));
        record.run(file);
      }
      db.run(`PRAGMA user_version = ${appSchema}`);
      if (!setup) reached("update.app_inside");
      beforeCommit?.();
      if (setup && installation !== undefined) db.run(`PRAGMA application_id = ${markOf(installation)}`);
    },
    true,
  );
}

function pendingMigrations(db: Database, allowOlder: boolean): string[] {
  const version = versionOf(db);
  if (version > appSchema) throw new Error("This database needs a newer version of Runvo.");
  const applied = new Set(appliedMigrations(db, version));
  if ([...applied].some((name) => !migrations.includes(name))) throw new Error("This database needs a newer version of Runvo.");
  const pending = migrations.filter((name) => !applied.has(name));
  if (pending.length && !allowOlder) throw new Error("Run ./update to update the app database.");
  return pending;
}

export function appVersion(file: string): number {
  const db = new Database(file, { readonly: true });
  try {
    return versionOf(db);
  } finally {
    db.close(true);
  }
}

export function migrateApp(file: string, installation?: string, beforeCommit?: () => void): void {
  if (installation !== undefined) {
    const problem = storeProblem(file, installation);
    if (problem) throw new Error(problem);
  }
  const db = new Database(file, { readwrite: true, create: false });
  try {
    db.run("PRAGMA synchronous = FULL");
    if (pendingMigrations(db, true).length || !queries(db)("SELECT 1 FROM sqlite_schema WHERE name = 'app_migrations'").get()) {
      reached("update.app_before");
      migrate(db, false, undefined, beforeCommit);
      reached("update.app_after");
    }
  } finally {
    db.close(true);
  }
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
    if (!setup) pendingMigrations(db, false);
    db.run("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA journal_size_limit = -1");
    // SQLite reads one number; newer versions of Bun refuse a buffer below 8 bytes.
    db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, new Int32Array([1, 0]));
    if (setup) migrate(db, true, installation);
    else db.run("BEGIN EXCLUSIVE; COMMIT");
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
    const existing = new Database(file, { readonly: true });
    try {
      if (versionOf(existing) > 0) {
        pendingMigrations(existing, false);
        return;
      }
    } finally {
      existing.close(true);
    }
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

const knowledgeColumns: Partial<Record<keyof Tables, readonly string[]>> = {
  knowledge_items: ["id", "project_id", "kind", "state", "version", "created_at", "confirmed_at", "attempt_id"],
  knowledge_versions: ["item_id", "version", "title", "applies_when", "body", "actor", "run_id", "step_id", "created_at"],
  knowledge_decisions: ["id", "item_id", "version", "decision", "actor", "reason", "at"],
};

function knowledgeTable<R extends { id: string }>(query: Query, name: keyof Tables, columns: readonly string[]): Table<R> {
  const identifier = name === "knowledge_versions" ? "(item_id || '/' || version)" : "id";
  const read = (row: R): R => {
    // Match the port's optional fields. A null project is an explicit global scope.
    for (const [key, value] of Object.entries(row)) {
      if (key === "actor" && typeof value === "string") Reflect.set(row, key, JSON.parse(value));
      if (value === null && key !== "project_id") Reflect.deleteProperty(row, key);
    }
    return row;
  };
  const bind = (value: unknown): SQLQueryBindings => {
    if (value === undefined || value === null) return null;
    if (typeof value === "string" || typeof value === "number") return value;
    return JSON.stringify(value);
  };
  const values = (row: R, fields: readonly string[]) => fields.map((field) => bind(Reflect.get(row, field)));
  const select = `SELECT *, ${identifier} AS id FROM ${name}`;
  const get = (id: R["id"]) => {
    const row = query<R>(`${select} WHERE ${identifier} = ?`).get(id);
    return row ? read(row) : undefined;
  };
  return {
    get,
    find(where = {}, page) {
      if (page && page.limit <= 0) return [];
      const fields = Object.entries(where).filter(([field, value]) => value !== undefined && (field === "id" || columns.includes(field)));
      const clauses = fields.map(([field]) => `${field === "id" ? identifier : field} IS ?`);
      const params = fields.map(([, value]) => bind(value));
      if (page?.next !== undefined) {
        clauses.push(`${identifier} < ?`);
        params.push(page.next);
      }
      const filter = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
      if (page) params.push(page.limit);
      return query<R>(`${select}${filter} ORDER BY id DESC${page ? " LIMIT ?" : ""}`)
        .all(...params)
        .map(read);
    },
    add: (row) => void query(`INSERT INTO ${name} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...values(row, columns)),
    replace(was, row) {
      if (was.id !== row.id) throw new Error("A row keeps its id.");
      if (!Bun.deepEquals(get(was.id), decode<R>(JSON.stringify(was)))) return false;
      const fields = columns.filter((field) => field !== "id");
      query(`UPDATE ${name} SET ${fields.map((field) => `${field} = ?`).join(", ")} WHERE ${identifier} = ?`).run(...values(row, fields), row.id);
      return true;
    },
    remove: (id) => void query(`DELETE FROM ${name} WHERE ${identifier} = ?`).run(id),
  };
}

function table<N extends keyof Tables>(query: Query, name: N, check: () => void): Table<Tables[N]> {
  check();
  type Row = Tables[N];
  const columns = knowledgeColumns[name];
  if (columns) return knowledgeTable<Row>(query, name, columns);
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
