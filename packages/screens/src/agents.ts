import type * as api from "@runvo/api";
import type { Client, Loaded } from "@runvo/client";
import type * as c from "@runvo/core";
import { ok } from "@runvo/core";
import { box } from "./box";
import type { Screen } from "./interfaces";

export type AgentChoicesState = Loaded<{ models: api.Choice[]; at: c.Time }>;

export interface AgentsScreen
  extends Screen<{
    agents: Loaded<api.AgentView[]>;
    models: Record<string, AgentChoicesState>;
    busyLogin?: c.LoginId;
    problems: c.Problem[];
  }> {
  loadModels(login: c.LoginId, askAgain?: boolean): Promise<void>;
  signIn(agent: c.AgentName, login?: c.LoginId): Promise<c.Result<{ terminal: string }>>;
  /** `candidate`: the sign-in that the page showed. */
  accept(login: c.LoginId, candidate: c.ExecutionId, accept: boolean): Promise<c.Result<null>>;
  signOut(login: c.LoginId): Promise<c.Result<null>>;
}

export function openAgents(client: Client): AgentsScreen {
  const watched = client.watch("agent.list", {});
  const models: Record<string, AgentChoicesState> = {};
  let busyLogin: c.LoginId | undefined;
  let problems: c.Problem[] = [];
  let closed = false;

  const readState = () => ({
    agents: watched.now(),
    models: { ...models },
    ...(busyLogin !== undefined && { busyLogin }),
    problems,
  });

  const state = box(readState());
  const update = () => {
    if (!closed) state.set(readState());
  };

  const stopWatch = watched.changed(() => {
    const view = watched.now();
    if (view.is === "ready") {
      for (const agent of view.value) {
        if (agent.state === "ready" && !(agent.login in models)) {
          void loadModels(agent.login, false);
        }
      }
    }
    update();
  });

  const loadModels = async (login: c.LoginId, askAgain = false) => {
    models[login] = { is: "loading" };
    update();
    const result = await client.call("agent.choices", { login, ...(askAgain && { askAgain: true }) });
    if (closed) return;
    models[login] = result.ok ? { is: "ready", value: result.value, old: false } : { is: "failed", problems: result.problems };
    update();
  };

  return {
    now: state.now,
    changed: state.changed,
    loadModels,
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
        return ok(null);
      } finally {
        busyLogin = undefined;
        update();
      }
    },
    close() {
      closed = true;
      stopWatch();
      watched.close();
    },
  };
}
