import type * as api from "@runvo/api";
import type { Client, Loaded, Watched } from "@runvo/client";
import type * as c from "@runvo/core";
import { ok } from "@runvo/core";
import { box } from "./box";
import type { Screen } from "./interfaces";

export type AgentChoicesState = Loaded<{ models: api.Choice[]; at: c.Time }>;

export interface AgentsScreen
  extends Screen<{
    agents: Loaded<api.AgentView[]>;
    models: Record<string, AgentChoicesState>;
    usage: Record<string, Loaded<api.AgentUsage>>;
    busyLogin?: c.LoginId;
    problems: c.Problem[];
  }> {
  askUsage(login: c.LoginId): Promise<void>;
  loadModels(login: c.LoginId, askAgain?: boolean): Promise<void>;
  signIn(agent: c.AgentName, login?: c.LoginId): Promise<c.Result<{ terminal: string }>>;
  /** `candidate`: the sign-in that the page showed. */
  accept(login: c.LoginId, candidate: c.ExecutionId, accept: boolean): Promise<c.Result<null>>;
  signOut(login: c.LoginId): Promise<c.Result<null>>;
}

export function openAgents(client: Client): AgentsScreen {
  const watched = client.watch("agent.list", {});
  const models: Record<string, AgentChoicesState> = {};
  const usage = new Map<c.LoginId, { view: Watched<Loaded<api.AgentUsage>>; close: () => void }>();
  let busyLogin: c.LoginId | undefined;
  let problems: c.Problem[] = [];
  let closed = false;

  const readState = () => ({
    agents: watched.now(),
    models: { ...models },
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
          void client.call("agent.refresh_usage", { login: agent.login, refresh: "stale" });
        } else if (!signedIn && current) {
          current.close();
          usage.delete(agent.login);
        }
        if (agent.state === "ready" && !(agent.login in models)) {
          void loadModels(agent.login, false);
        }
      }
    }
    update();
  };

  const loadModels = async (login: c.LoginId, askAgain = false) => {
    models[login] = { is: "loading" };
    update();
    const result = await client.call("agent.choices", { login, ...(askAgain && { askAgain: true }) });
    if (closed) return;
    models[login] = result.ok ? { is: "ready", value: result.value, old: false } : { is: "failed", problems: result.problems };
    update();
  };

  const stopWatch = watched.changed(readAgents);
  readAgents();
  return {
    now: state.now,
    changed: state.changed,
    loadModels,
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
    },
  };
}
