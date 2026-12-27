import { constants } from "node:fs";
import { chmod, lchown, lstat, open } from "node:fs/promises";
import { walkFiles } from "./walk";

const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

type Path = string | Buffer;

export async function statIfPresent(path: Path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

export async function syncDirectory(path: string): Promise<void> {
  const dir = await open(path, noFollow | constants.O_DIRECTORY);
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

export async function syncTree(path: string): Promise<void> {
  // The caller passes a trusted directory on the files volume.
  const sync = Bun.spawn(["sync", "-f", "--", path], { stdout: "ignore", stderr: "ignore" });
  if ((await sync.exited) !== 0) throw Object.assign(new Error("The files volume could not be synced."), { code: "EIO" });
}

// Only call while the execution is quiet. Repair access without following links.
export async function repairAccess(path: string, workspace: boolean): Promise<void> {
  await walkFiles(path, async (entry, _, info) => {
    const directory = info.isDirectory();
    if (!directory && (!info.isFile() || (!workspace && info.nlink !== 1n))) return;
    if (process.getuid?.() === 0 && (info.uid !== 1000n || info.gid !== 1000n)) await lchown(entry, 1000, 1000);
    const mode = Number(info.mode) & 0o777;
    const needed = directory ? 0o700 : 0o400;
    if ((mode & needed) !== needed) await chmod(entry, mode | needed);
  });
}

export async function removeTree(path: string): Promise<void> {
  const remove = Bun.spawn(["rm", "-rf", "--", path], { stdout: "ignore", stderr: "ignore" });
  if ((await remove.exited) !== 0) throw Object.assign(new Error("The folder could not be removed."), { code: "EBUSY" });
}
