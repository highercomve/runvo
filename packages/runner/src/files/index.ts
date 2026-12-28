import { constants } from "node:fs";
import { chown, lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, posix, relative } from "node:path";
import type { ExecutionId, FileId, Result } from "@runvo/core";
import { id, ok, reached, refuse } from "@runvo/core";
import { SHIM_FOLDER } from "@runvo/protocol";
import type { RunnerSettings, StartHelper, StepFiles } from "../interfaces";
import { artifactCount, helperCommand, helperDone } from "./helper";
import { shareUnchanged } from "./share";
import { errorCode, removeTree, repairAccess, statIfPresent, syncDirectory, syncTree } from "./tree";

const workspaceLimit = 20_000_000_000;
const artifactLimit = 500_000_000;
const fileId = id<"file">();
const executionId = id<"execution">();
const resultsMount = "/runvo";
export const stepEnvironment = {
  RUNVO_OUTPUT: `${resultsMount}/output`,
  RUNVO_ARTIFACTS: `${resultsMount}/artifacts`,
};
export const stepWorkingDirectory = "/workspace";
export const ghDataHome = "/home/agent/.local/share";
export const ghExtensions = `${ghDataHome}/gh/extensions`;

type Artifact = { name: string; file: string; size: number };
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

export function makeStepFiles(settings: RunnerSettings, startHelper: StartHelper): StepFiles {
  const root = settings.filesFolder;
  const attempts = join(root, "attempts");
  const generations = join(root, "generations");
  const artifacts = join(root, "artifacts");
  const attempt = (execution: ExecutionId) => join(attempts, executionId.parse(execution));
  const copy = (execution: ExecutionId) => join(attempt(execution), "copy");
  const generation = (file: FileId) => join(generations, fileId.parse(file));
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

  const helper = async (mode: "copy" | "collect" | "hash", limit: number, source: string, destination?: string): Promise<Result<string>> => {
    const mounts = [mount(source, "/source", true)];
    if (destination) mounts.push(mount(destination, "/destination"));
    // Helpers of an earlier runner must be gone before this runner reuses staging.
    const { code, output } = await startHelper({ command: helperCommand(mode, limit), mounts, seconds: 30 * 60 });
    const lines = output.trim().split("\n");
    if (code === 0) {
      if (lines.pop()?.trim() !== helperDone) return refuse("unavailable", "The file helper did not finish. Try again.");
      return ok(lines.join("\n").trim());
    }
    if (code === 3) return refuse("invalid", `The files are larger than the limit of ${limit} bytes.`);
    if (code === 5) return refuse("invalid", "The output is larger than the limit of 1000000 bytes.");
    if (code === 4) return refuse("invalid", `There are more than ${artifactCount} artifacts.`);
    if (code === 2) return refuse("unavailable", "The disk is full.");
    const path = output.trim();
    return refuse("invalid", path.startsWith('"') && path.endsWith('"') && path.length < 5_000 ? `Cannot use ${path}.` : `The file helper could not ${mode} the files.`);
  };

  /** The published files that a copy began with, also over several attempts. */
  const inputOf = async (folder: string): Promise<FileId | undefined> => {
    const note = join(folder, "input");
    return (await statIfPresent(note)) ? fileId.parse(await readFile(note, "utf8")) : undefined;
  };

  const makeCopy = async (execution: ExecutionId, from?: { folder: string; input: FileId | undefined }, limit = workspaceLimit): Promise<Result<null>> => {
    const base = attempt(execution);
    const target = copy(execution);
    if (await statIfPresent(target)) return ok(null);
    await directory(attempts);
    await directory(base);
    const staging = join(base, "copying");
    await removeTree(staging);
    await directory(staging);
    const workspace = join(staging, "workspace");
    await directory(workspace, true);
    if (from) {
      const source = join(from.folder, "workspace");
      if (!(await statIfPresent(source))?.isDirectory()) return refuse("not_found", "The step's input files are missing.");
      const copied = await helper("copy", limit, source, workspace);
      if (!copied.ok) {
        await removeTree(staging);
        return copied;
      }
      if (from.input) await writeFile(join(staging, "input"), from.input, { flag: "wx" });
    }
    await writeFile(join(staging, "owner"), execution, { flag: "wx" });
    await syncTree(staging);
    await rename(staging, target);
    await syncDirectory(base);
    await syncDirectory(attempts);
    await syncDirectory(root);
    return ok(null);
  };

  const owns = async (path: string, execution: ExecutionId) => (await readFile(join(path, "owner"), "utf8")) === execution;

  const move = async (source: string, target: string, execution: ExecutionId, prepareMove?: (path: string, moving: boolean) => Promise<Result<string>>): Promise<Result<string>> => {
    const here = await statIfPresent(source);
    const there = await statIfPresent(target);
    if (!here && !there) return refuse("not_found", "The step's files are missing.");
    if ((here && there) || !(await owns(here ? source : target, execution))) {
      return refuse("changed_meanwhile", "These files belong to a different step.");
    }
    if (here) await repairAccess(join(source, "workspace"), true);
    const hash = prepareMove ? await prepareMove(here ? source : target, !!here) : ok("");
    if (!hash.ok) return hash;
    if (here) {
      await syncTree(source);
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
    if (!info?.isFile() || info.nlink !== 1 || info.size > artifactLimit + artifactCount * 100) return null;
    let manifest: unknown;
    try {
      manifest = JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
    if (!Array.isArray(manifest) || manifest.length > artifactCount || !manifest.every(isArtifact)) return null;
    if (new Set(manifest.map(({ file }) => file)).size !== manifest.length) return null;
    const bytes = manifest.reduce((total, { name, size }) => total + Buffer.byteLength(name) + size, 0);
    return bytes <= artifactLimit ? manifest : null;
  };

  return {
    hasWorkspace: async (file) => (await statIfPresent(join(generation(file), "workspace")))?.isDirectory() === true,
    prepare: (spec, volumes) =>
      separate(spec.execution, async () => {
        try {
          const workspace = spec.files.from !== "none";
          const saved = copy(spec.execution);
          const results = join(attempt(spec.execution), "results");
          const cliOnly = spec.ask !== undefined;
          const mounts = cliOnly ? [] : [mount(results, resultsMount)];
          if (workspace) {
            mounts.push(mount(join(saved, "workspace"), stepWorkingDirectory, spec.kind === "explainer"));
            for (const [step, file] of Object.entries(spec.files.siblings)) {
              if (!/^[\w-]+$/.test(step)) return refuse("invalid", "A sibling has an invalid step name.");
              const path = join(generation(file), "workspace");
              if (!(await statIfPresent(path))?.isDirectory()) return refuse("not_found", `The files of sibling "${step}" are missing.`);
              mounts.push(mount(path, `/siblings/${step}`, true));
            }
          }
          const paths = ["/tmp", "/home/agent"];
          const supplied = [resultsMount, stepWorkingDirectory, "/siblings", ...(spec.agent ? [SHIM_FOLDER] : []), ...paths];
          for (const volume of volumes) {
            if (!volume.startsWith("/") || volume === "/" || posix.normalize(volume) !== volume || volume.endsWith("/") || volume.includes("\0") || supplied.some((path) => overlaps(path, volume))) {
              return refuse("invalid", `Image volume ${JSON.stringify(volume)} conflicts with a runner mount.`);
            }
            paths.push(volume);
            supplied.push(volume);
          }
          const { from, goOnWith } = spec.files;
          if (workspace && goOnWith) await repairAccess(join(copy(goOnWith), "workspace"), true);
          const input =
            workspace && goOnWith ? { folder: copy(goOnWith), input: await inputOf(copy(goOnWith)) } : from === "empty" || from === "none" ? undefined : { folder: generation(from), input: from };
          const prepared = await makeCopy(spec.execution, input, Math.min(spec.limits.diskMb * 1_000_000, workspaceLimit));
          if (!prepared.ok) return prepared;
          await directory(results, true);
          await directory(join(results, "artifacts"), true);

          const privateFolder = join(attempt(spec.execution), "private");
          await directory(privateFolder);
          for (const [index, path] of paths.entries()) {
            const folder = join(privateFolder, String(index));
            await directory(folder, true);
            if (path === "/home/agent" && spec.tools.length) {
              // The read-only extensions mount must have user-owned parent directories.
              for (const part of [".local", ".local/share", ".local/share/gh"]) await directory(join(folder, part), true);
            }
            mounts.push(mount(folder, path));
          }
          return ok({ mounts });
        } catch (error) {
          return failed(error, "The step's folders could not be prepared.");
        }
      }),

    sync: (execution) =>
      separate(execution, async () => {
        const base = attempt(execution);
        await repairAccess(join(copy(execution), "workspace"), true);
        await repairAccess(join(base, "results"), false);
        await syncTree(base);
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
            await removeTree(staged);
            await directory(staged, true);
            const source = join(base, "results");
            await repairAccess(source, false);
            const result = await helper("collect", artifactLimit, source, staged);
            if (!result.ok) {
              await removeTree(staged);
              return result;
            }
            const entries = await readManifest(staged);
            if (!entries) return refuse("unavailable", "The file helper returned an incomplete manifest. Try again.");
            for (const entry of entries) {
              const info = await statIfPresent(join(staged, entry.file));
              if (!info?.isFile() || info.nlink !== 1 || info.size !== entry.size) {
                return refuse("unavailable", "The file helper did not finish copying an artifact. Try again.");
              }
            }
            const output = await statIfPresent(join(staged, "output"));
            if (output && (!output.isFile() || output.nlink !== 1 || output.size > 1_000_000)) {
              return refuse("unavailable", "The file helper returned an invalid output. Try again.");
            }
            await syncTree(staged);
            await rename(staged, collected);
          }
          await syncDirectory(base);
          const manifest: unknown = JSON.parse(await readFile(join(collected, "manifest"), "utf8"));
          if (!Array.isArray(manifest) || !manifest.every(isArtifact)) throw new Error("Invalid artifact manifest.");
          await directory(artifacts);
          for (const { file } of manifest) {
            const stored = artifactPath(fileId.parse(file));
            const source = join(collected, file);
            if (await statIfPresent(source)) await rename(source, stored);
            else if (!(await statIfPresent(stored))) return refuse("not_found", "A collected artifact is missing.");
          }
          await syncDirectory(collected);
          await syncDirectory(artifacts);
          await syncDirectory(root);
          const outputPath = join(collected, "output");
          const output = (await statIfPresent(outputPath)) ? await readFile(outputPath, "utf8") : "";
          return ok({ output, artifacts: manifest.map(({ file, name, size }) => ({ id: fileId.parse(file), name, size })) });
        } catch (error) {
          return failed(error, "The step's results could not be collected.");
        }
      }),

    publish: (execution, as) =>
      separate(execution, async () => {
        try {
          await directory(generations);
          await syncDirectory(root);
          const source = copy(execution);
          const target = generation(as);
          const moved = await move(source, target, execution, async (path, moving) => {
            const receipt = join(path, "hash");
            if (!moving) return ok(await readFile(receipt, "utf8"));
            const hash = await helper("hash", workspaceLimit, join(path, "workspace"));
            if (!hash.ok) return hash;
            if (!/^[0-9a-f]{64}$/.test(hash.value)) return refuse("unavailable", "The file helper returned an invalid hash. Try again.");
            await writeFile(receipt, hash.value);
            const input = await inputOf(path);
            if (input) await shareUnchanged(join(path, "workspace"), join(generation(input), "workspace"), join(path, "sharing"));
            return hash;
          });
          return moved.ok ? ok({ hash: moved.value }) : moved;
        } catch (error) {
          return failed(error, "The step's files could not be published.");
        }
      }),

    takeBack: (from, to) =>
      separate(to, async () => {
        try {
          const source = generation(from);
          const target = copy(to);
          if (!(await statIfPresent(source)) && (await statIfPresent(target))) {
            if (!(await owns(target, to))) return refuse("changed_meanwhile", "These files belong to a different step.");
            await syncDirectory(attempt(to));
            if (await statIfPresent(generations)) await syncDirectory(generations);
            return ok(null);
          }
          const moved = await move(source, target, to);
          return moved.ok ? ok(null) : moved;
        } catch (error) {
          return failed(error, "The step's files could not be taken back.");
        }
      }),

    copy: (from, to) =>
      separate(to, async () => {
        try {
          return await makeCopy(to, { folder: generation(from), input: from });
        } catch (error) {
          return failed(error, "The step's input files could not be copied.");
        }
      }),

    async *artifact(file) {
      const handle = await open(artifactPath(file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > artifactLimit) throw new Error("The artifact is not a regular file of the expected size.");
        const buffer = Buffer.alloc(64 * 1024);
        for (let offset = 0; offset < info.size; ) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(info.size - offset, buffer.length), offset);
          if (!bytesRead) throw new Error("The artifact is incomplete.");
          yield buffer.subarray(0, bytesRead).toString("base64");
          offset += bytesRead;
        }
      } finally {
        await handle.close();
      }
    },

    async remove(what) {
      reached("runner.cleaning");
      if ("files" in what) {
        for (const file of what.files) {
          await removeTree(generation(file));
          try {
            await unlink(artifactPath(file));
          } catch (error) {
            if (errorCode(error) !== "ENOENT") throw error;
          }
        }
        if (await statIfPresent(generations)) await syncDirectory(generations);
        if (await statIfPresent(artifacts)) await syncDirectory(artifacts);
        return;
      }
      await separate(what.execution, async () => {
        const base = attempt(what.execution);
        if (what.privateOnly) {
          await removeTree(join(base, "private"));
          if (await statIfPresent(base)) await syncDirectory(base);
        } else {
          await removeTree(base);
          if (await statIfPresent(attempts)) await syncDirectory(attempts);
        }
      });
    },
  };
}
