import { expect, test } from "bun:test";
import type { MainAgent } from "@runvo/api";
import { type ConversationId, ok } from "@runvo/core";
import { fakeClient, sampleId } from "@runvo/fakes";
import { chatNotes, modelText, openChat } from "./chat";

const id: ConversationId = sampleId<"conversation">(1);
const opus = { agent: "claude", model: "opus", name: "Opus 5.6", effort: "medium" };

test("a choice that can't be used any more is explained", async () => {
  const settings: MainAgent = {
    agents: [
      { agent: "claude", name: "Claude Code", state: "ready", slots: 1, working: 0, workingOn: [] },
    ],
    choice: { agent: "claude", model: "one" },
    problem: "This model isn't offered.",
  };
  const chat = openChat(fakeClient({ "chat.settings": () => ok(settings) }));
  await Bun.sleep(1);
  expect(chat.now().setup).toBe("This model isn't offered.");
});

test("a new title goes to the server, and a refused one is explained", async () => {
  let good = true;
  const client = fakeClient({
    "chat.rename": () =>
      good ? ok(null) : { ok: false, problems: [{ code: "not_found", text: "Gone." }] },
  });
  const chat = openChat(client, id);
  expect(await chat.rename("My plan")).toBe(true);
  expect(client.asked).toContainEqual({ action: "chat.rename", input: { id, title: "My plan" } });
  good = false;
  expect(await chat.rename("Other")).toBe(false);
  expect(chat.now().problems[0]?.text).toBe("Gone.");
});

test("a line says where the model changed and where a new session began", () => {
  expect(modelText(opus)).toBe("Opus 5.6 Medium");
  expect(modelText({ agent: "claude", model: "x", name: "X\u202E" })).toBe("X[U+202E]");
  expect(chatNotes(undefined, { model: opus })).toEqual([]);
  expect(chatNotes(opus, { model: { ...opus } })).toEqual([]);
  expect(chatNotes(opus, { model: { ...opus, effort: "high" } })).toEqual(["Now Opus 5.6 High"]);
  expect(
    chatNotes(opus, { model: { agent: "codex", model: "g", name: "GPT" }, fresh: true }),
  ).toEqual(["Now GPT", "Codex began a new session here, with the record of this conversation."]);
});
