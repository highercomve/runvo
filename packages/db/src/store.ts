import { dlopen, FFIType } from "bun:ffi";
import { constants, Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statfsSync,
  statSync,
} from "node:fs";
import { link } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type RunId, reached, type Time } from "@runvo/core";
import type {
  Job,
  Page,
  ReadTx,
  Row,
  SavedEvent,
  Store,
  Table,
  Tables,
  Taken,
  Tx,
} from "@runvo/ports";
import { replaceFile } from "./disk";

const migrationsDir = join(import.meta.dir, "migrations");

const migrations = readdirSync(migrationsDir)
  .filter((name) => /^\d{3}\.sql$/.test(name))
  .sort();

const appSchema = migrations.length;

const versionOf = (db: Database) =>
  queries(db)<{ user_version: number }>("PRAGMA user_version").get()?.user_version ?? 0;

const proposalMigration = "028.sql";

const hasTable = (db: Database, name: string) =>
  !!queries(db)("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);

function appliedMigrations(db: Database, version: number): string[] {
  if (hasTable(db, "app_migrations"))
    return queries(db)<{ name: string }>("SELECT name FROM app_migrations")
      .all()
      .map(({ name }) => name);
  // Older databases counted files. A build with 028 could have run before lower-numbered files
  // arrived.
  const proposals = hasTable(db, "pipeline_proposals");
  const chatCards = hasTable(db, "chat_cards");
  const applied = migrations
    .filter((name) => name !== proposalMigration && name !== "040.sql")
    .slice(0, version - Number(proposals) - Number(chatCards));
  if (proposals) applied.push(proposalMigration);
  if (chatCards) applied.push("040.sql");
  return applied;
}

const mib = 1024 * 1024;

type Query = <R = unknown>(
  sql: string,
) => Pick<Statement<R, SQLQueryBindings[]>, "all" | "get" | "run">;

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
        if (
          db.inTransaction &&
          error instanceof Error &&
          "code" in error &&
          error.code === "SQLITE_FULL"
        )
          db.run("ROLLBACK");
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
  const fits =
    length === header.length &&
    header.toString("latin1", 0, 15) === "SQLite format 3" &&
    header.readInt32BE(68) === markOf(installation);
  return fits
    ? undefined
    : "The app's database has no installation id or belongs to another installation.";
}

function migrate(
  db: Database,
  setup: boolean,
  installation?: string,
  beforeCommit?: () => void,
): void {
  db.run("PRAGMA recursive_triggers = ON");
  transact(
    db,
    () => {
      const version = versionOf(db);
      checkVersion(version, true);
      if (!version && (!setup || queries(db)("SELECT 1 FROM sqlite_schema LIMIT 1").get()))
        throw new Error("The database has not been set up.");
      const applied = new Set(appliedMigrations(db, version));
      db.run("CREATE TABLE IF NOT EXISTS app_migrations (name TEXT PRIMARY KEY)");
      const record = queries(db)("INSERT OR IGNORE INTO app_migrations VALUES (?)");
      for (const file of migrations) {
        if (!applied.has(file)) db.run(readFileSync(join(migrationsDir, file), "utf8"));
        record.run(file);
      }
      db.run(`PRAGMA user_version = ${appSchema}`);
      if (!setup) reached("update.app_inside");
      beforeCommit?.();
      if (setup && installation !== undefined)
        db.run(`PRAGMA application_id = ${markOf(installation)}`);
    },
    true,
  );
}

function checkVersion(version: number, allowOlder: boolean): void {
  if (version > appSchema) throw new Error("This database needs a newer version of Runvo.");
  if (version < appSchema && !allowOlder)
    throw new Error("Run ./update to update the app database.");
}

export function appVersion(file: string): number {
  const db = new Database(file, { readonly: true });
  try {
    return versionOf(db);
  } finally {
    db.close(true);
  }
}

export function sqliteVersion(): string {
  const db = new Database(":memory:");
  try {
    return (
      queries(db)<{ version: string }>("SELECT sqlite_version() AS version").get()?.version ?? ""
    );
  } finally {
    db.close(true);
  }
}

export function migrateApp(file: string, installation?: string, beforeCommit?: () => void): void {
  if (installation !== undefined) {
    const problem = storeProblem(file, installation);
    if (problem) throw new Error(problem);
  }
  const { release } = holdDatabase(file);
  let db: Database | undefined;
  try {
    db = new Database(file, { readwrite: true, create: false });
    db.run("PRAGMA synchronous = FULL");
    const version = versionOf(db);
    const applied = new Set(appliedMigrations(db, version));
    if (version !== appSchema || migrations.some((name) => !applied.has(name))) {
      reached("update.app_before");
      migrate(db, false, undefined, beforeCommit);
      reached("update.app_after");
    }
  } finally {
    try {
      db?.close(true);
    } finally {
      release();
    }
  }
}

function reserve(
  db: Database,
  file: string,
  target: number,
  startup: boolean,
  setup = false,
): void {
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
    const pages =
      query<{ freelist_count: number }>("PRAGMA freelist_count").get()?.freelist_count ?? 0;
    const pageSize = query<{ page_size: number }>("PRAGMA page_size").get()?.page_size ?? 0;
    const room = pages * pageSize;
    const walSize = startup
      ? (statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0)
      : target;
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

let flock: ((descriptor: number, mode: number) => number) | undefined;

/** One Runvo owner at a time. A snapshot helper inherits that owner’s lock until it exits. */
function holdDatabase(file: string) {
  const fd = openSync(file, "r+");
  try {
    flock ??= dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    }).symbols.flock;
    const exclusive = 2;
    const nonblocking = 4;
    if (flock(fd, exclusive | nonblocking) !== 0)
      throw Object.assign(new Error("The app database is already open."), { code: "SQLITE_BUSY" });
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  let held = true;
  return {
    fd,
    release() {
      if (!held) return;
      held = false;
      closeSync(fd);
    },
  };
}

/** Hold ownership until the stopped archive and its files have been read. */
export async function snapshotStoppedStore<T>(
  file: string,
  backup: (snapshot: (to: string) => Promise<void>) => Promise<T>,
): Promise<T> {
  const { release } = holdDatabase(file);
  try {
    return await backup(async (to) => {
      const db = new Database(file, { readwrite: true, create: false });
      try {
        closeSync(openSync(to, "wx", 0o600));
        db.run("VACUUM INTO ?", [to]);
      } finally {
        db.close(true);
      }
    });
  } finally {
    release();
  }
}

function connect(file: string, setup: boolean, target: number, installation?: string): Database {
  const db = new Database(file, { readwrite: true, create: false, strict: true });
  try {
    if (!setup) {
      const version = versionOf(db);
      checkVersion(version, false);
      const applied = new Set(appliedMigrations(db, version));
      if (migrations.some((name) => !applied.has(name)))
        throw new Error("Run ./update to update the app database.");
    }
    db.run(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA journal_size_limit = -1; PRAGMA recursive_triggers = ON",
    );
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
    const version = appVersion(file);
    if (version > 0) {
      checkVersion(version, false);
      return;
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
    if (
      !/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(field) ||
      (value !== null && !["string", "number", "boolean"].includes(typeof value))
    ) {
      complex.push([field, value]);
      continue;
    }
    const path = `'$.${field}'`;
    const column = field === "id" ? "id" : `json_extract(body, ${path})`;
    if (typeof value === "string" || typeof value === "number") {
      conditions.push(`${column} = ?`);
      if (typeof value === "number" && field !== "id")
        conditions.push(`json_type(body, ${path}) IN ('integer', 'real')`);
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
  idea_runs: ["id", "item_id", "run_id", "change_ref", "published_refs", "change_edits"],
  idea_answers: ["id", "item_id", "version", "verdict", "sentence", "at"],
  idea_merges: ["id", "at"],
  knowledge_items: [
    "id",
    "project_id",
    "kind",
    "state",
    "version",
    "created_at",
    "confirmed_at",
    "done_at",
    "attempt_id",
    "topic",
    "from_internet",
    "always_given",
    "learning_id",
  ],
  knowledge_versions: [
    "item_id",
    "version",
    "title",
    "applies_when",
    "body",
    "actor",
    "run_id",
    "step_id",
    "created_at",
    "reason",
  ],
  knowledge_sources: [
    "id",
    "item_id",
    "version",
    "kind",
    "ref",
    "web_ref",
    "at_commit",
    "quote",
    "seen_at",
  ],
  knowledge_links: ["id", "from_id", "to_id", "relation"],
  knowledge_uses: [
    "id",
    "item_id",
    "version",
    "run_id",
    "step_id",
    "attempt_id",
    "how",
    "verdict",
    "sentence",
    "feedback_at",
    "at",
    "reviewed",
  ],
  knowledge_proposals: [
    "id",
    "target_id",
    "target_version",
    "other_id",
    "other_version",
    "action",
    "reason",
    "feedback",
  ],
  knowledge_calls: ["id", "project_id", "result"],
  knowledge_decisions: ["id", "item_id", "version", "decision", "actor", "reason", "at"],
};

function knowledgeTable<R extends { id: string }>(
  query: Query,
  name: keyof Tables,
  columns: readonly string[],
): Table<R> {
  const identifier = name === "knowledge_versions" ? "(item_id || '/' || version)" : "id";
  const read = (row: R): R => {
    // Match the port's optional fields. A null project is an explicit global scope.
    for (const [key, value] of Object.entries(row)) {
      if (
        (key === "actor" ||
          key === "published_refs" ||
          key === "change_edits" ||
          key === "feedback") &&
        typeof value === "string"
      )
        Reflect.set(row, key, JSON.parse(value));
      if (value === null && key !== "project_id") Reflect.deleteProperty(row, key);
    }
    return row;
  };

  const bind = (value: unknown): SQLQueryBindings => {
    if (value === undefined || value === null) return null;
    if (typeof value === "string" || typeof value === "number") return value;
    return JSON.stringify(value);
  };
  const defaults: Record<string, unknown> =
    name === "knowledge_items" ? { topic: "", from_internet: 0, always_given: 1 } : {};
  const values = (row: R, fields: readonly string[]) =>
    fields.map((field) => bind(Reflect.get(row, field) ?? defaults[field]));
  const select = `SELECT ${columns.join(", ")}, ${identifier} AS id FROM ${name}`;
  const get = (id: R["id"]) => {
    const slash = id.lastIndexOf("/");
    const row =
      name === "knowledge_versions"
        ? query<R>(`${select} WHERE item_id = ? AND version = ?`).get(
            id.slice(0, slash),
            Number(id.slice(slash + 1)),
          )
        : query<R>(`${select} WHERE id = ?`).get(id);
    return row ? read(row) : undefined;
  };
  return {
    get,
    find(where = {}, page) {
      if (page && page.limit <= 0) return [];
      const fields = Object.entries(where).filter(
        ([field, value]) => value !== undefined && (field === "id" || columns.includes(field)),
      );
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
    add: (row) =>
      void query(
        `INSERT INTO ${name} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...values(row, columns)),
    replace(was, row) {
      if (was.id !== row.id) throw new Error("A row keeps its id.");
      const found = get(was.id);
      if (!found || !Bun.deepEquals(values(found, columns), values(was, columns))) return false;
      const fields = columns.filter((field) => field !== "id");
      query(
        `UPDATE ${name} SET ${fields.map((field) => `${field} = ?`).join(", ")} WHERE ${identifier} = ?`,
      ).run(...values(row, fields), row.id);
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
    add: (row) =>
      void query(`INSERT INTO ${name} (id, body) VALUES (?, ?)`).run(row.id, JSON.stringify(row)),
    replace(was, row) {
      if (was.id !== row.id) throw new Error("A row keeps its id.");
      if (!Bun.deepEquals(get(was.id), decode<Row>(JSON.stringify(was)))) return false;
      query(`UPDATE ${name} SET body = ? WHERE id = ?`).run(JSON.stringify(row), row.id);
      return true;
    },
    remove: (id) => void query(`DELETE FROM ${name} WHERE id = ?`).run(id),
  };
}

const commonWords = new Set(
  "a an and are as at be been but by can could did do does doing each for from had has have how i if in into is it its may me more most my no not of on one only or our out over please should so some than that the their them then there these they this those to under up use using was we were what when where which who will with would you your".split(
    " ",
  ),
);

export const unusedKnowledgePage = (
  scope: boolean,
  words: boolean,
  page: boolean,
) => `WITH page AS MATERIALIZED (
  SELECT i.id FROM knowledge_items i INDEXED BY ${scope ? "knowledge_unused_by_scope" : "knowledge_unused_everywhere"}
  WHERE ${scope ? "i.project_id IS ? AND " : ""}i.state = 'in_use'
    ${page ? "AND i.id < ?" : ""}
    AND (? IS NULL OR i.kind = ?) AND (? IS NULL OR i.topic = ? COLLATE NOCASE)
    ${words ? "AND i.id IN (SELECT item_id FROM knowledge_text WHERE knowledge_text MATCH ?)" : ""}
    AND i.unused_since <= ?
    AND (i.last_used_day IS NULL OR i.last_used_day < ? OR NOT EXISTS (
      SELECT 1 FROM knowledge_uses u WHERE u.item_id = i.id AND u.at > ?
    ))
  ORDER BY i.id DESC LIMIT ?
)
SELECT i.*, (SELECT u.at FROM knowledge_uses u WHERE u.item_id = i.id ORDER BY u.at DESC LIMIT 1) AS last_used
FROM page JOIN knowledge_items i ON i.id = page.id ORDER BY i.id DESC`;

function readTx(query: Query, check: () => void): ReadTx {
  const rows = (sql: string, ...params: SQLQueryBindings[]) =>
    query<
      Row<"knowledge_items"> & {
        last_used?: Time | null;
        last_used_day?: Time;
        unused_since?: Time;
        approved_at?: Time;
      }
    >(sql)
      .all(...params)
      .map((row) => {
        if (row.confirmed_at === null) delete row.confirmed_at;
        if (row.attempt_id === null) delete row.attempt_id;
        const { last_used_day, unused_since, approved_at, ...item } = row;
        return item;
      });
  return {
    learningRuns(project, after, through, pipeline) {
      return query<Body>(`SELECT body FROM runs INDEXED BY ${pipeline === undefined ? "learning_runs_end" : "learning_pipeline_end"} WHERE json_extract(body, '$.project') = ?
        AND json_extract(body, '$.end') > ? AND json_extract(body, '$.end') <= ?
        ${pipeline === undefined ? "" : "AND json_extract(body, '$.pipeline') = ? AND json_extract(body, '$.trust') = 'trusted'"}`)
        .all(project, after, through, ...(pipeline === undefined ? [] : [pipeline]))
        .map(({ body }) => decode<Row<"runs">>(body));
    },
    learningReviews(project, after, through) {
      const asks = query<Body>(`SELECT body FROM asks WHERE json_extract(body, '$.project') = ?
        AND json_extract(body, '$.state') = 'answered' AND json_extract(body, '$.at') > ? AND json_extract(body, '$.at') <= ?`)
        .all(project, after, through)
        .map(({ body }) => decode<Row<"asks">>(body));
      const explanations =
        query<Body>(`SELECT e.body FROM executions e CROSS JOIN runs r ON r.id = json_extract(e.body, '$.run')
        WHERE json_extract(e.body, '$.explanation.acceptedAt') > ? AND json_extract(e.body, '$.explanation.acceptedAt') <= ?
        AND json_extract(r.body, '$.project') = ?`)
          .all(after, through, project)
          .map(({ body }) => decode<Row<"executions">>(body));
      const decisionTable = table(query, "knowledge_decisions", check);
      const decisions = query<{
        id: string;
      }>(`SELECT d.id FROM knowledge_decisions d CROSS JOIN knowledge_items i ON i.id = d.item_id
        WHERE d.at > ? AND d.at <= ? AND i.project_id = ? AND d.decision IN ('approve', 'reject', 'edit')`)
        .all(after, through, project)
        .flatMap(({ id }) => decisionTable.get(id) ?? []);
      return { asks, explanations, decisions };
    },
    searchKnowledge({ words, project, kind, topic, rejected, limit, exclude, owner }) {
      const terms = [...new Set(words.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
      const matches =
        exclude === undefined
          ? terms
          : terms.filter((term) => term.length > 2 && !commonWords.has(term));
      const matchWords = matches.map((term) => JSON.stringify(term)).join(" OR ");
      if (owner) {
        if (owner.unusedBefore !== undefined) {
          if (words && !matches.length) return [];
          return rows(
            unusedKnowledgePage(owner.project !== undefined, !!words, !!owner.next),
            ...(owner.project !== undefined ? [owner.project] : []),
            ...(owner.next ? [owner.next] : []),
            kind ?? null,
            kind ?? null,
            topic ?? null,
            topic ?? null,
            ...(words ? [matchWords] : []),
            owner.unusedBefore,
            Math.floor(owner.unusedBefore / 86_400_000) * 86_400_000,
            owner.unusedBefore,
            limit,
          );
        }
        const filters = `${owner.project === undefined ? "" : "i.project_id IS ? AND "}(? IS NULL OR i.kind = ?) AND (? IS NULL OR i.topic = ? COLLATE NOCASE)
          ${owner.state ? "AND i.state = ?" : ""}`;
        const params = [
          ...(owner.project === undefined ? [] : [owner.project]),
          kind ?? null,
          kind ?? null,
          topic ?? null,
          topic ?? null,
          ...(owner.state ? [owner.state] : []),
        ];
        if (!words) {
          return rows(
            `SELECT i.* FROM knowledge_items i WHERE ${filters} AND i.state <> 'suggested'
              AND NOT EXISTS (SELECT 1 FROM knowledge_proposals p WHERE p.id = i.id)
              ${owner.next ? "AND i.id < ?" : ""} ORDER BY i.id DESC LIMIT ?`,
            ...params,
            ...(owner.next ? [owner.next] : []),
            limit,
          );
        }
        if (!matches.length) return [];
        const indexes =
          owner.state === "in_use"
            ? ["knowledge_text"]
            : owner.state
              ? ["knowledge_history_text"]
              : ["knowledge_text", "knowledge_history_text"];
        const ranked = indexes
          .map(
            (index) => `
          SELECT i.id, bm25(${index}, 0, 3, 1, 2, 4) AS score
          FROM ${index} JOIN knowledge_items i ON i.id = ${index}.item_id
          WHERE ${index} MATCH ? AND ${filters}`,
          )
          .join(" UNION ALL ");
        return rows(
          `WITH matches AS MATERIALIZED (${ranked}),
            ranked AS (SELECT id, row_number() OVER (ORDER BY score, id DESC) AS position FROM matches)
          SELECT i.* FROM ranked r JOIN knowledge_items i ON i.id = r.id
          WHERE r.position > COALESCE((SELECT position FROM ranked WHERE id = ?), 0)
          ORDER BY r.position LIMIT ?`,
          ...indexes.flatMap(() => [matchWords, ...params]),
          owner.next ?? null,
          limit,
        );
      }
      const scope =
        "(i.project_id = ? OR i.project_id IS NULL) AND (? IS NULL OR i.kind = ?) AND (? IS NULL OR i.topic = ? COLLATE NOCASE)";
      const params = [project, kind ?? null, kind ?? null, topic ?? null, topic ?? null];
      if (rejected) {
        const match = terms.length
          ? " AND (" +
            terms
              .map(() => "instr(lower(v.title || ' ' || v.body || ' ' || i.topic), ?) > 0")
              .join(" OR ") +
            ")"
          : "";
        return rows(
          `SELECT i.* FROM knowledge_items i JOIN knowledge_versions v ON v.item_id = i.id AND v.version = i.version
          WHERE i.state = 'rejected' AND NOT EXISTS (SELECT 1 FROM knowledge_proposals p WHERE p.id = i.id)
            AND ${scope}${match} ORDER BY i.id DESC LIMIT ?`,
          ...params,
          ...terms,
          limit,
        );
      }
      if (!matches.length) return [];
      return rows(
        `SELECT i.* FROM knowledge_text JOIN knowledge_items i ON i.id = knowledge_text.item_id
        WHERE knowledge_text MATCH ? AND i.state = 'in_use' AND ${scope}
          AND i.id NOT IN (SELECT value FROM json_each(?))
        ORDER BY bm25(knowledge_text, 0, 3, 1, 2, 4), i.id DESC LIMIT ?`,
        matchWords,
        ...params,
        JSON.stringify(exclude ?? []),
        limit,
      );
    },
    knowledgeVersionRuns(item) {
      return query<{ run_id: RunId }>(
        "SELECT DISTINCT run_id FROM knowledge_versions WHERE item_id = ? AND run_id IS NOT NULL",
      )
        .all(item)
        .map(({ run_id }) => run_id);
    },
    knowledgeTopics(project) {
      return query<{
        topic: string;
        count: number;
      }>(`SELECT i.topic, sum(i.state = 'in_use') AS count
        FROM knowledge_items i INDEXED BY knowledge_topic_counts WHERE ${project === undefined ? "" : "i.project_id IS ? AND "}i.topic <> '' AND i.state <> 'suggested'
        AND (i.state = 'in_use' OR NOT EXISTS (SELECT 1 FROM knowledge_proposals p WHERE p.id = i.id))
        GROUP BY i.topic`).all(...(project === undefined ? [] : [project]));
    },
    knowledgeHistory({ project, pipeline, step }) {
      type History = ReturnType<NonNullable<ReadTx["knowledgeHistory"]>>[number];
      const relevantRuns = `SELECT id, body, json_extract(body, '$.facts.compiled.pipeline.name') AS pipeline,
        json_extract(body, '$.pipeline') AS pipeline_id
        FROM runs WHERE json_extract(body, '$.project') = ?
        AND (? IS NULL OR pipeline_id = ? OR pipeline = ?)`;
      const params = [project, pipeline ?? null, pipeline ?? null, pipeline ?? null];
      const stats =
        "COUNT(*) AS runs, SUM(failed) AS failed, COUNT(ms) AS timed, COALESCE(SUM(ms), 0) AS total_ms, ROUND(AVG(ms)) AS average_ms";
      const runRows = step
        ? []
        : query<History>(`WITH relevant AS (${relevantRuns}), totals AS (
        SELECT pipeline, pipeline_id, json_extract(body, '$.state') = 'failed' AS failed,
          json_extract(body, '$.end') - json_extract(body, '$.begin') AS ms
        FROM relevant WHERE json_extract(body, '$.state') <> 'queued'
      ) SELECT pipeline, pipeline_id, ${stats} FROM totals GROUP BY pipeline_id, pipeline ORDER BY runs DESC, pipeline, pipeline_id LIMIT 10`).all(
            ...params,
          );
      const stepRows = query<History>(`WITH relevant AS (${relevantRuns}), duration AS (
        SELECT r.id, json_extract(e.body, '$.attempt') AS attempt,
          json_extract(e.body, '$.agent') AS agent,
          CASE WHEN COUNT(*) = COUNT(json_extract(e.body, '$.end')) THEN
            SUM(json_extract(e.body, '$.end') - json_extract(e.body, '$.begin')) END AS ms
        FROM relevant r JOIN executions e ON json_extract(e.body, '$.run') = r.id
        WHERE (json_extract(e.body, '$.observedRunning') = 1 OR json_extract(e.body, '$.facts.state') = 'running'
          OR (json_extract(e.body, '$.facts.state') = 'over' AND json_extract(e.body, '$.facts.ending.endedBeforeSignal') = 1))
          AND json_extract(e.body, '$.explanation') IS NULL
        GROUP BY r.id, attempt, agent
      ), totals AS (
        SELECT r.pipeline, r.pipeline_id, json_extract(a.value, '$.step') AS step, d.agent, d.ms,
          json_extract(a.value, '$.state') = 'failed' AS failed,
          COALESCE(json_extract(a.value, '$.agent.model'),
            (SELECT json_extract(s.value, '$.step.model') FROM json_each(r.body, '$.facts.compiled.steps') s
              WHERE json_extract(s.value, '$.step.id') = json_extract(a.value, '$.step')),
            CASE WHEN d.agent IS NOT NULL THEN 'default' END) AS model
        FROM duration d JOIN relevant r ON r.id = d.id JOIN json_each(r.body, '$.facts.attempts') a
          ON json_extract(a.value, '$.id') = d.attempt
        WHERE ? IS NULL OR step = ?
      ) SELECT pipeline, pipeline_id, step, agent, model, ${stats} FROM totals
        GROUP BY pipeline_id, pipeline, step, agent, model ORDER BY runs DESC, pipeline, pipeline_id, step, agent, model LIMIT 10`).all(
        ...params,
        step ?? null,
        step ?? null,
      );
      return [...runRows, ...stepRows];
    },
    ideaNumbers(pipeline, from, until) {
      type Numbers = ReturnType<NonNullable<ReadTx["ideaNumbers"]>>;
      const numbers = query<Numbers>(`WITH relevant AS MATERIALIZED (
        SELECT id, json_extract(body, '$.state') = 'succeeded' AS succeeded,
          json_extract(body, '$.end') - json_extract(body, '$.begin') AS duration
        FROM runs WHERE json_extract(body, '$.pipeline') = ?
        AND json_extract(body, '$.begin') >= ? AND json_extract(body, '$.begin') < ?
        AND json_extract(body, '$.state') IN ('succeeded', 'failed', 'stopped', 'interrupted')
      ), timed AS (
        SELECT duration, row_number() OVER (ORDER BY duration) AS position, count(*) OVER () AS total
        FROM relevant WHERE duration >= 0
      )
      SELECT count(*) AS runs, coalesce(sum(succeeded), 0) AS succeeded,
        (SELECT avg(duration) FROM timed WHERE position IN ((total + 1) / 2, (total + 2) / 2)) AS medianMs,
        count(*) FILTER (WHERE EXISTS (
          -- Strip the outer id's affinity so SQLite can use the expression index on asks.
          SELECT 1 FROM asks WHERE json_extract(body, '$.run') = +relevant.id
          AND (json_extract(body, '$.kind') IN ('approval', 'question', 'permission', 'work_limit', 'finish', 'sign_in', 'quota_switch', 'unclear')
            OR (json_extract(body, '$.kind') = 'model_pick' AND json_extract(body, '$.until') IS NULL))
        )) AS neededPerson
      FROM relevant`).get(pipeline, from, until);
      if (!numbers) throw new Error("Run comparison is missing.");
      return numbers;
    },
    knowledgeDue(project, cutoff) {
      return rows(
        `SELECT i.* FROM knowledge_items i WHERE (? IS NULL OR i.project_id = ? OR i.project_id IS NULL)
        AND i.state = 'in_use' AND i.from_internet = 1 AND coalesce(i.confirmed_at, i.created_at) <= ?`,
        project ?? null,
        project ?? null,
        cutoff,
      );
    },
    table<N extends keyof Tables>(name: N) {
      const { get, find } = table(query, name, check);
      return { get, find };
    },
    events: {
      last: () =>
        query<{ number: number }>("SELECT COALESCE(MAX(number), 0) AS number FROM events").get()
          ?.number ?? 0,
      after: (number, limit) =>
        query<Body & { number: number }>(
          "SELECT number, body FROM events WHERE number > ? ORDER BY number LIMIT ?",
        )
          .all(number, Math.max(0, limit))
          .map((row) => ({ ...decode<Omit<SavedEvent, "number">>(row.body), number: row.number })),
    },
  };
}

function jobs(query: Query): Tx["jobs"] {
  const add: Tx["jobs"]["add"] = (job) => {
    query(
      "INSERT INTO jobs (key, body, due) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE key = ? AND lease IS NULL)",
    ).run(job.key, JSON.stringify(job), job.notBefore ?? 0, job.key);
  };
  return {
    add,
    wake(job) {
      query("UPDATE jobs SET due = MIN(due, ?) WHERE key = ? AND lease IS NULL").run(
        job.notBefore ?? 0,
        job.key,
      );
      add(job);
    },
    take(now, seconds): Taken | undefined {
      const job = query<JobRow>(
        "SELECT id, body, due, tries FROM jobs WHERE due <= ? AND until <= ? ORDER BY id LIMIT 1",
      ).get(now, now);
      if (!job) return;
      const tries = job.tries + 1;
      const lease = String(tries);
      query("UPDATE jobs SET lease = ?, until = ?, tries = ? WHERE id = ?").run(
        lease,
        now + seconds * 1000,
        tries,
        job.id,
      );
      const body = decode<Job>(job.body);
      return {
        ...body,
        ...(body.notBefore !== undefined || job.due !== 0 ? { notBefore: job.due } : {}),
        id: String(job.id),
        lease,
        tries,
      };
    },
    done: (id, lease) =>
      query("DELETE FROM jobs WHERE id = ? AND lease = ?").run(id, lease).changes === 1,
    again: (id, lease, at) =>
      query(
        "UPDATE jobs SET lease = NULL, until = 0, due = ?, body = json_set(body, '$.notBefore', ?) WHERE id = ? AND lease = ?",
      ).run(at, at, id, lease).changes === 1,
  };
}

function changeTx(query: Query, check: () => void): Tx {
  const read = readTx(query, check);
  return {
    ...read,
    table: (name) => table(query, name, check),
    events: {
      ...read.events,
      add(event) {
        const { lastInsertRowid } = query("INSERT INTO events (body) VALUES (?)").run(
          JSON.stringify(event),
        );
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

export function openStore(
  database: string,
  target = 256 * mib,
  installation?: string,
): Store & { snapshotForBackup(to: string, budget?: number): Promise<void> } {
  if (installation !== undefined) {
    const problem = storeProblem(database, installation);
    if (problem) throw new Error(problem);
  }
  const file = realpathSync(database);
  const { fd: ownerFd, release } = holdDatabase(file);
  let db: Database;
  try {
    db = connect(file, false, target);
  } catch (error) {
    release();
    throw error;
  }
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
    async snapshotForBackup(to, budget) {
      outside();
      closeSync(openSync(to, "wx", 0o600));
      const vacuum = `
        import { Database } from "bun:sqlite";
        const db = new Database(Bun.argv[1], { readonly: true, create: false });
        try {
          db.run("PRAGMA busy_timeout=3000");
          db.run("VACUUM INTO ?", [Bun.argv[2]]);
        } finally { db.close(true); }
      `;
      const bun = [process.execPath, "--smol", "-e", vacuum, "--", file, to];
      // The limit applies to SQLite’s output even if committed app data grows during backup.
      const command = 'ulimit -f "$1" && shift && exec "$@"';
      const child = Bun.spawn(
        budget === undefined
          ? bun
          : ["bash", "-c", command, "snapshot", String(Math.floor(budget / 1024)), ...bun],
        {
          stdin: ownerFd,
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      const [code, problem] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      if (code === 0) return;
      if (child.signalCode === "SIGXFSZ" || /disk is full|disk I[/]O error/i.test(problem))
        throw new Error("The disk does not have enough free space for the database snapshot.");
      throw new Error("Could not take a snapshot of the app database.");
    },
    async snapshot(to) {
      outside();
      const target = join(realpathSync(dirname(to)), basename(to));
      const vacant = () => {
        if (
          ["", "-wal", "-shm", "-journal"].some((suffix) =>
            lstatSync(target + suffix, { throwIfNoEntry: false }),
          )
        ) {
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
      try {
        db.close(true);
      } finally {
        release();
        listeners.clear();
      }
    },
  };
}

function syncAnswer<T>(answer: T): T {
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
}
