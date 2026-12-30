import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { ATTACHMENTS, type ConversationId, ok, reached, refuse } from "@runvo/core";
import type { RunnerRequests } from "@runvo/protocol";
import { errorCode, removeTree, statIfPresent, syncDirectory } from "../files/tree";

/**
 * Where attachments are put together. The agent sees only `attachments`, and there only whole
 * messages.
 */
const COMING = "attaching";

async function folder(path: string) {
  await mkdir(path, { mode: 0o755 }).catch((error: unknown) => {
    if (errorCode(error) !== "EEXIST") throw error;
  });
  if (!(await statIfPresent(path))?.isDirectory())
    throw new Error("An attachment folder is unavailable.");
}

async function hashOf(path: string) {
  await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const hash = createHash("sha256");
  for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
  await file.chmod(0o444);
  await file.sync();
  return hash.digest("hex");
}

/** `root` is the conversation's private folder, which only the runner may enter. */
export async function attach(
  root: string,
  ...[{ message, files }, piece]: Parameters<RunnerRequests["attach"]>
): ReturnType<RunnerRequests["attach"]> {
  if (!(await statIfPresent(root))?.isDirectory())
    throw new Error("This conversation has no private folder.");
  const done = join(root, ATTACHMENTS, message);
  if (await statIfPresent(done)) {
    // The attempt that moved it here may have ended before the move was safe.
    await syncMove(root);
    return ok({});
  }
  const coming = join(root, COMING, message);
  for (const path of [join(root, ATTACHMENTS), join(root, COMING), coming]) await folder(path);
  const target = piece && files[piece.file];
  if (target) {
    await using file = await open(
      join(coming, target.name),
      constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    // At its own place, so a piece that comes twice changes nothing.
    if ((await file.stat()).size >= piece.from)
      await file.write(Buffer.from(piece.data, "base64"), 0, undefined, piece.from);
  }
  for (const [file, { name, size }] of files.entries()) {
    const from = (await statIfPresent(join(coming, name)))?.size;
    if (from === undefined || from < size) return ok({ wants: { file, from: from ?? 0 } });
  }
  for (const { name, hash } of files) {
    if ((await hashOf(join(coming, name))) === hash) continue;
    await removeTree(coming);
    return refuse("unavailable", `"${name}" was damaged on its way to the agent.`);
  }
  await syncDirectory(coming);
  reached("runner.attachments_written");
  await rename(coming, done);
  reached("runner.attachments_shown");
  await syncMove(root);
  return ok({});
}

/** Both ends of the move, and the folder above them, since they may be new. */
async function syncMove(root: string) {
  for (const path of [join(root, ATTACHMENTS), join(root, COMING), root])
    if (await statIfPresent(path)) await syncDirectory(path);
}

export async function tidyAttachments(root: string, messages: string[]) {
  for (const part of [ATTACHMENTS, COMING]) {
    const path = join(root, part);
    if (!(await statIfPresent(path))?.isDirectory()) continue;
    for (const message of await readdir(path))
      if (messages.includes(message)) await removeTree(join(path, message));
    await syncDirectory(path);
  }
}

/**
 * The place in the workspace where the attachments are mounted. What the agent itself made there
 * before keeps its content under another name.
 */
export async function attachmentsPlace(root: string, workspace: string, other: string) {
  await folder(join(root, ATTACHMENTS));
  // Nothing is on its way before the agent runs: this is what a crash left.
  await removeTree(join(root, COMING));
  const place = join(workspace, ATTACHMENTS);
  const before = await statIfPresent(place);
  if (before && (!before.isDirectory() || (await readdir(place)).length))
    await rename(place, `${place}-${other}`);
  await folder(place);
}
