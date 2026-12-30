import { expect, test } from "bun:test";
import type { MainAgent } from "@runvo/api";
import type { Client, Loaded } from "@runvo/client";
import { type ConversationId, ok } from "@runvo/core";
import { box } from "./box";
import { openChat } from "./chat";

const id = "01900000-0000-7000-8000-000000000001" as ConversationId;

function mockClient(settings: Partial<MainAgent>, send = async () => ok(null)) {
  const called: string[] = [];
  const ready = (value: unknown) => box<Loaded<unknown>>({ is: "ready", value, old: false });
  const views: Record<string, ReturnType<typeof ready>> = {
    "chat.settings": ready({ agents: [{ agent: "claude", state: "ready" }], choice: { agent: "claude", model: "one" }, ...settings }),
    "system.status": ready({}),
    "chat.list": ready({ items: [] }),
    "chat.get": ready({ id, messages: [] }),
  };
  const client = {
    watch: (action: string) => ({ ...views[action], close() {} }),
    call(action: string) {
      called.push(action);
      return action === "chat.send" ? send() : Promise.resolve(ok(null));
    },
  } as unknown as Client;
  return { client, called };
}

test("Stop reaches the server while a message is still being sent", async () => {
  const { client, called } = mockClient({}, () => new Promise<never>(() => {}));
  const chat = openChat(client, id);
  chat.type("hello");
  void chat.send();
  expect(chat.now().busy).toBe(true);
  await chat.stop();
  expect(called).toEqual(["chat.send", "chat.stop_turn"]);
  expect(chat.now().stopping).toBe(false);
});

test("a choice that can't be used any more is explained and nothing can be sent", async () => {
  const { client, called } = mockClient({ problem: "This model isn't offered." });
  const chat = openChat(client, id);
  expect(chat.now()).toMatchObject({ setup: "This model isn't offered.", available: false });
  chat.type("hello");
  await chat.send();
  expect(called).toEqual([]);
});
