import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  type Stats,
  statfsSync,
  unlinkSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { BackupFile, BackupSettings } from "@runvo/api";
import { cleanupBackupTemps, createBackup, verifyBackup } from "@runvo/db";
import type { BackupFolder } from "@runvo/services";

const DAY = 86_400_000;
const UPDATE = /^runvo-backup-(?:update-)?\d{8}T\d{6}Z?-\d+\.rvb$/;

const MANUAL =
  /^runvo-backup-(?:manual-)?(?:\d{8}T\d{6}Z|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)(?:-[a-f0-9]{8})?\.rvb$/;

type LocalFile = BackupFile & { good: boolean; fingerprint?: string; slot?: number; stamp: string };

export type BackupLocation = {
  folder: string;
  filesDir: string;
  logsDir: string;
  keysDir: string;
  installation?: string;
};

export type BackupOperation =
  | { kind: "inspect"; settings: BackupSettings; pruneAt?: number; checkWrite?: boolean }
  | {
      kind: "make";
      at: number;
      automatic: boolean;
      slot?: number;
      settings: BackupSettings;
      hooksEnabled: boolean;
    }
  | { kind: "host"; to: string; at: number; hooksEnabled: boolean };

export type BackupAnswer = {
  inspect: BackupFolder;
  make: BackupFile | undefined;
  host: { path: string; size: number; sealed: boolean };
};

export const diskLimit = (limit: number, free: number) => Math.min(limit, Math.floor(free / 10));

function localWeek(at: number, timeZone: string): number {
  const date = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
  const utc = Date.parse(date);
  return utc - ((new Date(utc).getUTCDay() + 6) % 7) * DAY;
}

function expiration(files: LocalFile[], settings: BackupSettings, at: number, free: number) {
  const week = localWeek(at, settings.timeZone);
  const weeks = new Set([week - 7 * DAY, week - 14 * DAY]);
  const kept: LocalFile[] = [];
  const removed: LocalFile[] = [];
  let available = free;
  let sum = 0;
  for (const file of files) {
    const bucket = localWeek(file.at, settings.timeZone);
    if (kept.length < 3 || weeks.has(bucket)) {
      kept.push(file);
      weeks.delete(bucket);
      sum += file.size;
    } else {
      removed.push(file);
      available += file.size;
    }
  }
  while (kept.length > 1 && sum > diskLimit(settings.limitBytes, available)) {
    const file = kept.pop();
    if (!file) break;
    removed.push(file);
    available += file.size;
    sum -= file.size;
  }
  return removed;
}

export function localBackups(
  location: BackupLocation,
  snapshot: (to: string, budget?: number) => Promise<void>,
  freeSpace = () => {
    const disk = statfsSync(location.folder);
    return disk.bsize * disk.bavail;
  },
) {
  const cache = new Map<string, { stamp: string; file: LocalFile }>();
  const folder = location.folder;
  let previousSeal: Buffer | undefined;
  const stampOf = (stat: Stats) =>
    [stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size].join(":");
  const ownName = /^runvo-backup-auto-\d{8}T\d{6}Z-[a-f0-9]{8}\.rvb$/;
  function inventory() {
    let sealKey: Buffer | undefined;
    try {
      const key = readFileSync(join(location.keysDir, "seal"));
      if (key.length === 32) sealKey = key;
    } catch {
      // Backups can still be listed before the recovery key is confirmed.
    }
    if (
      Boolean(sealKey) !== Boolean(previousSeal) ||
      (sealKey && previousSeal && !sealKey.equals(previousSeal))
    )
      cache.clear();
    previousSeal = sealKey;
    const files: LocalFile[] = [];
    let totalBytes = 0;
    function scan(dir: string) {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch (error) {
        if (
          dir !== folder &&
          error instanceof Error &&
          "code" in error &&
          ["EACCES", "EPERM", "ENOENT"].includes(String(error.code))
        )
          return;
        throw error;
      }
      for (const name of names) {
        const path = join(dir, name);
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat) continue;
        if (stat.isDirectory()) {
          scan(path);
          continue;
        }
        if (!stat.isFile()) continue;
        totalBytes += stat.size;
        if (dir !== folder || !name.endsWith(".rvb")) continue;
        const stamp = stampOf(stat);
        const cached = cache.get(name);
        if (cached?.stamp === stamp) {
          files.push(cached.file);
          continue;
        }
        const checked = verifyBackup(path, {
          allowUnsealed: true,
          sealKey,
          acceptUnsealedWithSealKey: true,
        });
        // A seal of an earlier recovery key can't be checked any more, but the file is still ours
        // to list, count and remove.
        const read = checked.ok ? checked : verifyBackup(path, { allowUnsealed: true });
        const manifest = read.ok ? read.value.manifest : undefined;
        const trusted =
          checked.ok &&
          checked.value.sealVerified &&
          manifest?.installation === location.installation;
        const good = Boolean(
          checked.ok &&
            manifest &&
            !manifest.missing?.length &&
            manifest.installation === location.installation &&
            (trusted || (!sealKey && !manifest.sealed)),
        );
        const automatic =
          ownName.test(name) &&
          manifest?.sealed === true &&
          manifest.installation === location.installation &&
          manifest.automatic?.name === name;
        const source = automatic
          ? "automatic"
          : UPDATE.test(name)
            ? "update"
            : MANUAL.test(name)
              ? "manual"
              : "other";
        const file: LocalFile = {
          name,
          at: manifest?.createdAt ?? stat.mtimeMs,
          size: stat.size,
          source,
          sealed: manifest?.sealed,
          good,
          stamp,
          slot: automatic && good ? manifest?.automatic?.slot : undefined,
          fingerprint: good ? manifest?.fingerprint : undefined,
        };
        cache.set(name, { stamp, file });
        files.push(file);
      }
    }
    try {
      scan(folder);
    } catch {
      throw new Error("Could not read the backup folder. Check the folder on this computer.");
    }
    for (const name of cache.keys())
      if (!files.some((file) => file.name === name)) cache.delete(name);
    files.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
    const freeBytes = freeSpace();
    const automatic = files.filter((file) => file.source === "automatic");
    return { totalBytes, freeBytes, files, automatic };
  }

  function oversized(state: ReturnType<typeof inventory>, limit: number) {
    const newest = state.automatic.find((file) => file.good);
    const reclaimable = state.automatic.reduce(
      (sum, file) => sum + (file === newest ? 0 : file.size),
      0,
    );
    return newest && newest.size > diskLimit(limit, state.freeBytes + reclaimable)
      ? `The newest automatic backup is ${newest.size.toLocaleString("en-US")} bytes and exceeds the backup limit. It was kept. Automatic backups are paused.`
      : undefined;
  }

  function remove(files: LocalFile[]) {
    if (!files.length) return;
    for (const { name, stamp } of files) {
      const path = join(folder, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isFile() && stampOf(stat) === stamp) unlinkSync(path);
    }
    const fd = openSync(folder, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  const options = {
    filesDir: location.filesDir,
    logsDir: location.logsDir,
    keysDir: location.keysDir,
    ...(location.installation && { installation: location.installation }),
  };

  return {
    inspect(settings: BackupSettings, pruneAt?: number, checkWrite = false): BackupFolder {
      if (checkWrite) {
        const probe = join(folder, `.runvo-write-${crypto.randomUUID()}`);
        closeSync(openSync(probe, "wx", 0o600));
        unlinkSync(probe);
      }
      let state = inventory();
      if (pruneAt !== undefined) {
        const expired = expiration(state.automatic, settings, pruneAt, state.freeBytes);
        if (expired.length) {
          remove(expired);
          state = inventory();
        }
      }
      const { files, totalBytes, freeBytes, automatic } = state;
      const lastGood = files.find((file) => file.good);
      const published = automatic.flatMap(({ at, slot }) =>
        slot === undefined ? [] : [{ slot, at }],
      );
      const blocked = oversized(state, settings.limitBytes);
      return {
        files: files.map(
          ({ good: _good, fingerprint: _fingerprint, stamp: _stamp, slot: _slot, ...file }) => file,
        ),
        totalBytes,
        freeBytes,
        automaticBytes: automatic.reduce((sum, file) => sum + file.size, 0),
        lastGood: lastGood && { name: lastGood.name, at: lastGood.at },
        published,
        ...(blocked && { blocked }),
      };
    },
    async make({
      at,
      automatic,
      slot,
      settings,
      hooksEnabled,
    }: Extract<BackupOperation, { kind: "make" }>) {
      cleanupBackupTemps(folder, { installation: location.installation });
      const state = inventory();
      const newest = state.files.find((file) => file.good);
      const blocked = automatic && oversized(state, settings.limitBytes);
      if (newest && state.freeBytes < 2 * newest.size) {
        throw new Error(
          `The disk has less than twice the size of the last backup free.${blocked ? ` ${blocked}` : ""}`,
        );
      }
      if (blocked) {
        remove(expiration(state.automatic, settings, at, state.freeBytes));
        throw new Error(blocked);
      }
      const suffix = new Date(at)
        .toISOString()
        .replaceAll(/[-:]/g, "")
        .replace(/\.\d{3}Z$/, "Z");
      const name = `runvo-backup-${automatic ? "auto" : "manual"}-${suffix}-${crypto.randomUUID().slice(0, 8)}.rvb`;
      const free = freeSpace();
      const maxBytes = () => Math.max(0, freeSpace() - Math.floor(free / 4));
      const result = await createBackup({
        ...options,
        to: join(folder, name),
        now: at,
        hooksEnabled,
        // The dedicated folder denies access to other host users. Its owner can copy the archive.
        archiveMode: 0o644,
        snapshot: (to) => snapshot(to, free / 2),
        ...(automatic && { scheduled: { name, slot } }),
        automatic: { previous: newest?.fingerprint, maxBytes, requireSeal: automatic },
        beforePublish(size) {
          if (!automatic) return;
          const current = inventory();
          const pending = {
            name,
            at,
            size,
            good: true,
            source: "automatic",
            stamp: "",
          } satisfies LocalFile;
          const expires = expiration(
            [pending, ...current.automatic],
            settings,
            at,
            current.freeBytes,
          );
          // Keep the old newest file until the new name is durable.
          remove(expires.filter((file) => file !== current.automatic[0]));
        },
      });
      if (result?.sealed && previousSeal) {
        const stat = lstatSync(result.path);
        const stamp = stampOf(stat);
        const missing = result.manifest.missing?.length;
        cache.set(name, {
          stamp,
          file: {
            name,
            at,
            size: result.size,
            source: automatic ? "automatic" : "manual",
            sealed: true,
            good: !missing,
            stamp,
            slot,
            fingerprint: missing ? undefined : result.fingerprint,
          },
        });
      }
      if (automatic) {
        const current = inventory();
        remove(expiration(current.automatic, settings, at, current.freeBytes));
      }
      if (result)
        return {
          name: basename(result.path),
          source: automatic ? "automatic" : "manual",
          at,
          size: result.size,
          sealed: result.sealed,
          ...(result.manifest.missing?.length && { missing: result.manifest.missing.length }),
        } satisfies BackupFile;
    },
    async host({ to, at, hooksEnabled }: Extract<BackupOperation, { kind: "host" }>) {
      const { path, size, sealed } = await createBackup({
        ...options,
        to,
        now: at,
        hooksEnabled,
        snapshot: (destination) => snapshot(destination),
      });
      return { path, size, sealed };
    },
  };
}
