import { expect, test } from "bun:test";
import type { ChatFile, MainAgent, Message, OpenConversation, Operations } from "@runvo/api";
import { type ConversationId, type FileId, ok, type Result, refuse } from "@runvo/core";
import { fakeClient, sampleId } from "@runvo/fakes";
import { openChatBox } from "./chatBox";
import type { NewFile } from "./interfaces";

const id: ConversationId = sampleId<"conversation">(1);
const opus = { agent: "claude", model: "opus", name: "Opus 5.6", effort: "medium" };

const say = (more: Partial<Message> = {}): Message => ({
  id: "m",
  from: "person",
  via: "app",
  at: 1,
  state: "waiting",
  parts: [{ is: "text", markdown: "hello" }],
  ...more,
});

const file = (name: string, more: Partial<NewFile> = {}): NewFile => ({
  name,
  size: 5,
  picture: false,
  bytes: "bytes",
  ...more,
});

const tick = () => Bun.sleep(2);

/** A browser: what is kept outlives its pages. */
function world() {
  const conversation: OpenConversation = {
    id,
    title: "t",
    kind: "normal",
    messages: [],
    paused: false,
    working: false,
    restored: false,
    crowded: false,
    unsent: [],
    awake: false,
    now: 0,
    model: opus,
  };
  const settings: MainAgent = {
    agents: [
      {
        agent: "claude",
        name: "Claude Code",
        state: "ready",
        login: sampleId<"login">(8),
        slots: 1,
        working: 0,
        workingOn: [],
      },
      { agent: "codex", name: "Codex", state: "signed_out", slots: 1, working: 0, workingOn: [] },
    ],
    choice: { agent: "claude", model: "opus", effort: "medium" },
  };
  const kept = new Map<string, string>();
  const uploads: {
    file: FileId;
    bytes: unknown;
    sent(bytes: number): void;
    end(answer: Result<ChatFile>): void;
    stopped: boolean;
  }[] = [];
  let files = 0;
  let made = 0;
  let drafts = 0;
  const sent: { input: Operations["chat.send"]["in"]; request?: string }[] = [];
  const answers = {
    send: (): Promise<Result<Message>> => Promise.resolve(ok(say())),
    get: (to: ConversationId): Result<OpenConversation> =>
      ok({ ...structuredClone(conversation), id: to }),
    pending: (): Result<null> => ok(null),
    choose: (): Result<null> => ok(null),
    models: [{ id: "opus", name: "Opus 5.6", efforts: ["low", "medium"] }],
  };
  const client = fakeClient({
    "chat.get": ({ id }) => answers.get(id),
    "chat.open": () => ok({ ...conversation, id: sampleId<"conversation">(20 + ++drafts) }),
    "chat.settings": () => ok({ ...settings, model: opus }),
    "system.status": () =>
      ok({
        version: "1",
        api: 1,
        needsSetUp: false,
        signedIn: true,
        problems: [],
        recoveryConfirmed: true,
      }),
    "agent.choices": () => ok({ models: answers.models, at: 1 }),
    "chat.upload": ({ name, size }) =>
      ok({ id: sampleId<"file">(100 + ++files) as FileId, name, size }),
    "chat.drop_file": () => ok(null),
    "chat.choose": () => answers.choose(),
    "chat.stop_turn": () => ok(null),
    "chat.pending": () => answers.pending(),
    "agent.sign_in": () => ok({ terminal: "terminal" }),
  });
  const requests: { action: string; request?: string }[] = [];
  const call: typeof client.call = async (action, input, request) => {
    requests.push({ action, request });
    if (action !== "chat.send") return client.call(action, input, request);
    sent.push({ input: input as Operations["chat.send"]["in"], request });
    return (await answers.send()) as never;
  };
  const transfers: typeof client.transfers = {
    ...client.transfers,
    upload(file, bytes, sent) {
      const { promise, resolve } = Promise.withResolvers<Result<ChatFile>>();
      const upload = { file, bytes, sent, end: resolve, stopped: false };
      uploads.push(upload);
      return {
        answer: promise,
        stop() {
          upload.stopped = true;
          resolve(refuse("unavailable", "The upload broke off. Try again."));
        },
      };
    },
  };
  const compose = (to: ConversationId | undefined, opened?: (to: ConversationId) => void) =>
    openChatBox({ ...client, call, transfers }, to, {
      opened,
      remember: { get: (name) => kept.get(name), set: (name, value) => void kept.set(name, value) },
      newId: () => `id-${++made}`,
    });

  /** The server has it now, and says so. */
  const arrive = (at: number, more: Partial<ChatFile> = {}) => {
    const upload = uploads[at];
    if (!upload) throw new Error("No such upload.");
    const file: ChatFile = { id: upload.file, name: "a.txt", size: 5, ...more };
    conversation.unsent = [...conversation.unsent, file];
    upload.end(ok(file));
    return tick();
  };

  const tell = async (what: "chat" | "agents" = "chat") => {
    client.tell({ number: 1, is: "changed", what });
    await tick();
  };

  const asked = (action: string) =>
    client.asked.filter((one) => one.action === action).map(({ input }) => input);

  const requestsOf = (action: string) =>
    requests.filter((one) => one.action === action).map(({ request }) => request);
  return {
    conversation,
    settings,
    kept,
    uploads,
    sent,
    answers,
    page: () => compose(id),
    compose,
    arrive,
    tell,
    asked,
    requests: requestsOf,
  };
}

test("text and files are kept for the conversation in this browser, and what the server lost is named", async () => {
  const w = world();
  const first = w.page();
  await tick();
  first.type("a draft");
  first.add([file("a.txt"), file("b.txt"), file("c.txt")]);
  await tick();
  await w.arrive(0);
  await w.arrive(1, { name: "b.txt" });
  first.close();
  w.conversation.unsent.pop();
  const second = w.page();
  await tick();
  expect(second.now()).toMatchObject({ text: "a draft", canSend: false });
  expect(
    second
      .now()
      .files.map(({ name, state, problem, again }) => [name, state, problem?.slice(0, 20), again]),
  ).toEqual([
    ["a.txt", "ready", undefined, false],
    ["b.txt", "failed", "This file isn't on t", false],
    ["c.txt", "failed", "This file wasn't sen", false],
  ]);
  for (const { key, state } of second.now().files) if (state === "failed") second.drop(key);
  expect(second.now().canSend).toBe(true);
  await second.send();
  expect(w.sent.at(-1)?.input).toMatchObject({
    to: id,
    text: "a draft",
    files: [w.uploads[0]?.file as FileId],
  });
  expect([second.now().text, second.now().files, [...w.kept.values()]]).toEqual(["", [], [""]]);
});

test("Send waits for every upload; a failed one can be tried again, a removed one ends", async () => {
  const w = world();
  const box = w.page();
  await tick();
  box.add([file("a.txt"), file("b.txt"), file("c.txt")]);
  await tick();
  // Not more than two at once, since the page needs the connection too.
  expect(w.uploads).toHaveLength(2);
  w.uploads[0]?.sent(3);
  expect(box.now().files[0]).toMatchObject({ state: "sending", sent: 3 });
  await box.send();
  expect(w.sent).toEqual([]);
  w.uploads[0]?.end(refuse("unavailable", "The upload broke off. Try again."));
  await w.arrive(1);
  await w.arrive(2);
  const [failed, second] = box.now().files;
  expect(failed).toMatchObject({
    state: "failed",
    problem: "The upload broke off. Try again.",
    again: true,
  });
  expect(box.now().canSend).toBe(false);
  box.again(failed?.key ?? "");
  await tick();
  expect(w.uploads[3]?.file).toBe(w.uploads[0]?.file as FileId);
  await w.arrive(3);
  expect(box.now().canSend).toBe(true);
  box.drop(second?.key ?? "");
  expect(w.asked("chat.drop_file")).toEqual([{ id: w.uploads[1]?.file }]);
  await box.send();
  expect(w.sent[0]?.input).toMatchObject({
    text: "",
    files: [w.uploads[0]?.file, w.uploads[2]?.file],
  });
});

test("what is too large or too much is refused before anything is sent", async () => {
  const w = world();
  const box = w.page();
  await tick();
  box.add([
    file("big.png", { size: 10_000_001, picture: true }),
    file("big.zip", { size: 50_000_001 }),
  ]);
  await tick();
  expect(box.now().problems.map(({ text }) => text)).toEqual([
    '"big.png" is too large. A picture can have at most 10 MB.',
    '"big.zip" is too large. A file can have at most 50 MB.',
  ]);
  expect(w.asked("chat.upload")).toEqual([]);
  box.type("x".repeat(64_001));
  expect(box.now()).toMatchObject({
    canSend: false,
    problem: expect.stringContaining("at most 64000"),
  });
});

test("a message counts once: the same id is used after a lost answer, and a page finds out that it arrived", async () => {
  const w = world();
  const box = w.page();
  await tick();
  box.type("hello");
  w.answers.send = () => Promise.resolve(refuse("unavailable", "Can't reach the server."));
  await box.send();
  expect(box.now()).toMatchObject({
    text: "hello",
    problems: [{ text: "Can't reach the server." }],
  });
  await box.send();
  expect(new Set(w.sent.map(({ request }) => request)).size).toBe(1);
  box.close();
  w.conversation.messages = [say({ request: w.sent[0]?.request })];
  const after = w.page();
  await tick();
  expect(after.now().text).toBe("");
  after.type("other");
  await after.send();
  expect(w.sent.at(-1)?.request).not.toBe(w.sent[0]?.request);
});

test("what is written while a message goes stays", async () => {
  const w = world();
  const box = w.page();
  await tick();
  box.type("first");
  const { promise, resolve } = Promise.withResolvers<Result<Message>>();
  w.answers.send = () => promise;
  const sending = box.send();
  box.type("first and more");
  resolve(ok(say()));
  await sending;
  expect(box.now().text).toBe(" and more");
});

test("the button is Stop only while a turn runs and the box is empty; Escape asks once", async () => {
  const w = world();
  w.conversation.working = true;
  const box = w.page();
  await tick();
  expect(box.now()).toMatchObject({ button: "stop", askStop: false });
  box.type("x");
  expect(box.now()).toMatchObject({ button: "send", canSend: true });
  expect(box.escape()).toBe(false);
  box.type("");
  expect(box.escape()).toBe(true);
  expect(box.now().askStop).toBe(true);
  expect(w.asked("chat.stop_turn")).toEqual([]);
  box.escape();
  await tick();
  expect(w.asked("chat.stop_turn")).toEqual([{ id }]);
  w.conversation.working = false;
  await w.tell();
  expect(box.escape()).toBe(false);
});

test("Stop reaches the server while a message is still being sent", async () => {
  const w = world();
  const box = w.page();
  await tick();
  box.type("hello");
  w.answers.send = () => new Promise(() => {});
  void box.send();
  await box.stop();
  expect(w.asked("chat.stop_turn")).toHaveLength(1);
  expect(box.now().stopping).toBe(false);
});

test("Edit brings text and files back into the box, also if it is refused nothing is lost", async () => {
  const w = world();
  const files = [
    { id: sampleId<"file">(50) as FileId, name: "a.png", size: 3, picture: "image/png" as const },
  ];
  const message = say({ files });
  w.conversation.messages = [message, say({ id: "done", state: "answered" })];
  const box = w.page();
  await tick();
  expect(box.now().waiting.map(({ message, status }) => [message.id, status])).toEqual([
    ["m", "Waiting"],
  ]);
  box.type("written meanwhile");
  w.answers.pending = () =>
    refuse("changed_meanwhile", "This message is no longer waiting for you.");
  await box.pending(message, "edit");
  expect(box.now()).toMatchObject({
    text: "written meanwhile",
    files: [],
    problems: [{ code: "changed_meanwhile" }],
  });
  w.answers.pending = () => {
    // It was already kept here when the server heard of it.
    expect([...w.kept.values()].join()).toContain("a.png");
    return ok(null);
  };
  await box.pending(message, "edit");
  expect(box.now()).toMatchObject({
    text: "hello\n\nwritten meanwhile",
    files: [{ name: "a.png", state: "ready", picture: true }],
    canSend: true,
  });
});

test("a refused Edit leaves what was typed meanwhile", async () => {
  const w = world();
  const message = say();
  w.conversation.messages = [message];
  const box = w.page();
  await tick();
  box.type("before");
  w.answers.pending = () => {
    box.type(`${box.now().text} and after`);
    return refuse("changed_meanwhile", "This message is no longer waiting for you.");
  };
  await box.pending(message, "edit");
  expect(box.now()).toMatchObject({ text: "before and after", canSend: true });
});

test("Edit that would overfill the box is refused before anything moves", async () => {
  const w = world();
  const files = Array.from({ length: 15 }, (_, place) => ({
    id: sampleId<"file">(50 + place) as FileId,
    name: `${place}.txt`,
    size: 3,
  }));
  const message = say({ files });
  w.conversation.messages = [message];
  const box = w.page();
  await tick();
  box.add(Array.from({ length: 10 }, (_, place) => file(`mine ${place}`)));
  await box.pending(message, "edit");
  expect(box.now()).toMatchObject({
    text: "",
    problems: [{ text: expect.stringContaining("at most 20 attachments") }],
  });
  expect(box.now().files).toHaveLength(10);
  expect(w.asked("chat.pending")).toEqual([]);
});

test("an Edit whose answer is lost is asked again with the same id, also after a reload, before anything is sent", async () => {
  for (const reload of [false, true])
    for (const happened of [false, true]) {
      const w = world();
      const files = [{ id: sampleId<"file">(50) as FileId, name: "a.txt", size: 3 }];
      const message = say({ files });
      w.conversation.messages = [message];
      let box = w.page();
      await tick();
      w.answers.pending = () => refuse("unavailable", "Can't reach the server.");
      await box.pending(message, "edit");
      expect(box.now()).toMatchObject({ text: "hello", files: [{ name: "a.txt" }] });
      await box.send();
      expect(w.sent).toEqual([]);
      w.answers.pending = () => {
        if (!happened)
          return refuse("changed_meanwhile", "This message is no longer waiting for you.");
        w.conversation.messages = [];
        w.conversation.unsent = files;
        return ok(null);
      };
      if (reload) {
        box.close();
        box = w.page();
        await tick();
        await w.tell();
      } else await box.send();
      expect(new Set(w.requests("chat.pending")).size).toBe(1);
      if (reload)
        expect(box.now()).toMatchObject(
          happened
            ? { text: "hello", files: [{ name: "a.txt", state: "ready" }], canSend: true }
            : { text: "", files: [] },
        );
      expect(w.sent).toHaveLength(happened && !reload ? 1 : 0);
    }
});

test("a file that the server got just before a reload is ready again", async () => {
  const w = world();
  const first = w.page();
  await tick();
  first.add([file("a.txt")]);
  await tick();
  first.close();
  w.conversation.unsent = [{ id: w.uploads[0]?.file as FileId, name: "a.txt", size: 5 }];
  const second = w.page();
  await tick();
  expect(second.now()).toMatchObject({ canSend: true, files: [{ name: "a.txt", state: "ready" }] });
  expect(second.now().files[0]?.problem).toBeUndefined();
});

test("a refused model is said, and the message doesn't go with the old one", async () => {
  const w = world();
  const box = w.page();
  await tick();
  box.type("hello");
  w.answers.choose = () => refuse("unavailable", "Claude Code doesn't offer the model.");
  const choosing = box.choose({ agent: "claude", model: "gone" });
  await Promise.all([choosing, box.send()]);
  expect(w.sent).toEqual([]);
  expect(box.now()).toMatchObject({
    text: "hello",
    canSend: true,
    model: opus,
    problems: [{ text: "Claude Code doesn't offer the model." }],
  });
  await box.send();
  expect(w.sent).toHaveLength(1);
});

test("quick presses in the menu build on each other, not on what the server said last", async () => {
  const w = world();
  w.answers.models = [
    ...w.answers.models,
    { id: "sonnet", name: "Sonnet 5.6", efforts: ["low", "high"] },
  ];
  const box = w.page();
  await tick();
  box.openMenu(true);
  await tick();
  const first = box.choose({ agent: "claude", model: "sonnet" });
  expect(box.now()).toMatchObject({
    model: { model: "sonnet", name: "Sonnet 5.6" },
    menu: { efforts: ["low", "high"] },
  });
  const second = box.choose({
    agent: "claude",
    model: box.now().model?.model ?? "",
    effort: "high",
  });
  await Promise.all([first, second]);
  expect(w.asked("chat.choose").at(-1)).toEqual({
    id,
    choice: { agent: "claude", model: "sonnet", effort: "high" },
  });
  // Later somebody chooses another one elsewhere.
  w.conversation.model = { ...opus, effort: "low" };
  await w.tell();
  expect(box.now().model).toEqual({ ...opus, effort: "low" });
});

test("the menu follows what the CLI offers", async () => {
  const w = world();
  const box = w.page();
  await tick();
  const shown = () => {
    const agents = box.now().menu?.agents;
    const models = agents?.is === "ready" ? agents.value[0]?.models : undefined;
    return models?.is === "ready" ? models.value.map(({ id }) => id) : undefined;
  };
  box.openMenu(true);
  await tick();
  box.openMenu(false);
  w.answers.models = [{ id: "newer", name: "Newer", efforts: [] }];
  box.openMenu(true);
  // The old list stays until the new one is there.
  expect(shown()).toEqual(["opus"]);
  await tick();
  expect(shown()).toEqual(["newer"]);
  w.answers.models = [{ id: "newest", name: "Newest", efforts: [] }];
  await w.tell("agents");
  expect(shown()).toEqual(["newest"]);
});

test("a long pasted text becomes a file only on a tap", async () => {
  const w = world();
  const box = w.page();
  await tick();
  box.pasted("short");
  expect(box.now().longPaste).toBe(false);
  const long = "é\r\n".repeat(3000);
  box.pasted(long);
  box.type(`before ${long.replaceAll("\r", "")} after`);
  expect(box.now()).toMatchObject({ longPaste: true, files: [] });
  box.pasteAsFile();
  expect(box.now()).toMatchObject({
    longPaste: false,
    text: "before  after",
    files: [{ name: "pasted text.txt", size: 9000 }],
  });
  box.pasted(long);
  box.type("something else");
  expect(box.now().longPaste).toBe(false);
});

test("the menu shows what the CLI offers and who has to sign in; a choice counts for the next message", async () => {
  const w = world();
  const box = w.page();
  await tick();
  expect(w.asked("agent.choices")).toEqual([]);
  box.openMenu(true);
  await tick();
  expect(box.now().menu).toMatchObject({
    agents: {
      value: [
        { agent: "claude", state: "ready", models: { value: [{ id: "opus" }] } },
        { agent: "codex", state: "signed_out" },
      ],
    },
    efforts: ["low", "medium"],
  });
  const choosing = box.choose({ agent: "claude", model: "opus", effort: "low" });
  box.type("next");
  const sending = box.send();
  expect(w.sent).toEqual([]);
  await Promise.all([choosing, sending]);
  expect(w.asked("chat.choose")).toEqual([
    { id, choice: { agent: "claude", model: "opus", effort: "low" } },
  ]);
  expect(w.sent).toHaveLength(1);
  w.conversation.model = { ...opus, effort: "low" };
  await w.tell();
  expect(await box.signIn("codex")).toBe("terminal");
  expect(box.escape()).toBe(true);
  expect(box.now().menu).toBeUndefined();
});

test("a model that isn't offered any more is said at the box, and nothing is sent", async () => {
  const w = world();
  w.conversation.problem = "Claude Code doesn't offer the model.";
  const box = w.page();
  await tick();
  box.type("hello");
  expect(box.now()).toMatchObject({
    canSend: false,
    problem: "Claude Code doesn't offer the model.",
    text: "hello",
  });
  await box.send();
  expect(w.sent).toEqual([]);
});

test("a composer sends its displayed choice and keeps it with the request when a reply is lost", async () => {
  const w = world();
  const box = w.page();
  await tick();
  box.type("first");
  w.answers.send = async () => refuse("unavailable", "The reply was lost.");
  await box.send();
  expect(w.sent[0]?.input.choice).toEqual({ agent: "claude", model: "opus", effort: "medium" });
  w.conversation.model = { agent: "codex", model: "other", name: "Other" };
  await w.tell();
  w.answers.send = async () => ok(say());
  await box.send();
  expect(w.sent[1]).toEqual(w.sent[0]);
  box.type("second");
  await box.send();
  expect(w.sent[2]?.input.choice).toEqual({ agent: "codex", model: "other" });
  box.close();
});

test("the new composer finds a saved first message when the send reply is lost", async () => {
  const w = world();
  const opened: ConversationId[] = [];
  const box = w.compose(undefined, (to) => opened.push(to));
  await tick();
  const pending = Promise.withResolvers<Result<Message>>();
  w.answers.send = () => pending.promise;
  box.type("First");
  const sent = box.send();
  await tick();
  const request = w.sent[0]?.request;
  expect(request).toBeDefined();
  w.conversation.messages = [say({ request })];
  await w.tell();
  expect(opened).toEqual([]);
  pending.resolve(refuse("unavailable", "The reply was lost."));
  await sent;
  expect(opened).toEqual([sampleId<"conversation">(21)]);
  expect(box.now()).toMatchObject({ text: "", problems: [] });
  box.close();
});

test("an expired draft names the missing file and can send after it is removed", async () => {
  const w = world();
  const box = w.compose(undefined);
  await tick();
  box.type("Keep this");
  box.add([file("a.txt")]);
  await tick();
  await w.arrive(0);
  expect(box.now().canSend).toBe(true);
  w.answers.get = (to) =>
    to === sampleId<"conversation">(21)
      ? refuse("not_found", "Gone.")
      : ok({ ...w.conversation, id: to });
  await w.tell();
  expect(box.now()).toMatchObject({
    text: "Keep this",
    canSend: false,
    files: [{ name: "a.txt", state: "failed" }],
  });
  for (const { key } of box.now().files) box.drop(key);
  await box.send();
  expect(w.sent.map(({ input }) => input)).toMatchObject([
    { to: sampleId<"conversation">(22), text: "Keep this" },
  ]);
  box.close();
});
