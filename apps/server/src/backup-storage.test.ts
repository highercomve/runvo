import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackupSettings } from "@runvo/api";
import type { ExecutionId, FileId, RunId } from "@runvo/core";
import { createStore, newRecoveryKey, openStore, readRecoveryKey, verifyBackup } from "@runvo/db";
import { localBackups } from "./backup-storage";
import { backupWorker } from "./backups";

const week = 7 * 86_400_000;
const start = Date.UTC(2027, 0, 4, 4);

const settings: BackupSettings = {
  frequency: "daily",
  hour: 4,
  timeZone: "UTC",
  limitBytes: 2_000_000_000,
};

// The backup worker can use half of the reported free space for the database snapshot.
const freeWithRoomForSnapshot = 1_600_000;

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "runvo-storage-"));
  const location = {
    database: join(base, "app.db"),
    folder: join(base, "backups"),
    filesDir: join(base, "files"),
    logsDir: join(base, "logs"),
    keysDir: join(base, "keys"),
    installation: "this-installation",
  };
  for (const path of [location.folder, location.filesDir, location.logsDir, location.keysDir])
    mkdirSync(path);
  createStore(location.database, location.installation, 4096);
  const store = openStore(location.database, location.installation, 4096);
  const key = newRecoveryKey();
  const parsed = readRecoveryKey(key);
  if (!parsed.ok) throw new Error("Could not make the test key");
  writeFileSync(join(location.keysDir, "seal"), parsed.value.seal);
  store.change((tx) => tx.table("settings").add({ id: "recovery", value: { confirmedAt: 1 } }));
  const change = (at: number) =>
    store.change((tx) => {
      const table = tx.table("settings");
      const old = table.get("content");
      const row = { id: "content", value: at };
      if (old) table.replace(old, row);
      else table.add(row);
    });

  const close = () => {
    store.close();
    rmSync(base, { recursive: true, force: true });
  };
  return { base, location, key, store, change, close };
}

const input = (at: number, options = settings, automatic = true) => ({
  kind: "make" as const,
  at,
  hooksEnabled: false,
  settings: options,
  automatic,
});

test("the backup worker publishes a checked file, leaves hand-made files alone and clears only its own abandoned attempts", async () => {
  const w = fixture();
  const { folder } = w.location;
  const worker = backupWorker(w.location, w.store.snapshotForBackup);
  try {
    const scope = createHash("sha256").update(w.location.installation).digest("hex").slice(0, 16);
    const leftover = `.snapshot-managed-${scope}-1234567890abcdef.db`;
    const unrelated = ".snapshot-important.db";
    writeFileSync(join(folder, leftover), "incomplete");
    writeFileSync(join(folder, unrelated), "keep");
    writeFileSync(join(folder, "note.txt"), "note");
    expect(await worker.run(input(start))).toMatchObject({ sealed: true });
    expect(existsSync(join(folder, leftover))).toBe(false);
    expect(readFileSync(join(folder, unrelated), "utf8")).toBe("keep");
    const view = await worker.run({ kind: "inspect", settings });
    const file = view.files[0];
    expect(file).toMatchObject({ source: "automatic", sealed: true, at: start });
    if (!file) throw new Error("No backup file");
    expect(verifyBackup(join(folder, file.name), { recoveryKey: w.key }).ok).toBe(true);
    expect(view.totalBytes).toBe(file.size + 8);
    expect(view.automaticBytes).toBe(file.size);
    expect(view.freeBytes).toBeGreaterThan(0);
    expect(await worker.run(input(start + 1))).toBeUndefined();
    expect(readdirSync(folder)).toHaveLength(3);
    w.change(start + 2);
    expect(await worker.run(input(start + 2, settings, false))).toMatchObject({ sealed: true });
    expect((await worker.run({ kind: "inspect", settings })).files[0]).toMatchObject({
      source: "manual",
    });
  } finally {
    worker.stop();
    w.close();
  }
});

test("the newest three and two earlier weeks survive; disk pressure leaves the newest good backup and other files", async () => {
  const w = fixture();
  let free = freeWithRoomForSnapshot;
  const disk = localBackups(w.location, w.store.snapshotForBackup, () => free);
  const { folder } = w.location;
  try {
    const dates = [
      start,
      start + week,
      start + 2 * week,
      start + 2 * week + 1000,
      start + 2 * week + 2000,
      start + 2 * week + 3000,
    ] as const;
    for (const at of dates) {
      w.change(at);
      expect(await disk.make(input(at))).toMatchObject({ sealed: true });
    }
    const retained = disk.inspect(settings).files;
    expect(retained.map(({ at }) => at)).toEqual([
      dates[5],
      dates[4],
      dates[3],
      dates[1],
      dates[0],
    ]);
    const newest = retained[0];
    if (!newest) throw new Error("No backup file");
    const keep = join(folder, "runvo-backup-20261225T040000Z.rvb");
    writeFileSync(keep, "manual backup");
    const unrelated = join(folder, "notes");
    mkdirSync(unrelated);
    writeFileSync(join(unrelated, "log.txt"), "notes");
    free = newest.size * 2 - 1;
    await expect(disk.make(input(start + 3 * week))).rejects.toThrow("less than twice");
    const afterFloor = disk.inspect(settings);
    expect(afterFloor.files.filter((file) => file.source === "automatic")).toHaveLength(5);

    free = freeWithRoomForSnapshot;
    const lowLimit = { ...settings, limitBytes: newest.size - 1 };
    expect(disk.inspect(lowLimit).blocked).toContain(newest.size.toLocaleString("en-US"));
    await expect(disk.make(input(start + 3 * week, lowLimit))).rejects.toThrow(
      "exceeds the backup limit",
    );
    const afterLimit = disk.inspect(lowLimit);
    expect(afterLimit.files.filter((file) => file.source === "automatic")).toEqual([newest]);
    expect(statSync(keep).size).toBe(13);
    expect(afterLimit.totalBytes).toBe(newest.size + 18);
  } finally {
    w.close();
  }
});

test("a new filename is published before the prior backup is removed under a one-file limit", async () => {
  const w = fixture();
  const disk = localBackups(w.location, w.store.snapshotForBackup, () => 10_000_000);
  try {
    expect(await disk.make(input(start))).toMatchObject({ sealed: true });
    const first = disk.inspect(settings).files[0];
    if (!first) throw new Error("No backup file");
    w.change(start + 1000);
    const smaller = { ...settings, limitBytes: first.size + 1000 };
    expect(await disk.make(input(start + 1000, smaller))).toMatchObject({ sealed: true });
    const view = disk.inspect(smaller);
    expect(view.files).toHaveLength(1);
    expect(view.files[0]).toMatchObject({ at: start + 1000, sealed: true });
    expect(view.automaticBytes).toBeLessThanOrEqual(smaller.limitBytes);
    expect(existsSync(join(w.location.folder, first.name))).toBe(false);
    expect(view.files[0]?.name).toContain("20270104T040001Z");
  } finally {
    w.close();
  }
});

test("after a new recovery key the earlier automatic backups are still listed, counted and removed", async () => {
  const w = fixture();
  const disk = localBackups(w.location, w.store.snapshotForBackup, () => 10_000_000);
  try {
    for (const day of [0, 1, 2]) {
      w.change(day);
      await disk.make(input(start + day * 86_400_000));
    }
    const other = readRecoveryKey(newRecoveryKey());
    if (!other.ok) throw new Error("Could not make the second key");
    writeFileSync(join(w.location.keysDir, "seal"), other.value.seal);
    const before = disk.inspect(settings);
    expect(before.files.map(({ source, sealed }) => [source, sealed])).toEqual(
      Array.from({ length: 3 }, () => ["automatic", true]),
    );
    expect(before.automaticBytes).toBe(before.totalBytes);
    // Nothing changed, but no file has the new seal yet.
    expect(await disk.make(input(start + 3 * 86_400_000))).toMatchObject({ sealed: true });
    expect(disk.inspect(settings).files).toHaveLength(3);
    const size = before.files[0]?.size ?? 0;
    const small = disk.inspect({ ...settings, limitBytes: size * 1.5 }, start + 3 * 86_400_000);
    expect(small.files.map(({ at }) => at)).toEqual([start + 3 * 86_400_000]);
  } finally {
    w.close();
  }
});

test("keeps the first oversized backup, pauses automatic backups, and lets the owner back up by hand", async () => {
  const w = fixture();
  const disk = localBackups(w.location, w.store.snapshotForBackup, () => freeWithRoomForSnapshot);
  try {
    const small = { ...settings, limitBytes: 1 };
    const first = await disk.make(input(start, small));
    if (!first) throw new Error("No backup");
    expect(disk.inspect(small).blocked).toContain(first.size.toLocaleString("en-US"));
    await expect(disk.make(input(start + 1000, small))).rejects.toThrow("exceeds the backup limit");
    w.change(1);
    const artifact = join(w.location.filesDir, "example.dat");
    writeFileSync(artifact, randomBytes(262_144));
    w.store.change((tx) =>
      tx.table("artifacts").add({
        id: "example.dat" as FileId,
        run: "example" as RunId,
        step: "build",
        execution: "example" as ExecutionId,
        name: "example.dat",
        size: 262_144,
        at: start,
      }),
    );
    const manual = await disk.make(input(start + 2000, small, false));
    expect(manual?.source).toBe("manual");
    expect(manual?.size).toBeGreaterThan(freeWithRoomForSnapshot / 10);
    expect(disk.inspect(small).automaticBytes).toBe(first.size);
  } finally {
    w.close();
  }
});

test("a renamed copy or a damaged automatic archive never gains retention ownership", async () => {
  const w = fixture();
  try {
    const disk = localBackups(w.location, w.store.snapshotForBackup);
    const first = await disk.make({ ...input(start), slot: start });
    if (!first) throw new Error("No backup");
    const copy = "runvo-backup-auto-20270104T040000Z-00000000.rvb";
    copyFileSync(join(w.location.folder, first.name), join(w.location.folder, copy));
    const damaged = "runvo-backup-auto-20270104T040000Z-00000001.rvb";
    const contents = readFileSync(join(w.location.folder, first.name));
    contents[50] = (contents[50] ?? 0) ^ 1;
    writeFileSync(join(w.location.folder, damaged), contents);
    const view = localBackups(w.location, w.store.snapshotForBackup).inspect(
      { ...settings, limitBytes: 1 },
      start,
    );
    expect(view.files.filter((file) => file.source === "automatic")).toEqual([first]);
    expect(view.published).toEqual([{ slot: start, at: start }]);
    expect(view.files.map(({ name }) => name)).toEqual(expect.arrayContaining([copy, damaged]));
  } finally {
    w.close();
  }
});

test("an unreadable child folder does not prevent a backup", async () => {
  const w = fixture();
  try {
    const child = join(w.location.folder, "lost+found");
    mkdirSync(child);
    chmodSync(child, 0);
    const disk = localBackups(w.location, w.store.snapshotForBackup);
    expect(await disk.make(input(start))).toMatchObject({ source: "automatic" });
    expect(disk.inspect(settings).files).toHaveLength(1);
  } finally {
    chmodSync(join(w.location.folder, "lost+found"), 0o700);
    w.close();
  }
});

test("the snapshot cannot exceed its free-space budget", async () => {
  const w = fixture();
  try {
    const disk = localBackups(w.location, w.store.snapshotForBackup, () => 16_384);
    await expect(disk.make(input(start))).rejects.toThrow("free space for the database snapshot");
    expect(readdirSync(w.location.folder)).toEqual([]);
  } finally {
    w.close();
  }
});

test("a manual backup reports missing files and an automatic backup identifies the missing file", async () => {
  const w = fixture();
  try {
    w.store.change((tx) =>
      tx.table("artifacts").add({
        id: "missing.txt" as FileId,
        run: "run" as RunId,
        step: "build",
        execution: "execution" as ExecutionId,
        name: "missing.txt",
        size: 12,
        at: start,
      }),
    );
    const disk = localBackups(w.location, w.store.snapshotForBackup);
    await expect(disk.make(input(start))).rejects.toThrow('including "missing.txt"');
    expect(await disk.make(input(start, settings, false))).toMatchObject({
      source: "manual",
      missing: 1,
    });
    expect(disk.inspect(settings).lastGood).toBeUndefined();
  } finally {
    w.close();
  }
});
