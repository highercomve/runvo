// The program "setup": creates the installation state, markers and both databases (CONTRACTS 1).
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok, type Result, reached, refuse } from "@runvo/core";
import {
  createStore as defaultCreateStore,
  openStore,
  prepareRestoredStore,
  verifyBackup,
} from "@runvo/db";
import { openInstallation } from "@runvo/installation";
import type { VolumeName } from "@runvo/protocol";
import { createJournal as defaultCreateJournal } from "@runvo/runner";

export const STATE_FILE = "installation.json";
export const APP_DB = "app.db";
export const RUNNER_DB = "runner.db";

export const VOLUME_NAMES = [
  "app",
  "runner",
  "files",
  "run",
  "keys",
] as const satisfies readonly VolumeName[];

export type SetupState = { id: string; ready: boolean; restore?: true };

export type SetupRestoreOptions = {
  backupFile: string;
  recoveryKey?: string;
  allowUnsealed?: boolean;
  now?: number;
};

export type SetupOptions = {
  id: string;
  stateDir: string;
  volumes: Record<(typeof VOLUME_NAMES)[number], string>;
  sharedFolder?: string;
  restore?: SetupRestoreOptions;
  createStore?: (file: string, installation: string) => void;
  createJournal?: (file: string, installation: string) => void;
};

export type SetupOutcome = {
  id: string;
  alreadyReady: boolean;
};

const VALID_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function syncDir(folder: string): void {
  const dir = openSync(folder, "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

export function readSetupState(stateDir: string): Result<SetupState | undefined> {
  const file = join(stateDir, STATE_FILE);
  if (!existsSync(file)) return ok(undefined);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return refuse("locked", "Installation state file is corrupted.");
  }
  if (typeof parsed !== "object" || parsed === null || !("id" in parsed) || !("ready" in parsed)) {
    return refuse("locked", "Installation state file is invalid.");
  }
  const { id, ready } = parsed as { id: unknown; ready: unknown };
  if (typeof id !== "string" || typeof ready !== "boolean") {
    return refuse("locked", "Installation state file is invalid.");
  }
  return ok({
    id,
    ready,
    ...(parsed && typeof parsed === "object" && "restore" in parsed && parsed.restore === true
      ? { restore: true }
      : {}),
  });
}

function writeSetupState(stateDir: string, state: SetupState): void {
  const target = join(stateDir, STATE_FILE);
  const temp = join(stateDir, `${STATE_FILE}.tmp.${process.pid}`);
  const data = `${JSON.stringify(state)}\n`;
  let fd: number | undefined;
  try {
    // Only an id, and `./start` reads it as an ordinary user.
    fd = openSync(temp, "wx", 0o644);
    writeSync(fd, data);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
    syncDir(stateDir);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      // ignore missing temp file
    }
    throw error;
  }
}

/**
 * Initializes or resumes an installation.
 * Safe to kill at any point: markers are written into empty volumes first, then app.db,
 * then runner.db, and `ready: true` is written last. Once ready, missing database
 * files and database volume markers lock the installation.
 */
export async function runSetup(options: SetupOptions): Promise<Result<SetupOutcome>> {
  const { id, stateDir, volumes, sharedFolder } = options;
  if (!VALID_ID.test(id))
    return refuse(
      "invalid",
      "Installation id must contain only letters, numbers, dots, hyphens or underscores.",
    );

  mkdirSync(stateDir, { recursive: true });
  const current = readSetupState(stateDir);
  if (!current.ok) return current;
  if (current.value && current.value.id !== id) {
    return refuse("locked", "This folder already belongs to a different installation.");
  }
  if (options.restore && current.value?.ready)
    return refuse("invalid", "Restore always needs a new installation folder.");
  if (options.restore && current.value && !current.value.restore)
    return refuse("invalid", "This folder was not started as a restore.");
  if (!options.restore && current.value?.restore && !current.value.ready)
    return refuse("invalid", "This restore is incomplete. Run ./setup --from again.");

  const inst = openInstallation(id);
  const folders = VOLUME_NAMES.map<[VolumeName, string]>((volume) => [volume, volumes[volume]]);
  if (sharedFolder) folders.push(["agent-shared", sharedFolder]);
  const appDb = join(volumes.app, APP_DB);
  const runnerDb = join(volumes.runner, RUNNER_DB);

  // Already marked ready: verify existing data before initializing new volumes.
  if (current.value?.ready) {
    for (const [volume, folder] of folders) {
      if (volume === "keys" || volume === "agent-shared") continue;
      const checked = await inst.check(volume, folder);
      if (!checked.ok) return checked;
    }
    if (!existsSync(appDb))
      return refuse("locked", "App database is missing. Installation is locked.");
    if (!existsSync(runnerDb))
      return refuse("locked", "Runner database is missing. Installation is locked.");
    const keysChecked = await inst.check("keys", volumes.keys);
    if (!keysChecked.ok) {
      if (
        !existsSync(volumes.keys) ||
        readdirSync(volumes.keys).some((name) => name !== "lost+found")
      )
        return keysChecked;
      let neverHadKeys = false;
      try {
        const db = openStore(appDb, id);
        try {
          neverHadKeys = db.read((tx) => tx.table("settings").get("keys") === undefined);
        } finally {
          db.close();
        }
      } catch {
        return refuse(
          "locked",
          "Runvo is still running. Stop it first with ./start stop, then run ./setup again.",
        );
      }
      if (!neverHadKeys)
        return refuse(
          "locked",
          "The keys volume is missing. Restore a backup into a new folder with ./setup --from.",
        );
      const marked = await inst.mark("keys", volumes.keys);
      if (!marked.ok) return marked;
    }
    if (sharedFolder) {
      const marked = await inst.mark("agent-shared", sharedFolder);
      if (!marked.ok) return marked;
    }
    return ok({ id, alreadyReady: true });
  }

  // Preflight every volume before writing anything so a foreign/non-empty volume leaves all others
  // untouched.
  for (const [volume, folder] of folders) {
    if (!existsSync(folder))
      return refuse("locked", `Volume folder for "${volume}" does not exist.`);
    const entries = readdirSync(folder).filter(
      (name) => name !== "lost+found" && !name.startsWith(".runvo-installation.tmp."),
    );
    if (entries.length > 0) {
      const checked = await inst.check(volume, folder);
      if (!checked.ok) return checked;
    }
  }

  // Record the id as not-ready before touching any volume.
  if (!current.value) {
    writeSetupState(stateDir, { id, ready: false, ...(options.restore ? { restore: true } : {}) });
  }

  // Write markers first so `mark` always enforces empty volumes without exceptions for DB files.
  for (const [volume, folder] of folders) {
    const marked = await inst.mark(volume, folder);
    if (!marked.ok) return marked;
  }
  reached("setup.markers");

  const createStore = options.createStore ?? defaultCreateStore;
  const createJournal = options.createJournal ?? defaultCreateJournal;

  if (options.restore) {
    const { backupFile, recoveryKey, allowUnsealed, now } = options.restore;
    const staging = mkdtempSync(join(tmpdir(), "runvo-restore-"));
    try {
      // A retry uses only volumes whose markers were checked above.
      if (current.value?.restore) {
        for (const name of [APP_DB, `${APP_DB}-wal`, `${APP_DB}-shm`, "files", "logs"])
          rmSync(join(volumes.app, name), { recursive: true, force: true });
      }
      const verified = verifyBackup(backupFile, {
        ...(recoveryKey ? { recoveryKey } : {}),
        ...(allowUnsealed ? { allowUnsealed } : {}),
        extractTo: staging,
      });
      if (!verified.ok) return verified;

      const stagedDb = join(staging, "app", APP_DB);
      const prepared = prepareRestoredStore({
        database: stagedDb,
        installation: id,
        keysDir: volumes.keys,
        manifest: verified.value.manifest,
        ...(verified.value.recovery ? { recovery: verified.value.recovery } : {}),
        now: now ?? Date.now(),
      });
      if (!prepared.ok) return prepared;

      // Copy into the app volume before publishing: container /tmp can be a different filesystem.
      const stagedFiles = join(staging, "files");
      if (existsSync(stagedFiles)) {
        mkdirSync(join(volumes.app, "files"), { recursive: true, mode: 0o700 });
        for (const name of readdirSync(stagedFiles)) {
          cpSync(join(stagedFiles, name), join(volumes.app, "files", name));
        }
      }
      const stagedLogs = join(staging, "logs");
      if (existsSync(stagedLogs)) {
        mkdirSync(join(volumes.app, "logs"), { recursive: true, mode: 0o700 });
        for (const name of readdirSync(stagedLogs)) {
          cpSync(join(stagedLogs, name), join(volumes.app, "logs", name));
        }
      }
      const besideDb = join(volumes.app, `.restore-${APP_DB}`);
      copyFileSync(stagedDb, besideDb);
      const dbFd = openSync(besideDb, "r");
      try {
        fsyncSync(dbFd);
      } finally {
        closeSync(dbFd);
      }
      renameSync(besideDb, appDb);
      syncDir(volumes.app);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    reached("setup.first_database");
  } else {
    // Always call both creators while setup is not ready so a half-made database is finished.
    createStore(appDb, id);
    reached("setup.first_database");
  }

  createJournal(runnerDb, id);
  reached("setup.databases");

  writeSetupState(stateDir, { id, ready: true });
  return ok({ id, alreadyReady: false });
}
