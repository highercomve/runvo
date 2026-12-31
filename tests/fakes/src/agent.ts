import {
  type AgentSpoolEvent,
  type AskId,
  type ExecutionId,
  id,
  type LoginId,
  ok,
  refuse,
} from "@runvo/core";
import type { AgentCatalog, Backend, Terminal } from "@runvo/ports";
import type { ExecutionFacts } from "@runvo/protocol";
import type { fakeBackend } from "./backend";

type Runner = ReturnType<typeof fakeBackend>;
type Launch = Parameters<Backend["launch"]>[0];
type How = Extract<AgentSpoolEvent, { is: "turn_ended" }>["how"];

/** The test CLIs. Their answers are one line of JSON. */
export const fakeAgents: AgentCatalog = {
  list: () => ["claude", "codex"],
  facts: (agent) => ({
    name: agent === "claude" ? "Claude Code" : agent === "codex" ? "Codex" : "Antigravity",
    hosts: { run: [`api.${agent}.example`], signIn: [`login.${agent}.example`] },
    loginCommand: [agent, "login"],
    sharedLogin: true,
  }),
  models: (agent) => ({
    command: [agent, "models"],
    read: (text) =>
      text.startsWith("[")
        ? ok(JSON.parse(text))
        : refuse("unavailable", "It didn't say which models it has."),
  }),
  usage: (agent) => ({
    command: [agent, "usage"],
    read: (text) =>
      text.startsWith("[")
        ? ok(JSON.parse(text))
        : refuse("unavailable", "This CLI didn't say what is left."),
  }),
  account: (agent) => ({
    command: [agent, "status"],
    read: (text) =>
      text.startsWith("{")
        ? ok(JSON.parse(text))
        : refuse("unavailable", "It didn't say who is signed in."),
  }),
};

/**
 * What the agent does in the turn that a message begins. Everything it asks is asked in that turn.
 */
export type Turn = {
  asks?: string[];
  /** It waits for the decision in the middle of the turn. */
  permission?: string;
  how?: How;
  says?: string;
  /** Titles of finished calls. */
  calls?: (string | { title: string; input?: unknown; result?: unknown })[];
  /** Milliseconds of work in each turn. */
  worked?: number;
  /** The container dies in the middle of it. */
  dies?: true;
  /** It works until the test ends it. */
  holds?: true;
};

const uuid = (text: string) =>
  `01890000-0000-7000-9000-${Bun.hash(text).toString(16).slice(0, 12).padStart(12, "0")}`;

/** The id under which the agent asks this. */
export const askIdOf = (text: string): AskId => id<"ask">().parse(uuid(text));

/**
 * A CLI behind the shim of every agent execution. Its conversations outlive the containers, as the
 * session files do. `heard`: what this conversation got so far, the newest last.
 */
export function fakeAgent(
  runner: Runner,
  think: (heard: string[], step: string, launch: Launch) => Turn,
) {
  const conversations = new Map<string, string[]>();
  const works = new Map<
    ExecutionId,
    {
      session: string;
      done: number;
      turn: number;
      says: string;
      calls: number;
      waits?: { ask: AskId; turn: Turn };
    }
  >();
  const calls = { total: 0, open: [], failed: [] };
  let made = 0;

  function go(execution: ExecutionId, shim: NonNullable<ReturnType<Runner["shims"]["get"]>>) {
    const found = runner.executions.get(execution);
    if (found?.facts.state !== "running" || !found.spec.agent) return;
    const step = found.spec.owner.split("/")[1] ?? "";
    let work = works.get(execution);
    if (!work) {
      work = {
        session: found.spec.agent.session ?? `session ${++made}`,
        done: 0,
        turn: 0,
        says: "",
        calls: 0,
      };
      works.set(execution, work);
      if (!conversations.has(work.session)) conversations.set(work.session, []);
      shim.emit({ is: "ready", session: work.session, model: found.spec.agent.model ?? "best" });
    }
    const heard = conversations.get(work.session) ?? [];
    const endTurn = ({
      how = "normal",
      says = `turn ${heard.length}`,
      calls: titles = [],
      worked = 0,
    }: Turn) => {
      for (const item of titles) {
        const call = typeof item === "string" ? { title: item } : item;
        shim.emit({
          is: "activity",
          activity: {
            id: `${call.title}-${++made}`,
            kind: "command",
            status: "done",
            begin: 0,
            ...call,
          },
        });
      }
      if (work) work.says = says;
      if (work) work.calls += titles.length;
      shim.emit({
        is: "turn_ended",
        turn: work?.turn ?? 0,
        how,
        text: says,
        calls: { ...calls, total: titles.length },
        used: { calls: work?.calls ?? 0, milliseconds: worked * (work?.turn ?? 0) },
      });
      if (how === "timeout") runner.end(execution, { success: false });
    };
    for (; work.done < shim.commands.length; work.done++) {
      const command = shim.commands[work.done];
      if (command?.do === "message") {
        shim.emit({ is: "turn_began", turn: ++work.turn, message: command.id });
        heard.push(command.text);
        const turn = think([...heard], step, found.spec);
        for (const text of turn.asks ?? [])
          shim.emit({ is: "asks", ask: askIdOf(text), kind: "question", text });
        if (turn.dies) return runner.end(execution, "unknown");
        if (turn.holds) continue;
        if (turn.permission) {
          work.waits = { ask: askIdOf(turn.permission), turn };
          shim.emit({ is: "asks", ask: work.waits.ask, kind: "permission", text: turn.permission });
        } else endTurn(turn);
      }
      if (command?.do === "decide" && work.waits?.ask === command.ask) {
        const { ask, turn } = work.waits;
        work.waits = undefined;
        heard.push(command.allow ? "allowed" : "denied");
        shim.emit({ is: "settled", ask });
        endTurn(turn);
      }
      if (command?.do === "finish" && command.turn === work.turn)
        return shim.emit({ is: "finished", output: work.says });
    }
  }
  return {
    /** Every conversation, with all that it was ever told. */
    conversations,
    goOn() {
      for (const [execution, shim] of runner.shims) go(execution, shim);
    },
  };
}

/** The runner's side of logins: terminals, folders and the short questions to a CLI. */
export function fakeLogins(runner: Runner, clock: { newId(): string }) {
  const terminals = new Map<
    ExecutionId,
    { login: LoginId; folder: string; facts: ExecutionFacts; removed?: true; typed: string }
  >();
  /** Lets the open terminals see that their program has ended. */
  const wakes = new Set<() => void>();
  const current = new Map<LoginId, string>();
  const accounts = new Map<string, string>();
  const usage = new Map<string, string>([["claude", '[{"name":"Week","used":45,"counts":"all"}]']]);
  const models = new Map<string, string>([
    ["claude", '[{"id":"best","name":"Best","efforts":["high"]}]'],
  ]);
  const facts = (execution: ExecutionId): ExecutionFacts => ({
    execution,
    state: "running",
    log: 0,
    result: "none",
    spool: 0,
  });

  const over = (execution: ExecutionId, success: boolean) => {
    const found = terminals.get(execution);
    if (found?.facts.state === "running")
      found.facts = {
        ...found.facts,
        state: "over",
        log: "complete",
        ending: { known: true, success, endedBeforeSignal: true },
      };
    for (const wake of wakes) wake();
  };
  const requests: Partial<Backend> = {
    async auth_session(spec) {
      const { login } = spec;
      const open = [...terminals].find(
        ([, one]) => one.login === login && !one.removed && current.get(login) !== one.folder,
      );
      if (open) return ok({ execution: open[0], folder: open[1].folder });
      const execution = id<"execution">().parse(clock.newId());
      const folder =
        "main" in spec && spec.main ? `main/login/${execution}` : `folder-${terminals.size + 1}`;
      terminals.set(execution, { login, folder, facts: facts(execution), typed: "" });
      return ok({ execution, folder });
    },
    async use_login(login, folder) {
      if (![...terminals.values()].some((one) => one.folder === folder && !one.removed))
        throw new Error("This sign-in can't be used any more.");
      current.set(login, folder);
      return null;
    },
    async clean_login(login, folder) {
      for (const one of terminals.values())
        if (one.login === login && one.folder === folder && current.get(login) !== folder)
          one.removed = true;
      return null;
    },
    async open_terminal(execution): Promise<Terminal> {
      const found = terminals.get(execution);
      if (found?.facts.state !== "running")
        throw new Error("The sign-in terminal is no longer available.");
      let wake = () => {};
      const shown: Uint8Array[] = [new TextEncoder().encode("Open the page and paste the code. ")];
      let closed = false;
      wakes.add(() => wake());
      return {
        write(keys) {
          found.typed += new TextDecoder().decode(keys);
          shown.push(keys);
          wake();
        },
        resize(columns, rows) {
          found.typed += `[${columns}x${rows}]`;
        },
        output: (async function* () {
          while (!closed) {
            const piece = shown.shift();
            if (!piece && terminals.get(execution)?.facts.state !== "running") return;
            if (piece) yield piece;
            else await new Promise<void>((done) => (wake = done));
          }
        })(),
        close() {
          closed = true;
          wake();
        },
      };
    },
    inspect: async (execution) =>
      structuredClone(terminals.get(execution)?.facts) ?? runner.inspect(execution),
    async stop(execution, reason) {
      over(execution, false);
      return runner.stop(execution, reason);
    },
    async cleanup(execution, disposition, keep) {
      const found = terminals.get(execution);
      if (!found) return runner.cleanup(execution, disposition, keep);
      found.removed = true;
      return null;
    },
    async launch(spec) {
      const folder = spec.login?.folder;
      if (spec.login && folder !== undefined) {
        const made = [...terminals.values()].find((one) => one.folder === folder);
        if (
          ((spec.kind === "agent" || spec.kind === "main_agent") &&
            current.get(spec.login.id) !== folder) ||
          (made && (made.removed || made.facts.state !== "over"))
        )
          return { admitted: false, why: "login_changed", again: true };
      }
      const known = runner.executions.has(spec.execution);
      const answer = await runner.launch(spec);
      if (!known && answer.admitted && spec.ask && folder !== undefined) {
        const account = accounts.get(folder);
        const answers = spec.ask.command[1] === "usage" ? usage : models;
        runner.say(
          spec.execution,
          spec.kind === "ask_cli"
            ? (answers.get(spec.ask.agent) ?? "no")
            : JSON.stringify({ signedIn: account !== undefined, ...(account && { account }) }),
        );
        runner.end(spec.execution, { success: true });
      }
      return answer;
    },
  };
  return {
    requests,
    terminals,
    current,
    /** What each CLI prints when it is asked for its models. */
    models,
    usage,
    /** A person signs in as somebody, or leaves the terminal. */
    signIn(execution: ExecutionId, account?: string) {
      const found = terminals.get(execution);
      if (found && account !== undefined) accounts.set(found.folder, account);
      over(execution, account !== undefined);
    },
  };
}

export const fakeChatAgents: AgentCatalog = {
  ...fakeAgents,
  list: () => [...fakeAgents.list(), "agy"],
  facts: (agent) =>
    agent === "agy" ? { ...fakeAgents.facts(agent), name: "Antigravity" } : fakeAgents.facts(agent),
};
