import {
  CHAT_TEXT,
  type ChatFile,
  type ChatModel,
  type Choice,
  type Message,
  type OpenConversation,
  type Operations,
} from "@runvo/api";
import type { Client, Loaded } from "@runvo/client";
import {
  type ConversationId,
  chatFileProblem,
  type FileId,
  type ModelChoice,
  ok,
  type Problem,
  type Result,
  refuse,
  utf8Length,
} from "@runvo/core";
import { box } from "./box";
import { chatPreferenceKey, chatStatus } from "./chat";
import { draftWithoutSecrets } from "./chatSecrets";
import type { BoxFile, ChatBoxScreen, Device, MenuAgent, NewFile } from "./interfaces";

const LONG_PASTE = 5000;
/** A browser has few connections to one server, and the live line and the messages need some. */
const AT_ONCE = 2;

type Entry = BoxFile & { stop?(): void };

type Sending = {
  request: string;
  text: string;
  files: FileId[];
  choice?: NonNullable<Operations["chat.send"]["in"]["choice"]>;
};

/** An "Edit" whose answer isn't known yet, and what it put into the box. */
type Editing = { request: string; message: string; text: string; files: FileId[] };

type Draft = {
  text: string;
  files: Pick<BoxFile, "key" | "id" | "name" | "size" | "picture" | "state">[];
  sending?: Sending;
  editing?: Editing;
  opening?: string;
  draftId?: ConversationId;
  selection?: ChatModel;
};

export const chatDraftName = (id?: ConversationId) => `chat-draft-${id ?? "new"}`;

const isDraft = (value: unknown): value is Draft =>
  typeof value === "object" &&
  value !== null &&
  "text" in value &&
  typeof value.text === "string" &&
  "files" in value &&
  Array.isArray(value.files);

function readDraft(saved: string | undefined): Draft {
  try {
    const value: unknown = JSON.parse(saved ?? "");
    if (isDraft(value)) return value;
  } catch {
    // Nothing was kept, or something else.
  }
  return { text: "", files: [] };
}

const kept = ({ id, name, size, picture }: ChatFile): Entry => ({
  key: id,
  id,
  name,
  size,
  picture: !!picture,
  state: "ready",
  sent: size,
  again: false,
});

function parsedChoice({
  agent,
  model,
  effort,
}: ModelChoice): Operations["chat.choose"]["in"]["choice"] | undefined {
  if (agent === "claude" || agent === "codex" || agent === "agy")
    return { agent, model, ...(effort && { effort }) };
}

const lostText = "This file wasn't sent completely. Remove it and add it again.";

export function openChatBox(
  client: Client,
  id: ConversationId | undefined,
  {
    remember,
    newId,
    opened,
  }: { remember: Device["remember"]; newId(): string; opened?(id: ConversationId): void },
): ChatBoxScreen {
  const status = client.watch("system.status", {});
  const settings = client.watch("chat.settings", {});
  const name = chatDraftName(id);
  const draft = readDraft(remember.get(name));
  const watchChat = (id: ConversationId) => client.watch("chat.get", { id });
  let conversation: ReturnType<typeof watchChat> | undefined;
  let offConversation: (() => void) | undefined;
  let { text, sending, editing, opening, draftId, selection } = draft;
  let creating: Promise<Result<OpenConversation>> | undefined;
  let files: Entry[] = draft.files.map((file) => ({
    ...file,
    sent: 0,
    again: false,
    ...(file.state !== "ready" && { state: "failed", problem: lostText }),
  }));
  /** Files of before, until the server says whether it still has them. */
  let unchecked = files.length > 0;
  let going = false;
  let stopping = false;
  let askStop = false;
  let paste = "";
  let problems: Problem[] = [];
  let menu = false;
  /** False: the last choice was refused. */
  let choosing: Promise<boolean> | undefined;
  /**
   * The choice that was just pressed, until the conversation shows another one than it did then.
   */
  let picked: { model: ChatModel; instead: string } | undefined;
  let finishing: Promise<Result<null>> | undefined;
  let closed = false;
  const choices = new Map<string, Loaded<Choice[]>>();
  const asking = new Set<string>();

  const open = (): OpenConversation | undefined => {
    const view = conversation?.now();
    return view?.is === "ready" ? view.value : undefined;
  };

  const same = (model: ModelChoice | undefined) =>
    JSON.stringify([model?.agent, model?.model, model?.effort]);

  const setup = () => {
    const view = settings.now();
    return view?.is === "ready" ? view.value : undefined;
  };
  const modelNow = () => picked?.model ?? (id ? open()?.model : (selection ?? setup()?.model));
  function blocked(view: OpenConversation | undefined) {
    const health = status.now();
    if (health.is === "ready" && health.value.locked) return "Runvo is locked.";
    if (health.is === "ready" && health.value.standby)
      return "This is a restored copy. Go live first.";
    if (health.is === "ready" && health.value.updating) return "Runvo is being updated.";
    return id
      ? view?.problem
      : !modelNow()
        ? "Connect an agent to send a message."
        : selection
          ? undefined
          : setup()?.problem;
  }

  function menuNow() {
    const view = settings.now();
    const model = modelNow();
    const agents: Loaded<MenuAgent[]> =
      view.is === "ready"
        ? {
            ...view,
            value: view.value.agents.map((agent) => ({
              ...agent,
              models: choices.get(agent.agent) ?? { is: "loading" },
            })),
          }
        : view;
    const offered = choices.get(model?.agent ?? "");
    return {
      agents,
      efforts:
        (offered?.is === "ready" && offered.value.find(({ id }) => id === model?.model)?.efforts) ||
        [],
    };
  }

  function read() {
    const view = open();
    const empty = !text.trim() && !files.length;
    const tooLong =
      text.length > CHAT_TEXT
        ? `This text has ${text.length} characters. A message can have at most ${CHAT_TEXT}; attach the rest as a file.`
        : undefined;
    const problem = blocked(view) ?? tooLong;
    const currentMenu = menuNow();
    return {
      text,
      files: files.map(({ stop: _, ...file }) => file),
      waiting: (view?.messages ?? []).flatMap((message) =>
        message.state === "waiting" && message.from !== "runvo" && view
          ? [{ message, status: chatStatus(message, view) }]
          : [],
      ),
      button: view?.working && empty ? ("stop" as const) : ("send" as const),
      alsoStop: !!view?.working && !empty && !text.trim(),
      empty,
      canSend:
        (id ? !!view : !!modelNow()) &&
        !going &&
        !empty &&
        !problem &&
        files.every(({ state }) => state === "ready"),
      stopping,
      askStop: askStop && !!view?.working && empty,
      longPaste: paste !== "",
      model: modelNow(),
      problem,
      problems,
      connections: currentMenu.agents,
      preferences: setup()?.preferences ?? {},
      ...(menu && { menu: currentMenu }),
    };
  }
  const state = box(read());
  const update = () => state.set(read());
  function save() {
    const kept: Draft = {
      text: draftWithoutSecrets(text),
      files: files.map(({ key, id, name, size, picture, state }) => ({
        key,
        id,
        name,
        size,
        picture,
        state,
      })),
      sending: sending && draftWithoutSecrets(sending.text) === sending.text ? sending : undefined,
      editing,
      opening,
      draftId,
      selection,
    };
    remember.set(
      name,
      text || files.length || sending || editing || selection ? JSON.stringify(kept) : "",
    );
    update();
  }

  const change = (key: string, more: Partial<Entry>) => {
    files = files.map((file) => (file.key === key ? { ...file, ...more } : file));
  };

  /** The server has the message: what was sent leaves the box, what was written since stays. */
  function sent({ text: was, files: gone }: Sending) {
    if (text.startsWith(was)) text = text.slice(was.length);
    files = files.filter(({ id }) => !id || !gone.includes(id));
    sending = undefined;
    save();
  }

  function finishSent(to: ConversationId, mine: Sending) {
    problems = [];
    if (id) return sent(mine);
    watchConversation(undefined);
    opening = undefined;
    draftId = undefined;
    selection = undefined;
    sent(mine);
    const remaining = remember.get(name);
    if (remaining) remember.set(chatDraftName(to), remaining);
    remember.set(name, "");
    if (!closed) opened?.(to);
  }

  /** The reply was lost, but the server kept the message. */
  function reconcileSent(view: OpenConversation) {
    if (!sending || going || !view.messages.some(({ request }) => request === sending?.request))
      return false;
    finishSent(view.id, sending);
    return true;
  }

  function checkConversation() {
    const view = conversation?.now();
    if (view?.is === "ready" && !view.old) {
      if (reconcileSent(view.value) && !id) return;
      // Whether the server has the files of that message depends on this answer.
      if (editing) void finishEdit();
      else {
        const there = new Map(view.value.unsent.map((file) => [file.id, file]));
        for (const { key, id, state, bytes } of files) {
          const found = id && there.get(id);
          if (found && state === "failed" && bytes === undefined)
            change(key, { ...kept(found), key, problem: undefined });
          else if (unchecked && !found && state === "ready")
            change(key, {
              state: "failed",
              problem: "This file isn't on the server any more. Remove it and add it again.",
            });
        }
        unchecked = false;
      }
      if (picked && !choosing && same(view.value.model) !== picked.instead) picked = undefined;
    }
    if (
      !id &&
      !going &&
      view?.is === "failed" &&
      view.problems.some(({ code }) => code === "not_found")
    )
      expiredDraft();
    if (!view || (view.is === "ready" && !view.value.working)) askStop = false;
    update();
  }

  function watchConversation(to: ConversationId | undefined) {
    offConversation?.();
    conversation?.close();
    conversation = to ? watchChat(to) : undefined;
    offConversation = conversation?.changed(checkConversation);
  }

  function expiredDraft() {
    watchConversation(undefined);
    draftId = undefined;
    opening = undefined;
    sending = undefined;
    for (const file of files) {
      if (!file.id) continue;
      file.stop?.();
      change(file.key, {
        id: undefined,
        state: "failed",
        again: file.bytes !== undefined,
        problem: "This file is no longer on the server. Add it again.",
      });
    }
    save();
  }

  /**
   * Asks again each time the menu opens or the agents change. One that failed waits for the menu,
   * since asking changes the agents too.
   */
  function checkSettings() {
    const view = settings.now();
    if (menu && view.is === "ready")
      for (const { agent, login, state } of view.value.agents) {
        if (state !== "ready") choices.delete(agent);
        else if (login && !asking.has(agent) && choices.get(agent)?.is !== "failed") {
          asking.add(agent);
          if (!choices.has(agent)) choices.set(agent, { is: "loading" });
          void client.call("agent.choices", { login }).then((result) => {
            asking.delete(agent);
            if (closed) return;
            choices.set(
              agent,
              result.ok
                ? { is: "ready", value: result.value.models, old: false }
                : { is: "failed", problems: result.problems },
            );
            update();
          });
        }
      }
    update();
  }
  const off = [status.changed(update), settings.changed(checkSettings)];
  watchConversation(id ?? draftId);
  const checkedUsage = new Set<string>();
  function refreshUsage() {
    for (const { login, state } of setup()?.agents ?? []) {
      if (login && state === "ready" && !checkedUsage.has(login)) {
        checkedUsage.add(login);
        void client.call("agent.refresh_usage", { login, refresh: "stale" });
      }
    }
  }
  const usageOff = settings.changed(refreshUsage);
  refreshUsage();
  checkConversation();

  let running = 0;
  const queue: string[] = [];
  function next() {
    while (running < AT_ONCE) {
      const key = queue.shift();
      if (key === undefined) return;
      const file = files.find((one) => one.key === key);
      if (!file) continue;
      running++;
      void put(file).finally(() => {
        running--;
        next();
      });
    }
  }

  async function put(file: Entry) {
    const { key } = file;
    const there = () => !closed && files.some((one) => one.key === key);
    const failed = (problems: Problem[]) => {
      if (!there()) return;
      // Announced once more only if the server doesn't know it any longer.
      change(key, {
        state: "failed",
        problem: problems[0]?.text,
        stop: undefined,
        again: true,
        ...(problems[0]?.code === "not_found" && { id: undefined }),
      });
      save();
    };
    let { id: mine } = file;
    if (!mine) {
      const to = id ?? (await ensureDraft());
      if (!to) return failed(problems);
      if (!there()) return;
      const announced = await client.call(
        "chat.upload",
        { to, name: file.name, size: file.size },
        newId(),
      );
      if (!announced.ok) {
        if (!id && draftId === to && announced.problems.some(({ code }) => code === "not_found"))
          expiredDraft();
        return failed(announced.problems);
      }
      mine = announced.value.id;
      if (!there()) return void client.call("chat.drop_file", { id: mine });
      change(key, { id: mine });
      save();
    }
    const uploading = () => there() && files.some((one) => one.key === key && one.id === mine);
    const upload = client.transfers.upload(mine, file.bytes, (bytes) => {
      if (!uploading()) return;
      change(key, { sent: Math.min(bytes, file.size) });
      update();
    });
    change(key, { stop: upload.stop });
    const answer = await upload.answer;
    if (!uploading()) return;
    if (!answer.ok) return failed(answer.problems);
    change(key, { ...kept(answer.value), key, bytes: file.bytes, stop: undefined });
    save();
  }

  function begin(key: string) {
    change(key, { state: "sending", sent: 0, problem: undefined, again: false });
    queue.push(key);
    save();
    next();
  }

  function add(list: NewFile[]) {
    problems = [];
    for (const file of list) {
      const text = chatFileProblem(file, files);
      if (text) problems = [...problems, ...refuse("invalid", text).problems];
      else {
        const key = newId();
        files = [...files, { ...file, key, state: "sending", sent: 0, again: false }];
        begin(key);
      }
    }
    update();
  }

  /** One question to the server about this conversation; its problems are shown at the box. */
  async function ask<T>(call: () => Promise<Result<T>>) {
    problems = [];
    update();
    const result = await call();
    if (!result.ok) problems = result.problems;
    update();
    return result;
  }

  function chosen(call: () => Promise<boolean>) {
    const mine = (choosing ?? Promise.resolve(true)).then(call).then((good) => {
      if (choosing === mine) {
        choosing = undefined;
        if (!good) picked = undefined;
      }
      update();
      return good;
    });
    choosing = mine;
    update();
    return mine.then(() => {});
  }

  async function ensureDraft() {
    if (draftId) return draftId;
    opening ??= newId();
    save();
    creating ??= client.call("chat.open", { kind: "normal", draft: true }, opening);
    const pending = creating;
    const answer = await pending;
    if (creating === pending) creating = undefined;
    if (!answer.ok) {
      if (answer.problems.some(({ code }) => code === "not_found")) opening = undefined;
      problems = answer.problems;
      save();
      return;
    }
    if (closed) return;
    if (draftId !== answer.value.id) {
      draftId = answer.value.id;
      watchConversation(draftId);
      save();
    }
    return draftId;
  }

  /**
   * Safe to repeat. Only a sure "no" takes back what "Edit" put into the box; without an answer the
   * message may be here or there.
   */
  function finishEdit() {
    finishing ??= (async () => {
      if (!editing || !id) return ok(null);
      const { request, message, text: added, files: ids } = editing;
      const result = await ask(() =>
        client.call("chat.pending", { id, message, action: "edit" }, request),
      );
      if (!result.ok && result.problems[0]?.code === "unavailable") return result;
      editing = undefined;
      if (!result.ok) {
        if (text.startsWith(added)) text = text.slice(added.length);
        files = files.filter(({ id }) => !id || !ids.includes(id));
      }
      save();
      if (unchecked) checkConversation();
      return result;
    })().finally(() => {
      finishing = undefined;
    });
    return finishing;
  }

  return {
    now: state.now,
    changed: state.changed,
    close() {
      closed = true;
      for (const { stop } of files) stop?.();
      for (const stop of off) stop();
      usageOff();
      watchConversation(undefined);
      status.close();
      settings.close();
    },
    type(value) {
      text = value;
      askStop = false;
      if (paste && !text.includes(paste)) paste = "";
      save();
    },
    secretConversation: () => (id ? Promise.resolve(id) : ensureDraft()),
    pasted(value) {
      paste = value.length > LONG_PASTE ? value.replace(/\r\n?/g, "\n") : "";
      update();
    },
    pasteAsFile() {
      if (!paste) return;
      const bytes = paste;
      const at = text.lastIndexOf(bytes);
      const before = files.length;
      add([{ name: "pasted text.txt", size: utf8Length(bytes), picture: false, bytes }]);
      if (files.length === before) return;
      if (at >= 0) text = text.slice(0, at) + text.slice(at + bytes.length);
      paste = "";
      save();
    },
    add,
    refuse(text) {
      problems = refuse("invalid", text).problems;
      update();
    },
    again: begin,
    drop(key) {
      const file = files.find((one) => one.key === key);
      file?.stop?.();
      files = files.filter((one) => one.key !== key);
      problems = [];
      save();
      // If this doesn't arrive, the server deletes it after a day.
      if (file?.id) void client.call("chat.drop_file", { id: file.id });
    },
    async send(now) {
      if (!state.now().canSend) return;
      const what = { text, files: files.flatMap(({ id }) => id ?? []) };
      const model = modelNow();
      const choice = model && parsedChoice(model);
      if (!choice) return;
      going = true;
      update();
      try {
        // The model that was just pressed counts for this message, so without it nothing goes.
        if ((await choosing) === false) return;
        // Sent before the server let go of the old message, its text could arrive twice.
        if (editing && !(await finishEdit()).ok) return;
        const repeated =
          sending && sending.text === what.text && sending.files.join() === what.files.join();
        const mine: Sending = {
          ...what,
          request: repeated && sending ? sending.request : newId(),
          choice: (repeated && sending?.choice) || choice,
        };
        sending = mine;
        paste = "";
        save();
        const submit = (to: ConversationId) =>
          ask(() =>
            client.call(
              "chat.send",
              {
                to,
                text: mine.text,
                choice: mine.choice,
                ...(mine.files.length && { files: mine.files }),
                ...(now && { now }),
              },
              mine.request,
            ),
          );
        const to = id ?? (await ensureDraft());
        if (!to || closed) return;
        const result = await submit(to);
        if (result.ok) finishSent(to, mine);
        else if (!id && result.problems.some(({ code }) => code === "not_found")) {
          expiredDraft();
          if (mine.files.length || closed) return;
          sending = mine;
          const fresh = await ensureDraft();
          if (fresh && !closed && (await submit(fresh)).ok) finishSent(fresh, mine);
        }
      } finally {
        going = false;
        const latest = conversation?.now();
        if (!closed && latest?.is === "ready" && !latest.old) reconcileSent(latest.value);
        if (
          !id &&
          latest?.is === "failed" &&
          latest.problems.some(({ code }) => code === "not_found")
        )
          expiredDraft();
        update();
      }
    },
    /** Never waits for a message that is still being sent. */
    async stop() {
      if (!id || stopping) return;
      stopping = true;
      askStop = false;
      try {
        await ask(() => client.call("chat.stop_turn", { id }));
      } finally {
        stopping = false;
        update();
      }
    },
    escape() {
      if (menu) this.openMenu(false);
      else if (state.now().button !== "stop") return false;
      else if (askStop) void this.stop();
      else {
        askStop = true;
        update();
      }
      return true;
    },
    async pending(message: Message, action) {
      if (!id) return;
      if (action !== "edit")
        return void (await ask(() =>
          client.call("chat.pending", { id, message: message.id, action }),
        ));
      if (editing && !(await finishEdit()).ok) return;
      const back = message.files ?? [];
      const all: { size: number }[] = [...files];
      for (const file of back) {
        const problem = chatFileProblem({ ...file, picture: !!file.picture }, all);
        if (problem) return this.refuse(`${problem} Remove some from the box first.`);
        all.push(file);
      }
      const old = message.parts
        .flatMap((part) => (part.is === "text" ? [part.markdown] : []))
        .join("\n\n");
      const added = old.trim() && text.trim() ? `${old}\n\n` : old;
      // Kept here first, so that nothing is lost if this page ends now.
      text = added + text;
      files = [...back.map(kept), ...files];
      editing = {
        request: newId(),
        message: message.id,
        text: added,
        files: back.map(({ id }) => id),
      };
      save();
      await finishEdit();
    },
    openMenu(show) {
      menu = show;
      if (!show)
        for (const [agent, models] of choices) if (models.is === "failed") choices.delete(agent);
      checkSettings();
    },
    choose(choice: ModelChoice) {
      const parsed = parsedChoice(choice);
      if (!parsed) return Promise.resolve();
      const { agent, model } = parsed;
      const effort = choice.effort;
      const offered = choices.get(agent);
      const fromLogin = setup()?.agents.find((item) => item.agent === agent)?.defaultModel;
      const name =
        (offered?.is === "ready" && offered.value.find(({ id }) => id === model)?.name) ||
        (fromLogin?.model === model ? fromLogin.name : model);
      const named = { agent, model, name, ...(effort && { effort }) };
      if (!id) {
        selection = named;
        save();
      } else picked = { model: named, instead: same(open()?.model) };
      return chosen(async () => {
        if (id && !(await ask(() => client.call("chat.choose", { id, choice: parsed }))).ok)
          return false;
        const kept = setup()?.preferences?.[chatPreferenceKey(parsed)];
        if (kept?.effort !== effort)
          await ask(() => client.call("chat.preference", { choice: parsed }));
        return true;
      });
    },
    async favorite(choice, favorite) {
      const parsed = parsedChoice(choice);
      if (parsed) await ask(() => client.call("chat.preference", { choice: parsed, favorite }));
    },
    async accept({ login, candidate }, accept) {
      if (login && candidate)
        await ask(() => client.call("agent.accept", { login, candidate, accept }));
    },
    async signIn(agent) {
      const view = settings.now();
      const found =
        view.is === "ready" ? view.value.agents.find((one) => one.agent === agent) : undefined;
      if (!found) return;
      const result = await ask(() =>
        client.call("agent.sign_in", { agent: found.agent, login: found.login, main: true }),
      );
      return result.ok ? result.value.terminal : undefined;
    },
  };
}
