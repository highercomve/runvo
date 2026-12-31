import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationId, ExecutionId } from "@runvo/core";
import type { RunnerSettings } from "../interfaces";
import { chooseVictim, makeDisk } from "./index";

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

test("the explainer limit combines its scratch files, CLI home and shim spool", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "runvo-explainer-disk-"));
  try {
    const execution = Bun.randomUUIDv7() as ExecutionId;
    const runFolder = join(root, "run");
    const homeFolder = join(root, "home");
    const disk = makeDisk({
      ...settings,
      filesFolder: root,
      agent: { runFolder, serverGroup: 0, homes: { claude: { image: "image", homeFolder } } },
    });
    const limit = new Map([[execution, { bytes: 10_000, explainerCli: "claude" }]]);
    for (const path of [
      join(root, "attempts", execution, "private"),
      join(homeFolder, "steps/private", execution),
      join(runFolder, "steps", execution),
    ]) {
      await fs.mkdir(path, { recursive: true });
      await fs.writeFile(join(path, "data"), Buffer.alloc(4096, 1));
    }
    expect((await disk.pickVictim([execution], undefined, undefined, limit)).overLimit).toEqual([
      execution,
    ]);
    expect((await disk.pickVictim([execution])).overLimit).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the disk guard charges an overlay's writable files against its step limit", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "runvo-overlay-disk-"));
  try {
    const execution = Bun.randomUUIDv7() as ExecutionId;
    const overlay = join(root, "attempts", execution, "copy");
    await fs.mkdir(join(overlay, "upper"), { recursive: true });
    await fs.writeFile(join(overlay, "lower"), `generation ${Bun.randomUUIDv7()} 8192`);
    await fs.writeFile(join(overlay, "upper", "changed"), Buffer.alloc(4096, 1));
    const disk = makeDisk({ ...settings, filesFolder: root });
    expect((await disk.pickVictim([execution])).overLimit).toEqual([]);
    await fs.writeFile(join(overlay, "upper", "changed"), Buffer.alloc(8193, 1));
    expect((await disk.pickVictim([execution])).overLimit).toEqual([execution]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "a work folder that only the kernel may read doesn't stop the step, with an overlay workspace: %p",
  async (overlay) => {
    const root = await fs.mkdtemp(join(tmpdir(), "runvo-work-disk-"));
    const execution = Bun.randomUUIDv7() as ExecutionId;
    const attempt = join(root, "attempts", execution);
    const work = overlay
      ? join(attempt, "work", "work")
      : join(attempt, "private-work", "work-0", "work");
    try {
      await fs.mkdir(work, { recursive: true });
      await fs.chmod(work, 0);
      await fs.mkdir(join(attempt, "copy", "upper"), { recursive: true });
      if (overlay)
        await fs.writeFile(join(attempt, "copy", "lower"), `generation ${Bun.randomUUIDv7()} 8192`);
      expect(
        (await makeDisk({ ...settings, filesFolder: root }).pickVictim([execution])).overLimit,
      ).toEqual([]);
    } finally {
      await fs.chmod(work, 0o700);
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

test("a step with no workspace overlay is stopped at its own disk limit", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "runvo-step-disk-"));
  try {
    const execution = Bun.randomUUIDv7() as ExecutionId;
    const scratch = join(root, "attempts", execution, "private", "0");
    await fs.mkdir(scratch, { recursive: true });
    await fs.writeFile(join(scratch, "fill"), Buffer.alloc(8192, 1));
    const disk = makeDisk({ ...settings, filesFolder: root });
    const limit = new Map([[execution, { bytes: 4096 }]]);
    expect((await disk.pickVictim([execution], undefined, undefined, limit)).overLimit).toEqual([
      execution,
    ]);
    expect((await disk.pickVictim([execution])).overLimit).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("free space and inode percentage come from the configured filesystem", async () => {
  const folder = await fs.mkdtemp(join(tmpdir(), "runvo-r6-disk-"));
  try {
    const disk = makeDisk({ ...settings, filesFolder: folder });
    const { bavail, bsize, files, ffree } = await fs.statfs(folder);
    const measured = await disk.free();
    // Other programs write to the same disk between the two looks.
    expect(Math.abs(measured.mb - (bavail * bsize) / 1_000_000)).toBeLessThan(500);
    expect(measured.inodesPercent).toBeCloseTo(files ? (ffree * 100) / files : 100, 1);
  } finally {
    await fs.rmdir(folder);
  }
});

test("disk watch reports the current limit crossing and stops when cancelled", async () => {
  const measured = {
    type: 0,
    blocks: 50_000,
    bsize: 1_000_000,
    frsize: 1_000_000,
    bfree: 4_000,
    bavail: 4_000,
    files: 100,
    ffree: 50,
  };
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

test("ballast can be created and dropped cleanly", async () => {
  const folder = await fs.mkdtemp(join(tmpdir(), "runvo-p4-ballast-"));
  try {
    const disk = makeDisk(
      { ...settings, filesFolder: folder },
      { ballastMb: 1, ballastFiles: 10, pollMs: 60_000 },
    );
    expect(await disk.hasBallast()).toBe(false);
    expect(await disk.ensureBallast()).toBe(true);
    expect(await disk.hasBallast()).toBe(true);
    expect(await disk.dropBallast()).toBe(true);
    expect(await disk.hasBallast()).toBe(false);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test("chooseVictim picks the fastest-growing execution by bytes or inodes", () => {
  const a = "01890000-0000-7000-8000-000000000001" as ExecutionId;
  const b = "01890000-0000-7000-8000-000000000002" as ExecutionId;
  const previous = new Map([
    [a, { bytes: 500_000, files: 1, overLimit: false }],
    [b, { bytes: 1000, files: 1, overLimit: false }],
  ]);
  const current = new Map([
    [a, { bytes: 510_000, files: 1, overLimit: false }],
    [b, { bytes: 1000, files: 50, overLimit: false }],
  ]);
  expect(chooseVictim([a, b], current, previous)).toBe(b);
});

test("measureAttempts flags overLimit when file count or bytes exceed limits", async () => {
  const folder = await fs.mkdtemp(join(tmpdir(), "runvo-p4-measure-"));
  try {
    const id = "01890000-0000-7000-8000-000000000001" as ExecutionId;
    const attemptDir = join(folder, "attempts", id);
    await fs.mkdir(attemptDir, { recursive: true });
    await fs.writeFile(join(attemptDir, "big"), Buffer.alloc(4096));
    const disk = makeDisk(
      { ...settings, filesFolder: folder },
      { maxStepBytes: 1024, maxStepFiles: 100 },
    );
    const usage = await disk.measureAttempts([id]);
    expect(usage.get(id)?.overLimit).toBe(true);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test("item 3: new step absent from previous counts as growth from 0", () => {
  const oldStep = "01890000-0000-7000-8000-000000000001" as ExecutionId;
  const newStep = "01890000-0000-7000-8000-000000000002" as ExecutionId;
  const previous = new Map([[oldStep, { bytes: 100_000, files: 1, overLimit: false }]]);
  const current = new Map([
    [oldStep, { bytes: 105_000, files: 1, overLimit: false }],
    [newStep, { bytes: 80_000, files: 1, overLimit: false }],
  ]);
  expect(chooseVictim([oldStep, newStep], current, previous)).toBe(newStep);
});

test("item 5: unreadable step is chosen first", () => {
  const normal = "01890000-0000-7000-8000-000000000001" as ExecutionId;
  const bad = "01890000-0000-7000-8000-000000000002" as ExecutionId;
  const current = new Map([
    [normal, { bytes: 999_999, files: 100, overLimit: false }],
    [bad, { bytes: 0, files: 0, overLimit: false, unreadable: true as const }],
  ]);
  expect(chooseVictim([normal, bad], current)).toBe(bad);
});

test("item 9: sparse files count allocated blocks and hardlinked inodes are counted once", async () => {
  const folder = await fs.mkdtemp(join(tmpdir(), "runvo-p4-sparse-"));
  try {
    const id = "01890000-0000-7000-8000-000000000001" as ExecutionId;
    const attemptDir = join(folder, "attempts", id);
    await fs.mkdir(attemptDir, { recursive: true });
    // Create a 10 MB sparse file (0 allocated blocks) and a hardlink to it.
    const handle = await fs.open(join(attemptDir, "sparse"), "w");
    await handle.truncate(10 * 1024 * 1024);
    await handle.close();
    await fs.link(join(attemptDir, "sparse"), join(attemptDir, "sparse-link"));
    const disk = makeDisk(
      { ...settings, filesFolder: folder },
      { maxStepBytes: 1_000_000, maxStepFiles: 100 },
    );
    const usage = await disk.measureAttempts([id]);
    const got = usage.get(id);
    expect(got?.overLimit).toBe(false);
    expect(got?.bytes).toBeLessThan(100_000);
    // 1 directory + 1 unique inode for both hardlinks = 2.
    expect(got?.files).toBe(2);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test("item 16: half a ballast counts as missing", async () => {
  const folder = await fs.mkdtemp(join(tmpdir(), "runvo-p4-halfballast-"));
  try {
    const disk = makeDisk(
      { ...settings, filesFolder: folder },
      { ballastMb: 1, ballastFiles: 5, pollMs: 60_000 },
    );
    await fs.mkdir(join(folder, ".ballast"), { recursive: true });
    await fs.writeFile(join(folder, ".ballast", "data"), "x");
    // Missing `inodes` directory -> must report false.
    expect(await disk.hasBallast()).toBe(false);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test("the main agent's limit counts the conversation's workspace and its private files", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "runvo-chat-disk-"));
  try {
    const execution = Bun.randomUUIDv7() as ExecutionId;
    const conversation = Bun.randomUUIDv7() as ConversationId;
    const [runFolder, homeFolder] = [join(root, "run"), join(root, "home")];
    const disk = makeDisk({
      ...settings,
      filesFolder: root,
      agent: { runFolder, serverGroup: 0, homes: { claude: { image: "image", homeFolder } } },
    });
    for (const path of [
      join(runFolder, "main/private", conversation, "workspace"),
      join(homeFolder, "main/private", conversation),
    ]) {
      await fs.mkdir(path, { recursive: true });
      await fs.writeFile(join(path, "data"), Buffer.alloc(4096, 1));
    }
    const limits = (bytes: number) =>
      new Map([[execution, { bytes, chat: { cli: "claude", conversation } }]]);
    expect(
      (await disk.pickVictim([execution], undefined, undefined, limits(6000))).overLimit,
    ).toEqual([execution]);
    expect(
      (await disk.pickVictim([execution], undefined, undefined, limits(10_000))).overLimit,
    ).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
