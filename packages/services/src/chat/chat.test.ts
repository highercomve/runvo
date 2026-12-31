import { expect, test } from "bun:test";
import { type Caller, type ConversationId, id, type Result, type SecretId } from "@runvo/core";
import { fakeChatAgents, fakeClock, fakeVault } from "@runvo/fakes";
import {
  addOwner,
  agent,
  LOGIN,
  makeWorld,
  type Play,
  pipeline,
  request,
  savePipeline,
  who,
} from "../runs/world.test";
import { ageChat, CHAT_HISTORY } from "./state";

export function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.problems.map(({ text }) => text).join(" "));
  return result.value;
}

export async function chatWorld(
  think: NonNullable<Parameters<typeof makeWorld>[3]> = () => ({ says: "Done" }),
  vault?: ReturnType<typeof fakeVault>,
  play?: Play,
) {
  const world = makeWorld(play, undefined, vault, think, fakeChatAgents);
  addOwner(world);
  const program = world.live();
  await program.services.runs.reconcile();
  const engine = program.services.runs.work();
  const { agents, chat, system } = program.services;
  const read = (conversation: ConversationId) =>
    world.store.read((tx) =>
      tx
        .table("chat_messages")
        .find({ conversation })
        .filter(({ removed }) => !removed)
        .reverse(),
    );
  const states = (conversation: ConversationId) => read(conversation).map(({ state }) => state);
  const boxes = () =>
    [...world.runner.executions.values()].filter(({ spec }) => spec.kind === "main_agent");

  async function login(agent: "claude" | "codex" | "agy" = "claude") {
    world.logins.models.set(
      agent,
      JSON.stringify([{ id: "offered", name: "Offered by CLI", efforts: ["deep"] }]),
    );
    const signedIn = value(
      await agents["agent.sign_in"](who, { agent, main: true }, request("main-login")),
    );
    world.logins.signIn(id<"execution">().parse(signedIn.terminal), "Main owner");
    expect(
      await world.pass(150, () =>
        world.store.read(
          (tx) => tx.table("logins").find({ main: true, agent })[0]?.models?.[0]?.id === "offered",
        ),
      ),
    ).toBe(true);
    return value(
      await chat["chat.configure"](
        who,
        { agent, model: "offered", effort: "deep" },
        request("choose"),
      ),
    );
  }

  const create = async (key = world.clock.newId()) =>
    value(await chat["chat.open"](who, { kind: "normal" }, request(key))).id;

  const send = async (to: ConversationId, text: string, key = world.clock.newId()) =>
    value(await chat["chat.send"](who, { to, text }, request(key)));

  const status = async (id: ConversationId) =>
    value(await chat["chat.get"](who, { id }, request("read")));

  const checkpoint = () => {
    for (const { spec, facts } of boxes()) {
      const shim = world.runner.shims.get(spec.execution);
      if (
        facts.state === "running" &&
        shim?.commands.some(({ do: action }) => action === "checkpoint")
      )
        shim.emit({ is: "checkpointed" });
    }
  };
  return {
    ...world,
    checkpoint,
    engine,
    program,
    login,
    create,
    send,
    states,
    boxes,
    read,
    status,
    chat,
    system,
  };
}

type World = Awaited<ReturnType<typeof chatWorld>>;

/** What the CLI offers from now on. */
function offer(
  w: World,
  models: { id: string; name: string; efforts: string[]; default?: true }[],
  agent = "claude",
) {
  w.store.change((tx) => {
    const row = tx.table("logins").find({ agent, main: true })[0];
    if (row) tx.table("logins").replace(row, { ...row, models });
  });
}

const choose = async (
  w: World,
  id: ConversationId,
  model: string,
  effort?: string,
  agent: "claude" | "codex" | "agy" = "claude",
) =>
  value(
    await w.chat["chat.choose"](
      who,
      { id, choice: { agent, model, effort } },
      request(w.clock.newId()),
    ),
  );

const launches = (w: World) =>
  w
    .boxes()
    .map(({ spec }) => [
      spec.agent?.agent,
      spec.agent?.model,
      spec.agent?.effort,
      spec.agent?.session !== undefined,
    ]);

test("main agent signs in separately and accepts only models and effort from that login", async () => {
  const w = await chatWorld();
  const { agents } = w.program.services;
  expect(
    value(await w.chat["chat.settings"](who, {}, request("settings"))).agents.map(
      ({ agent }) => agent,
    ),
  ).toEqual(["claude", "codex", "agy"]);
  const c = await w.create();
  expect(await w.chat["chat.send"](who, { to: c, text: "hello" }, request("before"))).toMatchObject(
    { ok: false },
  );
  await w.login();
  const settings = value(await w.chat["chat.settings"](who, {}, request("settings")));
  const main = settings.agents.find(({ agent }) => agent === "claude")?.login;
  expect(main).toBeDefined();
  expect(main).not.toBe(LOGIN);
  expect(
    value(await agents["agent.list"](who, {}, request("list"))).find(
      ({ agent }) => agent === "claude",
    )?.login,
  ).toBe(LOGIN);
  expect(
    await w.chat["chat.configure"](who, { agent: "claude", model: "invented" }, request("bad")),
  ).toMatchObject({ ok: false });
  expect(
    await w.chat["chat.configure"](
      who,
      { agent: "claude", model: "offered", effort: "invented" },
      request("bad-effort"),
    ),
  ).toMatchObject({ ok: false });
  await w.send(c, "hello");
  expect(await w.pass(50, () => w.states(c)[0] === "answered")).toBe(true);
  expect(w.boxes()[0]?.spec).toMatchObject({
    conversation: c,
    kind: "main_agent",
    hosts: "any_public",
    files: { from: "none", siblings: {} },
    secrets: [],
    tools: [],
    env: {},
    agent: { main: true, agent: "claude", model: "offered", effort: "deep" },
    login: { id: main, folder: expect.stringMatching(/^main\/login\//) },
  });
  expect(await w.status(c)).toMatchObject({
    messages: [{ state: "answered", reply: [{ is: "text", markdown: "Done" }] }],
  });
  await w.engine.stop();
});

test("saves instantly, deduplicates submissions, stops waiting messages and only sends the chosen one", async () => {
  const w = await chatWorld((heard) =>
    heard.at(-1)?.endsWith("hold") ? { holds: true } : { says: "Done" },
  );
  await w.login();
  const c = await w.create("open");
  expect(await w.create("open")).toBe(c);
  const first = await w.send(c, "hold", "first");
  expect(first.state).toBe("waiting");
  expect(w.read(c)[0]?.id).toBe(first.id);
  expect((await w.send(c, "hold", "first")).id).toBe(first.id);
  expect(
    await w.pass(80, () => [...w.cli.conversations.values()].some((heard) => heard.length === 1)),
  ).toBe(true);
  const b = await w.send(c, "send me later");
  const d = await w.send(c, "remove me");
  expect(w.states(c)).toEqual(["running", "waiting", "waiting"]);
  // The page counts from here before anything else has come.
  expect((await w.status(c)).messages.map(({ began }) => typeof began)).toEqual([
    "number",
    "undefined",
    "undefined",
  ]);
  value(await w.chat["chat.stop_turn"](who, { id: c }, request("stop")));
  expect(w.states(c)).toEqual(["stopped", "not_sent", "not_sent"]);
  await w.pass(60, () => false);
  expect(w.boxes()).toHaveLength(1);
  expect([...w.cli.conversations.values()].flat()).toHaveLength(1);
  await w.send(c, "new message");
  expect(await w.pass(80, () => w.states(c).at(-1) === "answered")).toBe(true);
  expect(w.states(c)).toEqual(["stopped", "not_sent", "not_sent", "answered"]);
  value(
    await w.chat["chat.pending"](who, { id: c, message: b.id, action: "send" }, request("resend")),
  );
  value(
    await w.chat["chat.pending"](
      who,
      { id: c, message: d.id, action: "remove" },
      request("remove"),
    ),
  );
  expect(await w.pass(80, () => w.states(c)[1] === "answered")).toBe(true);
  expect(w.states(c)).toEqual(["stopped", "answered", "answered"]);
  expect(
    [...w.cli.conversations.values()].flat().filter((text) => text.endsWith("send me later")),
  ).toHaveLength(1);
  await w.engine.stop();
});

test("Send now for a message whose model is gone is refused, and the running turn goes on", async () => {
  const w = await chatWorld((heard) => (heard.at(-1)?.endsWith("hold") ? { holds: true } : {}));
  await w.login();
  const c = await w.create();
  await w.send(c, "hold");
  expect(await w.pass(80, () => [...w.cli.conversations.values()].flat().length === 1)).toBe(true);
  const { id: message } = await w.send(c, "next");
  offer(w, [{ id: "newer", name: "Newer", efforts: [] }]);
  expect(
    await w.chat["chat.pending"](who, { id: c, message, action: "now" }, request("now")),
  ).toMatchObject({ ok: false });
  expect(w.states(c)).toEqual(["running", "waiting"]);
  await w.engine.stop();
});

test("a timed pause queues in order, failure advances the queue, stop everything requires a new tap", async () => {
  const w = await chatWorld((heard) => {
    const last = heard.at(-1);
    return last?.endsWith("hold")
      ? { holds: true }
      : last?.endsWith("fail")
        ? { how: "error" }
        : { says: last };
  });
  await w.login();
  const c = await w.create();
  value(
    await w.system["system.pause"](
      who,
      { on: true, until: w.clock.now() + 15_000 },
      request("pause"),
    ),
  );
  await w.send(c, "fail");
  await w.send(c, "next");
  expect(await w.status(c)).toMatchObject({
    paused: true,
    messages: [{ state: "waiting" }, { state: "waiting" }],
  });
  await w.pass(20, () => false);
  expect(w.boxes()).toHaveLength(0);
  expect(await w.pass(120, () => w.states(c)[1] === "answered")).toBe(true);
  expect(w.states(c)).toEqual(["failed", "answered"]);
  await w.send(c, "hold");
  expect(await w.pass(80, () => w.states(c).at(-1) === "running")).toBe(true);
  value(await w.system["system.pause"](who, { on: true }, request("pause-again")));
  await w.send(c, "wait during pause");
  expect(w.states(c).slice(-2)).toEqual(["running", "waiting"]);
  value(await w.system["system.stop_everything"](who, {}, request("stopall")));
  expect(w.states(c).slice(-2)).toEqual(["failed", "not_sent"]);
  expect(value(await w.system["system.status"](who, {}, request("status"))).stopping?.done).toBe(
    false,
  );
  expect(await w.pass(80, () => w.boxes().every(({ facts }) => facts.state !== "running"))).toBe(
    true,
  );
  value(await w.system["system.pause"](who, { on: false }, request("unpause")));
  await w.pass(35, () => false);
  expect(w.states(c).slice(-2)).toEqual(["failed", "not_sent"]);
  expect(
    [...w.cli.conversations.values()].flat().filter((text) => text.endsWith("fail")),
  ).toHaveLength(1);
  await w.engine.stop();
});

test("a turn times out and an idle container goes away, then reopens the verified session", async () => {
  const w = await chatWorld((heard) =>
    heard.at(-1)?.endsWith("hold") ? { holds: true } : { says: "Done" },
  );
  await w.login();
  const c = await w.create();
  await w.send(c, "first");
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  await w.pass(10, () => false);
  w.clock.pass(10 * 60_000);
  expect(
    await w.pass(
      80,
      () => w.boxes()[0]?.facts.state === "over",
      () => {
        const box = w.boxes()[0];
        const shim = box && w.runner.shims.get(box.spec.execution);
        if (
          box?.facts.state === "running" &&
          shim?.commands.some((command) => command.do === "checkpoint")
        )
          shim.emit({ is: "checkpointed" });
      },
    ),
  ).toBe(true);
  await w.send(c, "second");
  expect(await w.pass(80, () => w.states(c)[1] === "answered")).toBe(true);
  expect(w.boxes()[1]?.spec.agent?.sessionCheck?.turns).toEqual([
    { message: w.read(c)[0]?.id, ended: true },
  ]);
  expect(w.cli.conversations.size).toBe(1);
  await w.send(c, "hold");
  expect(await w.pass(80, () => w.states(c)[2] === "running")).toBe(true);
  w.clock.pass(30 * 60_000);
  const last = w.boxes().at(-1);
  if (last) w.runner.end(last.spec.execution, { success: false });
  expect(await w.pass(80, () => w.states(c)[2] === "failed")).toBe(true);
  expect((await w.status(c)).messages[2]?.problem).toBe("The turn ran out of time.");
  await w.engine.stop();
});

test("chat has two slots alongside a running step, and ages and deletes private workspaces", async () => {
  const w = await chatWorld(() => ({ holds: true }));
  await w.login();
  const pipe = await savePipeline(w.program, pipeline(agent("one")));
  value(
    await w.program.services.starts["start.now"](
      who,
      { pipeline: pipe, inputs: {} },
      request("start"),
    ),
  );
  const ids = await Promise.all([w.create(), w.create(), w.create()]);
  for (const c of ids) await w.send(c, "hold");
  expect(
    await w.pass(
      80,
      () =>
        w.boxes().length === 2 &&
        [...w.runner.executions.values()].some(
          ({ spec, facts }) => spec.kind === "agent" && facts.state === "running",
        ),
    ),
  ).toBe(true);
  await w.pass(20, () => false);
  expect(w.boxes()).toHaveLength(2);
  const first = w.boxes()[0]?.spec.conversation;
  if (!first) throw new Error("No chat workspace.");
  value(await w.chat["chat.delete"](who, { id: first }, request("delete")));
  expect(await w.chat["chat.get"](who, { id: first }, request("deleted"))).toMatchObject({
    ok: false,
  });
  expect(await w.pass(80, () => w.boxes().length === 3)).toBe(true);
  w.store.change((tx) => ageChat(tx, fakeClock(w.clock.now() + CHAT_HISTORY + 1)));
  expect(value(await w.chat["chat.list"](who, {}, request("list"))).items).toEqual([]);
  expect(await w.pass(120, () => w.boxes().every(({ files }) => files === "none"))).toBe(true);
  await w.engine.stop();
});

test("chat messages and settings require the owner even when the agent can list other conversations", async () => {
  const w = await chatWorld();
  const { door } = w.program.services;
  const id = await w.create();
  const owner = "user" in who.actor ? who.actor.user : undefined;
  const agent: Caller = {
    actor: { service: "main_agent", id: "test", setUpBy: owner },
    entry: "main_agent",
  };
  const key: Caller = {
    ...who,
    entry: "cli",
    key: { id: "key", name: "Owner automation", may: "read_and_run", projects: "all" },
  };
  const visitor = { listener: "local" as const, address: "test" };
  for (const caller of [undefined, who, key, agent]) {
    const proof = { ...visitor, caller, ...(caller === who ? {} : { session: "fixture" }) };
    expect(await door.handle(proof, "chat.list", {})).toMatchObject({ ok: caller === agent });
    expect(
      await door.handle(proof, "chat.send", { to: id, text: "hello" }, request("send")),
    ).toMatchObject({ ok: false });
    expect(await door.handle(proof, "chat.stop_turn", { id }, request("stop"))).toMatchObject({
      ok: false,
    });
  }
  expect(
    await door.handle({ ...visitor, caller: who, session: "fixture" }, "chat.get", { id }),
  ).toMatchObject({ ok: true });
  await w.engine.stop();
});

test("secret masking applies to live replies and tool details", async () => {
  const vault = fakeVault();
  const fragment = "recognisable-fixture";
  const w = await chatWorld(() => ({ calls: [fragment], says: fragment }), vault);
  const secret = w.clock.newId() as SecretId;
  w.store.change((tx) =>
    tx.table("secrets").add({
      id: secret,
      name: "fixture",
      version: 1,
      sealed: vault.seal(fragment, secret, 1),
      on: true,
      createdAt: w.clock.now(),
      createdBy: who.actor,
      old: [],
    }),
  );
  await w.login();
  const c = await w.create();
  await w.send(c, "hello");
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  expect(JSON.stringify(await w.status(c))).not.toContain(fragment);
  expect(JSON.stringify(w.read(c))).not.toContain(fragment);
  await w.engine.stop();
});

test("an unreadable provider session reopens from the record before handing over the new message", async () => {
  const w = await chatWorld();
  await w.login();
  const c = await w.create();
  await w.send(c, "Earlier message");
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  w.clock.pass(10 * 60_000);
  expect(
    await w.pass(
      80,
      () => w.boxes()[0]?.facts.state === "over",
      () => {
        const box = w.boxes()[0];
        const shim = box && w.runner.shims.get(box.spec.execution);
        if (
          box?.facts.state === "running" &&
          shim?.commands.some((command) => command.do === "checkpoint")
        )
          shim.emit({ is: "checkpointed" });
      },
    ),
  ).toBe(true);
  await w.send(c, "New request");
  let invalid = false;
  expect(
    await w.pass(
      160,
      () => w.states(c)[1] === "answered",
      () => {
        const second = w.boxes()[1];
        if (!invalid && second?.facts.state === "running" && second.spec.agent?.session) {
          invalid = true;
          w.runner.end(second.spec.execution, { success: false });
        }
      },
    ),
  ).toBe(true);
  expect(invalid).toBe(true);
  expect(await w.status(c)).toMatchObject({ restored: true });
  const messages = [...w.cli.conversations.values()].flat();
  expect(messages.filter((t) => t.endsWith("New request"))).toHaveLength(1);
  expect(messages.at(-1)).toContain('"owner":"Earlier message"');
  expect(w.boxes()).toHaveLength(3);
  await w.engine.stop();
});

test("locking stops a chat and leaves the saved conversation readable by its owner", async () => {
  const w = await chatWorld(() => ({ holds: true }));
  await w.login();
  const c = await w.create();
  await w.send(c, "running");
  await w.send(c, "waiting");
  expect(await w.pass(80, () => [...w.cli.conversations.values()].flat().length === 1)).toBe(true);
  await w.system.lock("Test lock");
  expect(await w.status(c)).toMatchObject({
    messages: [{ state: "failed" }, { state: "not_sent" }],
  });
  expect(
    await w.program.services.door.handle(
      { caller: who, listener: "local", session: "fixture", address: "test" },
      "chat.send",
      { to: c, text: "blocked" },
      request("locked"),
    ),
  ).toMatchObject({
    ok: false,
    problems: [{ code: "locked" }],
  });
  expect(await w.pass(120, () => w.boxes().every(({ facts }) => facts.state !== "running"))).toBe(
    true,
  );
  await w.engine.stop();
});

test("plain pause lets the current turn finish and waits for the owner to unpause", async () => {
  const w = await chatWorld((heard) =>
    heard.at(-1)?.endsWith("hold") ? { holds: true } : { says: "Next answer" },
  );
  await w.login();
  const c = await w.create();
  await w.send(c, "hold");
  expect(await w.pass(80, () => [...w.cli.conversations.values()].flat().length === 1)).toBe(true);
  value(await w.system["system.pause"](who, { on: true }, request("pause")));
  await w.send(c, "next");
  const execution = w.boxes()[0]?.spec.execution;
  const shim = execution && w.runner.shims.get(execution);
  if (!shim) throw new Error("Chat isn't running.");
  shim.emit({
    is: "turn_ended",
    how: "normal",
    text: "First answer",
    turn: 1,
    used: { calls: 0, milliseconds: 10 },
    calls: { total: 0, failed: [], open: [] },
  });
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  await w.pass(20, () => false);
  expect(w.states(c)).toEqual(["answered", "waiting"]);
  value(await w.system["system.pause"](who, { on: false }, request("unpause")));
  expect(await w.pass(80, () => w.states(c)[1] === "answered")).toBe(true);
  expect(await w.status(c)).toMatchObject({
    messages: [{ reply: [{ markdown: "First answer" }] }, { reply: [{ markdown: "Next answer" }] }],
  });
  await w.engine.stop();
});

/** What the agent of a conversation says in the middle of its turn. */
async function working(w: Awaited<ReturnType<typeof chatWorld>>, text: string) {
  const c = await w.create();
  await w.send(c, text);
  expect(
    await w.pass(80, () =>
      w
        .boxes()
        .some(
          ({ spec, facts }) =>
            spec.conversation === c &&
            facts.state === "running" &&
            w.runner.shims.get(spec.execution)?.events.some(({ is }) => is === "turn_began"),
        ),
    ),
  ).toBe(true);
  const shim = w.runner.shims.get(
    w.boxes().findLast(({ spec }) => spec.conversation === c)?.spec.execution ??
      id<"execution">().parse(c),
  );
  if (!shim) throw new Error("Chat isn't running.");
  const show = (
    id: string,
    kind: "message" | "command",
    said: string,
    status: "running" | "done" = "done",
  ) =>
    shim.emit({
      is: "activity",
      activity: { id, kind, status, title: said, result: said, begin: 0 },
    });

  const end = (said: string) =>
    shim.emit({
      is: "turn_ended",
      how: "normal",
      text: said,
      turn: 1,
      used: { calls: 1, milliseconds: 10 },
      calls: { total: 1, failed: [], open: [] },
    });
  return { c, shim, show, end };
}

test("every text of an answer stays, in order, also in the record for a new session", async () => {
  const w = await chatWorld((heard) =>
    heard.length === 1 && heard[0]?.endsWith("explain") ? { holds: true } : {},
  );
  await w.login();
  const { c, show, end } = await working(w, "explain");
  show("one", "message", "A long explanation");
  show("two", "command", "ls");
  show("three", "message", "Do", "running");
  const reply = async () =>
    (await w.status(c)).messages[0]?.reply?.map((part) =>
      part.is === "text" ? part.markdown : part.is,
    );
  await w.pass(10, () => false);
  expect(await reply()).toEqual(["A long explanation", "activity", "Do"]);
  end("Done.");
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  expect(await reply()).toEqual(["A long explanation", "activity", "Done."]);
  w.store.change((tx) => {
    const row = tx.table("conversations").get(c);
    if (row)
      tx.table("conversations").replace(row, {
        ...row,
        box: row.box && { ...row.box, stop: true },
        resume: undefined,
      });
  });
  await w.send(c, "next");
  expect(await w.pass(120, () => w.states(c)[1] === "answered")).toBe(true);
  expect([...w.cli.conversations.values()].at(-1)?.[0]).toContain("A long explanation\\n\\nDone.");
  await w.engine.stop();
});

test("while the agent writes, an open page gets only the part that changed, and only its owner does", async () => {
  const w = await chatWorld(() => ({ holds: true }));
  await w.login();
  const { c, show } = await working(w, "hold");
  await w.pass(10, () => false);
  const from = w.store.read((tx) => tx.events.last());
  const key: Caller = {
    ...who,
    entry: "cli",
    key: { id: "key", name: "Automation", may: "read_and_run", projects: "all" },
  };
  show("one", "message", "Hel", "running");
  await w.pass(10, () => false);
  const events = w.store.read((tx) => tx.events.after(from, 100));
  expect(events.map(({ is }) => is)).toEqual(["reply"]);
  const follow = (caller: Caller, conversation: ConversationId) =>
    w.program.services.live.follow(caller, [{ conversation }], from)[Symbol.asyncIterator]();
  expect((await follow(who, c).next()).value).toEqual({
    number: events[0]?.number,
    is: "reply",
    conversation: c,
    message: w.read(c)[0]?.id,
    index: 0,
    part: { is: "text", markdown: "Hel", writing: true },
  });
  // The others hear only what comes next.
  const strangers = [follow(key, c), follow(who, w.clock.newId() as ConversationId)].map((line) =>
    line.next(),
  );
  w.store.change(
    (tx) => void tx.events.add({ at: 0, about: {}, is: "changed", data: { what: "projects" } }),
  );
  for (const next of await Promise.all(strangers))
    expect(next.value).toMatchObject({ is: "changed" });
  await w.engine.stop();
});

test("a rejected sign-in leads back to Agents and leaves the login of the steps alone", async () => {
  const w = await chatWorld(() => ({ how: "sign_in" }));
  await w.login();
  const c = await w.create();
  await w.send(c, "hello");
  await w.send(c, "waits for the sign-in");
  expect(await w.pass(80, () => w.states(c)[0] === "failed")).toBe(true);
  await w.pass(20, () => false);
  expect(w.states(c)).toEqual(["failed", "waiting"]);
  const settings = value(await w.chat["chat.settings"](who, {}, request("settings")));
  expect(await w.status(c)).toMatchObject({
    messages: [{}, { state: "waiting", problem: expect.stringContaining("sign in") }],
  });
  expect(settings.agents.find(({ agent }) => agent === "claude")).toMatchObject({
    state: "signed_out",
    problem: expect.stringContaining("Sign in again"),
  });
  expect(await w.chat["chat.send"](who, { to: c, text: "again" }, request("again"))).toMatchObject({
    ok: false,
  });
  expect(w.store.read((tx) => tx.table("logins").get(LOGIN))?.expired).toBeUndefined();
  await w.engine.stop();
});

test("a model that is no longer offered is named and never replaced: new messages are refused, a waiting one says why, and goes on with another choice", async () => {
  const w = await chatWorld((heard) => (heard.at(-1)?.endsWith("hold") ? { holds: true } : {}));
  await w.login();
  const { c, end } = await working(w, "hold");
  const next = await w.send(c, "next");
  offer(w, [{ id: "newer", name: "Newer", efforts: [] }]);
  end("Done");
  await w.pass(40, () => false);
  expect(w.states(c)).toEqual(["answered", "not_sent"]);
  const gone = expect.stringContaining('doesn\'t offer the model "offered"');
  expect(await w.status(c)).toMatchObject({
    problem: gone,
    model: { model: "offered" },
    messages: [{}, { problem: gone }],
  });
  expect(
    await w.chat["chat.pending"](
      who,
      { id: c, message: next.id, action: "send" },
      request("too early"),
    ),
  ).toMatchObject({ ok: false });
  expect(value(await w.chat["chat.settings"](who, {}, request("settings"))).choice).toEqual({
    agent: "claude",
    model: "default",
  });
  expect(await w.chat["chat.send"](who, { to: c, text: "more" }, request("more"))).toMatchObject({
    ok: false,
  });
  expect(
    await w.chat["chat.choose"](
      who,
      { id: c, choice: { agent: "claude", model: "offered" } },
      request("old"),
    ),
  ).toMatchObject({ ok: false });
  await choose(w, c, "newer");
  const chosen = await w.status(c);
  expect(chosen).toMatchObject({ model: { model: "newer", name: "Newer" } });
  expect(chosen.problem).toBeUndefined();
  value(
    await w.chat["chat.pending"](
      who,
      { id: c, message: next.id, action: "send" },
      request("again"),
    ),
  );
  expect(await w.pass(120, () => w.states(c)[1] === "answered", w.checkpoint)).toBe(true);
  await w.engine.stop();
});

test.each(["claude", "codex", "agy"] as const)(
  "an idle %s container makes room for another conversation; a working one is named as the reason",
  async (cli) => {
    const w = await chatWorld((heard) => (heard.at(-1)?.endsWith("hold") ? { holds: true } : {}));
    await w.login(cli);
    const saved = () => {
      for (const { spec, facts } of w.boxes()) {
        const shim = w.runner.shims.get(spec.execution);
        if (
          facts.state === "running" &&
          shim?.commands.some((command) => command.do === "checkpoint")
        )
          shim.emit({ is: "checkpointed" });
      }
    };
    const ids = cli === "claude" ? [await w.create(), await w.create()] : [await w.create()];
    for (const c of ids) {
      await w.send(c, "hello");
      expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
    }
    const more = await w.create();
    await w.send(more, "hold");
    expect(await w.pass(80, () => w.states(more)[0] === "running", saved)).toBe(true);
    expect(w.boxes().filter(({ facts }) => facts.state === "running").length).toBeLessThanOrEqual(
      ids.length,
    );
    // The oldest one ended, with its session.
    expect(w.boxes()[0]?.facts.state).toBe("over");
    if (cli !== "claude") {
      const [first] = ids;
      if (!first) throw new Error("No conversation.");
      await w.send(first, "me too");
      await w.pass(40, () => false, saved);
      expect(await w.status(first)).toMatchObject({
        crowded: true,
        messages: [{}, { state: "waiting" }],
      });
      expect(w.states(more)).toEqual(["running"]);
    }
    await w.engine.stop();
  },
);

test("the pipeline editor isn't offered the main agent's login", async () => {
  const w = await chatWorld();
  await w.login("codex");
  const project = value(
    await w.program.services.projects["project.save"](who, { name: "site" }, request("project")),
  ).id;
  const catalog = value(
    await w.program.services.pipelines["pipeline.catalog"](who, { project }, request("catalog")),
  );
  expect(catalog.agents.map(({ login }) => login)).toEqual([LOGIN]);
  await w.engine.stop();
});

test("after Stop the next message goes on in the same session and says that the turn was cut off", async () => {
  const w = await chatWorld((heard) => (heard.at(-1)?.endsWith("hold") ? { holds: true } : {}));
  await w.login();
  const { c, show } = await working(w, "hold");
  show("one", "message", "Half an ans", "running");
  await w.pass(10, () => false);
  value(await w.chat["chat.stop_turn"](who, { id: c }, request("stop")));
  await w.send(c, "something else");
  expect(await w.pass(120, () => w.states(c)[1] === "answered")).toBe(true);
  expect(w.boxes()[1]?.spec.agent?.session).toBeDefined();
  expect(await w.status(c)).toMatchObject({
    restored: false,
    messages: [
      { state: "stopped", reply: [{ is: "text", markdown: "Half an ans" }] },
      { state: "answered" },
    ],
  });
  const heard = [...w.cli.conversations.values()];
  expect(heard).toHaveLength(1);
  expect(heard[0]?.[1]).toContain("cut off");
  await w.engine.stop();
});

test("a secret saved after the answer is hidden in tool details and problems too", async () => {
  const vault = fakeVault();
  const w = await chatWorld(() => ({ holds: true }), vault);
  await w.login();
  const fragment = "saved-later-fixture";
  const { c, show, shim } = await working(w, "hold");
  show("one", "command", fragment);
  shim.emit({
    is: "turn_ended",
    how: "error",
    reason: fragment,
    turn: 1,
    used: { calls: 1, milliseconds: 10 },
    calls: { total: 1, failed: [], open: [] },
  });
  expect(await w.pass(80, () => w.states(c)[0] === "failed")).toBe(true);
  expect(JSON.stringify(await w.status(c))).toContain(fragment);
  const secret = w.clock.newId() as SecretId;
  w.store.change((tx) =>
    tx.table("secrets").add({
      id: secret,
      name: "fixture",
      version: 1,
      sealed: vault.seal(fragment, secret, 1),
      on: true,
      createdAt: w.clock.now(),
      createdBy: who.actor,
      old: [],
    }),
  );
  expect(JSON.stringify(await w.status(c))).not.toContain(fragment);
  await w.engine.stop();
});

test("an update ends idle containers at once, waits for a turn, and begins none", async () => {
  const w = await chatWorld((heard) => (heard.at(-1)?.endsWith("hold") ? { holds: true } : {}));
  await w.login();
  const idle = await w.create();
  await w.send(idle, "hello");
  expect(await w.pass(80, () => w.states(idle)[0] === "answered")).toBe(true);
  const { c, end } = await working(w, "hold");
  await w.send(c, "next");
  w.store.change((tx) => tx.table("settings").add({ id: "update", value: true }));
  await w.chat.rest();
  expect(w.boxes().map(({ facts }) => facts.state)).toEqual(["over", "running"]);
  end("Done");
  await w.pass(40, () => false);
  expect(w.states(c)).toEqual(["answered", "waiting"]);
  await w.chat.rest();
  expect(w.boxes().map(({ facts }) => facts.state)).toEqual(["over", "over"]);
  w.store.change((tx) => tx.table("settings").remove("update"));
  expect(await w.pass(120, () => w.states(c)[1] === "answered")).toBe(true);
  await w.engine.stop();
});

test("a full disk is named as the reason why a turn ended", async () => {
  const w = await chatWorld(() => ({ holds: true }));
  await w.login();
  const { c } = await working(w, "hold");
  const box = w.boxes()[0];
  if (box) await w.runner.stop(box.spec.execution, "disk");
  expect(await w.pass(80, () => w.states(c)[0] === "failed")).toBe(true);
  expect(w.read(c)[0]?.problem).toContain("20 GB");
  await w.engine.stop();
});

test("a large call is sent only when it is asked for, masked, and only to its owner", async () => {
  const vault = fakeVault();
  const w = await chatWorld(() => ({ holds: true }), vault);
  await w.login();
  const { c, shim, end } = await working(w, "hold");
  const fragment = "large-call-fixture";
  const edit = {
    file_path: "/work/a.ts",
    old_string: "x".repeat(12_000),
    new_string: `${fragment}${"y".repeat(12_000)}`,
  };
  shim.emit({
    is: "activity",
    activity: {
      id: "big",
      kind: "file_edit",
      status: "done",
      title: "Edit: /work/a.ts",
      begin: 0,
      end: 5,
      input: edit,
      result: "Done",
    },
  });
  shim.emit({
    is: "activity",
    activity: {
      id: "bad",
      kind: "command",
      status: "failed",
      title: "make",
      begin: 0,
      end: 5,
      input: { command: "make" },
      result: `Exit code 2\n${"z".repeat(30_000)}`,
    },
  });
  shim.emit({
    is: "activity",
    activity: {
      id: "small",
      kind: "command",
      status: "done",
      title: "ls",
      begin: 0,
      end: 5,
      input: { command: "ls" },
      result: "a.ts",
    },
  });
  end("Done");
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  const message = (await w.status(c)).messages[0];
  expect(message?.reply).toMatchObject([
    {
      is: "activity",
      held: expect.any(Number),
      activity: { id: "big", input: { file_path: "/work/a.ts" } },
    },
    {
      is: "activity",
      held: expect.any(Number),
      activity: {
        id: "bad",
        input: { command: "make" },
        result: expect.stringMatching(/^Exit code 2\nz{280,300}$/),
      },
    },
    { is: "activity", activity: { id: "small", result: "a.ts" } },
    { is: "text" },
  ]);
  expect(JSON.stringify(message).length).toBeLessThan(3000);
  const secret = w.clock.newId() as SecretId;
  w.store.change((tx) =>
    tx.table("secrets").add({
      id: secret,
      name: "fixture",
      version: 1,
      sealed: vault.seal(fragment, secret, 1),
      on: true,
      createdAt: w.clock.now(),
      createdBy: who.actor,
      old: [],
    }),
  );
  const ask = { id: c, message: message?.id ?? "", activity: "big" };
  const whole = value(await w.chat["chat.activity"](who, ask, request("whole")));
  expect(whole).toMatchObject({ result: "Done", input: { old_string: edit.old_string } });
  expect(JSON.stringify(whole)).not.toContain(fragment);
  const other = await w.create();
  expect(await w.chat["chat.activity"](who, { ...ask, id: other }, request("other"))).toMatchObject(
    { ok: false },
  );
  const { door } = w.program.services;
  const key: Caller = {
    ...who,
    entry: "cli",
    key: { id: "key", name: "Automation", may: "read_and_run", projects: "all" },
  };
  expect(
    await door.handle(
      { caller: key, listener: "local", session: "fixture", address: "test" },
      "chat.activity",
      ask,
    ),
  ).toMatchObject({ ok: false });
  expect(
    await door.handle(
      { caller: who, listener: "local", session: "fixture", address: "test" },
      "chat.activity",
      ask,
    ),
  ).toMatchObject({ ok: true });
  value(await w.chat["chat.delete"](who, { id: c }, request("delete")));
  expect(await w.chat["chat.activity"](who, ask, request("gone"))).toMatchObject({ ok: false });
  await w.engine.stop();
});

test("a helper's long text is held back too, and a text says whether more of it comes", async () => {
  const w = await chatWorld(() => ({ holds: true }));
  await w.login();
  const { c, shim, show, end } = await working(w, "hold");
  shim.emit({
    is: "activity",
    activity: {
      id: "said",
      parent: "helper",
      kind: "message",
      status: "done",
      title: "The first words…",
      begin: 0,
      end: 5,
      result: "long ".repeat(6000),
    },
  });
  show("one", "message", "Whole");
  show("two", "command", "ls");
  show("three", "message", "Hal", "running");
  await w.pass(10, () => false);
  const reply = async () => (await w.status(c)).messages[0]?.reply;
  expect(await reply()).toMatchObject([
    { is: "activity", held: 30_002, activity: { id: "said" } },
    { is: "text", markdown: "Whole" },
    { is: "activity" },
    { is: "text", markdown: "Hal", writing: true },
  ]);
  expect((await reply())?.[1]).not.toHaveProperty("writing");
  end("Half no more");
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  expect((await reply())?.[3]).toEqual({ is: "text", markdown: "Half no more" });
  await w.engine.stop();
});

test("work in the background that ends together with its turn is over, and one that goes on keeps the container", async () => {
  const w = await chatWorld(() => ({ holds: true }));
  await w.login();
  const { c, shim, end } = await working(w, "hold");
  const tell = (id: string, status: "running" | "done") =>
    shim.emit({
      is: "activity",
      activity: {
        id,
        kind: "command",
        status,
        title: id,
        begin: 0,
        ...(status === "done" && { end: 9, result: "Finished" }),
      },
    });
  // All of it is read at once.
  tell("quick", "running");
  tell("long", "running");
  end("Both run.");
  tell("quick", "done");
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  const calls = async () =>
    (await w.status(c)).messages[0]?.reply?.flatMap((part) =>
      part.is === "activity" ? [part.activity] : [],
    );
  expect(await calls()).toMatchObject([
    { id: "quick", status: "done", result: "Finished" },
    { id: "long", status: "running" },
  ]);
  const box = () => w.store.read((tx) => tx.table("conversations").get(c))?.box;
  w.clock.pass(30 * 60_000);
  await w.pass(40, () => false);
  expect(box()).toMatchObject({ ready: true });
  expect(box()?.checkpoint).toBeUndefined();
  // Afterwards the agent has its usual time, and then the container goes.
  tell("long", "done");
  await w.pass(40, () => false);
  expect(await calls()).toMatchObject([{ status: "done" }, { status: "done" }]);
  expect(box()?.checkpoint).toBeUndefined();
  w.clock.pass(10 * 60_000);
  expect(await w.pass(80, () => box()?.checkpoint !== undefined)).toBe(true);
  await w.engine.stop();
});

test("what a turn leaves in the background ends in its place, by itself or with the container", async () => {
  const w = await chatWorld(() => ({ holds: true }));
  await w.login();
  const { c, shim, end } = await working(w, "hold");
  const left = (id: string, status: "running" | "done") =>
    shim.emit({
      is: "activity",
      activity: {
        id,
        kind: "command",
        status,
        title: id,
        begin: 0,
        input: { run_in_background: true },
        ...(status === "done" && { end: 9, result: "Finished" }),
      },
    });
  left("one", "running");
  left("two", "running");
  end("Both run.");
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  const calls = async () =>
    (await w.status(c)).messages[0]?.reply?.flatMap((part) =>
      part.is === "activity" ? [part.activity] : [],
    );
  const open = await w.status(c);
  expect(open).toMatchObject({ awake: true, working: false, now: w.clock.now() });
  expect(open.messages[0]?.began).toBeNumber();
  expect(open.messages[0]?.ended).toBeGreaterThanOrEqual(
    open.messages[0]?.began ?? Number.POSITIVE_INFINITY,
  );
  const from = w.store.read((tx) => tx.events.last());
  left("one", "done");
  expect(
    await w.pass(80, () =>
      w.store.read((tx) => tx.events.after(from, 100)).some(({ is }) => is === "reply"),
    ),
  ).toBe(true);
  expect(await calls()).toMatchObject([
    { id: "one", status: "done", result: "Finished" },
    { id: "two", status: "running" },
  ]);
  value(await w.chat["chat.stop_turn"](who, { id: c }, request("stop")));
  expect((await w.status(c)).awake).toBe(false);
  expect(await w.pass(80, () => !w.store.read((tx) => tx.table("conversations").get(c))?.box)).toBe(
    true,
  );
  expect(await calls()).toMatchObject([
    { status: "done" },
    { status: "failed", result: "It was still running when the agent ended." },
  ]);
  expect(w.states(c)).toEqual(["answered"]);
  await w.engine.stop();
});

test("the choice belongs to the conversation and counts from the next message; the same agent keeps its session", async () => {
  const w = await chatWorld((heard) => (heard.at(-1)?.endsWith("hold") ? { holds: true } : {}));
  await w.login();
  offer(w, [
    { id: "offered", name: "Offered by CLI", efforts: ["deep", "low"] },
    { id: "other", name: "Other", efforts: ["low"] },
  ]);
  const { c, end } = await working(w, "hold");
  await w.send(c, "sent before the change");
  await choose(w, c, "other", "low");
  await w.send(c, "sent after the change");
  expect(launches(w)).toEqual([["claude", "offered", "deep", false]]);
  end("Done");
  expect(await w.pass(200, () => w.states(c)[2] === "answered", w.checkpoint)).toBe(true);
  expect(launches(w)).toEqual([
    ["claude", "offered", "deep", false],
    ["claude", "other", "low", true],
  ]);
  const open = await w.status(c);
  expect(open.restored).toBe(false);
  expect(open.messages.map(({ model, fresh }) => [model?.name, model?.effort, fresh])).toEqual([
    ["Offered by CLI", "deep", undefined],
    ["Offered by CLI", "deep", undefined],
    ["Other", "low", undefined],
  ]);
  expect(w.cli.conversations.size).toBe(1);
  const messages = [...w.runner.shims.values()].map(({ commands }) =>
    commands.flatMap((command) => (command.do === "message" ? [command.id] : [])),
  );
  expect(messages).toEqual(
    [w.read(c).slice(0, 2), w.read(c).slice(2)].map((part) => part.map(({ id }) => id)),
  );
  const untouched = await w.create();
  expect((await w.status(untouched)).model).toMatchObject({ model: "offered", effort: "deep" });
  value(
    await w.chat["chat.configure"](
      who,
      { agent: "claude", model: "other" },
      request("for new ones"),
    ),
  );
  expect((await w.status(await w.create())).model).toMatchObject({ model: "other" });
  expect((await w.status(untouched)).model).toMatchObject({ model: "offered" });
  expect((await w.status(c)).model).toMatchObject({ model: "other", effort: "low" });
  await w.engine.stop();
});

test("another agent begins a new session with the record of the conversation, and the message says so", async () => {
  const w = await chatWorld();
  await w.login("codex");
  await w.login();
  const c = await w.create();
  await w.send(c, "first question");
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  await choose(w, c, "offered", "deep", "codex");
  await w.send(c, "second question");
  expect(await w.pass(160, () => w.states(c)[1] === "answered", w.checkpoint)).toBe(true);
  expect(launches(w).map(([agent, , , session]) => [agent, session])).toEqual([
    ["claude", false],
    ["codex", false],
  ]);
  expect([...w.cli.conversations.values()].at(-1)?.[0]).toContain('"owner":"first question"');
  const open = await w.status(c);
  expect(open.restored).toBe(false);
  expect(open.messages.map(({ fresh }) => fresh)).toEqual([undefined, true]);
  await w.engine.stop();
});

test("Send now ends the running turn and goes before the others, which stay in order", async () => {
  const w = await chatWorld((heard) => (heard.at(-1)?.endsWith("hold") ? { holds: true } : {}));
  await w.login();
  const { c } = await working(w, "hold");
  await w.send(c, "one");
  const two = await w.send(c, "two");
  await w.send(c, "three");
  for (let i = 0; i < 2; i++)
    value(
      await w.chat["chat.pending"](who, { id: c, message: two.id, action: "now" }, request("now")),
    );
  const order = async () =>
    (await w.status(c)).messages.map(({ parts, state }) => [
      parts[0]?.is === "text" && parts[0].markdown,
      state,
    ]);
  expect(await order()).toEqual([
    ["hold", "stopped"],
    ["two", "waiting"],
    ["one", "waiting"],
    ["three", "waiting"],
  ]);
  value(await w.chat["chat.send"](who, { to: c, text: "at once", now: true }, request("at once")));
  expect((await order()).slice(1).map(([text]) => text)).toEqual([
    "at once",
    "two",
    "one",
    "three",
  ]);
  expect(
    await w.pass(240, () =>
      w
        .states(c)
        .slice(1)
        .every((state) => state === "answered"),
    ),
  ).toBe(true);
  expect(
    [...w.cli.conversations.values()]
      .flat()
      .slice(1)
      .map((text) => text.split("\n").at(-1)),
  ).toEqual(["at once", "two", "one", "three"]);
  await w.engine.stop();
});

test("what became a known secret later is hidden in the title too", async () => {
  const vault = fakeVault();
  const w = await chatWorld(undefined, vault);
  await w.login();
  const c = await w.create();
  await w.send(c, "use title-fixture-value here");
  expect((await w.status(c)).title).toContain("title-fixture-value");
  const secret = w.clock.newId() as SecretId;
  w.store.change((tx) =>
    tx.table("secrets").add({
      id: secret,
      name: "fixture",
      version: 1,
      sealed: vault.seal("title-fixture-value", secret, 1),
      on: true,
      createdAt: w.clock.now(),
      createdBy: who.actor,
      old: [],
    }),
  );
  expect((await w.status(c)).title).not.toContain("title-fixture-value");
  expect(value(await w.chat["chat.list"](who, {}, request("list"))).items[0]?.title).not.toContain(
    "title-fixture-value",
  );
  await w.engine.stop();
});

test("a title that the owner gave stays", async () => {
  const w = await chatWorld();
  await w.login();
  const c = await w.create();
  value(await w.chat["chat.rename"](who, { id: c, title: "My plan" }, request("rename")));
  await w.send(c, "hello");
  expect((await w.status(c)).title).toBe("My plan");
  expect(value(await w.chat["chat.list"](who, {}, request("list"))).items[0]?.title).toBe(
    "My plan",
  );
  expect(
    await w.chat["chat.rename"](
      who,
      { id: w.clock.newId() as ConversationId, title: "x" },
      request("nobody"),
    ),
  ).toMatchObject({ ok: false });
  await w.engine.stop();
});

test("uses a CLI default from the first connected main login without a saved configuration", async () => {
  const w = await chatWorld();
  await w.login();
  await w.login("codex");
  offer(w, [
    { id: "another", name: "Another", efforts: [] },
    { id: "offered", name: "Offered by CLI", efforts: [], default: true },
  ]);
  w.store.change((tx) => tx.table("settings").remove("main_agent"));
  const c = await w.create();
  expect((await w.status(c)).model).toMatchObject({ agent: "claude", model: "offered" });
  await w.send(c, "hello");
  expect(await w.pass(80, () => w.states(c)[0] === "answered")).toBe(true);
  await w.engine.stop();
});

test("model preferences are shared by devices and favorite changes preserve the remembered effort", async () => {
  const w = await chatWorld();
  await w.login();
  const choice = { agent: "claude", model: "offered", effort: "deep" } as const;
  value(await w.chat["chat.preference"](who, { choice }, request("effort")));
  value(
    await w.chat["chat.preference"](
      who,
      { choice: { agent: "claude", model: "offered" }, favorite: true },
      request("star"),
    ),
  );
  expect(
    value(await w.live().services.chat["chat.settings"](who, {}, request("device"))).preferences,
  ).toEqual({
    '["claude","offered"]': { favorite: true, effort: "deep" },
  });
  await w.engine.stop();
});

test("new chats fall back to the first usable login and leave an unmarked catalog to the CLI", async () => {
  const w = await chatWorld();
  await w.login("claude");
  w.clock.pass(1000);
  await w.login("codex");
  offer(w, [
    { id: "first", name: "First", efforts: [] },
    { id: "second", name: "Second", efforts: [] },
  ]);
  offer(w, [], "codex");
  const settings = value(await w.chat["chat.settings"](who, {}, request("settings")));
  expect(settings.model).toEqual({ agent: "claude", model: "default", name: "CLI default" });
  const c = await w.create();
  await w.send(c, "Use the CLI's default");
  expect(await w.pass(100, () => w.states(c)[0] === "answered")).toBe(true);
  expect(w.boxes()[0]?.spec.agent?.model).toBeUndefined();
  await w.engine.stop();
});
