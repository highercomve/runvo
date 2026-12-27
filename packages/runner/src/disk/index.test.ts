import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerSettings } from "../interfaces";
import { makeDisk } from "./index";

const settings: RunnerSettings = {
  installation: "R6",
  dockerSocket: "",
  database: "",
  filesFolder: "",
  filesVolume: "",
  proxySocket: "",
  proxyContainer: "",
  labels: {},
  graceSeconds: 1,
};

test("free space and inode percentage come from the configured filesystem", async () => {
  const folder = await fs.mkdtemp(join(tmpdir(), "runvo-r6-disk-"));
  try {
    const disk = makeDisk({ ...settings, filesFolder: folder });
    const { bavail, bsize, files, ffree } = await fs.statfs(folder);
    const measured = await disk.free();
    expect(measured.mb).toBeCloseTo((bavail * bsize) / 1_000_000, 0);
    expect(measured.inodesPercent).toBeCloseTo(files ? (ffree * 100) / files : 100, 4);
  } finally {
    await fs.rmdir(folder);
  }
});

test("disk watch reports the current limit crossing and stops when cancelled", async () => {
  const measured = { type: 0, blocks: 50_000, bsize: 1_000_000, frsize: 1_000_000, bfree: 4_000, bavail: 4_000, files: 100, ffree: 50 };
  const statfs = spyOn(fs, "statfs")
    .mockResolvedValueOnce(measured)
    .mockResolvedValueOnce({ ...measured, ffree: 2 });
  const disk = makeDisk(settings);
  const levels: string[] = [];
  const stop = disk.watch((level) => levels.push(level));
  try {
    await Bun.sleep(20);
    expect(levels).toEqual(["low"]);
    await Bun.sleep(1_020);
    expect(levels).toEqual(["low", "emergency"]);
    stop();
    const samples = statfs.mock.calls.length;
    await Bun.sleep(1_020);
    expect(statfs.mock.calls).toHaveLength(samples);
  } finally {
    stop();
    statfs.mockRestore();
  }
});
