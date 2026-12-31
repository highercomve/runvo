import { helperDone } from "./helper";

// Runs in the file helper. Only the compactor needs access to trusted overlay xattrs.
async function compact(done: string) {
  const fs = await import("node:fs/promises");
  const { dlopen } = await import("bun:ffi");
  const { symbols } = dlopen("libc.so.6", {
    llistxattr: { args: ["ptr", "ptr", "usize"], returns: "i32" },
    lgetxattr: { args: ["ptr", "ptr", "ptr", "usize"], returns: "i32" },
    lsetxattr: { args: ["ptr", "ptr", "ptr", "usize", "i32"], returns: "i32" },
  });
  const [, destination, copies, ...sources] = process.argv;
  const valid = (path: string) =>
    /^\/files\/(attempts|generations)\/[a-f0-9-]+(?:\/(copy|copying))?\/(upper|squashed)$/.test(
      path,
    );
  if (!destination || !valid(destination) || !sources.length || !sources.every(valid))
    throw new Error("Invalid compaction paths.");

  const term = (path: Buffer | string) => Buffer.concat([Buffer.from(path), Buffer.alloc(1)]);
  const child = (path: Buffer, name: Buffer) => Buffer.concat([path, Buffer.from("/"), name]);
  const attr = "trusted.overlay.opaque";
  const buffer = Buffer.alloc(65536);
  const get = (path: Buffer, name: string) => {
    const size = symbols.lgetxattr(term(path), term(name), buffer, buffer.length);
    if (size < 0) throw new Error("An overlay attribute could not be read.");
    return Buffer.from(buffer.subarray(0, size));
  };

  const set = (path: Buffer, name: string, value: Buffer) => {
    if (
      symbols.lsetxattr(term(path), term(name), value.length ? value : buffer, value.length, 0) !==
      0
    ) {
      throw new Error("An overlay attribute could not be saved.");
    }
  };

  const attrs = (path: Buffer) => {
    const size = symbols.llistxattr(term(path), buffer, buffer.length);
    if (size < 0) throw new Error("Overlay attributes could not be listed.");
    return buffer.toString("utf8", 0, size).split("\0").filter(Boolean);
  };

  const code = (error: unknown) =>
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;

  const info = (path: Buffer) =>
    fs.lstat(path).catch((error: unknown) => {
      if (code(error) !== "ENOENT") throw error;
      return undefined;
    });

  const metadata = async (from: Buffer, to: Buffer, stat: import("node:fs").Stats) => {
    await fs.lchown(to, stat.uid, stat.gid);
    if (!stat.isSymbolicLink()) await fs.chmod(to, stat.mode & 0o7777);
    for (const name of attrs(from)) {
      if (
        !name.startsWith("trusted.overlay.") ||
        (stat.isFile() && name === "trusted.overlay.whiteout")
      )
        set(to, name, get(from, name));
    }
    await fs.lutimes(to, stat.atime, stat.mtime);
  };

  const link = async (from: Buffer, to: Buffer, stat: import("node:fs").Stats) => {
    try {
      await fs.link(from, to);
    } catch (error) {
      if (
        copies === "false" ||
        !["EXDEV", "EMLINK", "EPERM", "EOPNOTSUPP"].includes(String(code(error)))
      )
        throw error;
      if (stat.isFile()) await fs.copyFile(from, to);
      else if (stat.isSymbolicLink())
        await fs.symlink(await fs.readlink(from, { encoding: "buffer" }), to);
      else throw error;
      await metadata(from, to, stat);
    }
  };

  const fold = async (
    from: Buffer[],
    to: Buffer,
    hides: boolean,
    stat: import("node:fs").Stats,
  ) => {
    const first = from[0];
    if (!first) throw new Error("A layer folder is missing.");
    await fs.mkdir(to, { mode: 0o700 });
    const dirs: Buffer[] = [];
    const names = new Map<string, Buffer>();
    let hasWhiteouts = false;
    for (const folder of from) {
      dirs.push(folder);
      const opaque = attrs(folder).includes(attr) ? get(folder, attr).toString() : "";
      for (const name of await fs.readdir(folder, { encoding: "buffer" }))
        names.set(name.toString("base64"), name);
      hasWhiteouts ||= opaque === "x";
      if (opaque === "y") {
        hides = true;
        break;
      }
    }
    for (const name of names.values()) {
      const out = child(to, name);
      const candidates: Buffer[] = [];
      let top: import("node:fs").Stats | undefined;
      let replaces = false;
      for (const dir of dirs) {
        const path = child(dir, name);
        const current = await info(path);
        if (!current) continue;
        if (!current.isDirectory()) {
          if (!top) await link(path, out, current);
          replaces = true;
          break;
        }
        top ??= current;
        candidates.push(path);
      }
      if (top) await fold(candidates, out, replaces, top);
    }
    await metadata(first, to, stat);
    if (hides || hasWhiteouts) set(to, attr, Buffer.from(hides ? "y" : "x"));
  };
  const first = sources[0];
  if (!first) throw new Error("No layers to join.");
  const root = Buffer.from(first);
  await fold(
    sources.map((source) => Buffer.from(source)),
    Buffer.from(destination),
    false,
    await fs.lstat(root),
  );
  console.log(done);
}

export function compactCommand(
  paths: string[],
  destination: string,
  sharedInput: boolean,
): string[] {
  return [
    "bun",
    "-e",
    `await (${compact.toString()})(${JSON.stringify(helperDone)});`,
    destination,
    String(!sharedInput),
    ...paths,
  ];
}
