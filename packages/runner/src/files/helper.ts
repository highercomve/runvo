import { walkFiles } from "./walk";

export const helperDone = "RUNVO_FILES_DONE";
export const artifactCount = 10_000;

// This function is sent to Bun in the helper container. It has no external state.
async function stepFilesHelper(walk: typeof walkFiles, done: string, maxArtifacts: number) {
  const fs = await import("node:fs/promises");
  const { constants } = await import("node:fs");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const [, mode, byteLimit, ...patterns] = process.argv;
  const limit = Number(byteLimit);
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const hash = createHash("sha256");
  const hardLinks = new Map<string, string>();
  const buffer = Buffer.alloc(64 * 1024);
  let bytes = 0;
  let entries = 0;
  let current = "";
  const fail = () => {
    throw new Error("Cannot use file");
  };

  const account = (size: number) => {
    bytes += size;
    if (bytes > limit) throw Object.assign(new Error(), { code: "LIMIT" });
  };

  const read = async (
    path: Buffer | string,
    size: number,
    append: (data: Buffer) => void | Promise<void>,
  ) => {
    const file = await fs.open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || (mode === "collect" && info.nlink !== 1) || info.size !== size) fail();
      for (let offset = 0; offset < size; ) {
        const { bytesRead } = await file.read(
          buffer,
          0,
          Math.min(size - offset, buffer.length),
          offset,
        );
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
  const scanned =
    (collecting: boolean) =>
    async (path: Buffer, name: Buffer, info: import("node:fs").BigIntStats) => {
      current = name.toString() || (collecting ? "artifacts" : "workspace");
      if (++entries > 2_000_000) throw Object.assign(new Error(), { code: "ENTRIES" });
      const encoded = name.toString("base64");
      const artifactName = collecting ? decode.decode(name) : "";
      if (info.isDirectory()) {
        if (mode === "hash") hash.update(JSON.stringify([encoded, "directory", Number(info.mode)]));
      } else if (!name.length) {
        fail();
      } else if (info.isFile() && (!collecting || info.nlink === 1n)) {
        const size = Number(info.size);
        if (collecting) {
          if (artifacts.length >= maxArtifacts) throw Object.assign(new Error(), { code: "COUNT" });
          account(size + name.length);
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
        if (mode === "hash")
          hash.update(JSON.stringify([encoded, "link", Buffer.from(target).toString("base64")]));
      } else if (collecting || (!info.isFIFO() && !info.isSocket())) {
        fail();
      }
    };

  const delta = async () => {
    let linked = false;
    const child = (parent: Buffer, name: Buffer) => Buffer.concat([parent, Buffer.from("/"), name]);
    const item = async (path: Buffer) =>
      fs.lstat(path, { bigint: true }).catch((error: unknown) => {
        if (
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "ENOENT"
        )
          throw error;
        return undefined;
      });

    const count = (info: import("node:fs").BigIntStats, sign: number) => {
      entries += sign;
      if (info.isFile() && info.nlink > 1n) linked = true;
      if (info.isFile() || info.isSymbolicLink()) bytes += sign * Number(info.size);
    };

    const tree = async (
      path: Buffer,
      info: import("node:fs").BigIntStats | undefined,
      sign: number,
    ) => {
      if (!info) return;
      count(info, sign);
      if (!info.isDirectory()) return;
      for (const name of await fs.readdir(path, { encoding: "buffer" })) {
        const member = child(path, name);
        await tree(member, await item(member), sign);
      }
    };

    const compare = async (upper: Buffer, before: Buffer, after: Buffer) => {
      const prev = await item(before);
      const next = await item(after);
      if (!prev?.isDirectory() || !next?.isDirectory()) {
        await tree(before, prev, -1);
        await tree(after, next, 1);
        return;
      }
      const changes = new Map(
        (await fs.readdir(upper, { encoding: "buffer" })).map((name) => [
          name.toString("base64"),
          name,
        ]),
      );
      const visible = new Set(
        (await fs.readdir(after, { encoding: "buffer" })).map((name) => name.toString("base64")),
      );
      // An opaque directory can hide names without a whiteout for each one.
      for (const name of await fs.readdir(before, { encoding: "buffer" })) {
        const key = name.toString("base64");
        if (!visible.has(key) && !changes.has(key)) {
          const gone = child(before, name);
          await tree(gone, await item(gone), -1);
        }
      }
      for (const name of changes.values()) {
        await compare(child(upper, name), child(before, name), child(after, name));
      }
    };
    await compare(Buffer.from("/upper"), Buffer.from("/before"), Buffer.from("/source"));
    console.log(linked ? "full" : `${bytes} ${entries}`);
  };
  const changedPaths = async () => {
    const before = new Map<string, string>();
    const changed = new Set<string>();
    const snapshot =
      (save: (name: string, digest: string) => void) =>
      async (path: Buffer, name: Buffer, info: import("node:fs").BigIntStats) => {
        const text = name.toString();
        if (!name.length || text === ".git" || text.startsWith(".git/")) return;
        const file = createHash("sha256").update(String(info.mode));
        if (info.isFile())
          await read(path, Number(info.size), (data) => {
            file.update(data);
          });
        if (info.isSymbolicLink()) file.update(await fs.readlink(path, { encoding: "buffer" }));
        save(name.toString("base64"), file.digest("hex"));
      };
    if (limit)
      await walk(
        "/before",
        snapshot((name, digest) => before.set(name, digest)),
      );
    await walk(
      "/source",
      snapshot((name, digest) => {
        if (before.get(name) !== digest) changed.add(name);
        before.delete(name);
      }),
    );
    for (const name of before.keys()) changed.add(name);
    console.log(hash.update([...changed].sort().join("\n")).digest("hex"));
  };
  try {
    if (mode === "reuse") {
      const names = new Set<string>();
      for (const pattern of patterns) {
        current = pattern;
        const glob = new Bun.Glob(pattern);
        let matched = false;
        for await (const name of glob.scan({ cwd: "/source", dot: true, onlyFiles: false })) {
          const info = await fs.lstat(join("/source", name));
          if (info.isDirectory()) continue;
          matched = true;
          names.add(name);
          if (names.size > 2_000_000) throw Object.assign(new Error(), { code: "ENTRIES" });
        }
        if (!matched) throw Object.assign(new Error(), { code: "MISSING" });
      }
      for (const name of [...names].sort()) {
        current = name;
        const path = join("/source", name);
        if (!path.startsWith("/source/") || (await fs.realpath(path)) !== path) fail();
        const size = (await fs.lstat(path)).size;
        account(size);
        hash.update(JSON.stringify([name, size]));
        await read(path, size, (data) => {
          hash.update(data);
        });
      }
      console.log(hash.digest("hex"));
    } else if (mode === "collect") {
      current = "output";
      const output = await fs.lstat("/source/output").catch((error: unknown) => {
        if (
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "ENOENT"
        )
          throw error;
      });
      if (output) {
        if (!output.isFile() || output.nlink !== 1) fail();
        if (output.size > 1_000_000) throw Object.assign(new Error(), { code: "OUTPUT_LIMIT" });
        await save("/source/output", output.size, "/destination/output");
        decode.decode(await fs.readFile("/destination/output"));
      }
      try {
        await walk("/source/artifacts", scanned(true));
      } catch (error) {
        if (
          current !== "output" ||
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "ENOENT"
        )
          throw error;
      }
      await fs.writeFile("/destination/manifest", JSON.stringify(artifacts), { flag: "wx" });
    } else if (mode === "sanitize") {
      await walk("/upper", async (_, name, info) => {
        if (info.isFIFO() || info.isSocket())
          await fs.unlink(Buffer.concat([Buffer.from("/source/"), name]));
      });
    } else if (mode === "changed-paths") {
      await changedPaths();
    } else if (mode === "delta") {
      await delta();
    } else if (mode !== "probe") {
      await walk("/source", scanned(false));
      current = "";
      if (mode === "copy") {
        const target = "/destination";
        const copy = Bun.spawnSync(
          ["cp", "-a", "--reflink=auto", "--no-preserve=ownership", "--", "/source/.", target],
          {
            env: { ...process.env, LC_ALL: "C" },
            stdout: "ignore",
            stderr: "pipe",
          },
        );
        if (copy.exitCode !== 0) {
          if (/No space left on device|Disk quota exceeded/.test(copy.stderr.toString()))
            throw Object.assign(new Error(), { code: "ENOSPC" });
          fail();
        }
        await walk(target, async (path, _, info) => {
          if (info.isFIFO() || info.isSocket()) await fs.unlink(path);
        });
      } else if (mode === "hash") {
        console.log(`${hash.digest("hex")}\n${bytes} ${entries}`);
      } else if (mode === "scan") {
        console.log(`${bytes} ${entries}`);
      }
    }
    console.log(done);
  } catch (error) {
    if (current) console.log(JSON.stringify(current));
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    process.exitCode =
      code === "ENOSPC" || code === "EDQUOT"
        ? 2
        : code === "LIMIT"
          ? 3
          : code === "COUNT"
            ? 4
            : code === "OUTPUT_LIMIT"
              ? 5
              : code === "ENTRIES"
                ? 6
                : code === "MISSING"
                  ? 7
                  : 1;
  }
}

export function helperCommand(
  mode:
    | "copy"
    | "collect"
    | "hash"
    | "scan"
    | "probe"
    | "delta"
    | "sanitize"
    | "reuse"
    | "changed-paths",
  limit: number,
  patterns: string[] = [],
): string[] {
  return [
    "bun",
    "-e",
    `await (${stepFilesHelper.toString()})(${walkFiles.toString()}, ${JSON.stringify(helperDone)}, ${artifactCount});`,
    mode,
    String(limit),
    ...patterns,
  ];
}
