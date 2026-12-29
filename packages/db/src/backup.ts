import { Database } from "bun:sqlite";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { ok, type Result, refuse, type Time } from "@runvo/core";
import type { Recovery, SealedMaster } from "./recovery";
import { readRecoveryKey } from "./recovery";
import { migrateApp } from "./store";

/** Format header for Runvo backup v2. */
export const BACKUP_MAGIC = "RUNVO-BACKUP-2\n";
export const BACKUP_FORMAT_VERSION = 2;
const MAGIC_BYTES = Buffer.from(BACKUP_MAGIC, "utf8");
const MAX_HEADER_BYTES = 4 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024 * 1024;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
const KNOWN_KINDS = new Set<BackupEntryKind>(["db", "file", "log", "log_position"]);
const UNFINISHED_RUN_STATES = new Set(["queued", "running", "waiting"]);
const UNFINISHED_ATTEMPT_STATES = new Set(["pending", "starting", "running", "waiting_input", "collecting", "lost"]);

export type BackupEntryKind = "db" | "file" | "log" | "log_position";

export type BackupEntry = {
  kind: BackupEntryKind;
  name: string;
  size: number;
  sha256: string;
};

export type BackupManifest = {
  kind: "manifest";
  version: number;
  createdAt: Time;
  installation?: string;
  hooksEnabled?: boolean;
  originals: string[];
  files: BackupEntry[];
  missing?: string[];
  sealed: boolean;
  hmac?: string;
};

export type CreateBackupOptions = {
  /** Destination file path (written via temp file + fsync + rename). */
  to: string;
  /** Consistent SQLite snapshot path (created via `store.snapshot` before calling, or pass `snapshot`). */
  snapshot: (to: string) => Promise<void>;
  /** Folder holding `files/` (artifacts, published files). */
  filesDir: string;
  /** Folder holding `logs/` (execution logs and `.position` files). */
  logsDir: string;
  /** Optional folder holding the keys volume (`/keys`). Only `seal` is ever read; never copied into the backup. */
  keysDir?: string;
  /** Current installation id, if known. */
  installation?: string;
  hooksEnabled?: boolean;
  /** Creation time in ms. */
  now?: Time;
  /** Optional hook called during backup so tests can simulate concurrent writes or kills. */
  onPhase?: (phase: "snapshot" | "files" | "logs" | "manifest" | "rename") => void | Promise<void>;
};

export type CreateBackupResult = {
  path: string;
  size: number;
  sealed: boolean;
  manifest: BackupManifest;
};

export type VerifyBackupOptions = {
  /** Recovery key text (`RUNVO-...`), if the owner supplied it. */
  recoveryKey?: string;
  /** Allow an unsealed backup (or a sealed backup without the recovery key) without refusing. */
  allowUnsealed?: boolean;
  /** Maximum allowed size for a single entry in bytes. */
  maxFileBytes?: number;
  /** Optional folder to extract verified entries into (must already exist and be empty). */
  extractTo?: string;
};

export type VerifyBackupResult = {
  manifest: BackupManifest;
  /** Whether the backup seal was verified with the supplied recovery key. */
  sealVerified: boolean;
  /** Warning when the backup is unsealed or checked without the recovery key. */
  warning?: string;
  recovery?: Recovery;
};

export type RestoreStoreOptions = {
  /** Path to the restored `app.db` file inside the new installation's app volume. */
  database: string;
  /** New installation id. */
  installation: string;
  /** Path to the new installation's keys volume (`/keys`). */
  keysDir: string;
  /** Verified backup manifest. */
  manifest: BackupManifest;
  /** Recovery key object if the owner supplied it. */
  recovery?: Recovery;
  /** Current time in ms. */
  now: Time;
  /** Optional test hook after opening/migrating and before committing. */
  onPhase?: (phase: "migrated" | "keys_written" | "before_commit" | "committed") => void;
};

export type RestoreStoreResult = {
  originals: string[];
  recoveryMissing: boolean;
};

type PartHeader = { kind: BackupEntryKind; name: string; size: number };

function syncDir(folder: string): void {
  const fd = openSync(folder, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function cleanupBackupTemps(folder: string): void {
  if (!existsSync(folder)) return;
  for (const name of readdirSync(folder)) {
    if (!/^\.snapshot-[A-Za-z0-9-]+\.db(?:-wal|-shm|-journal|\.clean)?$/.test(name) && !/^\.runvo-backup-[A-Za-z0-9.-]+\.tmp$/.test(name)) continue;
    rmSync(join(folder, name), { force: true });
  }
}

function writeFileAtomic(target: string, data: Uint8Array, mode = 0o600): void {
  const folder = dirname(target);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temp = join(folder, `.${target.split("/").pop() ?? "file"}.${randomBytes(8).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", mode);
    let written = 0;
    while (written < data.byteLength) {
      written += writeSync(fd, data, written, data.byteLength - written);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
    syncDir(folder);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      // ignore missing temp
    }
    throw error;
  }
}

function safeName(name: string): boolean {
  if (!SAFE_NAME.test(name)) return false;
  if (name.includes("..") || name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  return true;
}

function canonicalManifestBody(manifest: Omit<BackupManifest, "hmac">): string {
  return JSON.stringify({
    kind: manifest.kind,
    version: manifest.version,
    createdAt: manifest.createdAt,
    ...(manifest.installation !== undefined ? { installation: manifest.installation } : {}),
    ...(manifest.hooksEnabled !== undefined && { hooksEnabled: manifest.hooksEnabled }),
    originals: manifest.originals,
    files: manifest.files,
    ...(manifest.missing ? { missing: manifest.missing } : {}),
    sealed: manifest.sealed,
  });
}

function computeSealHmac(manifest: Omit<BackupManifest, "hmac">, sealKey: Uint8Array): string {
  return createHmac("sha256", sealKey).update(canonicalManifestBody(manifest)).digest("hex");
}

async function writeChunk(stream: NodeJS.WritableStream, chunk: Uint8Array): Promise<void> {
  if (stream.write(chunk)) return;
  await new Promise<void>((resolveWrite, rejectWrite) => {
    const onDrain = () => {
      stream.removeListener("error", onError);
      resolveWrite();
    };
    const onError = (err: Error) => {
      stream.removeListener("drain", onDrain);
      rejectWrite(err);
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
  });
}

async function writeFrameHeader(stream: NodeJS.WritableStream, header: object): Promise<void> {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(json.byteLength, 0);
  await writeChunk(stream, len);
  await writeChunk(stream, json);
}

async function streamFilePart(out: NodeJS.WritableStream, kind: BackupEntryKind, name: string, filePath: string, size: number): Promise<BackupEntry> {
  await writeFrameHeader(out, { kind, name, size } satisfies PartHeader);
  const hash = createHash("sha256");
  let written = 0;
  for await (const chunk of createReadStream(filePath)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = size - written;
    if (remaining <= 0) break;
    const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
    hash.update(slice);
    await writeChunk(out, slice);
    written += slice.byteLength;
  }
  if (written !== size) throw new Error(`File "${name}" changed size while creating the backup.`);
  return { kind, name, size: written, sha256: hash.digest("hex") };
}

async function streamBytesPart(out: NodeJS.WritableStream, kind: BackupEntryKind, name: string, data: Uint8Array): Promise<BackupEntry> {
  await writeFrameHeader(out, { kind, name, size: data.byteLength } satisfies PartHeader);
  const hash = createHash("sha256");
  hash.update(data);
  if (data.byteLength > 0) await writeChunk(out, data);
  return { kind, name, size: data.byteLength, sha256: hash.digest("hex") };
}

/** Measures the exact byte length of the first `position` newline-delimited log records. */
async function measureLogPrefix(filePath: string, position: number): Promise<number> {
  if (position <= 0) return 0;
  let lines = 0;
  let offset = 0;
  for await (const chunk of createReadStream(filePath)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < buf.byteLength) {
      const nl = buf.indexOf(10, start);
      if (nl === -1) {
        offset += buf.byteLength - start;
        break;
      }
      offset += nl - start + 1;
      lines++;
      if (lines === position) return offset;
      start = nl + 1;
    }
  }
  throw new Error(`Log file "${filePath}" is shorter than position ${position} in the snapshot.`);
}

function readJsonRow<T>(db: Database, table: string, id: string): T | undefined {
  const stmt = db.prepare<{ body: string }, [string]>(`SELECT body FROM ${table} WHERE id = ?`);
  try {
    const row = stmt.get(id);
    if (!row) return undefined;
    return JSON.parse(row.body) as T;
  } finally {
    stmt.finalize();
  }
}

function readAllJsonRows<T>(db: Database, table: string): T[] {
  const stmt = db.prepare<{ body: string }, []>(`SELECT body FROM ${table} ORDER BY id ASC`);
  try {
    return stmt.all().map((r) => JSON.parse(r.body) as T);
  } finally {
    stmt.finalize();
  }
}

function tableExists(db: Database, name: string): boolean {
  const stmt = db.prepare<{ name: string }, [string]>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?");
  try {
    return Boolean(stmt.get(name));
  } finally {
    stmt.finalize();
  }
}

function readSealKeyIfConfirmed(db: Database, keysDir?: string): Buffer | undefined {
  if (!keysDir) return undefined;
  const recovery = readJsonRow<{ value?: { confirmedAt?: number } }>(db, "settings", "recovery")?.value;
  if (!recovery || typeof recovery.confirmedAt !== "number") return undefined;
  const sealPath = join(keysDir, "seal");
  if (!existsSync(sealPath)) return undefined;
  const key = readFileSync(sealPath);
  const hash = readJsonRow<{ value?: string }>(db, "settings", "seal_hash")?.value;
  return key.byteLength === 32 && (hash === undefined || createHash("sha256").update(key).digest("hex") === hash) ? key : undefined;
}

/**
 * Streams a complete backup file to `options.to`:
 * 1. Consistent snapshot of `app.db`
 * 2. Every non-deleted artifact and published generation file present on disk
 * 3. Every non-deleted execution log truncated to its exact snapshot `position`
 * 4. Manifest with SHA-256 and size of every part, optionally HMAC-sealed with `keys/seal`
 *
 * Writes to a temp file beside `options.to` and atomically renames after fsync.
 */
export async function createBackup(options: CreateBackupOptions): Promise<CreateBackupResult> {
  const target = resolve(options.to);
  const folder = dirname(target);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stamp = randomBytes(8).toString("hex");
  const tmpArchive = join(folder, `.${target.split("/").pop() ?? "backup"}.${stamp}.tmp`);
  const tmpDb = join(folder, `.snapshot-${stamp}.db`);

  let sealKey: Buffer | undefined;
  const files: BackupEntry[] = [];
  const missing: string[] = [];
  const createdAt = options.now ?? Date.now();
  let originals: string[] = [];

  try {
    await options.onPhase?.("snapshot");
    await options.snapshot(tmpDb);

    // Strip credentials before the database becomes an archive part. VACUUM removes
    // their bytes from SQLite free pages as well as their rows.
    const cleanDb = `${tmpDb}.clean`;
    const privateDb = new Database(tmpDb, { readwrite: true, strict: true });
    try {
      privateDb.run("DELETE FROM sessions");
      if (tableExists(privateDb, "push_subscriptions")) privateDb.run("UPDATE push_subscriptions SET body = json_set(body, '$.session', '')");
      // An update backs up the old database, which may not have these yet.
      for (const table of ["api_keys", "logins"]) if (tableExists(privateDb, table)) privateDb.run(`DELETE FROM ${table}`);
      if (tableExists(privateDb, "tool_logins"))
        privateDb.run("UPDATE tool_logins SET body = json_set(json_remove(body, '$.folder', '$.madeBy', '$.signIn', '$.test', '$.problem'), '$.enabled', json('false'))");
      privateDb.run("DELETE FROM settings WHERE id = 'setup_code'");
      const vacuum = privateDb.prepare("VACUUM INTO ?");
      try {
        vacuum.run(cleanDb);
      } finally {
        vacuum.finalize();
      }
    } finally {
      privateDb.close(true);
    }
    unlinkSync(tmpDb);
    renameSync(cleanDb, tmpDb);

    const snap = new Database(tmpDb, { readonly: true, strict: true });
    let artifacts: { id: string; removedAt?: number; deleted?: true }[] = [];
    let generations: { id: string; state: string }[] = [];
    let executions: { id: string; position: number; logDeleted?: true }[] = [];
    try {
      const savedOriginals = readJsonRow<{ value?: unknown }>(snap, "settings", "originals")?.value;
      if (Array.isArray(savedOriginals) && savedOriginals.every((x) => typeof x === "string")) {
        originals = [...savedOriginals];
      }
      if (options.installation && !originals.includes(options.installation)) {
        originals.push(options.installation);
      }
      sealKey = readSealKeyIfConfirmed(snap, options.keysDir);
      artifacts = readAllJsonRows(snap, "artifacts");
      generations = readAllJsonRows(snap, "generations");
      executions = readAllJsonRows(snap, "executions");
    } finally {
      snap.close(true);
    }

    const out = createWriteStream(tmpArchive, { mode: 0o600, flags: "wx" });
    const outDone = finished(out);
    void outDone.catch(() => {});

    let manifest: BackupManifest | undefined;
    try {
      await writeChunk(out, MAGIC_BYTES);

      // 1. Database snapshot
      const dbSize = lstatSync(tmpDb).size;
      files.push(await streamFilePart(out, "db", "app.db", tmpDb, dbSize));

      // 2. Files (artifacts + published generations present in filesDir; never workspaces)
      await options.onPhase?.("files");
      const seenFiles = new Set<string>();
      for (const art of artifacts) {
        if (art.deleted) continue;
        if (!safeName(art.id) || seenFiles.has(art.id)) continue;
        const p = join(options.filesDir, art.id);
        if (!existsSync(p)) {
          if (art.removedAt === undefined) missing.push(art.id);
          continue;
        }
        const stat = lstatSync(p);
        if (!stat.isFile()) throw new Error(`Artifact path "${art.id}" is not a regular file.`);
        seenFiles.add(art.id);
        files.push(await streamFilePart(out, "file", art.id, p, stat.size));
      }
      for (const gen of generations) {
        if (gen.state !== "published" && gen.state !== "publishing") continue;
        if (!safeName(gen.id) || seenFiles.has(gen.id)) continue;
        const p = join(options.filesDir, gen.id);
        if (!existsSync(p)) continue;
        const stat = lstatSync(p);
        if (!stat.isFile()) continue;
        seenFiles.add(gen.id);
        files.push(await streamFilePart(out, "file", gen.id, p, stat.size));
      }

      // 3. Execution logs, exactly up to `execution.position` from the snapshot
      await options.onPhase?.("logs");
      for (const ex of executions) {
        if (ex.logDeleted) continue;
        if (!safeName(ex.id)) continue;
        const position = Number.isSafeInteger(ex.position) && ex.position >= 0 ? ex.position : 0;
        const logPath = join(options.logsDir, ex.id);
        if (position === 0) {
          files.push(await streamBytesPart(out, "log", ex.id, Buffer.alloc(0)));
        } else {
          if (!existsSync(logPath)) {
            missing.push(ex.id);
            continue;
          }
          const stat = lstatSync(logPath);
          if (!stat.isFile()) throw new Error(`Log path "${ex.id}" is not a regular file.`);
          const prefixBytes = await measureLogPrefix(logPath, position);
          files.push(await streamFilePart(out, "log", ex.id, logPath, prefixBytes));
        }
        files.push(await streamBytesPart(out, "log_position", `${ex.id}.position`, Buffer.from(`${position}\n`, "utf8")));
      }

      // 4. Manifest at the end
      await options.onPhase?.("manifest");
      const unsigned: Omit<BackupManifest, "hmac"> = {
        kind: "manifest",
        version: BACKUP_FORMAT_VERSION,
        createdAt,
        ...(options.installation !== undefined ? { installation: options.installation } : {}),
        ...(options.hooksEnabled !== undefined && { hooksEnabled: options.hooksEnabled }),
        originals,
        files,
        ...(missing.length ? { missing } : {}),
        sealed: sealKey !== undefined,
      };
      manifest = sealKey ? { ...unsigned, hmac: computeSealHmac(unsigned, sealKey) } : unsigned;
      await writeFrameHeader(out, manifest);

      // End marker (uint32 BE 0)
      await writeChunk(out, Buffer.alloc(4));
      await writeChunk(out, createHash("sha256").update(JSON.stringify(manifest)).digest());

      out.end();
      await outDone;
    } catch (error) {
      out.destroy();
      await outDone.catch(() => {});
      throw error;
    }

    // Fsync archive before atomic rename
    const fd = openSync(tmpArchive, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const finalSize = lstatSync(tmpArchive).size;
    await options.onPhase?.("rename");
    renameSync(tmpArchive, target);
    syncDir(folder);

    if (!manifest) throw new Error("Backup manifest was not written.");
    return { path: target, size: finalSize, sealed: sealKey !== undefined, manifest };
  } catch (error) {
    try {
      unlinkSync(tmpArchive);
    } catch {
      // ignore missing temp archive
    }
    throw error;
  } finally {
    for (const suffix of ["", ".clean", "-wal", "-shm", "-journal"]) {
      try {
        unlinkSync(tmpDb + suffix);
      } catch {
        // ignore missing temp db
      }
    }
  }
}

class StreamReader {
  private readonly fd: number;
  private pos = 0;
  private readonly totalSize: number;

  constructor(filePath: string) {
    const stat = lstatSync(filePath);
    if (!stat.isFile()) throw new Error("Backup path is not a regular file.");
    this.fd = openSync(filePath, "r");
    this.totalSize = stat.size;
  }

  get remaining(): number {
    return this.totalSize - this.pos;
  }

  readExact(length: number): Buffer {
    if (length < 0 || length > this.remaining) {
      throw new Error("The backup file is truncated.");
    }
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(this.fd, buf, read, length - read, this.pos + read);
      if (n === 0) throw new Error("The backup file is truncated.");
      read += n;
    }
    this.pos += length;
    return buf;
  }

  streamTo(length: number, destPath?: string): { sha256: string; size: number } {
    if (length < 0 || length > this.remaining) {
      throw new Error("The backup file is truncated.");
    }
    const hash = createHash("sha256");
    const outFd = destPath ? openSync(destPath, "wx", 0o600) : undefined;
    const chunkBuf = Buffer.alloc(Math.min(64 * 1024, Math.max(1, length)));
    let left = length;
    try {
      while (left > 0) {
        const want = Math.min(chunkBuf.byteLength, left);
        const n = readSync(this.fd, chunkBuf, 0, want, this.pos);
        if (n === 0) throw new Error("The backup file is truncated.");
        const slice = chunkBuf.subarray(0, n);
        hash.update(slice);
        if (outFd !== undefined) {
          let w = 0;
          while (w < n) w += writeSync(outFd, slice, w, n - w);
        }
        this.pos += n;
        left -= n;
      }
      if (outFd !== undefined) fsyncSync(outFd);
    } finally {
      if (outFd !== undefined) closeSync(outFd);
    }
    return { sha256: hash.digest("hex"), size: length };
  }

  close(): void {
    closeSync(this.fd);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function destPathFor(extractTo: string, kind: BackupEntryKind, name: string): string {
  if (!safeName(name)) throw new Error(`Invalid entry name "${name}" in backup.`);
  if (kind === "db") {
    if (name !== "app.db") throw new Error("Database entry must be named app.db.");
    return join(extractTo, "app", "app.db");
  }
  if (kind === "file") return join(extractTo, "files", name);
  return join(extractTo, "logs", name);
}

/**
 * Verifies every byte, size, SHA-256 hash, path safety, format version, and optional seal of a backup file.
 * Optionally extracts verified entries into `options.extractTo/{app,files,logs}`.
 * If anything fails and `extractTo` was used, the caller should remove `extractTo`.
 */
export function verifyBackup(backupPath: string, options: VerifyBackupOptions = {}): Result<VerifyBackupResult> {
  let recovery: Recovery | undefined;
  if (options.recoveryKey !== undefined && options.recoveryKey.trim() !== "") {
    const parsed = readRecoveryKey(options.recoveryKey);
    if (!parsed.ok) return parsed;
    recovery = parsed.value;
  }

  if (!existsSync(backupPath)) return refuse("not_found", "The backup file does not exist.");
  const stat = lstatSync(backupPath);
  if (stat.isSymbolicLink() || !stat.isFile()) return refuse("invalid", "The backup path must be a regular file.");

  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  let reader: StreamReader | undefined;
  try {
    reader = new StreamReader(backupPath);
    if (reader.remaining < MAGIC_BYTES.byteLength) return refuse("invalid", "This is not a Runvo backup file.");
    const magic = reader.readExact(MAGIC_BYTES.byteLength);
    if (!magic.equals(MAGIC_BYTES)) return refuse("invalid", "This backup format is not supported or the file is damaged.");

    if (options.extractTo) {
      mkdirSync(join(options.extractTo, "app"), { recursive: true, mode: 0o700 });
      mkdirSync(join(options.extractTo, "files"), { recursive: true, mode: 0o700 });
      mkdirSync(join(options.extractTo, "logs"), { recursive: true, mode: 0o700 });
    }

    const seenEntries: BackupEntry[] = [];
    const seenKeys = new Set<string>();
    let manifest: BackupManifest | undefined;
    let manifestText: string | undefined;

    for (;;) {
      if (reader.remaining < 4) return refuse("invalid", "The backup file is truncated.");
      const headerLen = reader.readExact(4).readUInt32BE(0);
      if (headerLen === 0) break;
      if (headerLen > MAX_MANIFEST_BYTES) return refuse("invalid", "The backup header is too large.");
      if (reader.remaining < headerLen) return refuse("invalid", "The backup file is truncated.");
      const rawHeader = reader.readExact(headerLen).toString("utf8");
      let parsedHeader: unknown;
      try {
        parsedHeader = JSON.parse(rawHeader);
      } catch {
        return refuse("invalid", "A backup header is damaged.");
      }
      if (!isRecord(parsedHeader) || typeof parsedHeader.kind !== "string") {
        return refuse("invalid", "A backup header is invalid.");
      }

      if (parsedHeader.kind === "manifest") {
        if (manifest !== undefined) return refuse("invalid", "The backup contains more than one manifest.");
        manifest = parseManifest(parsedHeader);
        if (!manifest) return refuse("invalid", "The backup manifest is invalid.");
        manifestText = rawHeader;
        continue;
      }

      if (manifest !== undefined) return refuse("invalid", "The backup has data after the manifest.");
      if (headerLen > MAX_HEADER_BYTES) return refuse("invalid", "A backup entry header is too large.");
      const kind = parsedHeader.kind as BackupEntryKind;
      if (!KNOWN_KINDS.has(kind)) return refuse("invalid", `Unknown backup part kind "${parsedHeader.kind}".`);
      const name = parsedHeader.name;
      const size = parsedHeader.size;
      if (typeof name !== "string" || !safeName(name)) return refuse("invalid", "The backup contains an unsafe file name.");
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) {
        return refuse("invalid", `The backup entry "${name}" has an invalid size.`);
      }
      const key = `${kind}:${name}`;
      if (seenKeys.has(key)) return refuse("invalid", `The backup contains a duplicate entry "${name}".`);
      seenKeys.add(key);

      const dest = options.extractTo ? destPathFor(options.extractTo, kind, name) : undefined;
      const measured = reader.streamTo(size, dest);
      seenEntries.push({ kind, name, size: measured.size, sha256: measured.sha256 });
    }

    if (reader.remaining !== 32) return refuse("invalid", "The backup file has an invalid manifest checksum.");
    if (!manifest) return refuse("invalid", "The backup file is missing its manifest.");
    const footer = reader.readExact(32);
    const expectedFooter = createHash("sha256")
      .update(manifestText ?? "")
      .digest();
    if (!timingSafeEqual(footer, expectedFooter)) return refuse("invalid", "The backup manifest was changed.");
    if (manifest.version > BACKUP_FORMAT_VERSION) {
      return refuse("invalid", "This backup was made by a newer version of Runvo.");
    }
    if (manifest.version !== BACKUP_FORMAT_VERSION) {
      return refuse("invalid", "This backup format version is not supported.");
    }

    // Compare every streamed entry against the manifest
    if (manifest.files.length !== seenEntries.length) {
      return refuse("invalid", "The backup file list does not match its manifest.");
    }
    for (let i = 0; i < seenEntries.length; i++) {
      const actual = seenEntries[i];
      const expected = manifest.files[i];
      if (!actual || !expected || actual.kind !== expected.kind || actual.name !== expected.name || actual.size !== expected.size || actual.sha256 !== expected.sha256) {
        return refuse("invalid", `The backup entry "${actual?.name ?? i}" does not match its checksum.`);
      }
    }
    if (!seenKeys.has("db:app.db")) {
      return refuse("invalid", "The backup is missing the app database.");
    }

    // Verify seal
    let sealVerified = false;
    let warning: string | undefined;
    if (!manifest.sealed && recovery) return refuse("invalid", "This backup is not sealed. Its seal may have been removed.");
    if (manifest.sealed) {
      if (!manifest.hmac || typeof manifest.hmac !== "string") {
        return refuse("invalid", "The backup claims to be sealed but has no signature.");
      }
      if (recovery) {
        const expectedHex = computeSealHmac(
          {
            kind: manifest.kind,
            version: manifest.version,
            createdAt: manifest.createdAt,
            ...(manifest.installation !== undefined ? { installation: manifest.installation } : {}),
            originals: manifest.originals,
            files: manifest.files,
            ...(manifest.missing ? { missing: manifest.missing } : {}),
            sealed: true,
          },
          recovery.seal,
        );
        const a = Buffer.from(expectedHex, "hex");
        const b = Buffer.from(manifest.hmac, "hex");
        if (a.byteLength !== b.byteLength || !timingSafeEqual(a, b)) {
          return refuse("invalid", "The backup seal does not match this recovery key. It may have been changed or the key is wrong.");
        }
        sealVerified = true;
      } else {
        warning = "Nobody can tell whether this backup was changed without the recovery key.";
        if (!options.allowUnsealed) return refuse("invalid", warning);
      }
    } else {
      warning = "This backup is not sealed. Nobody can tell whether it was changed.";
      if (!options.allowUnsealed) return refuse("invalid", warning);
    }

    return ok({ manifest, sealVerified, ...(warning ? { warning } : {}), ...(recovery ? { recovery } : {}) });
  } catch (error) {
    return refuse("invalid", error instanceof Error ? error.message : "Could not verify the backup.");
  } finally {
    reader?.close();
  }
}

function parseManifest(raw: Record<string, unknown>): BackupManifest | undefined {
  if (typeof raw.version !== "number" || !Number.isSafeInteger(raw.version) || raw.version < 1) return undefined;
  if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) return undefined;
  if (raw.installation !== undefined && typeof raw.installation !== "string") return undefined;
  if (raw.hooksEnabled !== undefined && typeof raw.hooksEnabled !== "boolean") return undefined;
  if (!Array.isArray(raw.originals) || !raw.originals.every((x) => typeof x === "string")) return undefined;
  if (typeof raw.sealed !== "boolean") return undefined;
  if (raw.hmac !== undefined && typeof raw.hmac !== "string") return undefined;
  if (!Array.isArray(raw.files)) return undefined;
  if (raw.missing !== undefined && (!Array.isArray(raw.missing) || !raw.missing.every((name) => typeof name === "string" && safeName(name)))) return undefined;
  const files: BackupEntry[] = [];
  for (const entry of raw.files) {
    if (!isRecord(entry)) return undefined;
    if (typeof entry.kind !== "string" || !KNOWN_KINDS.has(entry.kind as BackupEntryKind)) return undefined;
    if (typeof entry.name !== "string" || !safeName(entry.name)) return undefined;
    if (typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0) return undefined;
    if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) return undefined;
    files.push({ kind: entry.kind as BackupEntryKind, name: entry.name, size: entry.size, sha256: entry.sha256 });
  }
  return {
    kind: "manifest",
    version: raw.version,
    createdAt: raw.createdAt,
    ...(typeof raw.installation === "string" ? { installation: raw.installation } : {}),
    ...(typeof raw.hooksEnabled === "boolean" && { hooksEnabled: raw.hooksEnabled }),
    originals: [...raw.originals],
    files,
    ...(Array.isArray(raw.missing) && raw.missing.length > 0 ? { missing: [...raw.missing] } : {}),
    sealed: raw.sealed,
    ...(typeof raw.hmac === "string" ? { hmac: raw.hmac } : {}),
  };
}

/**
 * Checks the database version of a restored `app.db`, migrates it if older, refuses if newer,
 * sets the new installation's `application_id`, recovers or rotates the master key, and in ONE
 * transaction brings back what the owner had while invalidating everything that was running or given out.
 */
export function prepareRestoredStore(options: RestoreStoreOptions): Result<RestoreStoreResult> {
  const { database, installation, keysDir, manifest, recovery, now } = options;

  // 1. Check schema version before migrating (newer database refused with plain words).
  let probe: Database | undefined;
  try {
    probe = new Database(database, { readonly: true, strict: true });
    const stmt = probe.prepare<{ user_version: number }, []>("PRAGMA user_version");
    const ver = stmt.get()?.user_version ?? 0;
    stmt.finalize();
    probe.close(true);
    probe = undefined;
    if (ver === 0) return refuse("invalid", "The backup database has not been set up.");
  } catch (error) {
    probe?.close(false);
    return refuse("invalid", error instanceof Error ? error.message : "Could not read the backup database.");
  }

  // 2. Migrate older versions (refuses newer versions with "This database needs a newer version of Runvo.").
  try {
    migrateApp(database);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not migrate the backup database.";
    return refuse("invalid", message);
  }
  options.onPhase?.("migrated");

  const db = new Database(database, { readwrite: true, create: false, strict: true });
  try {
    // 3. Determine master key outcome BEFORE the transaction writes rows.
    const recoveryRow = readJsonRow<{ value?: { publicKey?: string; sealed?: SealedMaster; version?: number; confirmedAt?: number } }>(db, "settings", "recovery")?.value;
    let recoveredMaster: Buffer | undefined;
    let recoveredVersion = 1;
    if (recovery && recoveryRow?.sealed && typeof recoveryRow.version === "number") {
      const opened = recovery.open(recoveryRow.sealed);
      if (opened.ok && opened.value.byteLength === 32) {
        recoveredMaster = opened.value;
        recoveredVersion = recoveryRow.version;
      }
    }

    const recoveryMissing = recoveredMaster === undefined;
    mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    if (recoveredMaster && recovery) {
      writeFileAtomic(join(keysDir, `master.${recoveredVersion}`), recoveredMaster, 0o600);
      writeFileAtomic(join(keysDir, "seal"), recovery.seal, 0o600);
    } else {
      const newMaster = randomBytes(32);
      writeFileAtomic(join(keysDir, "master.1"), newMaster, 0o600);
      rmSync(join(keysDir, "seal"), { force: true });
    }
    options.onPhase?.("keys_written");

    const mark = Bun.hash.crc32(installation) | 0;
    const originals: string[] = [];
    const existingOriginals = readJsonRow<{ value?: unknown }>(db, "settings", "originals")?.value;
    if (Array.isArray(existingOriginals)) {
      for (const id of existingOriginals) {
        if (typeof id === "string" && id && !originals.includes(id)) originals.push(id);
      }
    }
    for (const id of manifest.originals) {
      if (id && !originals.includes(id)) originals.push(id);
    }
    if (manifest.installation && !originals.includes(manifest.installation)) {
      originals.push(manifest.installation);
    }

    const runSql = (sql: string, ...args: (string | number)[]) => {
      const stmt = db.prepare(sql);
      try {
        stmt.run(...args);
      } finally {
        stmt.finalize();
      }
    };
    const allSql = <T>(sql: string): T[] => {
      const stmt = db.prepare<T, []>(sql);
      try {
        return stmt.all();
      } finally {
        stmt.finalize();
      }
    };
    const putSetting = (id: string, value: unknown) => {
      runSql("DELETE FROM settings WHERE id = ?", id);
      runSql("INSERT INTO settings (id, body) VALUES (?, ?)", id, JSON.stringify({ id, value }));
    };

    db.run("BEGIN IMMEDIATE");
    try {
      db.run(`PRAGMA application_id = ${mark}`);

      // Keys & recovery settings
      if (tableExists(db, "telegram_messages")) db.run("DELETE FROM telegram_messages");
      if (tableExists(db, "telegram_updates")) db.run("DELETE FROM telegram_updates");
      if (tableExists(db, "telegram_questions")) db.run("DELETE FROM telegram_questions");
      if (tableExists(db, "telegram_bot")) {
        const bot = readJsonRow<import("@runvo/ports").Row<"telegram_bot">>(db, "telegram_bot", "telegram");
        if (bot) {
          const { id, generation, projects, notices, sealed } = bot;
          runSql(
            "UPDATE telegram_bot SET body = ? WHERE id = ?",
            JSON.stringify({
              id,
              generation,
              projects,
              notices,
              on: false,
              ...(recoveryMissing ? {} : { sealed }),
            }),
            id,
          );
        }
      }
      if (tableExists(db, "push_batches")) db.run("DELETE FROM push_batches");
      if (tableExists(db, "push_subscriptions")) {
        if (recoveryMissing) db.run("DELETE FROM push_subscriptions");
        else db.run("UPDATE push_subscriptions SET body = json_set(body, '$.session', '')");
      }
      if (recoveryMissing) {
        db.run("DELETE FROM settings WHERE id = 'push_vapid'");
        // The new key is noted when it is opened for the first time.
        runSql("DELETE FROM settings WHERE id IN ('keys', 'keys_check', 'recovery', 'recovery_pending', 'seal_hash')");
      } else {
        putSetting("keys", { current: recoveredVersion });
      }

      // Unfinished runs -> interrupted (no Resume, only a new run). Finished runs -> restartsExpired.
      const runRows = allSql<{ id: string; body: string }>("SELECT id, body FROM runs");
      for (const row of runRows) {
        const run = JSON.parse(row.body) as {
          id: string;
          state: string;
          end?: number;
          facts: {
            state: string;
            wantStop?: boolean;
            restartsExpired?: boolean;
            endedAt?: number;
            attempts: {
              id: string;
              state: string;
              quiet: boolean;
              stopRequested?: boolean;
              filesReleased?: boolean;
              resumeUntil?: number;
              reason?: string;
            }[];
          };
        };
        const isUnfinished = UNFINISHED_RUN_STATES.has(run.state) || UNFINISHED_RUN_STATES.has(run.facts.state);
        const attempts = run.facts.attempts.map((a) => {
          const { resumeUntil: _dropResume, ...rest } = a;
          if (UNFINISHED_ATTEMPT_STATES.has(a.state)) {
            return { ...rest, state: "stopped", quiet: true, filesReleased: true, stopRequested: false, reason: a.reason ?? "Interrupted by restore." };
          }
          return { ...rest, quiet: true, filesReleased: true };
        });
        const nextRun = isUnfinished
          ? {
              ...run,
              state: "interrupted",
              end: run.end ?? now,
              facts: { ...run.facts, state: "interrupted", wantStop: false, restartsExpired: true, endedAt: run.facts.endedAt ?? now, attempts },
            }
          : {
              ...run,
              facts: { ...run.facts, restartsExpired: true, attempts },
            };
        runSql("UPDATE runs SET body = ? WHERE id = ?", JSON.stringify(nextRun), row.id);
      }

      const missing = new Set(manifest.missing ?? []);
      for (const row of allSql<{ id: string; body: string }>("SELECT id, body FROM executions")) {
        if (!missing.has(row.id)) continue;
        const execution = JSON.parse(row.body) as { id: string };
        runSql("UPDATE executions SET body = ? WHERE id = ?", JSON.stringify({ ...execution, logOver: true, logMissing: "Missing from backup.", logDeleted: true }), row.id);
      }

      // The restored server has no live helper or login to rejoin.
      db.run(
        `UPDATE executions SET body = json_set(
        json_remove(body, '$.slotAt', '$.waitReason', '$.login', '$.stopReason', '$.explanation.input', '$.explanation.instructions', '$.explanation.checkout'),
        '$.logOver', json('true'), '$.cleaned', json('true'), '$.filesGone', json('true'), '$.end', ?,
        '$.explanation.result', json(COALESCE(json_extract(body, '$.explanation.result'),
          '{"state":"failed","reason":"The explanation was interrupted by restore."}')))
        WHERE json_type(body, '$.explanation') = 'object' AND json_extract(body, '$.cleaned') = 0`,
        [now],
      );

      db.run("DELETE FROM executions WHERE json_type(body, '$.explanation') = 'object' AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.id = json_extract(executions.body, '$.run'))");

      // Invalidate everything given out before
      db.run("DELETE FROM jobs");
      db.run(`UPDATE runs SET body = json_set(body, '$.spaceCleanupEnded', json('true'))
        WHERE json_type(body, '$.facts.spaceReleasedAt') IS NOT NULL AND json_type(body, '$.spaceFreedAt') IS NULL`);
      db.run("DELETE FROM sessions");
      if (tableExists(db, "api_keys")) db.run("DELETE FROM api_keys");
      if (tableExists(db, "logins")) db.run("DELETE FROM logins");
      if (tableExists(db, "tool_logins")) db.run("UPDATE tool_logins SET body = json_set(json_remove(body, '$.folder', '$.madeBy', '$.signIn', '$.test', '$.problem'), '$.enabled', json('false'))");
      db.run("DELETE FROM requests");
      db.run("DELETE FROM settings WHERE id = 'setup_code'");
      db.run("DELETE FROM settings WHERE id = 'stop_all'");
      db.run("DELETE FROM settings WHERE id = 'locked'");
      // A backup made during an update carries its mark.
      db.run("DELETE FROM settings WHERE id = 'update'");

      // Cancel open approvals/asks
      if (tableExists(db, "asks")) {
        const askRows = allSql<{ id: string; body: string }>("SELECT id, body FROM asks");
        for (const row of askRows) {
          const ask = JSON.parse(row.body) as { state: string };
          if (ask.state === "open") {
            runSql("UPDATE asks SET body = ? WHERE id = ?", JSON.stringify({ ...ask, state: "cancelled" }), row.id);
          }
        }
      }

      // These triggers are off after a restore. Webhook triggers also need a new credential.
      if (tableExists(db, "triggers"))
        runSql(
          "UPDATE triggers SET body = json_remove(json_set(body, '$.on', json('false')), '$.httpProof', '$.githubConnected') WHERE json_extract(body, '$.kind') IN ('http', 'github', 'gitlab', 'run')",
        );
      if (tableExists(db, "trigger_events")) runSql("DELETE FROM trigger_events");
      runSql("UPDATE start_requests SET body = json_remove(json_set(body, '$.inputs', json('{}')), '$.httpPaths') WHERE json_extract(body, '$.httpTrigger') IS NOT NULL");

      // Refuse open start requests
      const startRows = allSql<{ id: string; body: string }>("SELECT id, body FROM start_requests");
      for (const row of startRows) {
        const req = JSON.parse(row.body) as { state: string };
        if (req.state === "checking" || req.state === "held" || req.state === "pending") {
          runSql("UPDATE start_requests SET body = ? WHERE id = ?", JSON.stringify({ ...req, state: "refused", problem: "This installation was restored from a backup." }), row.id);
        }
      }

      // Secrets and connections come back switched off (or "Enter it again." without recovery key).
      for (const tbl of ["secrets", "connections"] as const) {
        if (!tableExists(db, tbl)) continue;
        const rows = allSql<{ id: string; body: string }>(`SELECT id, body FROM ${tbl}`);
        for (const row of rows) {
          const item = JSON.parse(row.body) as { on?: boolean; problem?: string };
          const nextItem = recoveryMissing ? { ...item, on: false, problem: "Enter it again." } : { ...item, on: false };
          runSql(`UPDATE ${tbl} SET body = ? WHERE id = ?`, JSON.stringify(nextItem), row.id);
        }
      }

      for (const row of allSql<{ id: string; body: string }>("SELECT id, body FROM projects WHERE json_type(body, '$.webhooks') = 'array'")) {
        const project = JSON.parse(row.body) as import("@runvo/ports").Row<"projects">;
        const webhooks = project.webhooks?.map((address) => ({
          ...address,
          on: false,
          last: address.last && { ...address.last, retryAt: undefined },
          ...(recoveryMissing && { sealed: "", signing: undefined }),
        }));
        runSql("UPDATE projects SET body = ? WHERE id = ?", JSON.stringify({ ...project, webhooks }), row.id);
      }

      // Keep originals (first one first) and mark standby. Schedules' `on` switches stay as in the backup.
      putSetting("originals", originals);
      putSetting("standby", {
        backupAt: manifest.createdAt,
        originals,
        ...(recoveryMissing ? { recoveryMissing: true } : {}),
      });

      options.onPhase?.("before_commit");
      db.run("COMMIT");
      // Ensure the new application_id in page 1 is checkpointed into the main file for storeProblem().
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (error) {
      if (db.inTransaction) db.run("ROLLBACK");
      throw error;
    }

    options.onPhase?.("committed");
    return ok({ originals, recoveryMissing });
  } catch (error) {
    return refuse("invalid", error instanceof Error ? error.message : "Could not prepare the restored database.");
  } finally {
    db.close(true);
  }
}
