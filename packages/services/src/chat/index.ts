import type { Conversation, Message, OpenConversation } from "@runvo/api";
import { type ConversationId, ok, reached, refuse } from "@runvo/core";
import type { ReadTx, Row } from "@runvo/ports";
import { modelOffered } from "../agents/steps";
import { explainerMask } from "../connections";
import type { Chat, Make } from "../interfaces";
import { globalPaused } from "../system";
import { CHAT_HISTORY, chatChanged, chatTitleOf, choiceOf, deleteChat, inTheWay, mainLogin, mainProvider, mainSetup, replyOf, replyPart, shownActivity, stoppingChat, wakeChat } from "./state";
import { mainWork } from "./work";

const missing = () => refuse("not_found", "There is no such conversation.");
const unavailable = () => refuse("unavailable", "Choose a model and sign in to the main agent on the Agents page.");
const view = ({ id, title }: Row<"conversations">): Conversation => ({ id, title, kind: "normal" });

/** Turns from before their times were kept have at least those of what the agent did. */
function turnTimes({ began, ended, state, activities = [] }: Row<"chat_messages">) {
  const last = activities.at(-1);
  return { began: began ?? activities[0]?.begin, ended: state === "running" ? undefined : (ended ?? last?.end ?? last?.begin) };
}

export const makeChat: Make<Chat> = (ports, all) => {
  const { store, clock, backend, agents, vault } = ports;
  const cutoff = () => clock.now() - CHAT_HISTORY;
  const show = (tx: ReadTx, row: Row<"chat_messages">, hide = explainerMask(tx, vault)): Message => ({
    id: row.id,
    from: "person",
    via: row.via,
    at: row.at,
    state: row.state,
    problem: row.problem && hide(row.problem),
    parts: [{ is: "text", markdown: hide(row.text) }],
    reply: replyOf(row, hide),
    ...(row.state !== "waiting" && row.state !== "not_sent" && turnTimes(row)),
  });
  const crowded = (tx: ReadTx, { box }: Row<"conversations">) => {
    const choice = choiceOf(tx);
    return !box && !!choice && inTheWay(tx, choice.agent).length > 0;
  };
  const open = (tx: ReadTx, row: Row<"conversations">, hide = explainerMask(tx, vault)): OpenConversation => ({
    ...view(row),
    crowded: crowded(tx, row),
    messages: tx
      .table("chat_messages")
      .find({ conversation: row.id })
      .filter(({ at, removed }) => at > cutoff() && !removed)
      .reverse()
      .map((message) => show(tx, message, hide)),
    paused: globalPaused(tx, clock.now()),
    working: (!!row.box?.message && !row.box.stop) || tx.table("chat_messages").find({ conversation: row.id, state: "waiting" }, { limit: 1 }).length > 0,
    restored: row.restored === true,
    awake: !!row.box && !row.box.stop,
    now: clock.now(),
  });
  const working = new Set<ConversationId>();
  const { work, recover } = mainWork(ports);
  return {
    async work(id, allowed) {
      if (working.has(id)) return 500;
      working.add(id);
      try {
        return await work(id, () => allowed() && all().system.locked() === undefined && !all().system.standby());
      } finally {
        working.delete(id);
      }
    },
    runnerLost: recover,
    async fences() {
      for (const { box } of store.read((tx) => tx.table("conversations").find())) if (box?.stop) await backend.stop(box.id, "stopped");
    },
    stopAll(tx) {
      return tx
        .table("conversations")
        .find()
        .flatMap((row) => stoppingChat(tx, clock, row, "Everything was stopped.") ?? []);
    },
    async rest() {
      const idle = store.change((tx) =>
        tx
          .table("conversations")
          .find()
          .flatMap((row) => {
            if (!row.box || row.box.message) return [];
            tx.table("conversations").replace(row, { ...row, box: { ...row.box, stop: true } });
            return [row.box.id];
          }),
      );
      for (const id of idle) await backend.stop(id, "stopped");
    },
    reply(conversation, message, index) {
      return store.read((tx) => {
        const row = tx.table("chat_messages").get(message);
        return row?.conversation === conversation && !row.removed ? replyPart(row, index, explainerMask(tx, vault)) : undefined;
      });
    },
    async "chat.settings"() {
      const list = all().agents.mainViews();
      const { choice, setup } = store.read((tx) => ({ choice: choiceOf(tx), setup: mainSetup(tx, agents) }));
      return ok({ agents: list, choice, ...(choice && !setup.ok && { problem: setup.problems[0]?.text }) });
    },
    async "chat.configure"(_who, choice) {
      return store.change((tx) => {
        const login = mainLogin(tx, choice.agent);
        if (!mainProvider(choice.agent) || !agents?.list().includes(choice.agent) || !login?.models || !login.folder || login.expired) return unavailable();
        const fits = modelOffered(choice, agents.facts(choice.agent).name, login, "for the main agent");
        if (!fits.ok) return fits;
        const table = tx.table("settings");
        const before = table.get("main_agent");
        const row = { id: "main_agent", value: choice };
        if (before) table.replace(before, row);
        else table.add(row);
        tx.events.add({ at: clock.now(), about: {}, is: "changed", data: { what: "agents" } });
        return ok(null);
      });
    },
    async "chat.list"(_who, { next }) {
      return store.read((tx) => {
        const rows = tx
          .table("conversations")
          .find()
          .filter((row) => !row.deleted && row.at > cutoff())
          .sort((a, b) => b.at - a.at || (b.updated ?? b.id).localeCompare(a.updated ?? a.id));
        const start = next ? rows.findIndex(({ id }) => id === next) + 1 : 0;
        const page = rows.slice(start, start + 50);
        return ok({ items: page.map(view), next: rows.length > start + page.length ? page.at(-1)?.id : undefined });
      });
    },
    async "chat.get"(_who, { id }) {
      return store.read((tx) => {
        const row = tx.table("conversations").get(id);
        return row && !row.deleted && row.at > cutoff() ? ok(open(tx, row)) : missing();
      });
    },
    async "chat.activity"(_who, { id, message, activity }) {
      return store.read((tx) => {
        const conversation = tx.table("conversations").get(id);
        const row = tx.table("chat_messages").get(message);
        const found = row?.conversation === id && !row.removed && row.at > cutoff() ? row.activities?.find((one) => one.id === activity) : undefined;
        return conversation && !conversation.deleted && found ? ok(shownActivity(found, explainerMask(tx, vault))) : refuse("not_found", "This is no longer there.");
      });
    },
    async "chat.open"(_who, input, request) {
      if ("id" in input) return this["chat.get"](_who, input, request);
      if (input.kind !== "normal" || input.about) return refuse("unavailable", "Open a normal conversation from the Chat page.");
      return store.change((tx) => {
        const table = tx.table("conversations");
        const before = table.find({ request })[0];
        if (before) return before.deleted ? missing() : ok(open(tx, before));
        const row: Row<"conversations"> = { id: clock.newId() as ConversationId, request, title: "New conversation", at: clock.now() };
        table.add(row);
        chatChanged(tx, row.at);
        return ok(open(tx, row));
      });
    },
    async "chat.send"(who, { to, text }, request) {
      const saved = store.change((tx) => {
        const conversations = tx.table("conversations");
        const row = conversations.get(to);
        if (!row || row.deleted) return missing();
        const messages = tx.table("chat_messages");
        const before = messages.find({ request })[0];
        if (before) return before.conversation === to ? ok(show(tx, before)) : refuse("invalid", "This message id was already used.");
        const setup = mainSetup(tx, agents);
        if (!setup.ok) return setup;
        const at = clock.now();
        const safe = explainerMask(tx, vault)(text);
        const id = clock.newId();
        const message: Row<"chat_messages"> = { id, conversation: to, request, text: safe, at, via: who.entry, state: "waiting", order: id };
        messages.add(message);
        const title = row.titleMessage ? {} : { title: chatTitleOf(safe), titleMessage: id };
        conversations.replace(row, { ...row, ...title, at, updated: id });
        wakeChat(tx, to);
        chatChanged(tx, at);
        return ok(show(tx, message));
      });
      if (saved.ok) reached("server.chat_message_saved");
      return saved;
    },
    async "chat.pending"(_who, { id, message, action }, request) {
      return store.change((tx) => {
        const messages = tx.table("chat_messages");
        const row = messages.get(message);
        if (row?.conversation !== id || row.removed) return action === "remove" ? ok(null) : missing();
        if (row.retried?.includes(request)) return ok(null);
        if (row.state !== "not_sent") return refuse("changed_meanwhile", "This message is no longer waiting for you.");
        if (action === "remove") messages.replace(row, { ...row, text: "", removed: true });
        else {
          messages.replace(row, { ...row, state: "waiting", order: clock.newId(), retried: [...(row.retried ?? []), request] });
          wakeChat(tx, id);
        }
        chatChanged(tx, clock.now());
        return ok(null);
      });
    },
    async "chat.stop_turn"(_who, { id }) {
      const result = store.change((tx) => {
        const row = tx.table("conversations").get(id);
        if (!row || row.deleted) return missing();
        stoppingChat(tx, clock, row);
        return ok(null);
      });
      if (result.ok) reached("server.chat_stop_saved");
      return result;
    },
    async "chat.delete"(_who, { id }) {
      return store.change((tx) => {
        const row = tx.table("conversations").get(id);
        if (row && !row.deleted) deleteChat(tx, clock, row);
        return ok(null);
      });
    },
    async "chat.decide_proposal"() {
      return refuse("unavailable", "Chat proposals are not available yet.");
    },
    message() {
      return refuse("unavailable", "Chat is available in the app.");
    },
    async tool() {
      return refuse("not_allowed", "The main agent has no Runvo control tools yet.");
    },
  };
};
