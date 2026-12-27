import { constants } from "node:fs";
import { lstat, open, readdir, rmdir, unlink } from "node:fs/promises";

const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

type Path = string | Buffer;

const child = (path: Path, name: Buffer) => Buffer.concat([typeof path === "string" ? Buffer.from(path) : path, Buffer.from("/"), name]);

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
export async function repairAccess(path: Path, workspace: boolean): Promise<void> {
  const info = await lstat(path);
  const directory = info.isDirectory();
  if (!directory && (!info.isFile() || (!workspace && info.nlink !== 1))) return;
  const mode = info.mode & 0o777;
  const needed = directory ? 0o700 : 0o400;
  if ((mode & needed) !== needed) {
    const file = await open(path, noFollow | (directory ? constants.O_DIRECTORY : 0));
    try {
      await file.chmod(mode | needed);
    } finally {
      await file.close();
    }
  }
  if (directory) {
    for (const name of await readdir(path, { encoding: "buffer" })) await repairAccess(child(path, name), workspace);
  }
}

export async function removeTree(path: Path): Promise<void> {
  const info = await statIfPresent(path);
  if (!info) return;
  if (!info.isDirectory()) {
    await unlink(path);
    return;
  }
  const dir = await open(path, noFollow | constants.O_DIRECTORY);
  try {
    const mode = info.mode & 0o777;
    if ((mode & 0o700) !== 0o700) await dir.chmod(mode | 0o700);
    for (const name of await readdir(path, { encoding: "buffer" })) await removeTree(child(path, name));
  } finally {
    await dir.close();
  }
  await rmdir(path);
}
