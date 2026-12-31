import type { ChatModel, MainAgent, Message, OpenConversation } from "@runvo/api";
import type { Client, Loaded } from "@runvo/client";
import {
  type ConversationId,
  type LoginId,
  type ModelChoice,
  type Problem,
  type Result,
  refuse,
} from "@runvo/core";
import { box } from "./box";
import type { ChatScreen, Screen } from "./interfaces";
import { showHiddenChars } from "./text";

const sentence = (text: string) => text.slice(0, 1).toUpperCase() + text.slice(1);

export const modelText = ({ name, effort }: ChatModel) =>
  showHiddenChars(effort ? `${name} ${sentence(effort)}` : name);

const AGENTS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "Gemini (Antigravity)",
};

export const agentName = (agent: string) => AGENTS[agent] ?? agent;
export const chatPreferenceKey = ({ agent, model }: ModelChoice) => JSON.stringify([agent, model]);

/** What stands between two messages: another model, or a new session. */
export function chatNotes(
  before: ChatModel | undefined,
  { model, fresh }: Pick<Message, "model" | "fresh">,
): string[] {
  const changed =
    before &&
    model &&
    (before.agent !== model.agent ||
      before.model !== model.model ||
      before.effort !== model.effort);
  return [
    ...(changed ? [`Now ${modelText(model)}`] : []),
    ...(fresh
      ? [
          `${AGENTS[model?.agent ?? ""] ?? "The agent"} began a new session here, with the record of this conversation.`,
        ]
      : []),
  ];
}

function active(settings?: MainAgent) {
  return settings?.agents.find(({ agent }) => settings.choice?.agent === agent);
}

export function chatStatus(
  message: Message,
  { paused, crowded }: Pick<OpenConversation, "paused" | "crowded">,
) {
  switch (message.state) {
    case "waiting":
      return paused
        ? "Waiting for the pause to end"
        : crowded
          ? "Waiting for another conversation to finish"
          : "Waiting";
    case "not_sent":
      return "Not sent";
    case "running":
      return "Working";
    case "failed":
      return "Failed";
    case "interrupted":
      return "Interrupted";
    case "stopped":
      return "Stopped";
    default:
      return undefined;
  }
}

export function openChat(client: Client, id?: ConversationId, search?: string): ChatScreen {
  const list = client.watch("chat.list", search ? { search } : {});
  const detail = id ? client.watch("chat.get", { id }) : undefined;
  const settings = client.watch("chat.settings", {});
  let extra: import("@runvo/api").Conversation[] = [];
  let next: string | undefined;
  let pageLoaded = false;
  let busy = false;
  let confirmDelete = false;
  let problems: Problem[] = [];
  let readAt: number | undefined;
  let ahead = 0;
  function read() {
    const open = detail?.now();
    // Asked again, and not only added to: then its clock is as fresh as this moment.
    if (open?.is === "ready" && open.value.now !== readAt) {
      readAt = open.value.now;
      ahead = readAt - Date.now();
    }
    const chat = settings.now();
    const selection = chat.is === "ready" ? chat.value : undefined;
    const login = active(selection);
    const conversations = list.now();
    return {
      conversations:
        conversations.is === "ready" && pageLoaded
          ? {
              ...conversations,
              value: {
                items: [
                  ...conversations.value.items,
                  ...extra.filter(
                    ({ id }) => !conversations.value.items.some((item) => item.id === id),
                  ),
                ],
                next,
              },
            }
          : conversations,
      conversation: detail?.now(),
      setup:
        chat.is === "ready"
          ? !selection?.choice
            ? "Choose and sign in to the main agent on the Agents page."
            : login?.state !== "ready"
              ? "Sign in to the main agent on the Agents page."
              : selection.problem
          : undefined,
      busy,
      confirmDelete,
      problems,
      ahead,
    };
  }
  const state = box(read());
  const update = () => state.set(read());
  const stop = [list.changed(update), detail?.changed(update), settings.changed(update)];
  async function act<T>(call: () => Promise<Result<T>>) {
    if (busy) return;
    busy = true;
    problems = [];
    update();
    try {
      const result = await call();
      if (!result.ok) problems = result.problems;
      return result;
    } finally {
      busy = false;
      update();
    }
  }
  return {
    now: state.now,
    changed: state.changed,
    close() {
      for (const off of stop) off?.();
      list.close();
      detail?.close();
      settings.close();
    },
    whole: (message, activity) =>
      id
        ? client.call("chat.activity", { id, message, activity })
        : Promise.resolve(refuse("not_found", "This is no longer there.")),
    more() {
      const current = state.now().conversations;
      if (current.is !== "ready" || !current.value.next) return;
      void act(() =>
        client.call("chat.list", { next: current.value.next, ...(search && { search }) }),
      ).then((answer) => {
        if (!answer?.ok) return;
        pageLoaded = true;
        extra = [...extra, ...answer.value.items];
        next = answer.value.next;
        update();
      });
    },
    async rename(title) {
      if (!id) return false;
      return !!(await act(() => client.call("chat.rename", { id, title })))?.ok;
    },
    async pending(message, action) {
      if (id) await act(() => client.call("chat.pending", { id, message, action }));
    },
    async stop() {
      if (id) await act(() => client.call("chat.stop_turn", { id }));
    },
    askDelete(show) {
      confirmDelete = show;
      update();
    },
    async remove() {
      if (!id) return false;
      return !!(await act(() => client.call("chat.delete", { id })))?.ok;
    },
  };
}

type Choices = Loaded<{ models: import("@runvo/api").Choice[]; at: number }>;

export interface MainAgentScreen
  extends Screen<{
    settings: Loaded<MainAgent>;
    agent?: MainAgent["agents"][number];
    models?: Choices;
    model: string;
    effort: string;
    efforts: string[];
    busy: boolean;
    canSave: boolean;
    problems: Problem[];
  }> {
  choose(agent: string): void;
  model(model: string): void;
  effort(effort: string): void;
  signIn(): Promise<string | undefined>;
  signOut(): Promise<void>;
  accept(accept: boolean): Promise<void>;
  save(): Promise<void>;
  refresh(): void;
}

export function openMainAgent(client: Client): MainAgentScreen {
  const settings = client.watch("chat.settings", {});
  const choices = new Map<LoginId, Choices>();
  let selected: string | undefined;
  let model = "";
  let effort = "";
  let busy = false;
  let problems: Problem[] = [];
  const read = () => {
    const view = settings.now();
    const agent =
      view.is === "ready" ? view.value.agents.find(({ agent }) => agent === selected) : undefined;
    const models = agent?.login ? choices.get(agent.login) : undefined;
    const offered =
      models?.is === "ready" ? models.value.models.find(({ id }) => id === model) : undefined;
    return {
      settings: view,
      agent,
      models,
      model,
      effort,
      efforts: offered?.efforts ?? [],
      busy,
      canSave: !!offered && agent?.state === "ready",
      problems,
    };
  };
  const state = box(read());
  const update = () => state.set(read());
  let closed = false;
  async function load(login: LoginId, askAgain = false) {
    choices.set(login, { is: "loading" });
    update();
    const result = await client.call("agent.choices", { login, askAgain });
    if (closed) return;
    choices.set(
      login,
      result.ok
        ? { is: "ready", value: result.value, old: false }
        : { is: "failed", problems: result.problems },
    );
    update();
  }

  function readSettings() {
    const view = settings.now();
    if (view.is === "ready" && !selected && view.value.choice) {
      selected = view.value.choice.agent;
      model = view.value.choice.model;
      effort = view.value.choice.effort ?? "";
    }
    const agent = read().agent;
    if (agent?.login && agent.state === "ready" && !choices.has(agent.login))
      void load(agent.login);
    if (agent?.login && agent.state !== "ready") choices.delete(agent.login);
    update();
  }
  const unsubscribe = settings.changed(readSettings);
  readSettings();
  async function act<T>(call: () => Promise<Result<T>>) {
    if (busy) return;
    busy = true;
    problems = [];
    update();
    try {
      const result = await call();
      if (!result.ok) problems = result.problems;
      return result;
    } finally {
      busy = false;
      update();
    }
  }
  return {
    now: state.now,
    changed: state.changed,
    close() {
      closed = true;
      unsubscribe();
      settings.close();
    },
    choose(agent) {
      selected = agent;
      const view = settings.now();
      const saved =
        view.is === "ready" && view.value.choice?.agent === agent ? view.value.choice : undefined;
      model = saved?.model ?? "";
      effort = saved?.effort ?? "";
      readSettings();
    },
    model(value) {
      model = value;
      effort = "";
      update();
    },
    effort(value) {
      effort = value;
      update();
    },
    async signIn() {
      const agent = state.now().agent;
      if (!agent) return;
      const result = await act(() =>
        client.call("agent.sign_in", { agent: agent.agent, login: agent.login, main: true }),
      );
      if (result?.ok) return result.value.terminal;
    },
    async signOut() {
      const login = state.now().agent?.login;
      if (login) await act(() => client.call("agent.sign_out", { login }));
    },
    async accept(accept) {
      const agent = state.now().agent;
      if (!agent?.login || !agent.candidate) return;
      const { login, candidate } = agent;
      await act(() => client.call("agent.accept", { login, candidate, accept }));
    },
    async save() {
      const { agent, canSave } = state.now();
      if (
        !canSave ||
        !agent ||
        (agent.agent !== "claude" && agent.agent !== "codex" && agent.agent !== "agy")
      )
        return;
      const choice: ModelChoice & { agent: "claude" | "codex" | "agy" } = {
        agent: agent.agent,
        model,
        ...(effort && { effort }),
      };
      await act(() => client.call("chat.configure", choice));
    },
    refresh() {
      const login = state.now().agent?.login;
      if (login) void load(login, true);
    },
  };
}

export const chatTitle = (title: string) => showHiddenChars(title);
