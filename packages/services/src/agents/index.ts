import type { AgentView } from "@runvo/api";
import { type AgentName, type LoginId, ok, refuse } from "@runvo/core";
import type { ReadTx, Row, Tx } from "@runvo/ports";
import { mainLogin, mainProvider } from "../chat/state";
import type { Agents, Make } from "../interfaces";
import { stopLearning } from "../knowledge/learner";
import { agentLimit, apply, learningSlots, mark, readyLogin, workingWith } from "../runs/change";
import { stopExplanation } from "../runs/explainer";
import { STANDBY_REFUSAL } from "../system/backup";
import { makeLines } from "./line";
import {
  askModels,
  askUsage,
  changeLogin,
  dropSignIn,
  ensureLogin,
  makeLoginJobs,
  openLoginTerminal,
  removeFolder,
  stopUsage,
} from "./logins";
import { makeModelLists } from "./modelLists";
import { makeSavedAgents } from "./saved";
import { agentStepsOf } from "./steps";

const ANSWER = 60_000;
const LOOK = 250;
const missing = () => refuse("not_found", "There is no such agent.");

export const makeAgents: Make<Agents> = (ports, all) => {
  const { store, backend, clock, agents } = ports;
  const lines = makeLines(ports);
  const nameOf = (agent: AgentName) => agents?.facts(agent).name ?? agent;
  /** Terminals that are being opened, so that two pages get the same one. */
  const opening = new Map<LoginId, ReturnType<Agents["agent.sign_in"]>>();

  /** The steps that have the folder of this login. */
  const workingOn = (tx: ReadTx, login: Row<"logins">) =>
    workingWith(tx, login.agent).filter((row) => row.login?.id === login.id);

  function view(tx: ReadTx, login: Row<"logins">): AgentView {
    const working = workingOn(tx, login);
    const step = login.signIn?.step;
    return {
      login: login.id,
      agent: login.agent,
      name: nameOf(login.agent),
      ...(login.account && { account: login.account }),
      state:
        step === "accept"
          ? "other_account"
          : step === "asking" || step === "use"
            ? "checking"
            : (login.main ? login.folder && !login.expired : readyLogin(tx, login.agent))
              ? "ready"
              : "signed_out",
      ...(login.signIn?.step === "accept" && {
        newAccount: login.signIn.account ?? "an unknown account",
        candidate: login.signIn.execution,
      }),
      ...(login.problem && { problem: login.problem }),
      slots: login.main ? 2 : agentLimit(tx),
      working: login.main
        ? tx
            .table("conversations")
            .find()
            .filter(({ box }) => box?.login === login.id).length
        : working.length + learningSlots(tx, login.agent),
      workingOn: working.map(({ run, step: name }) => ({
        run,
        name: tx.table("runs").get(run)?.facts.compiled.pipeline.name ?? "",
        step: name,
      })),
    };
  }

  /** Steps that work with it stop. What waits, waits for the next sign-in. */
  function stopSteps(tx: Tx, login: Row<"logins">) {
    stopLearning(tx, clock, `You signed out of ${nameOf(login.agent)}.`, { agent: login.agent });
    for (const row of workingOn(tx, login)) {
      if (row.explanation) {
        stopExplanation(tx, clock, row);
        continue;
      }
      const { run, attempt: id } = row;
      const attempt = tx
        .table("runs")
        .get(run)
        ?.facts.attempts.find((entry) => entry.id === id);
      if (attempt)
        apply(tx, clock, run, {
          is: "agent",
          attempt: attempt.id,
          event: {
            is: "end",
            ending: { state: "stopped", reason: `You signed out of ${nameOf(login.agent)}.` },
          },
        });
    }
  }

  /** Until the CLI has answered, or was asked in vain. The page waits that long for the list. */
  async function newModels({ id, modelsAt }: Row<"logins">) {
    let began = false;
    for (const until = clock.now() + ANSWER; clock.now() < until; ) {
      const now = store.read((tx) => tx.table("logins").get(id));
      if (
        !now ||
        now.modelsAt !== modelsAt ||
        (!now.asking && (began || now.signIn?.step === "asking" || now.signIn?.step === "use"))
      )
        return;
      began ||= now.asking !== undefined;
      await new Promise<void>((done) => void clock.after(LOOK, done));
    }
  }

  async function open(login: Row<"logins">): ReturnType<Agents["agent.sign_in"]> {
    if (!agents) return missing();
    const { loginCommand, hosts } = agents.facts(login.agent);
    return openLoginTerminal(
      { store, backend },
      login.id,
      {
        login: login.id,
        agent: login.agent,
        command: loginCommand,
        hosts: hosts.signIn,
        ...(login.main && { main: true }),
      },
      (tx, signIn) => {
        // One that waited for "is this the right account?" is given up by signing in again.
        const before = tx.table("logins").get(login.id)?.signIn;
        if (before) dropSignIn(tx, clock, login.id, before);
        changeLogin(tx, clock, login.id, { signIn, usageAsk: undefined });
        tx.jobs.add({ key: `sign_in:${login.id}`, job: { do: "sign_in", login: login.id } });
        return ok({ terminal: signIn.execution });
      },
    );
  }

  return {
    ...lines,
    ...makeSavedAgents(ports, all),
    ...makeModelLists(ports, all),
    check: (compiled) => agentStepsOf(compiled, agents),
    async rest() {
      const waiting = store.change((tx) => {
        const rows = tx.table("executions").find({ logOver: false });
        return rows.filter((row) => {
          const agent = tx
            .table("runs")
            .get(row.run)
            ?.facts.attempts.find((entry) => entry.id === row.attempt)?.agent;
          const idle =
            row.agent !== undefined &&
            agent?.box === "ready" &&
            !agent.active &&
            !agent.command &&
            !agent.ending &&
            agent.waits.length > 0;
          if (idle) mark(tx, row.id, { stopReason: "stopped" });
          return idle;
        });
      });
      for (const { id } of waiting) await backend.stop(id, "stopped");
    },
    perform: makeLoginJobs(ports, all, (id) => opening.has(id)),
    terminal(id) {
      if (all().system.locked() !== undefined || all().system.standby()) return undefined;
      const logins = store.read((tx) => tx.table("logins").find());
      return logins.find(({ signIn }) => signIn?.step === "terminal" && signIn.execution === id)
        ?.signIn?.execution;
    },
    stopSignIns: (tx) =>
      tx
        .table("logins")
        .find()
        .flatMap(({ id, signIn, usageAsk }) => {
          const stopping = usageAsk ? stopUsage(tx, clock, id, usageAsk) : [];
          if (signIn?.step === "terminal" || signIn?.step === "asking") {
            dropSignIn(tx, clock, id, signIn, "The sign-in was stopped. Open it again.");
            stopping.push(signIn.folder);
          }
          return stopping;
        }),

    mainViews: () =>
      store.read((tx) =>
        (agents?.list() ?? []).filter(mainProvider).map((agent) => {
          const login = mainLogin(tx, agent);
          return login
            ? view(tx, login)
            : {
                agent,
                name: nameOf(agent),
                state: "signed_out",
                slots: 2,
                working: 0,
                workingOn: [],
              };
        }),
      ),
    async "agent.list"() {
      const names = agents?.list() ?? [];
      const known = store.read((tx) => tx.table("logins").find());
      if (names.some((agent) => !known.some((login) => login.agent === agent && !login.main)))
        store.change((tx) => void names.map((agent) => ensureLogin(tx, clock, agent)));
      return ok(
        store.read((tx) => {
          const logins = tx.table("logins").find();
          return names
            .flatMap((agent) => logins.filter((login) => login.agent === agent && !login.main))
            .map((login) => view(tx, login));
        }),
      );
    },
    async "agent.refresh_usage"(_who, { login: id, refresh }) {
      return store.change((tx) => {
        if (!tx.table("logins").get(id)) return missing();
        if (
          agents &&
          !opening.has(id) &&
          all().system.locked() === undefined &&
          !all().system.standby()
        )
          askUsage(tx, clock, id, refresh);
        return ok(null);
      });
    },
    async "agent.usage"(_who, { login: id }) {
      const row = store.read((tx) => tx.table("logins").get(id));
      if (!row) return missing();
      const now = clock.now();
      return ok({
        windows:
          row.usage?.windows.map(({ used, ...window }) => ({
            ...window,
            ...(window.resetsAt === undefined || window.resetsAt > now ? { used } : {}),
          })) ?? [],
        at: row.usage?.at,
        checking: row.folder !== undefined && row.usageAsk !== undefined && !row.usageAsk.stopping,
        failed: row.usageFailedAt !== undefined,
      });
    },
    async "agent.choices"(who, { login: id, askAgain }) {
      const login = store.read((tx) => tx.table("logins").get(id));
      if (!login) return missing();
      const ready = login.folder !== undefined && !login.expired;
      if (
        who.entry !== "main_agent" &&
        ready &&
        login.signIn?.step !== "asking" &&
        login.signIn?.step !== "use" &&
        (askAgain || !login.models)
      ) {
        store.change((tx) => askModels(tx, id));
        await newModels(login);
      }
      const { models, modelsAt } = store.read((tx) => tx.table("logins").get(id)) ?? login;
      if (models && modelsAt !== undefined) return ok({ models, at: modelsAt });
      return refuse(
        "unavailable",
        ready
          ? `${nameOf(login.agent)} didn't say which models it offers. Ask again.`
          : `Sign in to ${nameOf(login.agent)} first.`,
      );
    },
    async "agent.sign_in"(_who, { agent, login: id, main }) {
      if ((main && !mainProvider(agent)) || !agents?.list().includes(agent)) return missing();
      if (all().system.standby()) return refuse("paused", STANDBY_REFUSAL);
      const login = store.change((tx) => ensureLogin(tx, clock, agent, main));
      if (id && id !== login.id) return missing();
      const { signIn } = login;
      if (signIn?.step === "terminal") return ok({ terminal: signIn.execution });
      if (signIn && signIn.step !== "accept")
        return refuse("changed_meanwhile", "Runvo is checking the sign-in. Wait a moment.");
      if (login.usageAsk?.started || login.asking)
        return refuse("changed_meanwhile", "Runvo is asking the CLI. Wait a moment.");
      const answer = opening.get(login.id) ?? open(login).finally(() => opening.delete(login.id));
      opening.set(login.id, answer);
      return answer;
    },
    async "agent.accept"(_who, { login: id, candidate, accept }) {
      return store.change((tx) => {
        const login = tx.table("logins").get(id);
        if (!login) return missing();
        if (login.signIn && login.signIn.execution !== candidate)
          return refuse(
            "changed_meanwhile",
            "This sign-in was replaced by a newer one. Look at the account again.",
          );
        if (login.signIn?.step !== "accept")
          return refuse("changed_meanwhile", "Nothing waits for this decision any more.");
        if (accept) {
          changeLogin(tx, clock, id, { signIn: { ...login.signIn, step: "use" } });
          tx.jobs.add({ key: `sign_in:${id}`, job: { do: "sign_in", login: id } });
        } else dropSignIn(tx, clock, id, login.signIn);
        return ok(null);
      });
    },
    async "agent.sign_out"(_who, { login: id }) {
      return store.change((tx) => {
        const login = tx.table("logins").get(id);
        if (!login) return missing();
        const { folder, signIn, asking, madeBy, usageAsk } = login;
        if (signIn) dropSignIn(tx, clock, id, signIn);
        changeLogin(tx, clock, id, {
          folder: undefined,
          madeBy: undefined,
          connectedAt: undefined,
          expired: undefined,
          problem: undefined,
          usage: undefined,
          usageFailedAt: undefined,
          usageAsk: usageAsk?.started ? usageAsk : undefined,
        });
        if (!login.main) stopSteps(tx, login);
        if (folder !== undefined)
          removeFolder(
            tx,
            id,
            folder,
            [madeBy, asking, usageAsk?.started ? usageAsk.execution : undefined],
            login.main,
          );
        return ok(null);
      });
    },
  };
};
