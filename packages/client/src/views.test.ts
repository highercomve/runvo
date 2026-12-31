import { expect, test } from "bun:test";
import type { Message, OpenConversation } from "@runvo/api";
import { type ConversationId, ok } from "@runvo/core";
import type { Calls } from "./interfaces";
import type { makeLiveLine } from "./live";
import { makeViews } from "./views";
import { box } from "./watched";

test("a changed part of a reply is put into the open conversation; only a gap loads it again", async () => {
  const id = "01900000-0000-7000-8000-000000000001" as ConversationId;
  const message: Message = {
    id: "one",
    from: "person",
    via: "app",
    at: 1,
    parts: [],
    reply: [{ is: "text", markdown: "Hel" }],
  };
  const open: OpenConversation = {
    id,
    title: "t",
    kind: "normal",
    paused: false,
    working: true,
    restored: false,
    crowded: false,
    awake: true,
    now: 0,
    unsent: [],
    messages: [{ ...message, id: "other" }, message],
  };
  const asked: string[] = [];
  const call = async (action: string) => {
    asked.push(action);
    return ok(structuredClone(open));
  };
  const live = {
    line: { state: box("connected") },
    places: box(0),
    follow: () => () => {},
    behind: () => false,
  } as unknown as ReturnType<typeof makeLiveLine>;
  const views = makeViews(call as unknown as Calls["call"], live);
  const list = views.watch("chat.list", {});
  const chat = views.watch("chat.get", { id });
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(1);
    expect(done()).toBe(true);
  };

  const replies = () => {
    const now = chat.now();
    return now.is === "ready"
      ? now.value.messages.map(({ reply }) =>
          reply?.map((part) => (part.is === "text" ? part.markdown : part.is)),
        )
      : [];
  };
  await until(() => chat.now().is === "ready" && list.now().is === "ready");
  const put = (index: number, markdown: string) =>
    views.renew({
      number: 1,
      is: "reply",
      conversation: id,
      message: "one",
      index,
      part: { is: "text", markdown },
    });
  put(0, "Hello");
  put(1, "More");
  await until(() => replies()[1]?.length === 2);
  expect(replies()).toEqual([["Hel"], ["Hello", "More"]]);
  expect(asked).toEqual(["chat.list", "chat.get"]);
  put(5, "Missed something");
  await until(() => asked.length === 3);
  expect(asked[2]).toBe("chat.get");
  chat.close();
  list.close();
});
