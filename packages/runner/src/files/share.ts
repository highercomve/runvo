import { constants } from "node:fs";
import { link, lstat, open, rename, rm } from "node:fs/promises";
import { errorCode } from "./tree";
import { walkFiles } from "./walk";

const chunk = 1024 * 1024;
const slash = "/".charCodeAt(0);
/**
 * Missing or different in the input, too deep, or shared by too many: such a file keeps its own
 * copy.
 */
const keepsItsOwn = new Set<unknown>(["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EMLINK"]);

async function sameBytes(
  left: Buffer,
  right: Buffer,
  size: number,
  buffers: [Buffer, Buffer],
): Promise<boolean> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  await using one = await open(left, flags);
  await using other = await open(right, flags);
  for (let offset = 0; offset < size; ) {
    const length = Math.min(chunk, size - offset);
    const [a, b] = await Promise.all([
      one.read(buffers[0], 0, length, offset),
      other.read(buffers[1], 0, length, offset),
    ]);
    if (
      !a.bytesRead ||
      a.bytesRead !== b.bytesRead ||
      !buffers[0].subarray(0, a.bytesRead).equals(buffers[1].subarray(0, b.bytesRead))
    )
      return false;
    offset += a.bytesRead;
  }
  return true;
}

/**
 * Files that a step left as they were in its input take their room on the disk only once.
 * Both folders must be quiet, and nobody may write to them later: steps get copies.
 * `spare` is a free name on the same volume.
 */
export async function shareUnchanged(
  workspace: string,
  input: string,
  spare: string,
): Promise<void> {
  await rm(spare, { force: true });
  const buffers: [Buffer, Buffer] = [Buffer.alloc(chunk), Buffer.alloc(chunk)];
  // A step may have left a link where the input has a folder. Only real folders are entered.
  const folders = new Set<string>();
  const used = new Set<bigint>();
  await walkFiles(workspace, async (path, name, info) => {
    if (!info.isDirectory() && (!info.isFile() || !info.size || info.nlink !== 1n)) return;
    const parent = name.subarray(0, Math.max(0, name.lastIndexOf(slash))).toString("latin1");
    if (name.length && !folders.has(parent)) return;
    const old = name.length ? Buffer.concat([Buffer.from(`${input}/`), name]) : Buffer.from(input);
    try {
      const before = await lstat(old, { bigint: true });
      if (info.isDirectory()) {
        if (before.isDirectory()) folders.add(name.toString("latin1"));
        return;
      }
      if (!before.isFile() || before.mtimeNs !== info.mtimeNs || before.size !== info.size) return;
      if (
        before.mode !== info.mode ||
        before.uid !== info.uid ||
        before.gid !== info.gid ||
        used.has(before.ino)
      )
        return;
      if (!(await sameBytes(path, old, Number(info.size), buffers))) return;
      await link(old, spare);
      await rename(spare, path);
      used.add(before.ino);
    } catch (error) {
      if (!keepsItsOwn.has(errorCode(error))) throw error;
    }
  });
}
