import { expect, test } from "bun:test";
import { onPoint, type Point } from "@runvo/core";
import { request, who } from "../runs/world.test";
import { chatWorld, value } from "./chat.test";

test("after a crash before acknowledging a saved message, a repeated browser request finds the original", async () => {
  const w = await chatWorld();
  await w.login();
  const id = await w.create();
  await w.engine.stop();
  onPoint((point) => {
    if (point === "server.chat_message_saved") throw new Error("power lost");
  });
  try {
    await expect(w.send(id, "Keep this message", "same")).rejects.toThrow("power lost");
  } finally {
    onPoint(() => {});
  }
  const reloaded = w.live();
  await reloaded.services.runs.reconcile();
  const engine = reloaded.services.runs.work();
  const repeated = value(
    await reloaded.services.chat["chat.send"](
      who,
      { to: id, text: "Keep this message" },
      request("same"),
    ),
  );
  expect(w.read(id).map(({ id }) => id)).toEqual([repeated.id]);
  expect(await w.pass(90, () => w.states(id)[0] === "answered")).toBe(true);
  expect([...w.cli.conversations.values()].flat()).toHaveLength(1);
  await engine.stop();
});

const crashes: [Point, "interrupted" | "answered"][] = [
  ["server.chat_turn_saved", "interrupted"],
  ["server.chat_launch_saved", "interrupted"],
  ["server.chat_sent", "interrupted"],
  ["server.chat_end_saved", "answered"],
];

for (const [crash, outcome] of crashes) {
  test(`chat recovers at ${crash} without repeating a turn`, async () => {
    const w = await chatWorld((heard) =>
      heard.at(-1)?.endsWith("first") && crash === "server.chat_sent"
        ? { holds: true }
        : { says: "Done" },
    );
    await w.login();
    const id = await w.create();
    let killed = false;
    onPoint((point) => {
      if (point !== crash || killed) return;
      killed = true;
      if (point === "server.chat_sent") w.cli.goOn();
      void w.engine.stop();
      throw new Error("power lost");
    });
    try {
      await w.send(id, "first");
      expect(await w.pass(100, () => killed)).toBe(true);
    } finally {
      onPoint(() => {});
      await w.engine.stop();
    }
    const after = w.live();
    await after.services.runs.reconcile();
    const engine = after.services.runs.work();
    value(
      await after.services.chat["chat.send"](who, { to: id, text: "second" }, request("second")),
    );
    expect(await w.pass(240, () => w.states(id)[1] === "answered")).toBe(true);
    expect(w.states(id)).toEqual([outcome, "answered"]);
    const heard = [...w.cli.conversations.values()].flat();
    expect(heard.filter((text) => text.endsWith("first"))).toHaveLength(
      crash === "server.chat_sent" || crash === "server.chat_end_saved" ? 1 : 0,
    );
    expect(heard.filter((text) => text.endsWith("second"))).toHaveLength(1);
    await engine.stop();
  });
}

test.each([false, true])(
  "runner interruption keeps the next waiting message; the session goes on unless it is unreadable (%p)",
  async (unreadable) => {
    const w = await chatWorld((heard) =>
      heard.at(-1)?.endsWith("die") ? { dies: true } : { says: "Done" },
    );
    await w.login();
    const id = await w.create();
    await w.send(id, "first");
    expect(await w.pass(80, () => w.states(id)[0] === "answered")).toBe(true);
    await w.send(id, "die");
    await w.send(id, "next");
    const refuse = () => {
      const second = w.boxes()[1];
      if (unreadable && second?.facts.state === "running")
        w.runner.end(second.spec.execution, { success: false });
    };
    expect(await w.pass(80, () => w.states(id)[2] === "answered", refuse)).toBe(true);
    expect(w.states(id)).toEqual(["answered", "interrupted", "answered"]);
    expect(await w.status(id)).toMatchObject({ restored: unreadable });
    const last = [...w.cli.conversations.values()].at(-1)?.at(-1);
    expect(w.cli.conversations.size).toBe(unreadable ? 2 : 1);
    if (!unreadable) {
      expect(last).toContain("Your last turn was cut off");
      return w.engine.stop();
    }
    expect(last).toContain('"owner":"first"');
    expect(last).toContain('"ending":"interrupted"');
    expect(last?.endsWith("next")).toBe(true);
    await w.engine.stop();
  },
);

test("an end already in the shim spool is recovered after the server stops", async () => {
  const w = await chatWorld();
  await w.login();
  const id = await w.create();
  let cut = false;
  onPoint((point) => {
    if (point !== "server.chat_sent" || cut) return;
    cut = true;
    w.cli.goOn();
    void w.engine.stop();
    throw new Error("power lost");
  });
  try {
    await w.send(id, "Finish before restart");
    expect(await w.pass(90, () => cut)).toBe(true);
    expect(w.states(id)).toEqual(["running"]);
  } finally {
    onPoint(() => {});
    await w.engine.stop();
  }
  const after = w.live();
  await after.services.runs.reconcile();
  const engine = after.services.runs.work();
  expect(await w.pass(160, () => w.states(id)[0] === "answered")).toBe(true);
  expect([...w.cli.conversations.values()].flat()).toHaveLength(1);
  await engine.stop();
});

test("a stop saved before a crash fences the old turn and leaves waiting messages Not sent", async () => {
  const w = await chatWorld(() => ({ holds: true }));
  await w.login();
  const id = await w.create();
  await w.send(id, "One");
  await w.send(id, "Two");
  expect(await w.pass(90, () => [...w.cli.conversations.values()].flat().length === 1)).toBe(true);
  await w.engine.stop();
  onPoint((point) => {
    if (point === "server.chat_stop_saved") throw new Error("power lost");
  });
  try {
    await expect(w.chat["chat.stop_turn"](who, { id }, request("stop"))).rejects.toThrow(
      "power lost",
    );
  } finally {
    onPoint(() => {});
  }
  const after = w.live();
  await after.services.runs.reconcile();
  const engine = after.services.runs.work();
  expect(await w.pass(90, () => w.boxes().every(({ facts }) => facts.state !== "running"))).toBe(
    true,
  );
  expect(w.states(id)).toEqual(["stopped", "not_sent"]);
  expect([...w.cli.conversations.values()].flat()).toHaveLength(1);
  await engine.stop();
});

test("after a runner disconnect an unfinished turn is interrupted and the queue continues", async () => {
  const w = await chatWorld((heard) =>
    heard.at(-1)?.endsWith("hold") ? { holds: true } : { says: "Next answer" },
  );
  await w.login();
  const id = await w.create();
  await w.send(id, "hold");
  await w.send(id, "next");
  expect(await w.pass(90, () => [...w.cli.conversations.values()].flat().length === 1)).toBe(true);
  w.runner.power(false);
  await w.pass(20, () => false);
  expect(w.states(id)).toEqual(["running", "waiting"]);
  w.runner.power(true);
  expect(await w.pass(150, () => w.states(id)[1] === "answered")).toBe(true);
  expect(w.states(id)).toEqual(["interrupted", "answered"]);
  expect(
    [...w.cli.conversations.values()].flat().filter((text) => text.endsWith("hold")),
  ).toHaveLength(1);
  await w.engine.stop();
});

test("a turn whose end was found after a crash, in a long record, doesn't take the next message with it", async () => {
  const w = await chatWorld((heard) =>
    heard.at(-1)?.endsWith("hold") ? { holds: true } : { says: "Next answer" },
  );
  await w.login();
  const id = await w.create();
  await w.send(id, "hold");
  await w.send(id, "next");
  expect(await w.pass(90, () => [...w.cli.conversations.values()].flat().length === 1)).toBe(true);
  await w.pass(10, () => false);
  await w.engine.stop();
  const shim = [...w.runner.shims.values()].at(-1);
  if (!shim) throw new Error("Chat isn't running.");
  shim.emit({
    is: "turn_ended",
    how: "normal",
    text: "First answer",
    turn: 1,
    used: { calls: 0, milliseconds: 10 },
    calls: { total: 0, failed: [], open: [] },
  });
  for (let i = 0; i < 200; i++)
    shim.emit({
      is: "activity",
      activity: { id: `late-${i}`, kind: "usage", status: "done", title: "Late", begin: 0 },
    });
  const after = w.live();
  await after.services.runs.reconcile();
  const engine = after.services.runs.work();
  expect(await w.pass(200, () => w.states(id)[1] === "answered")).toBe(true);
  expect(w.states(id)).toEqual(["answered", "answered"]);
  expect(w.boxes()).toHaveLength(1);
  await engine.stop();
});

test("a message for a container that died while idle, or that was just closing, goes to the next one", async () => {
  for (const closing of [false, true]) {
    const w = await chatWorld();
    await w.login();
    const id = await w.create();
    await w.send(id, "first");
    expect(await w.pass(80, () => w.states(id)[0] === "answered")).toBe(true);
    const box = w.boxes()[0];
    const shim = box && w.runner.shims.get(box.spec.execution);
    if (!shim) throw new Error("Chat isn't running.");
    if (closing) shim.answerWith({ done: false, why: "too_late" });
    else w.runner.end(box.spec.execution, "unknown");
    await w.send(id, "second");
    if (closing) {
      // The fake CLI doesn't look at the answer, so it must not see the refused message.
      const refused = () =>
        shim.commands.some((command) => command.do === "message" && command.text === "second");
      for (let i = 0; i < 200 && !refused(); i++) {
        await new Promise((done) => setImmediate(done));
        w.clock.pass(100);
      }
      expect(refused()).toBe(true);
      shim.commands.pop();
      shim.emit({ is: "checkpointed" });
    }
    expect(await w.pass(120, () => w.states(id)[1] === "answered")).toBe(true);
    expect(w.boxes()).toHaveLength(2);
    expect(w.boxes()[1]?.spec.agent?.session).toBeDefined();
    expect(
      [...w.cli.conversations.values()].flat().filter((text) => text.endsWith("second")),
    ).toHaveLength(1);
    expect(await w.status(id)).toMatchObject({ restored: false });
    await w.engine.stop();
  }
});

test("Send now saved before a crash: the old turn ends, and the messages go on in the new order", async () => {
  const w = await chatWorld((heard) => (heard.at(-1)?.endsWith("hold") ? { holds: true } : {}));
  await w.login();
  const id = await w.create();
  await w.send(id, "hold");
  await w.send(id, "one");
  expect(await w.pass(90, () => [...w.cli.conversations.values()].flat().length === 1)).toBe(true);
  await w.engine.stop();
  const now = (chat: typeof w.chat) =>
    chat["chat.send"](who, { to: id, text: "two", now: true }, request("now"));
  onPoint((point) => {
    if (point === "server.chat_send_now_saved") throw new Error("power lost");
  });
  try {
    await expect(now(w.chat)).rejects.toThrow("power lost");
  } finally {
    onPoint(() => {});
  }
  const after = w.live();
  await after.services.runs.reconcile();
  const engine = after.services.runs.work();
  value(await now(after.services.chat));
  expect(
    await w.pass(240, () =>
      w
        .states(id)
        .slice(1)
        .every((state) => state === "answered"),
    ),
  ).toBe(true);
  expect(w.states(id)).toEqual(["stopped", "answered", "answered"]);
  const heard = [...w.cli.conversations.values()].flat().map((text) => text.split("\n").at(-1));
  expect(heard).toEqual(["hold", "two", "one"]);
  await engine.stop();
});

const switchCrashes: typeof crashes = [
  ...crashes,
  ["server.chat_checkpoint_sent", "answered"],
  ["server.chat_session_saved", "answered"],
];
test.each(switchCrashes)(
  "a provider switch recovers at %s without handing the same request twice",
  async (point, outcome) => {
    const w = await chatWorld((heard) =>
      point === "server.chat_sent" && heard.at(-1)?.endsWith("Switch to Gemini")
        ? { holds: true }
        : { says: "Done" },
    );
    await w.login("agy");
    await w.login("claude");
    const id = await w.create();
    await w.send(id, "Started in Claude");
    expect(await w.pass(100, () => w.states(id)[0] === "answered")).toBe(true);
    let killed = false;
    onPoint((at) => {
      if (killed || at !== point) return;
      killed = true;
      if (at === "server.chat_sent") w.cli.goOn();
      void w.engine.stop();
      throw new Error("power lost");
    });
    try {
      value(
        await w.chat["chat.send"](
          who,
          { to: id, choice: { agent: "agy", model: "offered" }, text: "Switch to Gemini" },
          request("switch"),
        ),
      );
      expect(await w.pass(150, () => killed, w.checkpoint)).toBe(true);
    } finally {
      onPoint(() => {});
      await w.engine.stop();
    }
    const after = w.live();
    await after.services.runs.reconcile();
    const engine = after.services.runs.work();
    value(
      await after.services.chat["chat.send"](
        who,
        { to: id, choice: { agent: "claude", model: "offered" }, text: "Back to Claude" },
        request("return"),
      ),
    );
    expect(await w.pass(240, () => w.states(id)[2] === "answered", w.checkpoint)).toBe(true);
    expect(w.states(id)).toEqual(["answered", outcome, "answered"]);
    expect(w.boxes().at(-1)?.spec.agent?.session).toBe(
      w.boxes()[0]?.spec.agent?.session ?? [...w.cli.conversations.keys()][0],
    );
    const heard = [...w.cli.conversations.values()].flat();
    expect(heard.filter((text) => text.endsWith("Switch to Gemini"))).toHaveLength(
      point === "server.chat_turn_saved" || point === "server.chat_launch_saved" ? 0 : 1,
    );
    expect(heard.filter((text) => text.endsWith("Back to Claude"))).toHaveLength(1);
    await engine.stop();
  },
);
