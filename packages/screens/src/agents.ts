import type * as api from "@runvo/api";
import type { Client, Loaded, Watched } from "@runvo/client";
import type * as c from "@runvo/core";
import { ok } from "@runvo/core";
import { box } from "./box";
import type { Screen } from "./interfaces";

export type AgentChoicesState = Loaded<{ models: api.Choice[]; at: c.Time }>;

type ListEdit = { name: string; levels: c.ModelLevels; onLimit?: c.OnModelLimit; basedOn?: number };
type ListCard = { edit?: ListEdit; confirming?: boolean; busy?: boolean; problems?: c.Problem[] };

export function refreshStaleUsage(client: Client, login: c.LoginId) {
  void client.call("agent.refresh_usage", { login, refresh: "stale" });
}

export interface AgentsScreen
  extends Screen<{
    agents: Loaded<api.AgentView[]>;
    models: Record<string, AgentChoicesState>;
    lists: Loaded<c.ModelList[]>;
    listCards: ReadonlyMap<string | undefined, ListCard>;
    usage: Record<string, Loaded<api.AgentUsage>>;
    busyLogin?: c.LoginId;
    problems: c.Problem[];
  }> {
  editList(list?: c.ModelList): void;
  changeList(
    key: string | undefined,
    changes: Partial<Pick<ListEdit, "name" | "levels" | "onLimit">>,
  ): void;
  confirmListDelete(name: string): void;
  closeList(key: string | undefined): void;
  saveList(key?: string): Promise<void>;
  deleteList(name: string): Promise<boolean>;
  askUsage(login: c.LoginId): Promise<void>;
  loadModels(login: c.LoginId, askAgain?: boolean): Promise<void>;
  signIn(agent: c.AgentName, login?: c.LoginId): Promise<c.Result<{ terminal: string }>>;
  /** `candidate`: the sign-in that the page showed. */
  accept(login: c.LoginId, candidate: c.ExecutionId, accept: boolean): Promise<c.Result<null>>;
  signOut(login: c.LoginId): Promise<c.Result<null>>;
}

export function openAgents(client: Client): AgentsScreen {
  const watched = client.watch("agent.list", {});
  const lists = client.watch("agent.model_lists", {});
  const listCards = new Map<string | undefined, ListCard>();
  const models: Record<string, AgentChoicesState> = {};
  const usage = new Map<c.LoginId, { view: Watched<Loaded<api.AgentUsage>>; close: () => void }>();
  let busyLogin: c.LoginId | undefined;
  let problems: c.Problem[] = [];
  let closed = false;

  const readState = () => ({
    agents: watched.now(),
    models: { ...models },
    lists: lists.now(),
    listCards: new Map(listCards),
    usage: Object.fromEntries([...usage].map(([login, { view }]) => [login, view.now()])),
    ...(busyLogin !== undefined && { busyLogin }),
    problems,
  });

  const state = box(readState());
  const update = () => {
    if (!closed) state.set(readState());
  };

  const readAgents = () => {
    const view = watched.now();
    if (view.is === "ready") {
      for (const agent of view.value) {
        const signedIn = agent.state === "ready" || agent.state === "quota";
        const current = usage.get(agent.login);
        if (signedIn && !current) {
          const view = client.watch("agent.usage", { login: agent.login });
          const stop = view.changed(update);
          usage.set(agent.login, {
            view,
            close: () => {
              stop();
              view.close();
            },
          });
          refreshStaleUsage(client, agent.login);
        } else if (!signedIn && current) {
          current.close();
          usage.delete(agent.login);
        }
        if (signedIn && !(agent.login in models)) {
          void loadModels(agent.login, false);
        }
      }
    }
    update();
  };

  const loadModels = async (login: c.LoginId, askAgain = false) => {
    models[login] = { is: "loading" };
    update();
    const result = await client.call("agent.choices", {
      login,
      ...(askAgain && { askAgain: true }),
    });
    if (closed) return;
    models[login] = result.ok
      ? { is: "ready", value: result.value, old: false }
      : { is: "failed", problems: result.problems };
    update();
  };

  const setCard = (key: string | undefined, card?: ListCard) => {
    if (card) listCards.set(key, card);
    else listCards.delete(key);
    update();
  };

  const writeList = async (key: string | undefined, send: () => Promise<c.Result<unknown>>) => {
    const card = listCards.get(key);
    if (!card || card.busy) return false;
    setCard(key, { ...card, busy: true, problems: undefined });
    try {
      const result = await send();
      if (result.ok) {
        setCard(key);
        return true;
      }
      setCard(key, { ...card, problems: result.problems });
      return false;
    } finally {
      const pending = listCards.get(key);
      if (pending?.busy) setCard(key, card);
    }
  };
  const stopWatch = watched.changed(readAgents);
  const stopLists = lists.changed(update);
  readAgents();
  return {
    now: state.now,
    changed: state.changed,
    loadModels,
    editList(list) {
      setCard(list?.name, {
        edit: {
          name: list?.name ?? "",
          levels: list?.levels.filter((level) => level.length) ?? [],
          basedOn: list?.version,
          ...(list?.onLimit && { onLimit: list.onLimit }),
        },
      });
    },
    changeList(key, changes) {
      const card = listCards.get(key);
      if (card?.edit && !card.busy) setCard(key, { ...card, edit: { ...card.edit, ...changes } });
    },
    confirmListDelete(name) {
      setCard(name, { confirming: true });
    },
    closeList: (key) => setCard(key),
    async saveList(key) {
      const edit = listCards.get(key)?.edit;
      if (!edit || !edit.levels.length || !edit.name.trim()) return;
      await writeList(key, () =>
        client.call("agent.save_model_list", { ...edit, name: edit.name.trim() }),
      );
    },
    deleteList: (name) => writeList(name, () => client.call("agent.delete_model_list", { name })),
    async askUsage(login) {
      problems = [];
      const result = await client.call("agent.refresh_usage", { login, refresh: "now" });
      if (!result.ok) problems = result.problems;
      update();
    },
    async signIn(agent, login) {
      problems = [];
      busyLogin = login;
      update();
      try {
        const result = await client.call("agent.sign_in", { agent, ...(login && { login }) });
        if (!result.ok) problems = result.problems;
        return result;
      } finally {
        busyLogin = undefined;
        update();
      }
    },
    async accept(login, candidate, yes) {
      problems = [];
      busyLogin = login;
      update();
      try {
        const result = await client.call("agent.accept", { login, candidate, accept: yes });
        if (!result.ok) {
          problems = result.problems;
          return result;
        }
        return ok(null);
      } finally {
        busyLogin = undefined;
        update();
      }
    },
    async signOut(login) {
      problems = [];
      busyLogin = login;
      update();
      try {
        const result = await client.call("agent.sign_out", { login });
        if (!result.ok) {
          problems = result.problems;
          return result;
        }
        delete models[login];
        usage.get(login)?.close();
        usage.delete(login);
        return ok(null);
      } finally {
        busyLogin = undefined;
        update();
      }
    },
    close() {
      closed = true;
      for (const item of usage.values()) item.close();
      stopWatch();
      watched.close();
      stopLists();
      lists.close();
    },
  };
}
