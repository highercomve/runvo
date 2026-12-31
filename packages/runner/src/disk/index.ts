import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, rename, rm, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ExecutionId } from "@runvo/core";
import { overlayInput, workspaceLimit } from "../files/overlay";
import { walkFiles } from "../files/walk";
import type {
  AttemptDiskLimits,
  AttemptUsage,
  Disk,
  DiskLevel,
  RunnerSettings,
} from "../interfaces";

const mb = 1_000_000;
const chunkBytes = mb;
const YIELD_EVERY = 64;

export const DISK_LOW_MB = 20_000;
export const DISK_EMERGENCY_MB = 5_000;
export const DEFAULT_BALLAST_MB = 2_000;
export const DEFAULT_BALLAST_FILES = 2_000;
export const MAX_STEP_BYTES = workspaceLimit;
export const MAX_STEP_FILES = 2_000_000;
/** Inode weight for victim scoring: 1 inode counts like 50 KB. */
const INODE_WEIGHT = 50_000;

export type DiskOptions = {
  ballastMb?: number;
  ballastFiles?: number;
  pollMs?: number;
  maxStepBytes?: number;
  maxStepFiles?: number;
};

const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export function diskLevel(measured: {
  mb: number;
  totalMb: number;
  inodesPercent: number;
}): DiskLevel {
  if (
    measured.mb < Math.min(DISK_EMERGENCY_MB, measured.totalMb * 0.03) ||
    measured.inodesPercent < 3
  )
    return "emergency";
  if (measured.mb < Math.min(DISK_LOW_MB, measured.totalMb * 0.1) || measured.inodesPercent < 10)
    return "low";
  return undefined;
}

const errorCode = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined;

const TIMEOUT = Symbol("timeout");

/**
 * Everything of an attempt except the overlays' work folders: the kernel owns those, and only root
 * may look inside.
 */
async function partsOf(attempt: string): Promise<string[]> {
  const names = await readdir(attempt).catch(() => undefined);
  return names
    ? names.filter((name) => name !== "private-work").map((name) => join(attempt, name))
    : [attempt];
}

async function measureTree(
  root: string,
  maxBytes: number,
  maxFiles: number,
  deadlineAt?: number,
): Promise<AttemptUsage | typeof TIMEOUT> {
  let bytes = 0;
  let files = 0;
  let visited = 0;
  const seenInodes = new Set<string>();
  try {
    await walkFiles(root, async (_path, _name, info) => {
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) throw TIMEOUT;
      if (++visited % YIELD_EVERY === 0) await yieldLoop();
      // Count hardlinked inodes once, and count allocated disk blocks (512 B units) so sparse files
      // don't look full size.
      const key = `${info.dev}:${info.ino}`;
      if (!seenInodes.has(key)) {
        seenInodes.add(key);
        files++;
        if (info.isFile()) bytes += Number(info.blocks) * 512;
      }
      if (bytes > maxBytes || files > maxFiles) throw { overLimit: true };
    });
    return { bytes, files, overLimit: false };
  } catch (error) {
    if (error === TIMEOUT) return TIMEOUT;
    if (typeof error === "object" && error !== null && "overLimit" in error)
      return { bytes, files, overLimit: true };
    if (errorCode(error) === "ENOENT") return { bytes, files, overLimit: false };
    // Unreadable/deeply swapped tree: treat as the first candidate to stop.
    return { bytes, files, overLimit: false, unreadable: true };
  }
}

export function chooseVictim(
  executions: ExecutionId[],
  current: Map<ExecutionId, AttemptUsage>,
  previous?: Map<ExecutionId, AttemptUsage>,
): ExecutionId | undefined {
  const hasPrevious = previous !== undefined && previous.size > 0;
  let victim: ExecutionId | undefined;
  let bestUnreadable = false;
  let bestGrowth = -1;
  let bestTotal = -1;
  for (const id of executions) {
    const now = current.get(id);
    if (!now) continue;
    const unreadable = Boolean(now.unreadable);
    // A step that appeared since the last measurement grew from 0.
    const before = hasPrevious ? (previous.get(id) ?? { bytes: 0, files: 0 }) : undefined;
    const growth = before
      ? Math.max(0, now.files - before.files) * INODE_WEIGHT + Math.max(0, now.bytes - before.bytes)
      : 0;
    const total = now.files * INODE_WEIGHT + now.bytes;
    if (
      (unreadable && !bestUnreadable) ||
      (unreadable === bestUnreadable &&
        (growth > bestGrowth || (growth === bestGrowth && total > bestTotal)))
    ) {
      bestUnreadable = unreadable;
      bestGrowth = growth;
      bestTotal = total;
      victim = id;
    }
  }
  return victim;
}

export function makeDisk(settings: RunnerSettings, options: DiskOptions = {}): Disk {
  const ballastMb = options.ballastMb ?? DEFAULT_BALLAST_MB;
  const ballastFiles = options.ballastFiles ?? DEFAULT_BALLAST_FILES;
  const pollMs = options.pollMs ?? 1_000;
  const maxStepBytes = options.maxStepBytes ?? MAX_STEP_BYTES;
  const maxStepFiles = options.maxStepFiles ?? MAX_STEP_FILES;
  const ballastDir = join(settings.filesFolder, ".ballast");
  const ballastData = join(ballastDir, "data");
  const ballastDataTmp = join(ballastDir, "data.tmp");
  const ballastInodes = join(ballastDir, "inodes");
  const ballastInodesTmp = join(ballastDir, "inodes.tmp");

  const measure = async () => {
    const { bavail, blocks, bsize, ffree, files } = await statfs(settings.filesFolder);
    return {
      mb: (bavail * bsize) / mb,
      totalMb: (blocks * bsize) / mb,
      inodesPercent: files ? (100 * ffree) / files : 100,
    };
  };

  /** Every configured part must be present; a half-written ballast counts as missing. */
  const hasBallast = async (): Promise<boolean> => {
    try {
      const entries = new Set(await readdir(ballastDir));
      const needData = ballastMb > 0;
      const needInodes = ballastFiles > 0;
      if (!needData && !needInodes) return false;
      if (needData && !entries.has("data")) return false;
      if (needInodes && !entries.has("inodes")) return false;
      return true;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw error;
    }
  };

  const dropBallast = async (): Promise<boolean> => {
    const present = await hasBallast();
    try {
      await rm(ballastDir, { recursive: true, force: true });
    } catch {
      await unlink(ballastData).catch(() => {});
      await unlink(ballastDataTmp).catch(() => {});
      for (const dir of [ballastInodes, ballastInodesTmp]) {
        const names = await readdir(dir).catch(() => [] as string[]);
        for (const name of names) await unlink(join(dir, name)).catch(() => {});
      }
    }
    return present;
  };

  const hasRoomForBallast = async (remainingMb = 0): Promise<boolean> => {
    const { mb: freeMb, totalMb, inodesPercent } = await measure();
    const lowMb = Math.min(DISK_LOW_MB, totalMb * 0.1);
    return freeMb - remainingMb > lowMb && inodesPercent >= 15;
  };

  const ensureBallast = async (): Promise<boolean> => {
    if (ballastMb <= 0 && ballastFiles <= 0) return false;
    await rm(ballastDataTmp, { force: true }).catch(() => {});
    await rm(ballastInodesTmp, { recursive: true, force: true }).catch(() => {});
    if (await hasBallast()) return true;
    if (!(await hasRoomForBallast(ballastMb))) return false;
    try {
      await mkdir(ballastDir, { recursive: true });
      if (ballastMb > 0) {
        const handle = await open(ballastDataTmp, "w");
        try {
          for (let written = 0; written < ballastMb; written++) {
            if (
              written > 0 &&
              written % 10 === 0 &&
              !(await hasRoomForBallast(ballastMb - written))
            ) {
              throw new Error("Insufficient room left for ballast.");
            }
            await handle.write(randomBytes(chunkBytes));
            await yieldLoop();
          }
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(ballastDataTmp, ballastData);
      }
      if (ballastFiles > 0) {
        await mkdir(ballastInodesTmp, { recursive: true });
        for (let i = 0; i < ballastFiles; i++) {
          if (i > 0 && i % YIELD_EVERY === 0) {
            await yieldLoop();
            if (!(await hasRoomForBallast()))
              throw new Error("Insufficient room left for ballast inodes.");
          }
          const handle = await open(join(ballastInodesTmp, String(i)), "w");
          await handle.close();
        }
        await rename(ballastInodesTmp, ballastInodes);
      }
      return true;
    } catch {
      await dropBallast().catch(() => {});
      return false;
    }
  };

  const measureAttempts = async (
    executions: ExecutionId[],
    deadlineAt?: number,
    limits?: AttemptDiskLimits,
  ): Promise<Map<ExecutionId, AttemptUsage>> => {
    const usage = new Map<ExecutionId, AttemptUsage>();
    for (const execution of executions) {
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) break;
      const attempt = join(settings.filesFolder, "attempts", execution);
      const configured = limits?.get(execution);
      const explainer = configured?.explainerCli;
      const home = explainer && settings.agent?.homes[explainer]?.homeFolder;
      // The lower tree already occupies disk space outside this attempt.
      // Publication checks the size of the complete merged tree separately.
      const overlay = !explainer && (await overlayInput(attempt));
      const roots = explainer
        ? [join(attempt, "private"), join(attempt, "results")]
        : overlay
          ? [join(attempt, "copy", "upper"), join(attempt, "private"), join(attempt, "results")]
          : await partsOf(attempt);
      if (explainer && settings.agent)
        roots.push(join(settings.agent.runFolder, "steps", execution));
      if (home) roots.push(join(home, "steps/private", execution));
      const { cli, conversation } = configured?.chat ?? {};
      if (cli && conversation) {
        for (const volume of [settings.agent?.runFolder, settings.agent?.homes[cli]?.homeFolder])
          if (volume) roots.push(join(volume, "main/private", conversation));
      }
      const limit = Math.min(
        maxStepBytes,
        configured?.bytes ?? (overlay ? overlay.limit : maxStepBytes),
      );
      const total: AttemptUsage = { bytes: 0, files: 0, overLimit: false };
      for (const root of roots) {
        const result = await measureTree(
          root,
          limit - total.bytes,
          maxStepFiles - total.files,
          deadlineAt,
        );
        if (result === TIMEOUT) return usage;
        total.bytes += result.bytes;
        total.files += result.files;
        if (result.unreadable) total.unreadable = true;
        if (result.overLimit) {
          total.overLimit = true;
          break;
        }
      }
      usage.set(execution, total);
      await yieldLoop();
    }
    return usage;
  };

  return {
    async free() {
      const { mb, inodesPercent } = await measure();
      return { mb, inodesPercent };
    },
    async level() {
      return diskLevel(await measure());
    },
    ensureBallast,
    dropBallast,
    hasBallast,
    measureAttempts,
    async pickVictim(executions, previous, deadlineAt, limits) {
      const usage = await measureAttempts(executions, deadlineAt, limits);
      const timedOut =
        deadlineAt !== undefined && Date.now() >= deadlineAt && usage.size < executions.length;
      const overLimit = [...usage.entries()]
        .filter(([, value]) => value.overLimit || value.unreadable)
        .map(([id]) => id);
      return {
        victim: chooseVictim(executions, usage, previous),
        usage,
        overLimit,
        ...(timedOut && { timedOut: true as const }),
      };
    },
    watch(tooFull) {
      let active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let previous: DiskLevel;
      const sample = async () => {
        try {
          const level = diskLevel(await measure());
          if (!active) return;
          if (level && level !== previous) tooFull(level);
          previous = level;
        } finally {
          if (active) timer = setTimeout(poll, pollMs);
        }
      };

      const poll = () => {
        void sample().catch(() => {});
      };
      poll();
      return () => {
        active = false;
        clearTimeout(timer);
      };
    },
  };
}
