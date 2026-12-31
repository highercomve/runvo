// Used by the runner and sent with the Bun helper. Keep paths in bytes.
export async function walkFiles(
  root: string,
  visit: (path: Buffer, name: Buffer, info: import("node:fs").BigIntStats) => Promise<void>,
  leave?: (path: Buffer) => Promise<void>,
) {
  const fs = await import("node:fs/promises");
  const { constants } = await import("node:fs");
  const slash = Buffer.from("/");
  const walk = async (path: Buffer, name: Buffer): Promise<void> => {
    const info = await fs.lstat(path, { bigint: true });
    await visit(path, name, info);
    if (!info.isDirectory()) return;
    // Rebase well before PATH_MAX. One descriptor covers the next segment of
    // the walk, so deep paths do not need an open directory at every level.
    const dir =
      path.length > 3_000
        ? await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        : undefined;
    try {
      const base = dir ? Buffer.from(`/proc/self/fd/${dir.fd}`) : path;
      const children = await fs.readdir(base, { encoding: "buffer" });
      children.sort(Buffer.compare);
      for (const child of children) {
        await walk(
          Buffer.concat([base, slash, child]),
          name.length ? Buffer.concat([name, slash, child]) : Buffer.from(child),
        );
      }
      await leave?.(path);
    } finally {
      await dir?.close();
    }
  };
  await walk(Buffer.from(root), Buffer.alloc(0));
}
