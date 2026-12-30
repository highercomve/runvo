import type { ChatPreference, Conversation, Message, OpenConversation } from "@runvo/api";
import {
  type ConversationId,
  type ModelChoice,
  ok,
  type Result,
  reached,
  refuse,
} from "@runvo/core";
import type { ReadTx, Row } from "@runvo/ports";
import { explainerMask } from "../connections";
import type { Chat, Make } from "../interfaces";
import { globalPaused } from "../system";
import {
  chatFiles,
  dropContext,
  dropFiles,
  filesOf,
  fileView,
  freeFiles,
  takeFiles,
  unsentFiles,
} from "./files";
import { chatSecrets, openSecretCount } from "./secrets";
import {
  CHAT_HISTORY,
  chatChanged,
  choiceFor,
  choiceForNew,
  cliDefault,
  deleteChat,
  endTurn,
  inTheWay,
  mainLogin,
  mainProvider,
  mainSetup,
  namedChoice,
  offeredInChat,
  preferenceKey,
  putFirst,
  replyOf,
  replyPart,
  shownActivity,
  stoppingChat,
  titleFor,
  waiting,
  wakeChat,
} from "./state";
import { chatCards, chatTools, openCards } from "./tools";
import { mainWork } from "./work";

const missing = () => refuse("not_found", "There is no such conversation.");

const unavailable = () =>
  refuse("unavailable", "Choose a model and sign in to the main agent in Chat.");

function preferences(tx: ReadTx): Record<string, ChatPreference> {
  const stored = tx.table("settings").get("chat_preferences")?.value;
  if (!stored || typeof stored !== "object") return {};
  return Object.fromEntries(
    Object.entries(stored).flatMap(([key, item]: [string, unknown]) => {
      if (!item || typeof item !== "object") return [];
      const favorite =
        "favorite" in item && typeof item.favorite === "boolean" ? item.favorite : undefined;
      const effort = "effort" in item && typeof item.effort === "string" ? item.effort : undefined;
      return [[key, { favorite, effort }]];
    }),
  );
}

/** Turns from before their times were kept have at least those of what the agent did. */
function turnTimes({ began, ended, state, activities = [] }: Row<"chat_messages">) {
  const last = activities.at(-1);
  return {
    began: began ?? activities[0]?.begin,
    ended: state === "running" ? undefined : (ended ?? last?.end ?? last?.begin),
  };
}

export const makeChat: Make<Chat> = (ports, all) => {
  const { store, clock, backend, agents, vault } = ports;
  const secrets = chatSecrets(ports);
  const tools = chatTools(ports, all, secrets);
  const cutoff = () => clock.now() - CHAT_HISTORY;
  /**
   * A title comes from the first message, which can hold what became a known secret later. It may
   * be cut within one.
   */
  const view = (
    tx: ReadTx,
    { id, title, at, choice, lastAgent }: Row<"conversations">,
  ): Conversation => ({
    id,
    title: explainerMask(tx, vault, title.length >= 80)(title),
    at,
    agent: lastAgent ?? choice?.agent,
    kind: "normal",
    openCards: openCards(tx, id, clock.now()) + openSecretCount(tx, id, clock.now()),
  });
  const show = (
    tx: ReadTx,
    row: Row<"chat_messages">,
    hide = explainerMask(tx, vault),
  ): Message => ({
    id: row.id,
    from: row.automatic ? "runvo" : "person",
    via: row.via,
    at: row.at,
    state: row.state,
    problem: row.problem && hide(row.problem),
    parts: [{ is: "text", markdown: hide(row.notice ?? row.text) }],
    reply: replyOf(row, hide),
    ...(row.state !== "waiting" && row.state !== "not_sent" && turnTimes(row)),
    request: row.request,
    ...(row.quota && { quota: row.quota }),
    ...(row.files?.length && { files: filesOf(tx, row).map((file) => fileView(file, hide)) }),
    ...(row.choice && { model: row.choice }),
    ...(row.fresh && { fresh: true }),
  });
  const crowded = (tx: ReadTx, row: Row<"conversations">) => {
    const choice = waiting(tx, row.id)[0]?.choice ?? choiceFor(tx, row, agents);
    return !row.box && !!choice && inTheWay(tx, choice.agent).length > 0;
  };
  const problemOf = (tx: ReadTx, choice: ModelChoice | undefined, where?: string) => {
    const setup = mainSetup(tx, agents, choice, where);
    return setup.ok ? {} : { problem: setup.problems[0]?.text };
  };
  /** Only what the CLI offers with its own sign-in. */
  const choosable = (tx: ReadTx, choice: ModelChoice): Result<null> => {
    const login = mainLogin(tx, choice.agent);
    if (
      !mainProvider(choice.agent) ||
      !agents?.list().includes(choice.agent) ||
      !login?.models ||
      !login.folder ||
      login.expired
    )
      return unavailable();
    return offeredInChat(login, choice, agents.facts(choice.agent).name, "for the main agent");
  };
  const open = (
    tx: ReadTx,
    row: Row<"conversations">,
    hide = explainerMask(tx, vault),
    withCards = true,
  ): OpenConversation => ({
    ...view(tx, row),
    ...(withCards && {
      ...chatCards(tx, row.id, clock.now()),
      secretCards: secrets.view(tx, row.id),
      withoutAsking: row.withoutAsking === true,
    }),
    crowded: crowded(tx, row),
    messages: withCards
      ? tx
          .table("chat_messages")
          .find({ conversation: row.id })
          .filter(({ at, removed }) => at > cutoff() && !removed)
          .sort((a, b) => a.order.localeCompare(b.order))
          // A waiting one can need another sign-in than the next message.
          .map((message) => ({
            ...show(tx, message, hide),
            ...(message.state === "waiting" &&
              problemOf(tx, message.choice ?? choiceFor(tx, row, agents))),
          }))
      : [],
    paused: globalPaused(tx, clock.now()),
    working:
      (!!row.box?.message && !row.box.stop) ||
      tx.table("chat_messages").find({ conversation: row.id, state: "waiting" }, { limit: 1 })
        .length > 0,
    restored: row.restored === true,
    awake: !!row.box && !row.box.stop,
    now: clock.now(),
    ...modelOf(tx, row),
    unsent: withCards ? unsentFiles(tx, row.id).map((file) => fileView(file, hide)) : [],
  });
  const modelOf = (tx: ReadTx, row: Row<"conversations">) => {
    const choice = choiceFor(tx, row, agents);
    return { ...(choice && { model: namedChoice(tx, choice) }), ...problemOf(tx, choice) };
  };
  const working = new Set<ConversationId>();
  const files = chatFiles(ports);
  const { work, recover } = mainWork(ports, files, tools, secrets);
  return {
    ...secrets.handlers,
    openCount() {
      return store.read((tx) => {
        return tx
          .table("conversations")
          .find()
          .reduce(
            (count, row) =>
              !row.deleted && row.at > cutoff()
                ? count +
                  openCards(tx, row.id, clock.now()) +
                  openSecretCount(tx, row.id, clock.now())
                : count,
            openSecretCount(tx, undefined, clock.now()),
          );
      });
    },
    async work(id, allowed) {
      if (working.has(id)) return 500;
      working.add(id);
      try {
        return await work(
          id,
          () => allowed() && all().system.locked() === undefined && !all().system.standby(),
        );
      } finally {
        working.delete(id);
      }
    },
    runnerLost: recover,
    tidyFiles: files.tidy,
    receive: files.receive,
    file: files.open,
    async fences() {
      for (const { box } of store.read((tx) => tx.table("conversations").find()))
        if (box?.stop) await backend.stop(box.id, "stopped");
    },
    stopAll(tx) {
      return tx
        .table("conversations")
        .find()
        .flatMap((row) => {
          secrets.forget(tx, row.id);
          return stoppingChat(tx, clock, row, "Everything was stopped.") ?? [];
        });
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
        return row?.conversation === conversation && !row.removed
          ? replyPart(row, index, explainerMask(tx, vault))
          : undefined;
      });
    },
    async "chat.settings"() {
      const list = all().agents.mainViews();
      return store.read((tx) => {
        const choice = choiceForNew(tx, agents);
        const views = list.map((view) => {
          const login = view.login && tx.table("logins").get(view.login);
          const defaultChoice = login && cliDefault(login);
          return {
            ...view,
            ...(defaultChoice && { defaultModel: namedChoice(tx, defaultChoice) }),
            windows: login
              ? (login.usage?.windows ?? []).filter(
                  ({ resetsAt }) => resetsAt === undefined || resetsAt > clock.now(),
                )
              : [],
          };
        });
        return ok({
          agents: views,
          choice,
          model: choice && namedChoice(tx, choice),
          preferences: preferences(tx),
          ...(choice && problemOf(tx, choice, "in Chat")),
        });
      });
    },
    async "chat.configure"(_who, choice) {
      return store.change((tx) => {
        const fits = choosable(tx, choice);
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
    async "chat.preference"(_who, { choice, favorite }) {
      return store.change((tx) => {
        const fits = choosable(tx, choice);
        if (!fits.ok) return fits;
        const key = preferenceKey(choice);
        const all = preferences(tx);
        const item = all[key];
        const value =
          favorite === undefined ? { ...item, effort: choice.effort } : { ...item, favorite };
        const table = tx.table("settings");
        const before = table.get("chat_preferences");
        const row = { id: "chat_preferences", value: { ...all, [key]: value } };
        if (before) table.replace(before, row);
        else table.add(row);
        tx.events.add({ at: clock.now(), about: {}, is: "changed", data: { what: "agents" } });
        return ok(null);
      });
    },
    async "chat.choose"(_who, { id, choice }) {
      return store.change((tx) => {
        const row = tx.table("conversations").get(id);
        if (!row || row.deleted) return missing();
        const fits = choosable(tx, choice);
        if (!fits.ok) return fits;
        tx.table("conversations").replace(row, { ...row, choice });
        chatChanged(tx, clock.now());
        return ok(null);
      });
    },
    async "chat.rename"(_who, { id, title }) {
      return store.change((tx) => {
        const row = tx.table("conversations").get(id);
        if (!row || row.deleted) return missing();
        tx.table("conversations").replace(row, {
          ...row,
          title: explainerMask(tx, vault)(title),
          named: true,
        });
        chatChanged(tx, clock.now());
        return ok(null);
      });
    },
    async "chat.upload"(_who, { to, name, size }) {
      return files.announce(to, name, size);
    },
    async "chat.drop_file"(_who, { id }) {
      return files.drop(id);
    },
    async "chat.list"(who, { next, search }) {
      return store.read((tx) => {
        const rows = tx
          .table("conversations")
          .find()
          .filter(
            (row) =>
              !row.deleted &&
              !row.draft &&
              row.at > cutoff() &&
              !(who.entry === "main_agent" && "service" in who.actor && who.actor.id === row.id) &&
              (!search || row.title.toLowerCase().includes(search.toLowerCase())),
          )
          .sort((a, b) => b.at - a.at || (b.updated ?? b.id).localeCompare(a.updated ?? a.id));
        const start = next ? rows.findIndex(({ id }) => id === next) + 1 : 0;
        const page = rows.slice(start, start + 50);
        return ok({
          items: page.map((row) => view(tx, row)),
          next: rows.length > start + page.length ? page.at(-1)?.id : undefined,
        });
      });
    },
    async "chat.get"(who, { id }) {
      if (who.entry === "main_agent" && "service" in who.actor && who.actor.id === id)
        return missing();
      return store.read((tx) => {
        const row = tx.table("conversations").get(id);
        if (!row || row.deleted || row.at <= cutoff()) return missing();
        if (who.entry !== "main_agent") return ok(open(tx, row));
        const hide = explainerMask(tx, vault);
        const messages: Message[] = tx
          .table("chat_messages")
          .find({ conversation: row.id })
          .filter(
            ({ removed, automatic, via, at }) =>
              !removed && !automatic && at > cutoff() && (via === "app" || via === "public_app"),
          )
          .sort((a, b) => a.order.localeCompare(b.order))
          .map(({ id, text, via, at }) => ({
            id,
            from: "person",
            via,
            at,
            parts: [{ is: "text", markdown: hide(text) }],
          }));
        return ok({ ...open(tx, row, hide, false), messages });
      });
    },
    async "chat.activity"(_who, { id, message, activity }) {
      return store.read((tx) => {
        const conversation = tx.table("conversations").get(id);
        const row = tx.table("chat_messages").get(message);
        const found =
          row?.conversation === id && !row.removed && row.at > cutoff()
            ? row.activities?.find((one) => one.id === activity)
            : undefined;
        return conversation && !conversation.deleted && found
          ? ok(shownActivity(found, explainerMask(tx, vault)))
          : refuse("not_found", "This is no longer there.");
      });
    },
    async "chat.open"(_who, input, request) {
      if ("id" in input) return this["chat.get"](_who, input, request);
      if (input.kind !== "normal" || input.about)
        return refuse("unavailable", "Open a normal conversation from the Chat page.");
      return store.change((tx) => {
        const table = tx.table("conversations");
        const before = table.find({ request })[0];
        if (before) return before.deleted ? missing() : ok(open(tx, before));
        const row: Row<"conversations"> = {
          id: clock.newId() as ConversationId,
          request,
          title: "New conversation",
          at: clock.now(),
          choice: choiceForNew(tx, agents),
          ...(input.draft && { draft: true }),
        };
        table.add(row);
        chatChanged(tx, row.at);
        return ok(open(tx, row));
      });
    },
    async "chat.send"(who, { to, text, files: attached = [], now, choice }, request) {
      const saved = store.change((tx) => {
        const conversations = tx.table("conversations");
        const row = conversations.get(to);
        if (!row || row.deleted) return missing();
        const messages = tx.table("chat_messages");
        const before = messages.find({ request })[0];
        if (before)
          return before.conversation === to
            ? ok(show(tx, before))
            : refuse("invalid", "This message id was already used.");
        const setup = mainSetup(tx, agents, choice ?? choiceFor(tx, row, agents));
        if (!setup.ok) return setup;
        const at = clock.now();
        const safe = explainerMask(tx, vault)(text);
        const id = clock.newId();
        const taken = takeFiles(tx, to, id, attached);
        if (!taken.ok) return taken;
        const message: Row<"chat_messages"> = {
          id,
          conversation: to,
          request,
          text: safe,
          at,
          via: who.entry,
          state: "waiting",
          order: id,
          choice: namedChoice(tx, setup.value.choice),
          ...(taken.value.length && { files: taken.value.map(({ id }) => id) }),
        };
        messages.add(message);
        const cards = tx.table("chat_cards");
        for (const card of cards.find({ conversation: to, state: "open" })) {
          if (card.question && card.at + 24 * 60 * 60_000 > at)
            cards.replace(card, { ...card, state: "done", result: "Answered in chat." });
        }
        const title = row.titleMessage
          ? {}
          : { ...(!row.named && { title: titleFor(tx, message) }), titleMessage: id };
        conversations.replace(row, {
          ...row,
          ...title,
          choice: setup.value.choice,
          lastAgent: setup.value.choice.agent,
          draft: undefined,
          at,
          updated: id,
        });
        if (now) {
          putFirst(tx, clock, message);
          endTurn(tx, clock, to);
        }
        wakeChat(tx, to);
        chatChanged(tx, at);
        return ok(show(tx, message));
      });
      if (saved.ok) reached(now ? "server.chat_send_now_saved" : "server.chat_message_saved");
      return saved;
    },
    async "chat.pending"(_who, { id, message, action }, request) {
      const done = store.change((tx) => {
        const messages = tx.table("chat_messages");
        const conversation = tx.table("conversations").get(id);
        const row = messages.get(message);
        if (row?.conversation === id && row.retried?.includes(request)) return ok(null);
        if (!conversation || row?.conversation !== id || row.removed)
          return action === "remove" ? ok(null) : missing();
        if (row.automatic) return refuse("not_allowed", "Runvo sent this message.");
        if (row.state !== "not_sent" && (row.state !== "waiting" || action === "send"))
          return refuse("changed_meanwhile", "This message is no longer waiting for you.");
        const retried = [...(row.retried ?? []), request];
        if (action === "remove" || action === "edit") {
          if (action === "edit") freeFiles(tx, clock, row);
          else dropFiles(tx, filesOf(tx, row));
          dropContext(tx, clock, row);
          messages.replace(row, {
            ...row,
            text: "",
            files: undefined,
            contextFiles: undefined,
            state: "not_sent",
            removed: true,
            retried,
          });
        } else {
          const waits = row.state === "waiting";
          // Also for one that waits, so that no turn is ended for a message that can't begin.
          const setup = mainSetup(
            tx,
            agents,
            (waits && row.choice) || choiceFor(tx, conversation, agents),
          );
          if (!setup.ok) return setup;
          const choice = waits ? row.choice : namedChoice(tx, setup.value.choice);
          const next: Row<"chat_messages"> = {
            ...row,
            state: "waiting",
            problem: undefined,
            choice,
            order: clock.newId(),
            retried,
          };
          messages.replace(row, next);
          if (action === "now") {
            putFirst(tx, clock, next);
            endTurn(tx, clock, id);
          }
        }
        wakeChat(tx, id);
        chatChanged(tx, clock.now());
        return ok(null);
      });
      if (done.ok && action === "now") reached("server.chat_send_now_saved");
      return done;
    },
    async "chat.stop_turn"(_who, { id }) {
      const result = store.change((tx) => {
        const row = tx.table("conversations").get(id);
        if (!row || row.deleted) return missing();
        secrets.forget(tx, row.id);
        stoppingChat(tx, clock, row);
        return ok(null);
      });
      if (result.ok) reached("server.chat_stop_saved");
      return result;
    },
    async "chat.delete"(_who, { id }) {
      return store.change((tx) => {
        const row = tx.table("conversations").get(id);
        if (row && !row.deleted) {
          secrets.forget(tx, id);
          deleteChat(tx, clock, row);
        }
        return ok(null);
      });
    },
    async "chat.without_asking"(_who, { id, on }) {
      return store.change((tx) => {
        const table = tx.table("conversations");
        const row = table.get(id);
        if (!row || row.deleted) return missing();
        table.replace(row, { ...row, withoutAsking: on });
        chatChanged(tx, clock.now());
        return ok(null);
      });
    },
    async "chat.decide_proposal"(who, input) {
      return tools.decide(who, input);
    },
    async "chat.answer_owner"(_who, { id, answers }) {
      return tools.ownerAnswer(id, answers);
    },
    message() {
      return refuse("unavailable", "Chat is available in the app.");
    },
    tool: tools.tool,
  };
};
