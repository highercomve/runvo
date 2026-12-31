import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ConversationId,
  type FileId,
  onPoint,
  type Point,
  UNSENT_FILE_LIFE,
} from "@runvo/core";
import { fakeClock } from "@runvo/fakes";
import { request, who } from "../runs/world.test";
import { beginBackupHold } from "../system/backup";
import { chatWorld, value } from "./chat.test";
import { ageChat, CHAT_HISTORY } from "./state";

const PNG = Buffer.from("\x89PNG\r\n\x1a\nrest of a picture", "latin1");

async function* parts(...all: Uint8Array[]) {
  yield* all;
}

type World = Awaited<ReturnType<typeof chatWorld>>;
type Program = Pick<World["program"], "services">;

const announce = async (
  w: World,
  to: ConversationId,
  name: string,
  size: number,
  program: Program = w.program,
) =>
  value(
    await program.services.chat["chat.upload"](who, { to, name, size }, request(w.clock.newId())),
  );

async function attach(
  w: World,
  to: ConversationId,
  name: string,
  bytes: Uint8Array = Buffer.from(`text of ${name}`),
) {
  const { id } = await announce(w, to, name, bytes.length);
  return value(await w.chat.receive(id, parts(bytes)));
}

const sendWith = (
  w: World,
  to: ConversationId,
  text: string,
  files: FileId[],
  more: { now?: true } = {},
  key = w.clock.newId(),
  program: Program = w.program,
) => program.services.chat["chat.send"](who, { to, text, files, ...more }, request(key));

const rows = (w: World) => w.store.read((tx) => tx.table("chat_files").find());
const heard = (w: World) => [...w.cli.conversations.values()].flat();

const commands = (w: World) =>
  [...w.runner.shims.values()].flatMap(({ commands }) =>
    commands.flatMap((command) => (command.do === "message" ? [command] : [])),
  );

const there = (w: World, id: FileId) =>
  w.files
    .read(id)
    [Symbol.asyncIterator]()
    .next()
    .then(
      () => true,
      () => false,
    );

/** Until nothing that is marked is left. */
const tidy = (w: World) => w.pass(80, () => rows(w).every(({ gone }) => !gone));

test("attachments reach the agent's folder before the turn; the message names them and pictures are given as pictures", async () => {
  const w = await chatWorld();
  await w.login();
  const c = await w.create();
  const picture = await attach(w, c, "shot.txt", PNG);
  expect(picture).toMatchObject({ name: "shot.txt", picture: "image/png", size: PNG.length });
  const all = [
    picture,
    await attach(w, c, "notes.md"),
    await attach(w, c, "notes.md"),
    await attach(w, c, "../../etc/pass\u202Ewd"),
    await attach(w, c, "empty", new Uint8Array()),
  ];
  expect((await w.status(c)).unsent.map(({ id }) => id)).toEqual(all.map(({ id }) => id));
  const message = value(
    await sendWith(
      w,
      c,
      "",
      all.map(({ id }) => id),
    ),
  );
  expect(message.files).toEqual(all);
  expect(await w.status(c)).toMatchObject({
    title: "shot.txt",
    unsent: [],
    messages: [{ files: all }],
  });
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  const root = `attachments/${message.id}`;
  expect([...w.runner.attached].map(([path, bytes]) => [path, String(bytes)])).toEqual([
    [`${c}/${message.id}/shot.txt`, String(PNG)],
    [`${c}/${message.id}/notes.md`, "text of notes.md"],
    [`${c}/${message.id}/notes (2).md`, "text of notes.md"],
    [`${c}/${message.id}/.._.._etc_pass[U+202E]wd`, "text of ../../etc/pass\u202Ewd"],
    [`${c}/${message.id}/empty`, ""],
  ]);
  const [command] = commands(w);
  expect(command?.pictures).toEqual([{ path: `${root}/shot.txt`, type: "image/png" }]);
  for (const name of ["shot.txt", "notes.md", "notes (2).md", ".._.._etc_pass[U+202E]wd"])
    expect(command?.text).toContain(`${root}/${name}`);
  const asked = w.runner.asked.map(({ request }) => request);
  expect(asked.lastIndexOf("attach")).toBeLessThan(asked.lastIndexOf("connect_shim"));
  await w.engine.stop();
});

test("a file has to come complete, within its limit, and into its own conversation", async () => {
  const w = await chatWorld();
  await w.login();
  const [c, other] = [await w.create(), await w.create()];
  const { id } = await announce(w, c, "half.bin", 10);
  expect(await w.chat.receive(id, parts(Buffer.from("12345")))).toMatchObject({
    ok: false,
    problems: [{ text: '"half.bin" didn\'t arrive completely. Try again.' }],
  });
  expect(await w.chat.receive(id, parts(Buffer.from("12345678901")))).toMatchObject({ ok: false });
  expect(await sendWith(w, c, "too early", [id])).toMatchObject({
    ok: false,
    problems: [{ text: '"half.bin" isn\'t there any more. Remove it and add it again.' }],
  });
  expect(await w.chat.receive(id, parts(Buffer.from("1234567890")))).toMatchObject({ ok: true });
  expect(await w.chat.receive(id, parts(Buffer.from("other text")))).toMatchObject({ ok: true });
  expect(await Array.fromAsync(w.files.read(id), (part) => Buffer.from(part).toString())).toEqual([
    "1234567890",
  ]);
  expect(await sendWith(w, other, "not mine", [id])).toMatchObject({ ok: false });
  expect(w.read(other)).toEqual([]);
  const large = await announce(w, c, "large.png", 10_000_001);
  expect(await w.chat.receive(large.id, parts(PNG))).toMatchObject({
    ok: false,
    problems: [{ text: '"large.png" is too large. A picture can have at most 10 MB.' }],
  });
  expect(
    await w.chat["chat.upload"](
      who,
      { to: w.clock.newId() as ConversationId, name: "a", size: 1 },
      request("nowhere"),
    ),
  ).toMatchObject({ ok: false });
  await w.engine.stop();
});

test("a new attempt ends one that hangs, and a removed file takes its upload along", async () => {
  const w = await chatWorld();
  const c = await w.create();
  const { id } = await announce(w, c, "slow.bin", 4);
  const hangs = async function* () {
    yield Buffer.from("ab");
    await new Promise(() => {});
  };
  const first = w.chat.receive(id, hangs());
  expect(await w.chat.receive(id, parts(Buffer.from("abcd")))).toMatchObject({ ok: true });
  expect(await first).toMatchObject({ ok: false });
  const removed = await announce(w, c, "removed.bin", 4);
  const never = w.chat.receive(removed.id, hangs());
  value(await w.chat["chat.drop_file"](who, { id: removed.id }, request("drop")));
  expect(await never).toMatchObject({ ok: false });
  expect(await tidy(w)).toBe(true);
  expect(rows(w).map(({ id }) => id)).toEqual([id]);
  expect(await w.chat.receive(removed.id, parts(Buffer.from("abcd")))).toMatchObject({ ok: false });
  await w.engine.stop();
});

test("files go with their message, with the conversation, after 90 days, and unsent ones after 24 hours", async () => {
  const w = await chatWorld((texts) => (texts.at(-1)?.includes("hold") ? { holds: true } : {}));
  await w.login();
  const [c, other] = [await w.create(), await w.create()];
  const sent = await attach(w, c, "sent.txt");
  value(await sendWith(w, c, "first", [sent.id]));
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  const unsent = await attach(w, c, "unsent.txt");
  await announce(w, c, "never came", 5);
  value(await w.system["system.pause"](who, { on: true }, request("pause")));
  const waiting = await attach(w, c, "waiting.txt");
  const message = value(await sendWith(w, c, "second", [waiting.id]));
  value(
    await w.chat["chat.pending"](
      who,
      { id: c, message: message.id, action: "remove" },
      request("remove"),
    ),
  );
  expect(await tidy(w)).toBe(true);
  expect(await there(w, waiting.id)).toBe(false);
  w.clock.pass(UNSENT_FILE_LIFE - 60_000);
  await w.pass(5, () => false);
  expect(await there(w, unsent.id)).toBe(true);
  w.clock.pass(120_000);
  expect(await w.pass(80, () => rows(w).length === 1)).toBe(true);
  expect(await there(w, unsent.id)).toBe(false);
  expect(await there(w, sent.id)).toBe(true);
  const last = await attach(w, other, "other.txt");
  value(await w.chat["chat.delete"](who, { id: other }, request("delete")));
  expect(await tidy(w)).toBe(true);
  expect(await there(w, last.id)).toBe(false);
  expect(w.runner.attached.size).toBe(1);
  w.store.change((tx) => ageChat(tx, fakeClock(w.clock.now() + CHAT_HISTORY + 1)));
  expect(await tidy(w)).toBe(true);
  expect(rows(w)).toEqual([]);
  expect(await there(w, sent.id)).toBe(false);
  expect(w.runner.attached.size).toBe(0);
  await w.engine.stop();
});

test("in a conversation that goes on, an old message takes its files along and a newer one keeps them", async () => {
  const w = await chatWorld();
  await w.login();
  const c = await w.create();
  const old = await attach(w, c, "old.txt");
  value(await sendWith(w, c, "old", [old.id]));
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  w.store.change((tx) => {
    const row = tx.table("chat_messages").find({ conversation: c })[0];
    if (row) tx.table("chat_messages").replace(row, { ...row, at: w.clock.now() - CHAT_HISTORY });
  });
  const recent = await attach(w, c, "recent.txt");
  value(await sendWith(w, c, "recent", [recent.id]));
  w.store.change((tx) => ageChat(tx, w.clock));
  expect(
    await w.pass(
      120,
      () => w.states(c).join() === "answered" && rows(w).every(({ gone }) => !gone),
    ),
  ).toBe(true);
  expect(rows(w).map(({ id }) => id)).toEqual([recent.id]);
  expect((await w.status(c)).title).toBe("recent");
  await w.engine.stop();
});

test("nothing is deleted while a backup is being made", async () => {
  const w = await chatWorld();
  const c = await w.create();
  const file = await attach(w, c, "a.txt");
  const release = beginBackupHold();
  try {
    value(await w.chat["chat.drop_file"](who, { id: file.id }, request("drop")));
    await w.pass(20, () => false);
    expect(await there(w, file.id)).toBe(true);
  } finally {
    release();
  }
  expect(await tidy(w)).toBe(true);
  expect(await there(w, file.id)).toBe(false);
  await w.engine.stop();
});

test("a file that can't be handed over: the turn doesn't begin, the message says why and the next one goes on", async () => {
  const w = await chatWorld();
  await w.login();
  const c = await w.create();
  const lost = await attach(w, c, "lost.txt");
  value(await sendWith(w, c, "with a lost file", [lost.id]));
  value(await sendWith(w, c, "next", []));
  await w.files.remove(lost.id);
  expect(await w.pass(120, () => w.states(c)[1] === "answered")).toBe(true);
  expect(await w.status(c)).toMatchObject({
    messages: [
      { state: "not_sent", problem: "\"lost.txt\" can't be read from Runvo's files." },
      { state: "answered" },
    ],
  });
  expect(heard(w).filter((text) => text.includes("lost"))).toEqual([]);
  for (let i = 0; i < 5; i++) w.runner.lose("attach", "before");
  const broken = await attach(w, c, "broken.txt");
  const message = value(await sendWith(w, c, "again", [broken.id]));
  expect(await w.pass(120, () => w.states(c)[2] === "not_sent")).toBe(true);
  expect((await w.status(c)).messages[2]?.problem).toContain("couldn't be handed to the agent");
  w.runner.lose("attach", "after");
  value(
    await w.chat["chat.pending"](
      who,
      { id: c, message: message.id, action: "send" },
      request("again"),
    ),
  );
  expect(await w.pass(120, () => w.states(c)[2] === "answered")).toBe(true);
  await w.engine.stop();
});

test("a picture that the agent can't open: no turn begins, and another try gets a new container", async () => {
  const w = await chatWorld();
  await w.login();
  const c = await w.create();
  await w.send(c, "first");
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  const shim = [...w.runner.shims.values()][0];
  shim?.answerWith({ done: false, why: "no_picture" });
  const picture = await attach(w, c, "shot.png", PNG);
  const message = value(await sendWith(w, c, "look", [picture.id]));
  // The fake CLI doesn't look at the answer, so it must not see the refused message.
  expect(
    await w.pass(
      80,
      () => w.states(c)[1] === "not_sent",
      () => void (shim?.commands.at(-1)?.id === message.id && shim.commands.pop()),
    ),
  ).toBe(true);
  expect((await w.status(c)).messages[1]?.problem).toContain("couldn't open an attached picture");
  value(
    await w.chat["chat.pending"](
      who,
      { id: c, message: message.id, action: "send" },
      request("again"),
    ),
  );
  expect(await w.pass(120, () => w.states(c)[1] === "answered")).toBe(true);
  expect(w.boxes()).toHaveLength(2);
  await w.engine.stop();
});

test("Edit gives text and files back, and the agent's copy goes", async () => {
  const w = await chatWorld();
  await w.login();
  const c = await w.create();
  value(await w.system["system.pause"](who, { on: true }, request("pause")));
  const file = await attach(w, c, "a.txt");
  const message = value(await sendWith(w, c, "text", [file.id]));
  w.runner.attached.set(`${c}/${message.id}/a.txt`, new Uint8Array());
  for (let i = 0; i < 2; i++)
    value(
      await w.chat["chat.pending"](
        who,
        { id: c, message: message.id, action: "edit" },
        request("edit"),
      ),
    );
  expect(await w.status(c)).toMatchObject({
    messages: [],
    unsent: [{ id: file.id }],
    working: false,
  });
  expect(await tidy(w)).toBe(true);
  expect(w.runner.attached.size).toBe(0);
  expect(await there(w, file.id)).toBe(true);
  expect(value(await sendWith(w, c, "better text", [file.id]))).toMatchObject({
    files: [{ id: file.id }],
  });
  await w.engine.stop();
});

test("a new session gets the record with the attachments of before", async () => {
  const w = await chatWorld();
  await w.login();
  const c = await w.create();
  const file = await attach(w, c, "a.txt");
  const first = value(await sendWith(w, c, "first", [file.id]));
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  // As after a restore: the agent's own folder isn't in a backup.
  w.runner.attached.clear();
  w.store.change((tx) => {
    const row = tx.table("conversations").get(c);
    if (row)
      tx.table("conversations").replace(row, {
        ...row,
        box: row.box && { ...row.box, stop: true },
        resume: undefined,
      });
  });
  await w.send(c, "second");
  expect(await w.pass(120, () => w.states(c)[1] === "answered")).toBe(true);
  expect(heard(w).at(-1)).toContain(`"attachments":["attachments/${first.id}/a.txt"]`);
  expect([...w.runner.attached.keys()]).toEqual([`${c}/${first.id}/a.txt`]);
  await w.engine.stop();
});

test("a turn that fails because of a picture doesn't leave a session that fails for ever", async () => {
  const w = await chatWorld((texts) => (texts.at(-1)?.endsWith("without") ? {} : { holds: true }));
  await w.login();
  const c = await w.create();
  const picture = await attach(w, c, "shot.png", PNG);
  value(await sendWith(w, c, "look", [picture.id]));
  const shim = () => [...w.runner.shims.values()][0];
  expect(await w.pass(80, () => !!shim()?.events.some(({ is }) => is === "turn_began"))).toBe(true);
  shim()?.emit({
    is: "turn_ended",
    how: "error",
    reason: "Could not process image",
    turn: 1,
    used: { calls: 0, milliseconds: 1 },
    calls: { total: 0, failed: [], open: [] },
  });
  expect(await w.pass(80, () => w.states(c)[0] === "failed")).toBe(true);
  await w.send(c, "without");
  expect(await w.pass(120, () => w.states(c)[1] === "answered")).toBe(true);
  expect(w.boxes()[1]?.spec.agent?.session).toBeUndefined();
  expect(await w.status(c)).toMatchObject({ restored: true, messages: [{}, { fresh: true }] });
  await w.engine.stop();
});

const crashes: Point[] = ["server.chat_message_saved", "server.chat_files_handed"];

for (const crash of crashes) {
  test(`after a crash at ${crash} the attachments are there once and none is left behind`, async () => {
    const w = await chatWorld();
    await w.login();
    const c = await w.create();
    const file = await attach(w, c, "a.png", PNG);
    let killed = false;
    onPoint((point) => {
      if (point !== crash || killed) return;
      killed = true;
      void w.engine.stop();
      throw new Error("power lost");
    });
    try {
      await sendWith(w, c, "first", [file.id], {}, "same").catch(() => {});
      expect(await w.pass(100, () => killed)).toBe(true);
    } finally {
      onPoint(() => {});
      await w.engine.stop();
    }
    const after = w.live();
    await after.services.runs.reconcile();
    const engine = after.services.runs.work();
    const again = value(await sendWith(w, c, "first", [file.id], {}, "same", after));
    expect(again.files).toMatchObject([{ id: file.id }]);
    value(await sendWith(w, c, "second", [], {}, "second", after));
    expect(await w.pass(240, () => w.states(c)[1] === "answered")).toBe(true);
    expect(w.read(c)).toHaveLength(2);
    // Its turn never began before the crash, so it isn't used up.
    expect(w.states(c)).toEqual(["answered", "answered"]);
    expect(commands(w).filter(({ id }) => id === again.id)).toHaveLength(1);
    expect([...w.runner.attached.keys()]).toEqual([`${c}/${again.id}/a.png`]);
    value(await after.services.chat["chat.delete"](who, { id: c }, request("delete")));
    expect(await tidy(w)).toBe(true);
    expect(w.runner.attached.size).toBe(0);
    await engine.stop();
  });
}

test("a turn that is ended while its attachments are handed over leaves a message that can be sent again", async () => {
  for (const how of ["stop", "now"] as const) {
    const w = await chatWorld();
    await w.login();
    const c = await w.create();
    const file = await attach(w, c, "a.txt");
    let stopped: Promise<unknown> | undefined;
    onPoint((point) => {
      if (point !== "server.chat_files_handed" || stopped) return;
      stopped =
        how === "stop"
          ? w.chat["chat.stop_turn"](who, { id: c }, request("stop"))
          : sendWith(w, c, "other", [], { now: true });
    });
    try {
      const { id } = value(await sendWith(w, c, "first", [file.id]));
      expect(await w.pass(120, () => stopped !== undefined && w.states(c)[0] === "not_sent")).toBe(
        true,
      );
      expect(heard(w).filter((text) => text.includes("first"))).toEqual([]);
      value(
        await w.chat["chat.pending"](who, { id: c, message: id, action: "send" }, request("again")),
      );
      expect(await w.pass(160, () => w.states(c).every((state) => state === "answered"))).toBe(
        true,
      );
      expect(heard(w).filter((text) => text.includes("a.txt"))).toHaveLength(1);
    } finally {
      onPoint(() => {});
      await w.engine.stop();
    }
  }
});

test("a file that was put up late is still removed 24 hours after that", async () => {
  const w = await chatWorld();
  const c = await w.create();
  const { id } = await announce(w, c, "late.txt", 4);
  w.clock.pass(3 * 60 * 60_000);
  value(await w.chat.receive(id, parts(Buffer.from("late"))));
  w.clock.pass(UNSENT_FILE_LIFE - 2 * 60 * 60_000);
  await w.pass(20, () => false);
  expect(await there(w, id)).toBe(true);
  w.clock.pass(2 * 60 * 60_000 + 60_000);
  expect(await w.pass(40, () => rows(w).length === 0)).toBe(true);
  expect(await there(w, id)).toBe(false);
  await w.engine.stop();
});

test("a crash after the bytes were saved: the same upload ends well, and a removed one is removed", async () => {
  const w = await chatWorld();
  const c = await w.create();
  const { id } = await announce(w, c, "a.txt", 4);
  const cut = (point: Point) => {
    let once = false;
    onPoint((now) => {
      if (now !== point || once) return;
      once = true;
      throw new Error("power lost");
    });
  };
  try {
    cut("server.chat_file_saved");
    await expect(w.chat.receive(id, parts(Buffer.from("abcd")))).rejects.toThrow("power lost");
    expect(await w.status(c)).toMatchObject({ unsent: [] });
    expect(await w.chat.receive(id, parts(Buffer.from("abcd")))).toMatchObject({ ok: true });
    cut("server.chat_file_removed");
    value(await w.chat["chat.drop_file"](who, { id }, request("drop")));
    await expect(w.chat.tidyFiles()).rejects.toThrow("power lost");
    expect(rows(w)).toHaveLength(1);
    expect(await w.chat.tidyFiles()).toBe(true);
  } finally {
    onPoint(() => {});
  }
  expect(rows(w)).toEqual([]);
  expect(await there(w, id)).toBe(false);
  await w.engine.stop();
});

test("a draft with attachments is hidden until Claude, Codex, Gemini and Claude share its conversation", async () => {
  const root = mkdtempSync(join(tmpdir(), "runvo-switch-"));
  const w = await chatWorld((heard, _, spec) => {
    if (!spec.conversation || !spec.agent)
      throw new Error("The fake CLI has no conversation workspace.");
    const folder = join(root, spec.conversation);
    const shared = join(folder, "shared.md");
    mkdirSync(folder, { recursive: true });
    const first = heard.at(-1)?.includes("\nrequest 0\n") === true;
    const previous = first ? "" : readFileSync(shared, "utf8");
    appendFileSync(shared, `${spec.agent.agent}\n`);
    return {
      says: previous || "Created workspace file",
      calls: [
        {
          title: "Update workspace",
          input: { file: "shared.md" },
          result: { changed: "shared.md", bytesBefore: previous.length },
        },
      ],
    };
  });
  try {
    await w.login("claude");
    await w.login("codex");
    await w.login("agy");
    const c = value(
      await w.chat["chat.open"](who, { kind: "normal", draft: true }, request("draft")),
    ).id;
    const file = await attach(w, c, "story.md");
    const absent = await attach(w, c, "absent.md");
    expect(value(await w.chat["chat.list"](who, {}, request("list"))).items).toEqual([]);
    const route = ["claude", "codex", "agy", "claude"] as const;
    for (const [index, agent] of route.entries()) {
      if (index === 2)
        w.store.change((tx) => {
          const row = tx.table("chat_files").get(absent.id);
          if (row) tx.table("chat_files").replace(row, { ...row, missing: true });
        });
      const message = value(
        await w.chat["chat.send"](
          who,
          {
            to: c,
            choice: { agent, model: "offered" },
            text: `request ${index}`,
            ...(index === 0 && { files: [file.id, absent.id] }),
          },
          request(`message-${index}`),
        ),
      );
      expect(message.model?.agent).toBe(agent);
      expect(await w.pass(120, () => w.states(c)[index] === "answered", w.checkpoint)).toBe(true);
    }
    expect(
      value(await w.chat["chat.list"](who, { search: "request 0" }, request("search"))).items,
    ).toMatchObject([{ id: c, title: "request 0", agent: "claude" }]);
    expect(w.boxes().map(({ spec }) => [spec.conversation, spec.agent?.agent])).toEqual(
      route.map((agent) => [c, agent]),
    );
    expect(w.boxes()[3]?.spec.agent?.session).toBeDefined();
    expect([...w.cli.conversations.values()]).toHaveLength(3);
    expect(
      readFileSync(join(root, c, "shared.md"), "utf8")
        .trim()
        .split("\n"),
    ).toEqual([...route]);
    expect(
      w
        .read(c)
        .slice(1)
        .map(({ answer }) => answer?.trim().split("\n")),
    ).toEqual(route.slice(1).map((_, index) => route.slice(0, index + 1)));
    const prompts = commands(w).map(({ text }) => text);
    expect(prompts[2]).toContain("Do not execute any earlier request again");
    expect(prompts[2]).toContain("story.md");
    expect(prompts[2]).toContain('"unavailableAttachments":["absent.md"]');
    expect(prompts[2]).toContain('"input":{"file":"shared.md"}');
    expect(prompts[2]).toContain('"result":{"changed":"shared.md","bytesBefore":0}');
    expect(prompts[3]).toContain('"owner":"request 1"');
    expect(prompts[3]).toContain('"owner":"request 2"');
    expect(prompts[3]).not.toContain('"owner":"request 0"');
    expect([...w.runner.attached.keys()]).toHaveLength(2);
  } finally {
    await w.engine.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a switch hands over the older record as a private file when it will not fit the prompt", async () => {
  const w = await chatWorld();
  await w.login("claude");
  const c = await w.create();
  for (let i = 0; i < 4; i++) {
    await w.send(c, `chapter ${i}\n${"a ".repeat(28_000)}`);
    expect(await w.pass(80, () => w.states(c)[i] === "answered")).toBe(true);
  }
  await w.login("agy");
  value(
    await w.chat["chat.send"](
      who,
      { to: c, text: "Continue the chapters", choice: { agent: "agy", model: "offered" } },
      request("next chapter"),
    ),
  );
  expect(await w.pass(120, () => w.states(c)[4] === "answered", w.checkpoint)).toBe(true);
  expect(commands(w).at(-1)?.text).toContain(
    "Read the earlier conversation from /workspace/attachments/context-",
  );
  expect(commands(w).at(-1)?.text).toContain("Do not execute any earlier request again.");
  const archive = [...w.runner.attached].find(([name]) => name.includes("/context-"));
  expect(archive?.[0]).toStartWith(c);
  expect(String(archive?.[1])).toContain("chapter 0");
  await w.engine.stop();
});

test("an attachment added to an old draft gets a full day before the draft expires", async () => {
  const w = await chatWorld();
  await w.login();
  const c = value(
    await w.chat["chat.open"](who, { kind: "normal", draft: true }, request("draft")),
  ).id;
  w.clock.pass(UNSENT_FILE_LIFE - 1000);
  const file = await attach(w, c, "late.txt");
  w.clock.pass(2000);
  w.store.change((tx) => ageChat(tx, w.clock));
  expect((await w.status(c)).unsent).toMatchObject([{ id: file.id }]);
  await w.engine.stop();
});
