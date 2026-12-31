import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { type Ending, type ExecutionId, reached, type Time } from "@runvo/core";
import type { Journal, JournalRow, RunnerSettings } from "../interfaces";

/** How an execution ended, as it is kept in `outcome`. */
export type Outcome = {
  ending?: Ending;
  why?: string;
  log: "complete" | "lost";
  result: "complete" | "lost" | "none";
  spool?: "complete" | "lost";
  filesUnsafe?: true;
};

/** A row with what the runner must still know after a crash. Never a secret's value. */
export type Entry = JournalRow & {
  owner?: string;
  /** `secret/<id>/<version>` and `login/<id>`, for `block`. */
  uses?: string[];
  loginFolder?: string;
  toolFolder?: string;
  toolLogin?: string;
  toolFolders?: { id: string; folder: string }[];
  toolHost?: string;
  renewingTools?: { tool: string; folder: string; digest: string }[];
  agent?: true;
  checkoutMissing?: true;
  diskMb?: number;
  explainerDiskMb?: number;
  skills?: string;
  memories?: string;
  cli?: string;
  signIn?: true;
  signInMethod?: "device" | "token";
  signedInAt?: Time;
  signInRestartedAt?: Time;
  cliQuestion?: true;
  imageCheck?: true;
  imageCheckExit?: number;
  discardLogin?: true;
  session?: ExecutionId;
  conversation?: import("@runvo/core").ConversationId;
  /** After this the runner ends it. Not set where the shim counts. */
  seconds?: number;
  logMb?: number;
  sentAt?: Time;
  /** Docker as it was when the script was last seen running. */
  witness?: string;
  ran?: boolean;
  /** Why it was fenced. */
  reason?: string;
  couldntCheck?: true;
  /** Fenced because nobody knows whether it started. */
  doubt?: boolean;
  /** Docker answered the `start` with this reason. */
  refused?: boolean;
  signalled?: boolean;
  logBegins?: Time;
  logLost?: boolean;
  /** Why lines may be missing, for a person. */
  logGap?: string;
  scratchCleared?: true;
  cleaned?: boolean;
};

export interface RunnerJournal extends Journal {
  row(execution: ExecutionId): Entry | undefined;
  write(row: Entry): void;
  open(): Entry[];
  withKey(key: string): Entry | undefined;
  /** Every row whose containers and network aren't cleaned up yet. */
  uncleaned(): Entry[];
  agentRows?(): Entry[];
  /** Small facts that count for good: epochs, start keys, the lock, blocks. */
  noted(name: string): string | undefined;
  note(name: string, value: string): void;
  /** All or nothing. */
  together(work: () => void): void;
  /** Enough free room inside the file for new work. */
  hasRoom(): boolean;
}

const MB = 1024 * 1024;
const ROOM_MB = 64;

function free(db: Database): number {
  using asked = db.prepare<{ bytes: number }, []>(
    "select freelist_count * page_size as bytes from pragma_freelist_count, pragma_page_size",
  );
  return asked.get()?.bytes ?? 0;
}

const migrationsDir = join(import.meta.dir, "migrations");

const migrations = existsSync(migrationsDir)
  ? readdirSync(migrationsDir)
      .filter((name) => /^\d{3}\.sql$/.test(name))
      .sort()
  : [];

const runnerSchema = migrations.length;

function schemaOf(db: Database): number {
  using query = db.prepare<{ user_version: number }, []>("PRAGMA user_version");
  return query.get()?.user_version ?? 0;
}

function bringJournalUpToDate(db: Database, updating = false): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    // Additive migrations leave older runner versions able to use the journal.
    for (const file of migrations.slice(schemaOf(db)))
      db.exec(readFileSync(join(migrationsDir, file), "utf8"));
    if (schemaOf(db) < runnerSchema) db.exec(`PRAGMA user_version = ${runnerSchema}`);
    if (updating) reached("update.runner_inside");
    db.exec("COMMIT");
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function runnerVersion(file: string): number {
  const db = new Database(file, { readonly: true });
  try {
    return schemaOf(db);
  } finally {
    db.close(true);
  }
}

export function migrateJournal(settings: Pick<RunnerSettings, "database" | "installation">): void {
  const problem = journalProblem(settings);
  if (problem) throw new Error(problem);
  const db = openDatabase(settings.database, false);
  try {
    if (schemaOf(db) < runnerSchema) {
      reached("update.runner_before");
      bringJournalUpToDate(db, true);
      reached("update.runner_after");
    }
  } finally {
    db.close(true);
  }
}

function openDatabase(file: string, create: boolean): Database {
  const db = new Database(file, { readwrite: true, create });
  db.exec("pragma locking_mode = exclusive; pragma journal_mode = wal; pragma synchronous = full");
  return db;
}

/**
 * Room inside the file and its write-ahead log, so that a Stop can be written on a full disk
 * (CONTRACTS 6). At least a little is written each time, since the log starts empty.
 */
function makeRoom(db: Database, mb: number): void {
  try {
    db.exec("delete from room");
    const pieces = Math.max(Math.ceil(mb / 8), Math.ceil(mb - free(db) / MB));
    db.run(
      "with recursive piece (n) as (select 1 union all select n + 1 from piece where n < ?) insert into room (x) select zeroblob(?) from piece",
      [pieces, MB],
    );
    db.exec("delete from room");
  } catch {
    // The disk is full. What room there is must do; `hasRoom` tells.
  }
}

/**
 * In the header of the file, where a plain read finds it: SQLite can't open a file without touching
 * what lies beside it.
 */
const markOf = (installation: string): number => Bun.hash.crc32(installation) | 0;

/** Why this isn't the journal of this installation, if so. Writes nothing. */
export function journalProblem({
  database,
  installation,
}: Pick<RunnerSettings, "database" | "installation">): string | undefined {
  if (!existsSync(database)) return "The runner's database is missing.";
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
    : "The runner's database has no installation id or belongs to another installation.";
}

/**
 * Only `./setup` creates `runner.db`; opening one that is missing is a problem, not a new one. A
 * finished one is left as it is.
 */
export function createJournal(file: string, installation: string, roomMb = ROOM_MB): void {
  if (existsSync(file)) return;
  const unfinished = `${file}.new`;
  for (const end of ["", "-wal", "-shm"]) rmSync(unfinished + end, { force: true });
  const db = openDatabase(unfinished, true);
  db.exec(`create table executions (execution text primary key, key text not null unique, epoch integer not null, state text not null, container text, outcome text, cleaned integer not null, more text not null);
    create index open_executions on executions (execution) where outcome is null;
    create index uncleaned_executions on executions (execution) where cleaned = 0;
    create table notes (name text primary key, value text not null);
    create table room (x blob);
    pragma application_id = ${markOf(installation)}`);
  db.run("insert into notes (name, value) values ('installation', ?)", [installation]);
  bringJournalUpToDate(db);
  makeRoom(db, roomMb);
  db.close(true);
  renameSync(unfinished, file);
}

type Stored = {
  execution: ExecutionId;
  key: string;
  epoch: number;
  state: JournalRow["state"];
  container: string | null;
  outcome: string | null;
  cleaned: number;
  more: string;
};

const read = (stored: Stored): Entry => ({
  ...JSON.parse(stored.more),
  execution: stored.execution,
  key: stored.key,
  epoch: stored.epoch,
  state: stored.state,
  cleaned: stored.cleaned === 1,
  ...(stored.container !== null && { containerId: stored.container }),
  ...(stored.outcome !== null && { outcome: stored.outcome }),
});

export function makeJournal(
  settings: Pick<RunnerSettings, "database" | "installation">,
  roomMb = ROOM_MB,
): RunnerJournal {
  const problem = journalProblem(settings);
  if (problem) throw new Error(problem);
  if (runnerVersion(settings.database) < runnerSchema)
    throw new Error("Run ./update to update the runner database.");
  const db = openDatabase(settings.database, false);
  makeRoom(db, roomMb);
  const one = (where: string, value: string) => {
    const stored = db
      .query<Stored, [string]>(`select * from executions where ${where} = ?`)
      .get(value);
    return stored ? read(stored) : undefined;
  };

  const all = (where: string) =>
    db.query<Stored, []>(`select * from executions where ${where}`).all().map(read);

  const noted = (name: string) =>
    db.query<{ value: string }, [string]>("select value from notes where name = ?").get(name)
      ?.value;
  return {
    row: (execution) => one("execution", execution),
    withKey: (key) => one("key", key),
    open: () => all("outcome is null"),
    uncleaned: () => all("cleaned = 0"),
    agentRows: () =>
      all(
        "json_extract(more, '$.signIn') = 1 OR json_extract(more, '$.session') IS NOT NULL OR (cleaned = 0 AND json_extract(more, '$.renewingTools') IS NOT NULL)",
      ),
    write({ execution, key, epoch, state, containerId, outcome, cleaned, ...more }) {
      db.query(
        "insert into executions (execution, key, epoch, state, container, outcome, cleaned, more) values (?, ?, ?, ?, ?, ?, ?, ?) on conflict(execution) do update set key = excluded.key, epoch = excluded.epoch, state = excluded.state, container = excluded.container, outcome = excluded.outcome, cleaned = excluded.cleaned, more = excluded.more",
      ).run(
        execution,
        key,
        epoch,
        state,
        containerId ?? null,
        outcome ?? null,
        cleaned ? 1 : 0,
        JSON.stringify(more),
      );
    },
    noted,
    note: (name, value) =>
      void db.query("insert or replace into notes (name, value) values (?, ?)").run(name, value),
    epoch: (owner) => Number(noted(`epoch/${owner}`) ?? 0),
    together: (work) => db.transaction(work)(),
    hasRoom: () => free(db) > (roomMb * MB) / 4,
  };
}

/**
 * Notes when the log began, and says whether it still begins there. `at`: the time of our marker,
 * or nothing if Docker has thrown it away.
 */
export function isWhole(
  journal: RunnerJournal,
  execution: ExecutionId,
  at: Time | undefined,
): boolean {
  const row = journal.row(execution);
  if (!row || at === undefined) return false;
  if (row.logBegins === undefined) journal.write({ ...row, logBegins: at });
  return (row.logBegins ?? at) === at;
}

/**
 * The row after somebody forbade it to start or to go on. What is over or was forbidden before
 * stays as it is.
 */
export function fenced(row: Entry, reason: string, couldntCheck?: true): Entry {
  if (row.outcome !== undefined || row.state === "fenced_started") return row;
  if (row.state === "start_sent") return { ...row, state: "fenced_started", reason };
  return {
    ...row,
    state: "fenced_never",
    reason,
    couldntCheck,
    outcome: written({ why: reason, log: "complete", result: "none" }),
  };
}

export const written = (outcome: Outcome): string => JSON.stringify(outcome);

export const outcomeOf = (row: Entry): Outcome | undefined =>
  row.outcome === undefined ? undefined : JSON.parse(row.outcome);
