import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import {
  type FileHandle,
  mkdtemp,
  open,
  readFile,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id, type LogLine } from "@runvo/core";
import { fakeFiles, fakeLogs } from "@runvo/fakes";
import { logsContract } from "@runvo/fakes/store.contract";
import { openFiles, openLogs } from "./index";

const uuid = "01900000-0000-7000-8000-000000000001";
const execution = id<"execution">().parse(uuid);
const fileId = id<"file">().parse(uuid);
const first: LogLine = { at: 1, position: 0, stream: "out", text: "first\nλ" };
const second: LogLine = { at: 1, position: 1, stream: "err", text: "second" };

const contractFolders: string[] = [];
logsContract("disk logs", () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo-logs-"));
  contractFolders.push(folder);
  return openLogs(folder);
});
afterEach(async () => {
  for (const folder of contractFolders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

async function inFolder(work: (folder: string) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), "runvo-files-"));
  try {
    await work(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test("a log cut in the middle of a record is repaired to the database position", () =>
  inFolder(async (folder) => {
    const logs = openLogs(folder);
    const fake = fakeLogs();
    for (const store of [logs, fake]) {
      await store.create(execution);
      await store.append(execution, [first]);
      await store.confirm(execution, 1);
      await store.append(execution, [second]);
    }
    const path = join(folder, execution);
    await truncate(path, (await readFile(path)).length - 10);
    const restarted = openLogs(folder);
    expect(await restarted.compare(execution, 1)).toEqual(await fake.compare(execution, 1));
    expect(await restarted.read(execution, 0, 10)).toEqual([first]);
    await restarted.append(execution, [second]);
    expect(await restarted.read(execution, 0, 10)).toEqual([first, second]);
  }));

test("a complete record with a damaged checksum cannot satisfy the database position", () =>
  inFolder(async (folder) => {
    const logs = openLogs(folder);
    await logs.create(execution);
    await logs.append(execution, [first, second]);
    await logs.confirm(execution, 2);
    const path = join(folder, execution);
    const damaged = (await readFile(path, "utf8")).replace("second", "SECOND");
    await writeFile(path, damaged);
    const restarted = openLogs(folder);
    expect((await restarted.compare(execution, 2)).ok).toBe(false);
    await expect(restarted.read(execution, 0, 10)).rejects.toThrow("The log is damaged");
    expect(await readFile(path, "utf8")).toBe(damaged);
  }));

test("an older database preserves the log and the witness, and retention keeps the witness", () =>
  inFolder(async (folder) => {
    const logs = openLogs(folder);
    await logs.create(execution);
    await logs.append(execution, [first, second]);
    expect(await logs.compare(execution, 2)).toEqual({ ok: true, value: null });
    const restarted = openLogs(folder);
    expect((await restarted.compare(execution, 1)).ok).toBe(false);
    expect(await restarted.read(execution, 0, 10)).toEqual([first, second]);
    await restarted.remove(execution);
    expect(await readFile(join(folder, `${execution}.position`), "utf8")).toBe("2\n");
    expect((await restarted.compare(execution, 1)).ok).toBe(false);
  }));

test("files match the fake, survive reopening, and a failed save leaves the previous bytes", () =>
  inFolder(async (folder) => {
    const files = openFiles(join(folder, "nested", "files"));
    const fake = fakeFiles();
    const bytes = new TextEncoder().encode("the file");
    const chunks = async function* () {
      yield bytes.subarray(0, 3);
      yield bytes.subarray(3);
    };
    expect(await files.save(fileId, chunks())).toEqual(await fake.save(fileId, chunks()));
    const failed = async function* () {
      yield bytes.subarray(0, 3);
      throw new Error("input failed");
    };
    await expect(files.save(fileId, failed())).rejects.toThrow("input failed");
    const restarted = openFiles(join(folder, "nested", "files"));
    const result = await Array.fromAsync(restarted.read(fileId));
    expect(Buffer.concat(result)).toEqual(Buffer.from(bytes));
    await restarted.remove(fileId);
    await restarted.remove(fileId);
    await expect(Array.fromAsync(restarted.read(fileId))).rejects.toThrow();
  }));

test("a failed sync rolls back a log append so the batch can be retried", () =>
  inFolder(async (folder) => {
    const logs = openLogs(folder);
    await logs.create(execution);
    await logs.append(execution, [first]);
    const handle = await open(join(folder, execution), "r");
    const prototype: FileHandle = Object.getPrototypeOf(handle);
    await handle.close();
    const sync = spyOn(prototype, "sync").mockRejectedValueOnce(new Error("disk full"));
    try {
      await expect(logs.append(execution, [second])).rejects.toThrow("disk full");
    } finally {
      sync.mockRestore();
    }
    expect(await logs.read(execution, 0, 10)).toEqual([first]);
    await logs.append(execution, [second]);
    expect(await logs.read(execution, 0, 10)).toEqual([first, second]);
  }));

test("opening removes only temporary files left by this store", () =>
  inFolder(async (folder) => {
    const temporary = join(folder, `.${execution}.${crypto.randomUUID()}.tmp`);
    await writeFile(temporary, "partial data");
    const other = join(folder, "other.tmp");
    await writeFile(other, "keep");
    await openLogs(folder).create(execution);
    await expect(readFile(temporary)).rejects.toThrow();
    expect(await readFile(other, "utf8")).toBe("keep");
  }));
