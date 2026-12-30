import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shareUnchanged } from "./share";

let root: string;
const input = (name = "") => join(root, "input", name);
const after = (name = "") => join(root, "after", name);
const share = () => shareUnchanged(after(), input(), join(root, "sharing"));

const isShared = async (name: string, other = name) =>
  (await stat(after(name))).ino === (await stat(input(other))).ino;

/** As a step begins: a copy with the same times. */
const begin = () => expect(Bun.spawnSync(["cp", "-a", input(), after()]).exitCode).toBe(0);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "runvo-share-"));
  await mkdir(input("deep/er"), { recursive: true });
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("only files that are the same in every byte, mode and time are shared", async () => {
  const names = ["same", "deep/er/same", "big", "edited", "forged", "touched", "mode", "removed"];
  for (const name of names)
    await writeFile(input(name), name === "big" ? Buffer.alloc(3_000_000, "b") : `text of ${name}`);
  begin();
  await writeFile(after("edited"), "something else, longer");
  // Same length, and the old time put back.
  const { atime, mtime } = await stat(input("forged"));
  await writeFile(after("forged"), "TEXT of forged");
  await utimes(after("forged"), atime, mtime);
  await utimes(input("forged"), atime, mtime);
  await utimes(after("touched"), 1, 1);
  await chmod(after("mode"), 0o755);
  await rm(after("removed"));
  await writeFile(after("added"), "new");
  await share();
  for (const name of names.slice(0, 3)) expect([name, await isShared(name)]).toEqual([name, true]);
  for (const name of ["edited", "forged", "touched", "mode"])
    expect([name, await isShared(name)]).toEqual([name, false]);
  expect(await readFile(after("forged"), "utf8")).toBe("TEXT of forged");
  expect(await readFile(after("added"), "utf8")).toBe("new");
  expect((await readFile(after("big"))).equals(Buffer.alloc(3_000_000, "b"))).toBe(true);
  // The input may go: what was shared stays.
  await rm(input(), { recursive: true });
  expect(await readFile(after("deep/er/same"), "utf8")).toBe("text of deep/er/same");
});

test("a link in the input is never followed, and files that a step keeps apart stay apart", async () => {
  await mkdir(join(root, "outside"));
  await writeFile(join(root, "outside/secret"), "secret");
  await symlink("../outside", input("folder"));
  await symlink("../outside/secret", input("file"));
  await writeFile(input("one"), "twin");
  await link(input("one"), input("two"));
  await mkdir(after("folder"), { recursive: true });
  for (const [from, to] of [
    [join(root, "outside/secret"), "folder/secret"],
    [join(root, "outside/secret"), "file"],
    [input("one"), "one"],
    [input("two"), "two"],
  ] as const)
    expect(Bun.spawnSync(["cp", "-a", from, after(to)]).exitCode).toBe(0);
  await share();
  expect((await stat(join(root, "outside/secret"))).nlink).toBe(1);
  expect(await isShared("one")).toBe(true);
  expect(await isShared("two")).toBe(false);
});

test("what an interrupted try left is no obstacle, and neither is an input that is gone", async () => {
  await writeFile(input("same"), "same");
  begin();
  await writeFile(join(root, "sharing"), "left over");
  await share();
  expect(await isShared("same")).toBe(true);
  await rm(input(), { recursive: true });
  await share();
  expect(await readFile(after("same"), "utf8")).toBe("same");
});
