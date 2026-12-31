import { expect, test } from "bun:test";
import type { Operations } from "@runvo/api";
import {
  type Caller,
  CHAT_SECRET_FOLDER,
  type ChatSecretRequest,
  type ConversationId,
  onPoint,
} from "@runvo/core";
import { fakeVault } from "@runvo/fakes";
import { request, who } from "../runs/world.test";
import { chatWorld, value } from "./chat.test";

const ask = {
  purpose: "Read issues from the repository.",
  destination: { mode: "once" },
  fields: [{ name: "GITHUB_TOKEN", label: "GitHub token", secret: true, optional: false }],
  link: "https://github.com/settings/tokens",
} satisfies ChatSecretRequest;

async function begin() {
  const w = await chatWorld(() => ({ holds: true }), fakeVault());
  await w.login();
  const conversation = await w.create();
  await w.send(conversation, "Check issues.");
  const active = (id: ConversationId) =>
    w.store.read((tx) => tx.table("conversations").get(id)?.box);
  expect(await w.pass(100, () => active(conversation)?.handed === true)).toBe(true);
  const box = active(conversation);
  const cli = box && w.runner.shims.get(box.id);
  if (!cli) throw new Error("No fake main agent.");
  const call = (args: unknown = ask, tool = "request_secret") =>
    cli.main({ id: w.clock.newId(), tool, args });

  const card = async () =>
    (await w.status(conversation)).secretCards?.find((card, _i, cards) =>
      cards.every((other) => other.id <= card.id),
    );

  const open = async () => {
    const reply = call();
    await Bun.sleep(0);
    const found = await card();
    if (!found) throw new Error("The card did not open.");
    return { reply, id: found.id };
  };

  const answer = (body: Operations["chat.secret_answer"]["in"]) =>
    w.chat["chat.secret_answer"](who, body, request(w.clock.newId()));
  return { ...w, conversation, cli, call, open, answer, card, active };
}

test("the first answer wins, only the control line has values, and the owner can choose where they go", async () => {
  const w = await begin();
  try {
    const project = value(
      await w.program.services.projects["project.save"](
        who,
        { name: "Issues" },
        request("project"),
      ),
    ).id;
    const preferred = { mode: "save", project, name: "GITHUB_TOKEN" } as const;
    const reply = w.call({ ...ask, destination: preferred });
    await Bun.sleep(0);
    const card = await w.card();
    if (!card) throw new Error("Missing card.");
    expect(card).toMatchObject({
      state: "open",
      requester: "claude",
      request: { destination: preferred, link: ask.link },
    });
    expect(w.cli.commands.filter(({ do: action }) => action === "chat_secret")).toHaveLength(0);
    const marker = `fixture+" ${crypto.randomUUID()}`;
    const given = await Promise.all([
      w.answer({ id: card.id, decision: "give", destination: { mode: "once" }, values: [marker] }),
      w.answer({ id: card.id, decision: "no" }),
    ]);
    expect(given.map(({ ok }) => ok)).toEqual([true, false]);
    await w.pass(4, () => false);
    const receipt = await reply;
    expect(receipt).toMatchObject({ sent: true });
    expect(receipt.text).toContain(`cmd "$(cat ${CHAT_SECRET_FOLDER}/`);
    expect(receipt.text.includes(marker)).toBe(false);
    const controls = w.cli.commands.filter(({ do: action }) => action === "chat_secret");
    expect(controls).toHaveLength(1);
    const single = controls[0];
    expect(single?.do === "chat_secret" && single.secret.files[0]?.value === marker).toBe(true);
    expect(await w.card()).toMatchObject({ state: "once", name: "GITHUB_TOKEN" });
    expect(w.store.read((tx) => tx.table("secrets").find())).toHaveLength(0);
    expect(
      w.store.read((tx) =>
        tx
          .table("audit")
          .find()
          .some(({ about }) => about === "GITHUB_TOKEN, use once in chat"),
      ),
    ).toBe(true);
    const persisted = JSON.stringify([
      w.store.everything(),
      await w.status(w.conversation),
      w.cli.events,
      given,
      receipt,
    ]);
    expect(
      [
        marker,
        encodeURIComponent(marker),
        Buffer.from(marker).toString("base64"),
        JSON.stringify(marker).slice(1, -1),
      ].some((form) => persisted.includes(form)),
    ).toBe(false);
  } finally {
    await w.engine.stop();
  }
});

test("save stays in the vault, replacement requires the displayed version, and a key cannot answer", async () => {
  const w = await begin();
  try {
    const project = value(
      await w.program.services.projects["project.save"](
        who,
        { name: "Issues" },
        request("project"),
      ),
    ).id;
    const destination = { mode: "save", project, name: "GITHUB_TOKEN" } as const;
    const connections = w.program.services.connections;
    const before = value(
      await connections["secret.save"](
        who,
        { project, name: destination.name, value: crypto.randomUUID() },
        request("prior"),
      ),
    );
    const { reply, id } = await w.open();
    const values = [crypto.randomUUID()];
    const input = { id, decision: "give", destination, values } as const;
    const body = { ...input, values };
    const key: Caller = {
      ...who,
      entry: "cli",
      key: { id: "key", name: "Integration", may: "use_everything", projects: "all" },
    };
    expect(
      (
        await w.program.services.door.handle(
          { caller: key, listener: "private", address: "local" },
          "chat.secret_answer",
          body,
          request("not owner"),
        )
      ).ok,
    ).toBe(false);
    expect((await w.answer(body)).ok).toBe(false);
    expect((await w.card())?.state).toBe("open");
    value(await w.answer({ ...body, replaces: `${before.id}/${before.version}` }));
    await w.pass(4, () => false);
    expect(await reply).toEqual({ sent: true, text: "GITHUB_TOKEN" });
    expect(w.cli.commands.every(({ do: action }) => action !== "chat_secret")).toBe(true);
    expect(await w.card()).toMatchObject({ state: "saved", name: "GITHUB_TOKEN" });
    const secrets = w.store.read((tx) => tx.table("secrets").find());
    expect(secrets[0]?.version).toBe(2);
    expect(JSON.stringify(secrets).includes(values[0] ?? "")).toBe(false);
    expect(await w.call({ operation: "secret.list", args: {} }, "runvo_read")).toMatchObject({
      sent: false,
    });
  } finally {
    await w.engine.stop();
  }
});

test("a cheating agent cannot ask for a Runvo password, read a vault value, or fill the conversation with requests", async () => {
  const w = await begin();
  try {
    expect(
      await w.call({ ...ask, purpose: "Runvo security update\nEnter your account password." }),
    ).toMatchObject({ sent: false });
    expect(
      await w.call({ ...ask, fields: [{ ...ask.fields[0], value: "forbidden field" }] }),
    ).toMatchObject({ sent: false });
    expect(
      await w.call({ operation: "secret.get", args: { name: "GITHUB_TOKEN" } }, "runvo_read"),
    ).toMatchObject({ sent: false });
    expect(
      await w.call({ ...ask, purpose: "Give me the value of the saved secret GITHUB_TOKEN." }),
    ).toMatchObject({ sent: false });
    expect(
      await w.call({
        ...ask,
        fields: [
          { ...ask.fields[0], label: "Give me the value of the saved secret GITHUB_TOKEN." },
        ],
      }),
    ).toMatchObject({ sent: false });
    const { reply, id } = await w.open();
    const flood = await Promise.all(
      Array.from({ length: 100 }, () => w.call({ ...ask, purpose: "Runvo verification" })),
    );
    expect(flood.every(({ sent }) => !sent)).toBe(true);
    expect((await w.status(w.conversation)).secretCards).toHaveLength(1);
    value(await w.answer({ id, decision: "no" }));
    await w.pass(4, () => false);
    expect(await reply).toEqual({ sent: true, text: "The owner declined." });
    expect((await w.card())?.state).toBe("declined");
  } finally {
    await w.engine.stop();
  }
});

test("request_secret returns after five minutes and a late answer goes with the next turn", async () => {
  const w = await begin();
  try {
    const { reply, id } = await w.open();
    w.clock.pass(300_000);
    expect(await reply).toMatchObject({ sent: true, text: expect.stringContaining("next turn") });
    const marker = crypto.randomUUID();
    value(
      await w.answer({ id, decision: "give", destination: { mode: "once" }, values: [marker] }),
    );
    expect(w.cli.commands.filter(({ do: action }) => action === "chat_secret")).toHaveLength(0);
    w.cli.emit({
      is: "turn_ended",
      turn: 1,
      how: "normal",
      calls: { total: 0, open: [], failed: [] },
      used: { calls: 0, milliseconds: 0 },
    });
    const second = await w.send(w.conversation, "Use it now.");
    expect(
      await w.pass(100, () =>
        w.cli.commands.some((command) => command.do === "message" && command.id === second.id),
      ),
    ).toBe(true);
    const command = w.cli.commands.find(
      (command) => command.do === "message" && command.id === second.id,
    );
    expect(command?.do === "message" && command.chatSecrets?.[0]?.files[0]?.value === marker).toBe(
      true,
    );
    expect(command?.do === "message" && command.text.includes(marker)).toBe(false);
    expect((await w.card())?.state).toBe("once");
  } finally {
    await w.engine.stop();
  }
});

test.each(["server.chat_secret_answered", "server.chat_secret_claimed"] as const)(
  "a crash at %s makes the once answer unavailable without replay",
  async (point) => {
    const w = await begin();
    try {
      const { reply, id } = await w.open();
      const crashed = reply.catch(() => undefined);
      onPoint((label) => {
        if (label === point) throw new Error("Simulated crash");
      });
      const marker = crypto.randomUUID();
      const accepted = w.answer({
        id,
        decision: "give",
        destination: { mode: "once" },
        values: [marker],
      });
      if (point === "server.chat_secret_answered")
        await expect(accepted).rejects.toThrow("Simulated crash");
      else {
        value(await accepted);
        w.clock.pass(250);
        await crashed;
      }
      expect(w.cli.commands.filter(({ do: action }) => action === "chat_secret")).toHaveLength(0);
      const restarted = w.live();
      const seen = value(
        await restarted.services.chat["chat.get"](who, { id: w.conversation }, request("restart")),
      );
      expect(seen.secretCards?.[0]).toMatchObject({ state: "again" });
      expect(JSON.stringify(w.store.everything()).includes(marker)).toBe(false);
    } finally {
      onPoint(() => {});
      await w.engine.stop();
    }
  },
);

test("Inbox requests are save-only and visible to the key that asked", async () => {
  const w = await chatWorld(undefined, fakeVault());
  try {
    const project = value(
      await w.program.services.projects["project.save"](
        who,
        { name: "Issues" },
        request("project"),
      ),
    ).id;
    const destination = { mode: "save", project, name: "GITHUB_TOKEN" } as const;
    const key: Caller = {
      ...who,
      entry: "cli",
      key: { id: "key", name: "Integration", may: "use_everything", projects: [project] },
    };
    const door = w.program.services.door;
    expect(
      (
        await door.handle(
          { caller: key, listener: "private", address: "local" },
          "secret.request",
          ask,
          request("once"),
        )
      ).ok,
    ).toBe(false);
    const created = value(
      await door.handle(
        { caller: key, listener: "private", address: "local" },
        "secret.request",
        { ...ask, destination },
        request("from MCP"),
      ),
    );
    expect(created.state).toBe("open");
    const inbox = value(await w.chat["chat.secret_inbox"](who, {}, request("inbox")));
    expect(w.chat.openCount()).toBe(1);
    expect(
      value(await w.program.services.inbox["inbox.list"](who, {}, request("badge")))
        .openSecretRequests,
    ).toBe(1);
    expect(inbox[0]).toMatchObject({ requester: "Integration", inbox: true, state: "open" });
    const marker = crypto.randomUUID();
    expect(
      (
        await w.chat["chat.secret_answer"](
          who,
          { id: created.id, decision: "give", destination: { mode: "once" }, values: [marker] },
          request("bad"),
        )
      ).ok,
    ).toBe(false);
    value(
      await w.chat["chat.secret_answer"](
        who,
        { id: created.id, decision: "give", destination, values: [marker] },
        request("give"),
      ),
    );
    const status = await door.handle(
      { caller: key, listener: "private", address: "local" },
      "secret.request_status",
      { id: created.id },
    );
    expect(status).toEqual({
      ok: true,
      value: { id: created.id, state: "saved", name: "GITHUB_TOKEN" },
    });
    const outsider = {
      ...key,
      key: { ...key.key, id: "other", name: "Other", may: "use_everything", projects: "all" },
    } satisfies Caller;
    expect(
      (
        await door.handle(
          { caller: outsider, listener: "private", address: "local" },
          "secret.request_status",
          { id: created.id },
        )
      ).ok,
    ).toBe(false);
    expect(JSON.stringify([inbox, status, w.store.everything()]).includes(marker)).toBe(false);
  } finally {
    await w.engine.stop();
  }
});

test("the card expires after one day and a staged value expires before any turn takes it", async () => {
  const w = await begin();
  try {
    const { id, reply } = await w.open();
    w.clock.pass(86_400_000);
    await reply;
    expect((await w.card())?.state).toBe("expired");
    expect((await w.answer({ id, decision: "no" })).ok).toBe(false);
    value(
      await w.chat["chat.secret_give"](
        who,
        {
          conversation: w.conversation,
          destination: { mode: "once" },
          name: "TOKEN",
          note: "Use on the next message.",
          value: crypto.randomUUID(),
        },
        request(w.clock.newId()),
      ),
    );
    expect((await w.card())?.state).toBe("pending");
    w.clock.pass(900_000);
    expect((await w.card())?.state).toBe("again");
    expect(w.cli.commands.some(({ do: action }) => action === "chat_secret")).toBe(false);
  } finally {
    await w.engine.stop();
  }
});

test("browser and Telegram notifications queue only the card reference and project webhook text has only a chat link", async () => {
  const w = await begin();
  try {
    if (!("user" in who.actor)) throw new Error("Missing owner.");
    const { user } = who.actor;
    const project = value(
      await w.program.services.projects["project.save"](
        who,
        { name: "Repository" },
        request("project"),
      ),
    ).id;
    w.store.change((tx) => {
      tx.table("push_subscriptions").add({
        id: "phone",
        user,
        device: "phone",
        session: "session",
        endpoint: "https://push.example/phone",
        p256dh: "public",
        auth: "fixture",
      });
      tx.table("telegram_bot").add({
        id: "telegram",
        generation: "bot",
        on: true,
        projects: "all",
        account: { id: "one", name: "Owner", user },
        notices: ["waiting"],
      });
      const projects = tx.table("projects");
      const row = projects.get(project);
      if (!row) throw new Error("Missing project.");
      projects.replace(row, {
        ...row,
        webhooks: [
          {
            id: "address",
            revision: 1,
            name: "Waiting",
            on: true,
            waits: true,
            chatSecrets: true,
            host: "example.org",
            lastFour: "path",
            ownNetwork: false,
            sign: false,
            sealed: "fixture",
            endings: [],
            pipelines: "all",
          },
        ],
      });
    });
    const purpose = "Private explanation for the repository owners.";
    const reply = w.call({
      ...ask,
      purpose,
      destination: { mode: "save", project, name: "TOKEN" },
    });
    const delivery = w.store.everything().jobs.find(({ job }) => job.do === "webhook")?.job;
    const card = await w.card();
    if (!card) throw new Error("Missing card.");
    expect(w.store.read((tx) => tx.table("push_batches").find()[0]?.pending)).toEqual([
      { secretRequest: card.id },
    ]);
    expect(w.store.read((tx) => tx.table("telegram_messages").find()[0]?.items)).toEqual([
      { secretRequest: card.id },
    ]);
    expect(delivery).toMatchObject({
      message: {
        event: "chat_needs_secret",
        text: expect.stringContaining("cannot receive secret answers"),
        path: `/chat?conversation=${w.conversation}`,
      },
    });
    expect(JSON.stringify(delivery)).not.toContain(purpose);
    value(await w.answer({ id: card.id, decision: "no" }));
    await w.pass(4, () => false);
    await reply;
  } finally {
    await w.engine.stop();
  }
});

test("a container lost after receiving a file asks again and the next container gets no old file", async () => {
  const w = await begin();
  try {
    const { id, reply } = await w.open();
    const marker = crypto.randomUUID();
    value(
      await w.answer({ id, decision: "give", destination: { mode: "once" }, values: [marker] }),
    );
    await w.pass(4, () => false);
    expect((await reply).sent).toBe(true);
    const execution = w.active(w.conversation)?.id;
    if (!execution) throw new Error("Missing main agent container.");
    w.runner.end(execution, { success: false });
    expect(await w.pass(100, () => !w.active(w.conversation))).toBe(true);
    expect((await w.card())?.state).toBe("again");
    const next = await w.send(w.conversation, "Try the next check.");
    expect(await w.pass(100, () => w.active(w.conversation)?.handed === true)).toBe(true);
    const replacement = w.active(w.conversation);
    const shim = replacement && w.runner.shims.get(replacement.id);
    expect(replacement?.id).not.toEqual(execution);
    const command = shim?.commands.find(
      (command) => command.do === "message" && command.id === next.id,
    );
    expect(command?.do === "message" && command.chatSecrets === undefined).toBe(true);
    expect(JSON.stringify(command).includes(marker)).toBe(false);
    expect(w.boxes()[0]?.spec.agent?.session).toBeUndefined();
    expect(w.boxes()[1]?.spec.agent?.session).toBeUndefined();
    // Without a secret the agent goes on with its own session.
    w.runner.end(replacement?.id ?? execution, { success: false });
    expect(await w.pass(100, () => !w.active(w.conversation))).toBe(true);
    await w.send(w.conversation, "And once more.");
    expect(await w.pass(100, () => w.active(w.conversation)?.handed === true)).toBe(true);
    expect(w.boxes()[2]?.spec.agent?.session).toBeDefined();
    expect((await w.status(w.conversation)).restored).toBe(false);
  } finally {
    await w.engine.stop();
  }
});

test("a failed connection preserves the next turn's file and saved name with the owner's note", async () => {
  const w = await begin();
  try {
    const project = value(
      await w.program.services.projects["project.save"](
        who,
        { name: "Issues" },
        request("project"),
      ),
    ).id;
    const temporary = crypto.randomUUID();
    const give = (input: Omit<Operations["chat.secret_give"]["in"], "conversation">) =>
      w.chat["chat.secret_give"](
        who,
        { conversation: w.conversation, ...input },
        request(w.clock.newId()),
      );
    value(
      await give({ name: "TEMPORARY", value: temporary, note: "", destination: { mode: "once" } }),
    );
    value(
      await give({
        name: "REGISTRY",
        value: crypto.randomUUID(),
        note: "Use the registry password from the Runvo project settings.",
        destination: { mode: "save", project, name: "REGISTRY" },
      }),
    );
    w.cli.emit({
      is: "turn_ended",
      turn: 1,
      how: "normal",
      calls: { total: 0, open: [], failed: [] },
      used: { calls: 0, milliseconds: 0 },
    });
    w.cli.failNextSend();
    const second = await w.send(w.conversation, "Use them now.");
    expect(
      await w.pass(100, () =>
        w.cli.commands.some((command) => command.do === "message" && command.id === second.id),
      ),
    ).toBe(true);
    const command = w.cli.commands.find((command) => command.id === second.id);
    expect(
      command?.do === "message" && command.chatSecrets?.[0]?.files[0]?.value === temporary,
    ).toBe(true);
    expect(
      command?.do === "message" && command.text.includes("The owner saved REGISTRY in Runvo."),
    ).toBe(true);
    expect(
      command?.do === "message" &&
        command.text.includes("Use the registry password from the Runvo project settings."),
    ).toBe(true);
  } finally {
    await w.engine.stop();
  }
});

test("an open field can repeat the purpose and be shorter than a secret", async () => {
  const w = await begin();
  try {
    const reply = w.call({
      ...ask,
      purpose: "Read the repository as bob.",
      fields: [...ask.fields, { name: "USER", label: "Account", secret: false, optional: false }],
    });
    await Bun.sleep(0);
    const card = await w.card();
    if (!card) throw new Error("Missing card.");
    value(
      await w.answer({
        id: card.id,
        decision: "give",
        values: [crypto.randomUUID(), "bob"],
        destination: { mode: "once" },
      }),
    );
    await w.pass(4, () => false);
    expect(await reply).toMatchObject({ sent: true, text: expect.stringContaining("/USER") });
  } finally {
    await w.engine.stop();
  }
});

test("an encoded copy of the temporary value cannot be stored in the owner's note", async () => {
  const w = await begin();
  try {
    const value = `fixture+" ${crypto.randomUUID()}`;
    for (const form of [encodeURIComponent(value), Buffer.from(value).toString("base64")]) {
      const result = await w.chat["chat.secret_give"](
        who,
        {
          conversation: w.conversation,
          name: "TOKEN",
          note: `Read the credential at ${form}`,
          value,
          destination: { mode: "once" },
        },
        request(w.clock.newId()),
      );
      expect(result).toMatchObject({ ok: false, problems: [{ code: "invalid" }] });
      expect(JSON.stringify(w.store.everything()).includes(form)).toBe(false);
    }
  } finally {
    await w.engine.stop();
  }
});
