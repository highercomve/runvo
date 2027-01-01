import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  chown,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join, posix, relative } from "node:path";
import type { ExecutionId, FileId, Result } from "@runvo/core";
import { id, ok, reached, refuse } from "@runvo/core";
import type { LaunchSpec, PublishedWorkspace } from "@runvo/protocol";
import { SHIM_FOLDER } from "@runvo/protocol";
import type { ArchiveWorkspace, RunnerSettings, StartHelper, StepFiles } from "../interfaces";
import { Refused } from "../start/docker";
import { compactCommand } from "./compact";
import { artifactCount, helperCommand, helperDone } from "./helper";
import { overlayVolumes, workspaceLimit } from "./overlay";
import { shareUnchanged } from "./share";
import {
  errorCode,
  removeTree,
  repairAccess,
  statIfPresent,
  syncDirectory,
  syncTree,
} from "./tree";
import { walkFiles } from "./walk";

const artifactLimit = 500_000_000;
const fileId = id<"file">();
const executionId = id<"execution">();
const resultsMount = "/runvo";
const privateTargets = ["/tmp", "/home/agent"];

export const stepEnvironment = {
  RUNVO_OUTPUT: `${resultsMount}/output`,
  RUNVO_ARTIFACTS: `${resultsMount}/artifacts`,
};

export const stepWorkingDirectory = "/workspace";
export const ghDataHome = "/home/agent/.local/share";
export const ghExtensions = `${ghDataHome}/gh/extensions`;

type Artifact = { name: string; file: string; size: number };
type Input = { folder: string; input?: FileId };
type Mount = Parameters<StartHelper>[0]["mounts"][number];

function isArtifact(entry: unknown): entry is Artifact {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "name" in entry &&
    typeof entry.name === "string" &&
    "file" in entry &&
    fileId.safeParse(entry.file).success &&
    "size" in entry &&
    typeof entry.size === "number" &&
    Number.isSafeInteger(entry.size) &&
    entry.size >= 0
  );
}

async function directory(path: string, writable = false): Promise<void> {
  try {
    await mkdir(path);
  } catch (error) {
    if (errorCode(error) !== "EEXIST" || !(await lstat(path)).isDirectory()) throw error;
  }
  if (writable && process.getuid?.() === 0) await chown(path, 1000, 1000);
}

function failed(error: unknown, message: string) {
  switch (errorCode(error)) {
    case "ENOSPC":
    case "EDQUOT":
      return refuse("unavailable", "The disk is full.");
    case "ENOENT":
      return refuse("not_found", message);
    case "EACCES":
    case "EPERM":
    case "EROFS":
    case "EIO":
    case "ENOTDIR":
    case "ELOOP":
    case "ENAMETOOLONG":
    case "EMFILE":
    case "ENFILE":
    case "EBUSY":
    case "ENOTEMPTY":
    case "EEXIST":
      return refuse("unavailable", message);
    default:
      throw error;
  }
}

function overlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

async function layerHash(upper: string, lowerHash: string) {
  const hash = createHash("sha256").update(lowerHash);
  const links = new Map<bigint, string>();
  let bytes = 0;
  await walkFiles(upper, async (path, name, info) => {
    const encoded = name.toString("base64");
    hash.update(JSON.stringify([encoded, Number(info.mode), String(info.rdev)]));
    if (info.isSymbolicLink())
      hash.update(
        JSON.stringify((await readlink(path, { encoding: "buffer" })).toString("base64")),
      );
    if (!info.isFile()) return;
    const first = links.get(info.ino);
    if (first !== undefined) {
      hash.update(JSON.stringify(first));
      return;
    }
    if (info.nlink > 1n) links.set(info.ino, encoded);
    bytes += Number(info.blocks) * 512;
    hash.update(JSON.stringify(String(info.size)));
    await using file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
  });
  return { hash: hash.digest("hex"), bytes };
}

export function makeStepFiles(
  settings: RunnerSettings,
  startHelper: StartHelper,
  archiveWorkspace?: ArchiveWorkspace,
): StepFiles {
  const root = settings.filesFolder;
  const overlay = settings.dockerSocket ? overlayVolumes(settings) : undefined;
  const attempts = join(root, "attempts");
  const generations = join(root, "generations");
  const artifacts = join(root, "artifacts");
  const trash = join(root, "discarded");
  const attempt = (execution: ExecutionId) => join(attempts, executionId.parse(execution));
  const copy = (execution: ExecutionId) => join(attempt(execution), "copy");
  const generation = (file: FileId) => join(generations, fileId.parse(file));
  const workPath = (execution: ExecutionId) => join(attempt(execution), "work");
  const privateWork = (execution: ExecutionId) => join(attempt(execution), "private-work");
  const privateVolume = (execution: ExecutionId, slot: number | "probe") =>
    `${execution}-private-${slot}`;
  const artifactPath = (file: FileId) => join(artifacts, fileId.parse(file));
  const mount = (path: string, at: string, readOnly = false): Mount => ({
    volume: settings.filesVolume,
    subpath: relative(root, path),
    at,
    readOnly,
  });

  const pending = new Map<ExecutionId, Promise<unknown>>();
  const separate = async <T>(execution: ExecutionId, work: () => Promise<T>): Promise<T> => {
    const task = (pending.get(execution) ?? Promise.resolve()).then(work, work);
    pending.set(execution, task);
    try {
      return await task;
    } finally {
      if (pending.get(execution) === task) pending.delete(execution);
    }
  };

  const runHelper = async (
    mode: Parameters<typeof helperCommand>[0],
    limit: number,
    mounts: Mount[],
    patterns?: string[],
  ): Promise<Result<string>> => {
    // Helpers of an earlier runner must be gone before this runner reuses staging.
    const { code, output } = await startHelper({
      command: helperCommand(mode, limit, patterns),
      mounts,
      seconds: 30 * 60,
      ...(mode === "sanitize" && { overlayMaintenance: "clean" }),
      ...((mode === "scan" || mode === "delta" || mode === "reuse" || mode === "changed-paths") &&
        overlay && { overlayMaintenance: "read" }),
    });
    const lines = output.trim().split("\n");
    if (code === 0) {
      if (lines.pop()?.trim() !== helperDone)
        return refuse("unavailable", "The file helper did not finish. Try again.");
      return ok(lines.join("\n").trim());
    }
    if (code === 3)
      return refuse("invalid", `The files are larger than the limit of ${limit} bytes.`);
    if (code === 5)
      return refuse("invalid", "The output is larger than the limit of 1000000 bytes.");
    if (code === 6) return refuse("invalid", "The workspace has more than 2000000 entries.");
    if (code === 4) return refuse("invalid", `There are more than ${artifactCount} artifacts.`);
    if (code === 2) return refuse("unavailable", "The disk is full.");
    const path = output.trim();
    if (code === 7)
      return refuse("not_found", `Reuse file or pattern ${path} did not match a file.`);
    return refuse(
      "invalid",
      path.startsWith('"') && path.endsWith('"') && path.length < 5_000
        ? `Cannot use ${path}.`
        : `The file helper could not ${mode} the files.`,
    );
  };

  const helper = (
    mode: "copy" | "collect" | "hash" | "scan",
    limit: number,
    source: string,
    destination?: string,
  ) =>
    runHelper(mode, limit, [
      mount(source, "/source", true),
      ...(destination ? [mount(destination, "/destination")] : []),
    ]);

  const overlayMount = (volume: string, at: string, readOnly: boolean): Mount => ({
    volume,
    subpath: "",
    at,
    readOnly,
  });

  const makeVolatile = async (execution: ExecutionId, slot: number | "probe", upper: string) => {
    const scratch = privateWork(execution);
    const work = join(scratch, `work-${slot}`);
    await directory(work);
    try {
      return await overlay?.make(
        privateVolume(execution, slot),
        [relative(root, join(scratch, "empty"))],
        {
          upper: relative(root, upper),
          work: relative(root, work),
          volatile: true,
        },
      );
    } catch (error) {
      // Whatever the reason of the refusal, a plain folder works too.
      if (!(error instanceof Refused)) throw error;
    }
  };

  let volatileSupport: Promise<boolean> | undefined;
  const probeVolatile = async (execution: ExecutionId) => {
    const scratch = privateWork(execution);
    const upper = join(scratch, "probe-upper");
    await directory(upper, true);
    try {
      const volume = await makeVolatile(execution, "probe", upper);
      return !!volume && (await runHelper("probe", 0, [overlayMount(volume, "/source", true)])).ok;
    } catch (error) {
      if (!(error instanceof Refused) || error.status !== 500) throw error;
      return false;
    } finally {
      if (await overlay?.remove(privateVolume(execution, "probe"))) {
        await removeOwned(upper);
        await removeOwned(join(scratch, "work-probe"));
      }
    }
  };

  const releasePrivate = async (execution: ExecutionId) => {
    if (!overlay) return true;
    const volumes = overlay;
    const slots = ["probe", ...privateTargets.keys()] as const;
    const released = await Promise.allSettled(
      slots.map((slot) => volumes.remove(privateVolume(execution, slot))),
    );
    for (const result of released) if (result.status === "rejected") throw result.reason;
    return released.every((result) => result.status === "fulfilled" && result.value);
  };

  // The caller has established that Docker won't start or write to these folders.
  const removePrivate = async (execution: ExecutionId) => {
    await removeOwned(join(attempt(execution), "private"));
    const released = await releasePrivate(execution);
    if (released) await removeOwned(privateWork(execution));
    return released;
  };

  const preparePrivate = async (
    execution: ExecutionId,
    paths: string[],
    tools: LaunchSpec["tools"],
    mounts: Mount[],
  ) => {
    const base = attempt(execution);
    const scratch = privateWork(execution);
    const folder = join(base, "private");
    if (overlay) {
      // Keep the fence after cleanup. The work directory also fences attempts prepared by older
      // runners.
      await using fence = await open(join(base, "private-prepared"), "wx");
      await mkdir(scratch);
    }
    try {
      let supported = false;
      if (overlay) {
        await syncDirectory(base);
        await directory(join(scratch, "empty"));
        volatileSupport ??= probeVolatile(execution).catch((error) => {
          volatileSupport = undefined;
          throw error;
        });
        supported = await volatileSupport;
      }
      await directory(folder);
      const plain: Mount[] = [];
      const volatile: Mount[] = [];
      const scratchVolumes: string[] = [];
      for (const [index, path] of paths.entries()) {
        const upper = join(folder, String(index));
        await directory(upper, true);
        if (path === "/home/agent" && tools.length) {
          // The read-only extensions mount must have user-owned parent directories.
          const parents = new Set<string>();
          if (tools.some(({ tool }) => tool === "gh"))
            for (const part of [".local", ".local/share", ".local/share/gh"]) parents.add(part);
          for (const { definition } of tools) {
            const location = definition?.login?.location;
            if (!location || !("home" in location)) continue;
            const parts = location.home.split("/");
            for (let i = 1; i < parts.length; i++) parents.add(parts.slice(0, i).join("/"));
          }
          for (const part of parents) await directory(join(upper, part), true);
        }
        const useOverlay = supported && index < privateTargets.length;
        if (useOverlay && path === "/tmp") await chmod(upper, 0o1777);
        const volume = useOverlay ? await makeVolatile(execution, index, upper) : undefined;
        const bind = mount(upper, path);
        if (!volume && useOverlay && path === "/tmp") await chmod(upper, 0o755);
        plain.push(bind);
        volatile.push(volume ? overlayMount(volume, path, false) : bind);
        if (volume) scratchVolumes.push(volume);
      }
      return {
        mounts: [...mounts, ...volatile],
        ...(scratchVolumes.length && {
          scratch: {
            volumes: scratchVolumes,
            async fallback() {
              if (!(await releasePrivate(execution)))
                throw new Error("The step's scratch volumes are still in use.");
              await removeOwned(scratch);
              if (volatile[0]?.volume !== plain[0]?.volume) await chmod(join(folder, "0"), 0o755);
              return [...mounts, ...plain];
            },
          },
        }),
      };
    } catch (error) {
      await removePrivate(execution).catch(() => {});
      throw error;
    }
  };

  /** The published files that a copy began with, also over several attempts. */
  const inputOf = async (folder: string): Promise<FileId | undefined> => {
    const note = join(folder, "input");
    return (await statIfPresent(note)) ? fileId.parse(await readFile(note, "utf8")) : undefined;
  };

  const saveCopy = async (execution: ExecutionId, staging: string) => {
    await writeFile(join(staging, "owner"), execution, { flag: "wx" });
    await syncTree(staging);
    await rename(staging, copy(execution));
    await syncDirectory(attempt(execution));
    await syncDirectory(attempts);
    await syncDirectory(root);
  };

  const readNote = async (path: string) =>
    (await statIfPresent(path)) ? await readFile(path, "utf8") : undefined;

  const saveNote = async (path: string, text: string) => {
    await using handle = await open(`${path}.tmp`, "w");
    await handle.writeFile(text);
    await handle.sync();
    await rename(`${path}.tmp`, path);
    await syncDirectory(join(path, ".."));
  };

  const lowerOf = async (folder: string) => {
    const note = await readNote(join(folder, "lower"));
    if (!note) return undefined;
    const [kind, id] = note.split(" ");
    if (kind === "generation") return generation(fileId.parse(id));
    if (kind === "attempt") return copy(executionId.parse(id));
    throw new Error("Invalid workspace input.");
  };

  const sharedOf = async (folder: string) => {
    const source = await readNote(join(folder, "shared"));
    if (!source) return undefined;
    const layer = generation(fileId.parse(source));
    return (await statIfPresent(join(layer, "upper"))) ? layer : undefined;
  };

  const lowersOf = async (folder: string) => {
    const visited = new Set<string>();
    const paths: string[] = [];
    let current = folder;
    if (!(await statIfPresent(root))?.isDirectory()) return undefined;
    const realRoot = await realpath(root);
    for (;;) {
      if (visited.has(current)) throw new Error("Circular workspace layers.");
      visited.add(current);
      if (!(await statIfPresent(current))?.isDirectory()) return undefined;
      if ((await realpath(current)) !== join(realRoot, relative(root, current)))
        throw new Error("A workspace path contains a symbolic link.");
      const lower = await lowerOf(current);
      const path = join((await sharedOf(current)) ?? current, lower ? "upper" : "workspace");
      if (!(await statIfPresent(path))?.isDirectory()) return undefined;
      if (!paths.includes(path)) paths.push(path);
      const compacted = join(current, "squashed");
      if ((await statIfPresent(compacted))?.isDirectory()) paths.push(compacted);
      if (!lower) return paths;
      current = lower;
    }
  };

  const readView = async (name: string, folder: string, at: string): Promise<Mount | undefined> => {
    const paths = await lowersOf(folder);
    if (!paths?.length) return undefined;
    const [first] = paths;
    if (paths.length === 1 && first) return mount(first, at, true);
    const volume = await overlay?.make(
      name,
      paths.map((path) => relative(root, path)),
    );
    return volume ? overlayMount(volume, at, true) : undefined;
  };

  const withView = async <T>(
    name: string,
    folder: string,
    at: string,
    read: (view: Mount) => Promise<Result<T>>,
  ): Promise<Result<T>> => {
    try {
      const view = await readView(name, folder, at);
      return view ? await read(view) : refuse("not_found", "The step's input files are missing.");
    } finally {
      await overlay?.remove(name);
    }
  };

  const parseUsage = (text: string) => {
    const [bytes, entries] = text.split(" ").map(Number);
    if (
      bytes === undefined ||
      entries === undefined ||
      !Number.isSafeInteger(bytes) ||
      !Number.isSafeInteger(entries)
    ) {
      throw new Error("Invalid workspace size.");
    }
    return { bytes, entries };
  };

  const changedPaths = async (execution: ExecutionId, target: string) => {
    const receipt = join(target, "changed-paths");
    const saved = await readNote(receipt);
    if (saved) return saved;
    const input = await inputOf(target);
    const measure = (before?: Mount) =>
      withView(`${execution}-changes`, target, "/source", (source) =>
        runHelper("changed-paths", before ? 1 : 0, before ? [before, source] : [source]),
      );
    const result = input
      ? await withView(`${execution}-changes-before`, generation(input), "/before", measure)
      : await measure();
    if (!result.ok || !/^[0-9a-f]{64}$/.test(result.value)) return;
    await saveNote(receipt, result.value);
    return result.value;
  };

  const usageOf = async (
    name: string,
    folder: string,
  ): Promise<Result<{ bytes: number; entries: number }>> => {
    const note = join(folder, "usage");
    const saved = await readNote(note);
    if (saved) return ok(parseUsage(saved));
    const lower = await lowerOf(folder);
    const scan = () =>
      withView(name, folder, "/source", (source) =>
        runHelper("scan", Number.MAX_SAFE_INTEGER, [source]),
      );
    let result: Result<string> | undefined;
    if (lower) {
      const baseline = await readNote(join(folder, "baseline"));
      const base = baseline ? ok(parseUsage(baseline)) : await usageOf(name, lower);
      if (!base.ok) return base;
      const shared = await sharedOf(folder);
      const upper = join(shared ?? folder, "upper");
      if (!shared && !(await readdir(upper)).length) {
        result = ok(`${base.value.bytes} ${base.value.entries}`);
      } else {
        const measure = (before: Mount) =>
          withView(name, folder, "/source", (source) =>
            runHelper("delta", 0, [before, source, mount(upper, "/upper", true)]),
          );
        let delta: Result<string>;
        if (baseline && overlay) {
          const volumeName = `${name}-before`;
          try {
            const paths = await lowersOf(folder);
            const volume =
              paths &&
              (await overlay.make(
                volumeName,
                paths.slice(1).map((path) => relative(root, path)),
              ));
            delta = volume
              ? await measure(overlayMount(volume, "/before", true))
              : refuse("unavailable", "The workspace layers could not be read.");
          } finally {
            await overlay.remove(volumeName);
          }
        } else {
          delta = await withView(`${name}-before`, lower, "/before", measure);
        }
        if (!delta.ok) return delta;
        if (delta.value !== "full") {
          const { bytes, entries } = parseUsage(delta.value);
          result = ok(`${base.value.bytes + bytes} ${base.value.entries + entries}`);
        }
      }
    }
    result ??= await scan();
    if (!result.ok) return result;
    await saveNote(note, result.value);
    return ok(parseUsage(result.value));
  };

  const within = async (name: string, folder: string, limit: number): Promise<Result<null>> => {
    const size = await usageOf(name, folder);
    if (!size.ok) return size;
    if (size.value.bytes > limit)
      return refuse("invalid", `The files are larger than the limit of ${limit} bytes.`);
    if (size.value.entries > 2_000_000)
      return refuse("invalid", "The workspace has more than 2000000 entries.");
    return ok(null);
  };

  const hashOf = async (folder: string): Promise<Result<string>> => {
    const note = join(folder, "hash");
    const saved = await readNote(note);
    if (saved) return ok(saved);
    const lower = await lowerOf(folder);
    let hash: string;
    if (lower) {
      const history = await readNote(join(folder, "history"));
      const base = history ? ok(history) : await hashOf(lower);
      if (!base.ok) return base;
      const shared = await sharedOf(folder);
      if (shared || (await readNote(join(folder, "reuse-key")))) {
        const receipt = join(shared ?? folder, "layer");
        let saved = await readNote(receipt);
        if (!saved) {
          if (shared) throw new Error("The reused layer has no receipt.");
          const layer = await layerHash(join(folder, "upper"), "");
          saved = `${layer.hash} ${layer.bytes}`;
          await saveNote(receipt, saved);
        }
        hash = createHash("sha256")
          .update(base.value)
          .update(saved.split(" ")[0] ?? "")
          .digest("hex");
      } else {
        hash = (await layerHash(join(folder, "upper"), base.value)).hash;
      }
    } else {
      const measured = await helper("hash", workspaceLimit, join(folder, "workspace"));
      if (!measured.ok) return measured;
      const [digest, usage] = measured.value.split("\n");
      if (usage) await saveNote(join(folder, "usage"), usage);
      hash = digest ?? "";
    }
    if (!/^[0-9a-f]{64}$/.test(hash))
      return refuse("unavailable", "The file helper returned an invalid hash. Try again.");
    await saveNote(note, hash);
    return ok(hash);
  };

  const makeCopy = async (
    execution: ExecutionId,
    from?: Input,
    limit = workspaceLimit,
  ): Promise<Result<null>> => {
    const base = attempt(execution);
    const target = copy(execution);
    if (await statIfPresent(target)) return ok(null);
    if (from && (await statIfPresent(join(from.folder, "no-copy"))))
      return refuse("unavailable", "A shared workspace must use Docker layers.");
    await directory(attempts);
    await directory(base);
    const staging = join(base, "copying");
    await removeTree(staging);
    await directory(staging);
    const workspace = join(staging, "workspace");
    await directory(workspace, true);
    if (from) {
      const copied = await withView(`${execution}-copy`, from.folder, "/source", (source) =>
        runHelper("copy", limit, [source, mount(workspace, "/destination")]),
      );
      if (!copied.ok) {
        await removeTree(staging);
        return copied;
      }
      if (from.input) await writeFile(join(staging, "input"), from.input, { flag: "wx" });
    }
    await saveCopy(execution, staging);
    return ok(null);
  };

  // Pin acquisition, folder moves and deletion must see one another.
  let inputs: Promise<unknown> = Promise.resolve();
  const withInputs = <T>(work: () => Promise<T>): Promise<T> => {
    const task = inputs.then(work, work);
    inputs = task;
    return task;
  };

  const members = async (folder: string) =>
    (await statIfPresent(folder)) ? await readdir(folder) : [];

  const compactInput = async (
    execution: ExecutionId,
    input: Input,
    paths: string[],
    staging: string,
    sharedInput: boolean,
    top?: string,
  ) => {
    const complete = paths.at(-1);
    const stack = top ? [top, ...paths] : paths;
    if (
      !overlay ||
      !complete ||
      paths.length < 2 ||
      (stack.length <= 20 &&
        (await overlay.fits(
          stack.map((path) => relative(root, path)),
          relative(root, copy(execution)),
          relative(root, workPath(execution)),
        )))
    )
      return ok({ paths, lower: undefined });
    const inside = (path: string) => join("/files", relative(root, path));
    const { code, output } = await startHelper({
      command: compactCommand(
        paths.slice(0, -1).map(inside),
        inside(join(staging, "squashed")),
        sharedInput,
      ),
      mounts: [overlayMount(settings.filesVolume, "/files", false)],
      overlayMaintenance: "compact",
      seconds: 30 * 60,
    });
    if (code || output.trim() !== helperDone)
      return refuse("unavailable", "The workspace layers could not be joined.");
    const basePath = relative(root, complete).split("/");
    const baseKind = basePath[0] === "generations" ? "generation" : "attempt";
    const history = await hashOf(input.folder);
    if (!history.ok) return history;
    const measured = await usageOf(`${execution}-size`, input.folder);
    if (!measured.ok) return measured;
    await writeFile(join(staging, "history"), history.value, { flag: "wx" });
    await writeFile(
      join(staging, "baseline"),
      `${measured.value.bytes} ${measured.value.entries}`,
      { flag: "wx" },
    );
    return ok({
      paths: [join(copy(execution), "squashed"), complete],
      lower: `${baseKind} ${basePath[1]}`,
    });
  };

  const prepareOverlay = async (
    execution: ExecutionId,
    input: Input,
    limit: number,
    from: string,
    sharedInput: boolean,
  ): Promise<Result<Mount | undefined>> => {
    if (!overlay) return ok(undefined);
    const paths = await lowersOf(input.folder);
    const first = paths?.[0];
    if (!paths || !first) return refuse("not_found", "The step's input files are missing.");
    const size = await within(`${execution}-size`, input.folder, limit);
    if (!size.ok) return size;
    const info = await lstat(first);
    if (info.dev !== (await lstat(root)).dev) return ok(undefined);
    const base = attempt(execution);
    const saved = copy(execution);
    const work = workPath(execution);
    const volumeFor = (paths: string[]) =>
      overlay.make(
        execution,
        paths.map((path) => relative(root, path)),
        {
          upper: relative(root, join(saved, "upper")),
          work: relative(root, work),
        },
      );
    if (await statIfPresent(saved)) {
      if (!(await lowerOf(saved))) return ok(undefined);
      if (await statIfPresent(join(saved, "quiet")))
        return refuse("changed_meanwhile", "The step has already ended.");
      const savedPaths = await lowersOf(saved);
      const volume = savedPaths && (await volumeFor(savedPaths.slice(1)));
      return volume
        ? ok(overlayMount(volume, stepWorkingDirectory, false))
        : refuse("unavailable", "The step's workspace volume is unavailable.");
    }

    const staging = join(base, "copying");
    const discard = async () => {
      if (!(await overlay.remove(execution)))
        throw Object.assign(new Error("The step's workspace is still in use."), { code: "EBUSY" });
      await removeTree(staging);
    };
    await discard();
    await directory(staging);
    await directory(work);
    const upper = join(staging, "upper");
    await directory(upper, true);
    await chmod(upper, info.mode & 0o7777);
    await utimes(upper, info.atime, info.mtime);
    await saveNote(join(staging, "lower"), `${from} ${limit}`);
    if (sharedInput) await saveNote(join(staging, "no-copy"), "");
    const compacted = await compactInput(execution, input, paths, staging, sharedInput);
    if (!compacted.ok) {
      await discard();
      return compacted.problems[0]?.code === "unavailable" && !sharedInput
        ? ok(undefined)
        : compacted;
    }
    const { paths: mountPaths, lower } = compacted.value;
    from = lower ?? from;
    await saveNote(join(staging, "lower"), `${from} ${limit}`);
    if (input.input) await writeFile(join(staging, "input"), input.input, { flag: "wx" });
    await saveCopy(execution, staging);

    let keep = false;
    try {
      let volume: string | undefined;
      try {
        volume = await volumeFor(mountPaths);
        if (!volume) return ok(undefined);
        const checked = await runHelper("probe", 0, [overlayMount(volume, "/source", true)]);
        if (!checked.ok) return checked;
      } catch (error) {
        if (!(error instanceof Refused) || error.status !== 500) throw error;
        return ok(undefined);
      }
      keep = true;
      return ok(overlayMount(volume, stepWorkingDirectory, false));
    } finally {
      if (!keep) {
        await discard();
        await removeTree(saved);
        await syncDirectory(base);
      }
    }
  };

  const reuseKey = async (spec: LaunchSpec, input: Input) => {
    const { execution, reuse, image, env, hosts, limits, script } = spec;
    if (!reuse) throw new Error("Reuse is missing.");
    const found = await withView(`${execution}-reuse`, input.folder, "/source", (view) =>
      runHelper("reuse", workspaceLimit, [view], reuse.files),
    );
    if (!found.ok) return found;
    if (!/^[0-9a-f]{64}$/.test(found.value))
      return refuse("unavailable", "The file helper returned an invalid reuse hash.");
    return ok(
      createHash("sha256")
        .update(
          JSON.stringify([
            reuse.project,
            reuse.trusted,
            reuse.definition,
            image,
            script,
            Object.entries(env).sort(),
            hosts,
            limits,
            found.value,
          ]),
        )
        .digest("hex"),
    );
  };

  const availableLayer = async (source: FileId, key: string) => {
    const folder = generation(source);
    return (
      !!(await statIfPresent(join(folder, "upper")))?.isDirectory() &&
      !(await statIfPresent(join(folder, "discarded"))) &&
      (await readNote(join(folder, "reuse-key"))) === key &&
      !!(await statIfPresent(join(folder, "layer")))
    );
  };

  const attachShared = async (
    execution: ExecutionId,
    from: FileId,
    source: FileId,
    key: string,
    limit: number,
  ) => {
    if (!(await availableLayer(source, key))) return ok(false);
    const staging = join(attempt(execution), "copying");
    await removeTree(staging);
    await directory(staging);
    const input = { folder: generation(from), input: from };
    const paths = await lowersOf(input.folder);
    if (!paths) return refuse("not_found", "The step's input files are missing.");
    const compacted = await compactInput(
      execution,
      input,
      paths,
      staging,
      true,
      join(generation(source), "upper"),
    );
    if (!compacted.ok) return compacted;
    await writeFile(
      join(staging, "lower"),
      `${compacted.value.lower ?? `generation ${from}`} ${limit}`,
    );
    await writeFile(join(staging, "input"), from);
    await writeFile(join(staging, "shared"), source);
    await writeFile(join(staging, "no-copy"), "");
    await writeFile(join(staging, "quiet"), "");
    await saveCopy(execution, staging);
    return ok(true);
  };

  const hashing = new Map<ExecutionId, string>();
  const references = async () => {
    const used = new Set(hashing.values());
    const abandoned: { entry: string; data: string; name: string }[] = [];
    const visit = async (entry: string, data: string, name: string) => {
      if (await statIfPresent(join(entry, "discarded"))) abandoned.push({ entry, data, name });
      const lower = await lowerOf(data);
      if (lower) used.add(lower);
      const shared = await readNote(join(data, "shared"));
      if (shared) used.add(generation(fileId.parse(shared)));
      if (entry !== data) {
        const staging = await lowerOf(join(entry, "copying"));
        if (staging) used.add(staging);
      }
      const mounts = await readNote(join(entry, "mounts"));
      for (const file of mounts?.split("\n") ?? [])
        if (file) used.add(generation(fileId.parse(file)));
    };
    for (const name of await members(attempts)) {
      const parsed = executionId.safeParse(name);
      if (parsed.success) await visit(attempt(parsed.data), copy(parsed.data), `attempt-${name}`);
    }
    for (const name of await members(generations)) {
      const parsed = fileId.safeParse(name);
      if (parsed.success)
        await visit(generation(parsed.data), generation(parsed.data), `generation-${name}`);
    }
    return { used, abandoned };
  };

  const removeOwned = async (folder: string) => {
    try {
      await removeTree(folder);
    } catch (error) {
      if (!overlay || errorCode(error) !== "EBUSY") throw error;
      const cleaned = await startHelper({
        command: ["sh", "-ec", "rm -rf -- /discard/* /discard/.[!.]* /discard/..?*"],
        mounts: [mount(folder, "/discard")],
        overlayMaintenance: "clean",
        seconds: 60,
      });
      if (cleaned.code) throw error;
      await removeTree(folder);
    }
  };

  const sweep = async () => {
    for (;;) {
      const { used, abandoned } = await references();
      const free = abandoned.filter(({ data }) => !used.has(data));
      if (!free.length) break;
      await directory(trash);
      await syncDirectory(root);
      for (const { entry, name } of free) {
        await rename(entry, join(trash, name));
        await syncDirectory(join(entry, ".."));
      }
      await syncDirectory(trash);
    }
    if (!(await statIfPresent(trash))) return;
    for (const name of await members(trash)) await removeOwned(join(trash, name));
    await syncDirectory(trash);
  };

  const abandon = async (folder: string) => {
    if (await statIfPresent(folder)) await saveNote(join(folder, "discarded"), "");
  };

  const saveUpper = async (workspace: string, own: FileId, key: string) => {
    const layer = generation(own);
    await directory(layer);
    const upper = join(workspace, "upper");
    if (await statIfPresent(upper)) {
      await saveNote(join(layer, "reuse-key"), key);
      await saveNote(join(layer, "layer"), await readFile(join(workspace, "layer"), "utf8"));
      // The local upper still works if a crash interrupts the rename.
      await saveNote(join(workspace, "shared"), own);
      await rename(upper, join(layer, "upper"));
    }
    await syncDirectory(layer);
    await syncDirectory(workspace);
    await syncDirectory(generations);
  };

  const sealLayer = async (execution: ExecutionId, path: string) => {
    const upper = join(path, "upper");
    let special = false;
    await walkFiles(upper, async (_, __, info) => {
      special ||= info.isFIFO() || info.isSocket();
    });
    if (special) {
      if (!overlay)
        throw Object.assign(new Error("The workspace volume is unavailable."), { code: "EIO" });
      const paths = await lowersOf(path);
      const volume =
        paths &&
        (await overlay.make(
          execution,
          paths.slice(1).map((layer) => relative(root, layer)),
          {
            upper: relative(root, upper),
            work: relative(root, workPath(execution)),
          },
        ));
      if (!volume)
        throw Object.assign(new Error("The workspace volume is unavailable."), { code: "EIO" });
      const sanitized = await runHelper("sanitize", 0, [
        overlayMount(volume, "/source", false),
        mount(upper, "/upper", true),
      ]);
      if (!sanitized.ok)
        throw Object.assign(new Error("Special files could not be removed."), { code: "EIO" });
    }
    await syncTree(upper);
  };

  const owns = async (path: string, execution: ExecutionId) =>
    (await readFile(join(path, "owner"), "utf8")) === execution;

  const move = async (
    source: string,
    target: string,
    execution: ExecutionId,
    prepareMove?: (path: string, moving: boolean) => Promise<Result<string>>,
    workspaceSynced = false,
  ): Promise<Result<string>> => {
    const here = await statIfPresent(source);
    const there = await statIfPresent(target);
    if (!here && !there) return refuse("not_found", "The step's files are missing.");
    if ((here && there) || !(await owns(here ? source : target, execution))) {
      return refuse("changed_meanwhile", "These files belong to a different step.");
    }
    const isLayer = await lowerOf(here ? source : target);
    if (here && !isLayer && !workspaceSynced) await repairAccess(join(source, "workspace"), true);
    const hash = prepareMove ? await prepareMove(here ? source : target, !!here) : ok("");
    if (!hash.ok) return hash;
    if (here) {
      if (workspaceSynced || isLayer) await syncDirectory(source);
      else await syncTree(source);
      await rename(source, target);
      reached("runner.renamed");
    }
    await syncDirectory(join(source, ".."));
    await syncDirectory(join(target, ".."));
    return hash;
  };

  const readManifest = async (folder: string): Promise<Artifact[] | null> => {
    const path = join(folder, "manifest");
    const info = await statIfPresent(path);
    if (!info?.isFile() || info.nlink !== 1 || info.size > artifactLimit + artifactCount * 100)
      return null;
    let manifest: unknown;
    try {
      manifest = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
    if (!Array.isArray(manifest) || manifest.length > artifactCount || !manifest.every(isArtifact))
      return null;
    if (new Set(manifest.map(({ file }) => file)).size !== manifest.length) return null;
    const bytes = manifest.reduce(
      (total, { name, size }) => total + Buffer.byteLength(name) + size,
      0,
    );
    return bytes <= artifactLimit ? manifest : null;
  };

  return {
    hasWorkspace: async (file) => !!(await lowersOf(generation(file))),
    prepare: (spec, volumes) =>
      separate(spec.execution, async () => {
        const { from } = spec.files;
        let key: string | undefined;
        try {
          if (spec.reuse) {
            if (from === "empty" || from === "none")
              return refuse(
                "not_found",
                `Reuse file or pattern ${JSON.stringify(spec.reuse.files[0])} did not match a file.`,
              );
            const folder = generation(from);
            await withInputs(async () => {
              hashing.set(spec.execution, folder);
            });
            const found = await reuseKey(spec, { folder });
            if (!found.ok) return found;
            if (!overlay) return refuse("unavailable", "Reuse needs Docker workspace layers.");
            key = found.value;
          }
          const prepared = await withInputs(async () => {
            const workspace = spec.files.from !== "none";
            const saved = copy(spec.execution);
            const base = attempt(spec.execution);
            if (
              overlay &&
              ((await statIfPresent(join(base, "private-prepared"))) ||
                (await statIfPresent(privateWork(spec.execution))))
            ) {
              return refuse(
                "changed_meanwhile",
                "The step's private folders were already prepared.",
              );
            }
            const results = join(base, "results");
            const cliOnly = spec.ask !== undefined || spec.kind === "main_agent";
            const mounts = cliOnly ? [] : [mount(results, resultsMount, !!spec.reuse)];
            const paths = [...privateTargets];
            const supplied = [
              resultsMount,
              stepWorkingDirectory,
              "/siblings",
              ...(spec.agent ? [SHIM_FOLDER] : []),
              ...paths,
            ];
            for (const volume of volumes) {
              if (
                !volume.startsWith("/") ||
                volume === "/" ||
                posix.normalize(volume) !== volume ||
                volume.endsWith("/") ||
                volume.includes("\0") ||
                supplied.some((path) => overlaps(path, volume))
              ) {
                return refuse(
                  "invalid",
                  `Image volume ${JSON.stringify(volume)} conflicts with a runner mount.`,
                );
              }
              paths.push(volume);
              supplied.push(volume);
            }
            const { from, goOnWith, readOnly } = spec.files;
            const readsInput = spec.kind === "explainer" || readOnly === true;
            const resume = workspace && !readsInput ? goOnWith : undefined;
            if (resume === spec.execution)
              return refuse("invalid", "A step can't resume from itself.");
            if (
              resume &&
              (await lowerOf(copy(resume))) &&
              !(await statIfPresent(join(copy(resume), "quiet")))
            ) {
              return refuse("unavailable", "The previous step's files are not ready.");
            }
            const input = resume
              ? { folder: copy(resume), input: await inputOf(copy(resume)) }
              : from === "empty" || from === "none"
                ? undefined
                : { folder: generation(from), input: from };
            const limit = Math.min(spec.limits.diskMb * 1_000_000, workspaceLimit);
            await directory(attempts);
            await directory(base);
            const sharedInput = !!input && !!(await statIfPresent(join(input.folder, "no-copy")));
            const candidate = key && spec.reuse?.candidates[key];
            if (key && candidate && from !== "empty" && from !== "none") {
              const attached = await attachShared(spec.execution, from, candidate, key, limit);
              if (!attached.ok) return attached;
              if (attached.value) {
                await directory(results, true);
                await directory(join(results, "artifacts"), true);
                await syncTree(results);
                await syncDirectory(base);
                return ok({ mounts: [], reused: true as const });
              }
            }
            await saveNote(
              join(base, "siblings"),
              String(workspace ? Object.keys(spec.files.siblings).length : 0),
            );
            const pinned = new Set<string>();
            if (workspace) {
              for (const [index, [step, file]] of Object.entries(spec.files.siblings).entries()) {
                if (!/^[\w-]+$/.test(step))
                  return refuse("invalid", "A sibling has an invalid step name.");
                const view = await readView(
                  `${spec.execution}-sibling-${index}`,
                  generation(file),
                  `/siblings/${step}`,
                );
                if (!view)
                  return refuse("not_found", `The files of sibling "${step}" are missing.`);
                mounts.push(view);
                pinned.add(file);
              }
            }
            const overlaid =
              !readsInput && input
                ? await prepareOverlay(
                    spec.execution,
                    input,
                    limit,
                    resume ? `attempt ${resume}` : `generation ${from}`,
                    sharedInput || !!key,
                  )
                : ok(undefined);
            if (!overlaid.ok) return overlaid;
            if ((key || (sharedInput && !readsInput)) && !overlaid.value)
              return refuse("unavailable", "Docker could not mount the workspace layers.");
            if (key) await saveNote(join(saved, "reuse-key"), key);
            if (readsInput && input) {
              const source = await readView(`${spec.execution}-input`, input.folder, "/source");
              if (!source) return refuse("not_found", "The step's input files are missing.");
              if (input.input) pinned.add(input.input);
              await saveNote(join(base, "mounts"), [...pinned].join("\n"));
              const scanned = await within(`${spec.execution}-size`, input.folder, limit);
              if (!scanned.ok) return scanned;
              mounts.splice(cliOnly ? 0 : 1, 0, { ...source, at: stepWorkingDirectory });
              if (input.input) pinned.add(input.input);
            } else if (workspace) {
              mounts.splice(
                cliOnly ? 0 : 1,
                0,
                overlaid.value ?? mount(join(saved, "workspace"), stepWorkingDirectory, readsInput),
              );
            }
            if (!overlaid.value) {
              const prepared = await makeCopy(
                spec.execution,
                readsInput ? undefined : input,
                limit,
              );
              if (!prepared.ok) return prepared;
            }
            if (pinned.size) await saveNote(join(base, "mounts"), [...pinned].join("\n"));
            if (spec.files.trackChanges) await saveNote(join(base, "track-changes"), "yes");

            await directory(results, true);
            await directory(join(results, "artifacts"), true);

            return ok({ mounts, paths });
          });
          if (!prepared.ok) return prepared;
          if ("reused" in prepared.value) return ok(prepared.value);
          return ok(
            await preparePrivate(
              spec.execution,
              prepared.value.paths,
              spec.tools,
              prepared.value.mounts,
            ),
          );
        } catch (error) {
          return failed(error, "The step's folders could not be prepared.");
        } finally {
          if (hashing.has(spec.execution))
            await withInputs(async () => {
              const folder = hashing.get(spec.execution);
              hashing.delete(spec.execution);
              if (folder && (await statIfPresent(join(folder, "discarded")))) await sweep();
            });
        }
      }),

    sync: (execution) =>
      separate(execution, async () => {
        const base = attempt(execution);
        const saved = copy(execution);
        const layer = await lowerOf(saved);
        const workspace = join(saved, layer ? "upper" : "workspace");
        if (layer) await sealLayer(execution, saved);
        else {
          await repairAccess(workspace, true);
          await syncTree(workspace);
        }
        for (const name of ["usage", "hash"]) {
          const path = join(saved, name);
          if (await statIfPresent(path)) await unlink(path);
        }
        if (layer) await saveNote(join(saved, "quiet"), "");
        await syncDirectory(saved);
        const results = join(base, "results");
        await repairAccess(results, false);
        await syncTree(results);
        await syncDirectory(base);
        await syncDirectory(attempts);
        await syncDirectory(root);
      }),

    collect: (execution) =>
      separate(execution, async () => {
        try {
          const base = attempt(execution);
          const staged = join(base, "collecting");
          const collected = join(base, "collected");
          if (!(await statIfPresent(collected))) {
            const saved = copy(execution);
            const source = join(base, "results");
            if (
              (await readNote(join(saved, "reuse-key"))) ||
              (await readNote(join(saved, "shared")))
            ) {
              const reports = await statIfPresent(join(source, "artifacts"));
              if (
                (await statIfPresent(join(source, "output"))) ||
                (reports &&
                  (!reports.isDirectory() || (await readdir(join(source, "artifacts"))).length))
              ) {
                return refuse("invalid", "A step with reuse cannot write output or artifacts.");
              }
            }
            await removeTree(staged);
            await directory(staged, true);
            await repairAccess(source, false);
            const result = await helper("collect", artifactLimit, source, staged);
            if (!result.ok) {
              await removeTree(staged);
              return result;
            }
            const entries = await readManifest(staged);
            if (!entries)
              return refuse(
                "unavailable",
                "The file helper returned an incomplete manifest. Try again.",
              );
            for (const entry of entries) {
              const info = await statIfPresent(join(staged, entry.file));
              if (!info?.isFile() || info.nlink !== 1 || info.size !== entry.size) {
                return refuse(
                  "unavailable",
                  "The file helper did not finish copying an artifact. Try again.",
                );
              }
            }
            const output = await statIfPresent(join(staged, "output"));
            if (output && (!output.isFile() || output.nlink !== 1 || output.size > 1_000_000)) {
              return refuse(
                "unavailable",
                "The file helper returned an invalid output. Try again.",
              );
            }
            await syncTree(staged);
            await rename(staged, collected);
          }
          await syncDirectory(base);
          const manifest: unknown = JSON.parse(await readFile(join(collected, "manifest"), "utf8"));
          if (!Array.isArray(manifest) || !manifest.every(isArtifact))
            throw new Error("Invalid artifact manifest.");
          await directory(artifacts);
          for (const { file } of manifest) {
            const stored = artifactPath(fileId.parse(file));
            const source = join(collected, file);
            if (await statIfPresent(source)) await rename(source, stored);
            else if (!(await statIfPresent(stored)))
              return refuse("not_found", "A collected artifact is missing.");
          }
          await syncDirectory(collected);
          await syncDirectory(artifacts);
          await syncDirectory(root);
          const outputPath = join(collected, "output");
          const output = (await statIfPresent(outputPath))
            ? await readFile(outputPath, "utf8")
            : "";
          return ok({
            output,
            artifacts: manifest.map(({ file, name, size }) => ({
              id: fileId.parse(file),
              name,
              size,
            })),
          });
        } catch (error) {
          return failed(error, "The step's results could not be collected.");
        }
      }),

    publish: (execution, as, candidates) =>
      separate(execution, () =>
        withInputs(async () => {
          try {
            await directory(generations);
            await syncDirectory(root);
            const source = copy(execution);
            const target = generation(as);
            const moved = await move(source, target, execution, async (path, moving) => {
              const receipt = join(path, "hash");
              if (!moving)
                return (await statIfPresent(receipt))
                  ? ok(await readFile(receipt, "utf8"))
                  : hashOf(path);
              const lower = await lowerOf(path);
              if (lower) {
                if (!(await statIfPresent(join(path, "quiet")))) await sealLayer(execution, path);
                const limit = Number((await readNote(join(path, "lower")))?.split(" ")[2]);
                const checked = await within(`${execution}-size`, path, limit);
                if (!checked.ok) return checked;
              }
              const hash = await hashOf(path);
              if (!hash.ok) return hash;
              const input = await inputOf(path);
              if (!lower && input) {
                const original = (await lowersOf(generation(input)))?.at(-1);
                if (original)
                  await shareUnchanged(join(path, "workspace"), original, join(path, "sharing"));
              }
              return hash;
            });
            if (!moved.ok) return moved;
            const value: PublishedWorkspace = { hash: moved.value };
            if (await readNote(join(attempt(execution), "track-changes")))
              value.changedPaths = await changedPaths(execution, target);
            const [kind, lower, limit] = (await readNote(join(target, "lower")))?.split(" ") ?? [];
            if (kind === "generation") value.lower = fileId.parse(lower);
            const key = await readNote(join(target, "reuse-key"));
            let shared = await readNote(join(target, "shared"));
            const own = fileId.parse(execution);
            if (key && candidates && (!shared || shared === own)) {
              const candidate = candidates[key];
              if (candidate && candidate !== own && (await availableLayer(candidate, key))) {
                await removeTree(join(target, "hash"));
                await removeTree(join(target, "usage"));
                await saveNote(join(target, "shared"), candidate);
                shared = candidate;
              } else {
                await saveUpper(target, own, key);
                shared = own;
              }
            }
            if (key && shared && shared !== own) {
              const checked = await within(`${execution}-size`, target, Number(limit));
              if (!checked.ok) return checked;
              const hash = await hashOf(target);
              if (!hash.ok) return hash;
              value.hash = hash.value;
              await removeOwned(join(target, "upper"));
              await syncDirectory(target);
              await abandon(generation(own));
              await sweep();
            }
            if (shared && (!key || shared !== own))
              value.reuse = {
                from: fileId.parse(shared),
                ...(key && { installed: true as const }),
              };
            else if (key && candidates) {
              value.reuse = {
                key,
                bytes: Number((await readFile(join(target, "layer"), "utf8")).split(" ")[1]),
              };
            }
            return ok(value);
          } catch (error) {
            return failed(error, "The step's files could not be published.");
          }
        }),
      ),

    takeBack: (from, to) =>
      separate(to, () =>
        withInputs(async () => {
          try {
            const source = generation(from);
            const target = copy(to);
            if (!(await statIfPresent(source)) && (await statIfPresent(target))) {
              if (!(await owns(target, to)))
                return refuse("changed_meanwhile", "These files belong to a different step.");
              if (await readNote(join(target, "reuse-key")))
                await abandon(generation(fileId.parse(to)));
              await syncDirectory(attempt(to));
              if (await statIfPresent(generations)) await syncDirectory(generations);
              return ok(null);
            }
            if ((await references()).used.has(source))
              return refuse("unavailable", "The step's workspace is still in use.");
            const moved = await move(source, target, to, undefined, true);
            if (moved.ok && (await readNote(join(target, "reuse-key"))))
              await abandon(generation(fileId.parse(to)));
            return moved.ok ? ok(null) : moved;
          } catch (error) {
            return failed(error, "The step's files could not be taken back.");
          }
        }),
      ),

    copy: (from, to) =>
      separate(to, () =>
        withInputs(async () => {
          try {
            return await makeCopy(to, { folder: generation(from), input: from });
          } catch (error) {
            return failed(error, "The step's input files could not be copied.");
          }
        }),
      ),

    async *workspace(execution) {
      if (!archiveWorkspace) throw new Error("Workspace downloads are unavailable.");
      const { readable, writable } = new TransformStream<Uint8Array>();
      const reading = readable.getReader();
      const name = execution + "-archive-" + crypto.randomUUID();
      const writing = separate(execution, async () => {
        const found = await withView(name, copy(execution), stepWorkingDirectory, async (view) => {
          await archiveWorkspace(view, writable);
          return ok(null);
        });
        if (!found.ok) throw new Error("The workspace is no longer available.");
      }).catch((error: unknown) => writable.abort(error));
      try {
        for (let part = await reading.read(); !part.done; part = await reading.read()) {
          for (let offset = 0; offset < part.value.length; offset += 64 * 1024)
            yield Buffer.from(part.value.subarray(offset, offset + 64 * 1024)).toString("base64");
        }
      } finally {
        await reading.cancel().catch(() => {});
        await writing;
      }
    },

    async *artifact(file) {
      const handle = await open(
        artifactPath(file),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > artifactLimit)
          throw new Error("The artifact is not a regular file of the expected size.");
        const buffer = Buffer.alloc(64 * 1024);
        for (let offset = 0; offset < info.size; ) {
          const { bytesRead } = await handle.read(
            buffer,
            0,
            Math.min(info.size - offset, buffer.length),
            offset,
          );
          if (!bytesRead) throw new Error("The artifact is incomplete.");
          yield buffer.subarray(0, bytesRead).toString("base64");
          offset += bytesRead;
        }
      } finally {
        await handle.close();
      }
    },

    async sweepPrivate(isOrphan) {
      if (!overlay) return;
      for (const name of new Set(await overlay.privateExecutions())) {
        const parsed = executionId.safeParse(name);
        if (!parsed.success || !isOrphan(parsed.data)) continue;
        const execution = parsed.data;
        await separate(execution, async () => {
          // If an orphan container couldn't be removed, Docker still holds its volumes.
          if (!isOrphan(execution) || !(await releasePrivate(execution))) return;
          await removeOwned(join(attempt(execution), "private"));
          await removeOwned(privateWork(execution));
        }).catch(() => {});
      }
    },

    async remove(what) {
      reached("runner.cleaning");
      if ("files" in what) {
        return withInputs(async () => {
          for (const file of what.files) {
            await abandon(generation(file));
            try {
              await unlink(artifactPath(file));
            } catch (error) {
              if (errorCode(error) !== "ENOENT") throw error;
            }
          }
          if (await statIfPresent(artifacts)) await syncDirectory(artifacts);
          await sweep();
        });
      }
      return separate(what.execution, async () => {
        if (!(await removePrivate(what.execution)) && !what.privateOnly)
          throw new Error("The step's scratch volumes are still in use.");
        return withInputs(async () => {
          const base = attempt(what.execution);
          if (!(await statIfPresent(base))) return;
          const count = Number((await readNote(join(base, "siblings"))) ?? 0);
          const names = [
            what.execution,
            `${what.execution}-input`,
            `${what.execution}-copy`,
            `${what.execution}-size`,
            `${what.execution}-size-before`,
            `${what.execution}-reuse`,
          ];
          for (let index = 0; index < count; index++)
            names.push(`${what.execution}-sibling-${index}`);
          let released = true;
          for (const name of names) if (overlay && !(await overlay.remove(name))) released = false;
          if (released) {
            await removeOwned(workPath(what.execution));
            const note = join(base, "mounts");
            if (await statIfPresent(note)) await unlink(note);
          }
          if (!what.privateOnly && !released)
            throw new Error("The step's workspace is still in use.");
          if (!what.privateOnly) await abandon(base);
          await syncDirectory(base);
          await sweep();
        });
      });
    },
  };
}
