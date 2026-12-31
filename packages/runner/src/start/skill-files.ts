import { createHash } from "node:crypto";
import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MEMORY_FILE_PATH, readSkill } from "@runvo/core";
import type { SharedMemories, SharedSkills } from "@runvo/protocol";
import { removeTree, statIfPresent, syncDirectory, syncTree } from "../files/tree";
import { Refused } from "./docker";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hashPattern = /^[a-f0-9]{64}$/;

export function skillFiles(folder: string) {
  const sets = join(folder, "sets");
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  }

  const publish = (hash: string, files: () => { path: string; text: string }[], skills: boolean) =>
    serial(async () => {
      if (!hashPattern.test(hash)) throw new Refused(400, "The shared file set is invalid.");
      await mkdir(sets, { recursive: true, mode: 0o755 });
      await syncDirectory(folder);
      const complete = join(sets, hash);
      if ((await statIfPresent(complete))?.isDirectory()) {
        await syncDirectory(sets);
        return `sets/${hash}`;
      }
      const entries = files();
      const staged = join(sets, `.partial-${hash}`);
      await removeTree(staged);
      // The agy config mount has only an empty directory for the nested skills mount.
      await mkdir(skills ? join(staged, "config", "skills") : staged, {
        recursive: true,
        mode: 0o755,
      });
      for (const { path, text } of entries) {
        const file = join(staged, path);
        await mkdir(dirname(file), { recursive: true, mode: 0o755 });
        await writeFile(file, text, { flag: "wx", mode: 0o644 });
      }
      await syncTree(staged);
      await rename(staged, complete);
      await syncDirectory(sets);
      return `sets/${hash}`;
    });
  return {
    prepare: ({ hash, items }: SharedSkills) =>
      publish(
        hash,
        () => {
          const entries = items.map(({ name, files }) => {
            const content = readSkill(files);
            if (!content.ok || content.value.name !== name)
              throw new Refused(400, "The shared skill set contains an invalid skill.");
            return { name, files: content.value.files };
          });
          if (
            new Set(entries.map(({ name }) => name)).size !== entries.length ||
            digest(entries.map((entry) => ({ name: entry.name, revision: digest(entry) }))) !== hash
          )
            throw new Refused(400, "The shared skill set does not match its name.");
          return entries.flatMap(({ name, files }) =>
            files.map(({ path, text }) => ({ path: `skills/${name}/${path}`, text })),
          );
        },
        true,
      ),
    async prepareMemories({ hash, files }: SharedMemories) {
      const paths = new Set(files.map(({ path }) => path));
      const projects = new Set(
        files
          .filter(({ path }) => path.startsWith("projects/"))
          .map(({ path }) => path.split("/")[1]),
      );
      if (
        paths.size !== files.length ||
        projects.size > 1 ||
        files.some(({ path }) => !MEMORY_FILE_PATH.test(path))
      )
        throw new Refused(400, "The shared memory set has invalid paths.");
      return publish(
        hash,
        () => {
          if (digest(files) !== hash)
            throw new Refused(400, "The shared memory set does not match its name.");
          return files.map(({ path, text }) => ({ path: `memories/${path}`, text }));
        },
        false,
      );
    },
    tidy: (kept: () => Set<string>) =>
      serial(async () => {
        if (!(await statIfPresent(sets))?.isDirectory()) return;
        const keep = kept();
        const removing: string[] = [];
        for (const name of await readdir(sets)) {
          if (hashPattern.test(name) && !keep.has(name)) {
            const retired = join(sets, `.removed-${name}-${crypto.randomUUID()}`);
            await rename(join(sets, name), retired);
            removing.push(retired);
          } else if (
            /^(?:\.partial-[a-f0-9]{64}|\.removed-[a-f0-9]{64}-[a-f0-9-]{36})$/.test(name)
          ) {
            removing.push(join(sets, name));
          }
        }
        // A crash during removal must leave only an unpublished directory behind.
        await syncDirectory(sets);
        for (const path of removing) await removeTree(path);
      }),
  };
}
