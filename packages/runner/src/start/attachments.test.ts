import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConversationId, onPoint } from "@runvo/core";
import { type Attachments, attachments } from "@runvo/protocol";
import { attach, attachmentsPlace, tidyAttachments } from "./attachments";

let base = "";
let root = "";
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "runvo-attach-"));
  root = join(base, "private");
  await mkdir(join(root, "workspace"), { recursive: true });
});
afterEach(async () => {
  onPoint(() => {});
  await rm(base, { recursive: true, force: true });
});

const conversation = Bun.randomUUIDv7() as ConversationId;

const message = (files: Record<string, string>, id = "message-1"): Attachments => ({
  conversation,
  message: id,
  files: Object.entries(files).map(([name, text]) => ({
    name,
    size: Buffer.byteLength(text),
    hash: createHash("sha256").update(text).digest("hex"),
  })),
});

const piece = (file: number, from: number, text: string) => ({
  file,
  from,
  data: Buffer.from(text).toString("base64"),
});

/** Answers every wish with the next few bytes. */
async function give(files: Record<string, string>, id?: string, size = 3) {
  const what = message(files, id);
  let answer = await attach(root, what);
  while (answer.ok && answer.value.wants) {
    const { file, from } = answer.value.wants;
    const text = Object.values(files)[file] ?? "";
    answer = await attach(root, what, piece(file, from, text.slice(from, from + size)));
  }
  return answer;
}

const inside = (id = "message-1") =>
  readdir(join(root, "attachments", id)).then((names) => names.sort());

test("the files come piece by piece and are seen only when all are whole; nobody else may write them", async () => {
  const files = { "a.txt": "first file", "b (2).txt": "", "c.txt": "third" };
  const what = message(files);
  expect(await attach(root, what)).toEqual({ ok: true, value: { wants: { file: 0, from: 0 } } });
  await attach(root, what, piece(0, 0, "first"));
  await expect(stat(join(root, "attachments", "message-1"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  // Twice, and one too early: both change nothing.
  await attach(root, what, piece(0, 0, "first"));
  expect(await attach(root, what, piece(0, 8, "le"))).toEqual({
    ok: true,
    value: { wants: { file: 0, from: 5 } },
  });
  expect(await give(files)).toEqual({ ok: true, value: {} });
  expect(await inside()).toEqual(["a.txt", "b (2).txt", "c.txt"]);
  expect(await readFile(join(root, "attachments", "message-1", "a.txt"), "utf8")).toBe(
    "first file",
  );
  expect((await stat(join(root, "attachments", "message-1", "a.txt"))).mode & 0o777).toBe(0o444);
  expect(await give(files)).toEqual({ ok: true, value: {} });
  expect(await readdir(join(root, "attaching"))).toEqual([]);
});

test("damaged bytes are refused and begin anew", async () => {
  const what = message({ "a.txt": "right" });
  expect(await attach(root, what, piece(0, 0, "wrong"))).toMatchObject({ ok: false });
  expect(await give({ "a.txt": "right" })).toEqual({ ok: true, value: {} });
});

test("after a crash before the files are shown, handing over again ends well", async () => {
  let once = true;
  onPoint((point) => {
    if (point !== "runner.attachments_written" || !once) return;
    once = false;
    throw new Error("power lost");
  });
  await expect(give({ "a.txt": "text" })).rejects.toThrow("power lost");
  await expect(stat(join(root, "attachments", "message-1"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await give({ "a.txt": "text" })).toEqual({ ok: true, value: {} });
  expect(await inside()).toEqual(["a.txt"]);
});

test("after a crash just after the files are shown, handing over again finds them whole", async () => {
  onPoint((point) => {
    if (point === "runner.attachments_shown") throw new Error("power lost");
  });
  await expect(give({ "a.txt": "text" })).rejects.toThrow("power lost");
  expect(await attach(root, message({ "a.txt": "text" }))).toEqual({ ok: true, value: {} });
  expect(await inside()).toEqual(["a.txt"]);
  expect(await readdir(join(root, "attaching"))).toEqual([]);
});

test("a name can't leave the folder, and two equal ones are refused", () => {
  const good = message({ "a.txt": "x" });
  expect(attachments.safeParse(good).success).toBe(true);
  const [file] = good.files;
  for (const name of ["../a", "a/b", "..", ".", "", "a\\b", "a\0", "a\u202Eb", "x".repeat(256)])
    expect(attachments.safeParse({ ...good, files: [{ ...file, name }] }).success).toBe(false);
  expect(
    attachments.safeParse({ ...good, files: [file, { ...file, name: "A.TXT" }] }).success,
  ).toBe(false);
  for (const id of ["..", "a/b", ""])
    expect(attachments.safeParse({ ...good, message: id }).success).toBe(false);
});

test("what the agent made in the place of the attachments stays, and a link there is never followed", async () => {
  const workspace = join(root, "workspace");
  await mkdir(join(base, "elsewhere"));
  await symlink(join(base, "elsewhere"), join(workspace, "attachments"));
  await mkdir(join(root, "attaching", "left"), { recursive: true });
  await attachmentsPlace(root, workspace, "one");
  expect((await stat(join(workspace, "attachments"))).isDirectory()).toBe(true);
  expect(await readdir(workspace).then((names) => names.sort())).toEqual([
    "attachments",
    "attachments-one",
  ]);
  expect(await readdir(root).then((names) => names.sort())).toEqual(["attachments", "workspace"]);
  await writeFile(join(workspace, "attachments", "own"), "mine");
  await attachmentsPlace(root, workspace, "two");
  expect(await readFile(join(workspace, "attachments-two", "own"), "utf8")).toBe("mine");
  await attachmentsPlace(root, workspace, "three");
  expect(await readdir(workspace).then((names) => names.length)).toBe(3);
});

test("only the attachments of the named messages are deleted, and a conversation without a folder is fine", async () => {
  await give({ "a.txt": "a" }, "one");
  await give({ "a.txt": "a" }, "two");
  await attach(root, message({ "a.txt": "abc" }, "three"), piece(0, 0, "a"));
  await tidyAttachments(root, ["one", "three", ".."]);
  expect(await readdir(join(root, "attachments"))).toEqual(["two"]);
  expect(await readdir(join(root, "attaching"))).toEqual([]);
  await tidyAttachments(join(base, "nobody"), ["one"]);
  await expect(attach(join(base, "nobody"), message({ "a.txt": "a" }))).rejects.toThrow(
    "no private folder",
  );
});
