import { mkdir, open, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export function pathFor(folder: string, id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid file id.");
  return join(folder, id);
}

export function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function syncFolder(folder: string): Promise<void> {
  const handle = await open(folder, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function makeFolder(folder: string): Promise<void> {
  const full = resolve(folder);
  await mkdir(full, { recursive: true, mode: 0o700 });
  // Sync ancestors too, since another concurrent call may have just created one.
  for (let path = full; ; path = dirname(path)) {
    await syncFolder(path);
    if (path === dirname(path)) break;
  }
}

export async function removeFile(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if (!missing(error)) throw error;
  }
  try {
    await syncFolder(dirname(file));
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export async function replaceFile<T>(file: string, write: (temporary: string) => Promise<T>): Promise<T> {
  const folder = dirname(file);
  const temporary = join(folder, `.${basename(file)}.${crypto.randomUUID()}.tmp`);
  await (await open(temporary, "wx", 0o600)).close();
  try {
    const answer = await write(temporary);
    const handle = await open(temporary, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    await syncFolder(folder);
    return answer;
  } catch (error) {
    await removeFile(temporary).catch(() => {});
    throw error;
  }
}
