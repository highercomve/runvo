// This function is sent to Bun in the helper container. It has no external state.
async function stepFilesHelper() {
  const fs = await import("node:fs/promises");
  const { constants } = await import("node:fs");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const [, mode, byteLimit] = process.argv;
  const limit = Number(byteLimit);
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const hash = createHash("sha256");
  const hardLinks = new Map<string, string>();
  const slash = Buffer.from("/");
  const buffer = Buffer.alloc(64 * 1024);
  let bytes = 0;
  let entries = 0;
  let current = "";
  const fail = () => {
    throw new Error("Cannot use file");
  };
  const account = (size: number) => {
    bytes += size;
    if (bytes > limit) fail();
  };
  const read = async (path: Buffer | string, size: number, append: (data: Buffer) => void | Promise<void>) => {
    const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || (mode === "collect" && info.nlink !== 1) || info.size !== size) fail();
      for (let offset = 0; offset < size; ) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(size - offset, buffer.length), offset);
        if (!bytesRead) fail();
        await append(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      if ((await file.read(buffer, 0, 1, size)).bytesRead) fail();
    } finally {
      await file.close();
    }
  };
  const save = async (path: Buffer | string, size: number, target: string) => {
    const file = await fs.open(target, "wx");
    try {
      await read(path, size, async (bytes) => {
        await file.writeFile(bytes);
      });
    } finally {
      await file.close();
    }
  };
  const artifacts: { name: string; file: string; size: number }[] = [];
  const walk = async (path: Buffer, name: Buffer, collecting: boolean): Promise<void> => {
    current = name.toString() || (collecting ? "artifacts" : "workspace");
    if (++entries > 2_000_000) fail();
    const info = await fs.lstat(path, { bigint: true });
    const encoded = name.toString("base64");
    const artifactName = collecting ? decode.decode(name) : "";
    if (info.isDirectory()) {
      if (mode === "hash") hash.update(JSON.stringify([encoded, "directory", Number(info.mode)]));
      const children = await fs.readdir(path, { encoding: "buffer" });
      children.sort(Buffer.compare);
      for (const child of children) {
        await walk(Buffer.concat([path, slash, child]), name.length ? Buffer.concat([name, slash, child]) : Buffer.from(child), collecting);
      }
    } else if (!name.length) {
      fail();
    } else if (info.isFile() && (!collecting || info.nlink === 1n)) {
      const size = Number(info.size);
      if (collecting) {
        account(size);
        const file = Bun.randomUUIDv7();
        await save(path, size, join("/destination", file));
        artifacts.push({ name: artifactName, file, size });
      } else {
        const inode = info.nlink > 1n ? `${info.dev}:${info.ino}` : undefined;
        const first = inode && hardLinks.get(inode);
        if (first) {
          if (mode === "hash") hash.update(JSON.stringify([encoded, "hardlink", first]));
          return;
        }
        if (inode) hardLinks.set(inode, encoded);
        account(size);
        if (mode === "hash") {
          hash.update(JSON.stringify([encoded, "file", Number(info.mode), size]));
          await read(path, size, (data) => {
            hash.update(data);
          });
        }
      }
    } else if (!collecting && info.isSymbolicLink()) {
      const target = await fs.readlink(path, { encoding: "buffer" });
      account(target.length);
      if (mode === "hash") hash.update(JSON.stringify([encoded, "link", Buffer.from(target).toString("base64")]));
    } else {
      fail();
    }
  };
  try {
    if (mode === "collect") {
      current = "output";
      const output = await fs.lstat("/source/output").catch((error: unknown) => {
        if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
      });
      if (output) {
        if (!output.isFile() || output.nlink !== 1 || output.size > 1_000_000) fail();
        await save("/source/output", output.size, "/destination/output");
        decode.decode(await fs.readFile("/destination/output"));
      }
      await walk(Buffer.from("/source/artifacts"), Buffer.alloc(0), true);
      await fs.writeFile("/destination/manifest", JSON.stringify(artifacts), { flag: "wx" });
    } else {
      await walk(Buffer.from("/source"), Buffer.alloc(0), false);
      if (mode === "copy") {
        const copy = Bun.spawnSync(["cp", "-a", "--reflink=auto", "--no-preserve=ownership", "--", "/source/.", "/destination"], { stdout: "ignore", stderr: "ignore" });
        if (copy.exitCode !== 0) fail();
      } else {
        console.log(hash.digest("hex"));
      }
    }
  } catch (error) {
    console.log(JSON.stringify(current));
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    process.exitCode = code === "ENOSPC" || code === "EDQUOT" ? 2 : 1;
  }
}

export function helperCommand(mode: "copy" | "collect" | "hash", limit: number): string[] {
  return ["bun", "-e", `await (${stepFilesHelper.toString()})();`, mode, String(limit)];
}
