// For the tests of this folder: one run in a world, with short words for what the owner does.
import type { AttemptState, ButtonName, ExecutionId } from "@runvo/core";
import type { Turn } from "@runvo/fakes";
import type { Backend, Clock, Vault } from "@runvo/ports";
import {
  addOwner,
  makeWorld,
  type Play,
  pipeline,
  request,
  savePipeline,
  who,
} from "../runs/world.test";

type Options = {
  think?: (heard: string[], step: string) => Turn;
  play?: Play;
  change?: (backend: Backend, clock: Clock) => Partial<Backend>;
  vault?: Vault;
  signedOut?: true;
  prepare?: (world: World) => void;
};

type World = ReturnType<typeof makeWorld>;

export async function story(
  steps: string[],
  { think, play, change, vault, signedOut, prepare }: Options = {},
) {
  const world = makeWorld(play, change, vault, think);
  addOwner(world);
  if (signedOut)
    world.store.change((tx) => {
      for (const { folder: _, account: __, ...row } of tx.table("logins").find()) {
        tx.table("logins").remove(row.id);
        tx.table("logins").add(row);
      }
    });
  let program = world.live();
  let asked = 0;
  const next = () => request(`request ${++asked}`);
  prepare?.(world);
  if (vault) {
    const saved = await program.services.connections["secret.save"](
      who,
      { name: "HIDDEN", value: "verylonghiddenvalue" },
      next(),
    );
    if (!saved.ok) throw new Error("not saved");
  }
  const id = await savePipeline(program, pipeline(...steps));
  world.boot(program);
  const started = await program.services.starts["start.now"](
    who,
    { pipeline: id, inputs: {} },
    next(),
  );
  if (!started.ok || !started.value.run) throw new Error(JSON.stringify(started));
  const run = started.value.run;
  const latest = (step = "one") => {
    const found = world.facts(run).attempts.findLast((attempt) => attempt.step === step);
    if (!found) throw new Error("no such step");
    return found;
  };
  const asks = () => world.store.read((tx) => tx.table("asks").find({ state: "open" })).reverse();
  return {
    world,
    run,
    next,
    latest,
    asks,
    services: () => program.services,
    async until(what: () => boolean, rounds = 600) {
      if (!(await world.pass(rounds, what)))
        throw new Error(
          `it didn't happen: ${JSON.stringify(world.facts(run).attempts.map(({ step, state, reason, agent }) => ({ step, state, reason, agent })))}`,
        );
    },
    async becomes(state: AttemptState, step = "one") {
      await this.until(() => latest(step).state === state);
    },
    async quiet() {
      await this.until(() => world.idle());
    },
    /** What a page shows. */
    async view() {
      const answer = await program.services.runs["run.get"](who, { id: run }, next());
      if (!answer.ok) throw new Error("no view");
      return answer.value;
    },
    async press(button: ButtonName, step?: string, sendAgain?: boolean) {
      return program.services.runs["run.press"](
        who,
        {
          id: run,
          button,
          basis: (await this.view()).basis,
          ...(step && { step }),
          ...(sendAgain !== undefined && { sendAgain }),
        },
        next(),
      );
    },
    async login() {
      const list = await program.services.agents["agent.list"](who, {}, next());
      const found = list.ok ? list.value.find((entry) => entry.agent === "claude") : undefined;
      if (!found) throw new Error("no login");
      return found;
    },
    /** Opens the terminal and signs in as somebody, or as nobody. */
    async signIn(account?: string) {
      const opened = await program.services.agents["agent.sign_in"](
        who,
        { agent: "claude" },
        next(),
      );
      if (!opened.ok) throw new Error(JSON.stringify(opened));
      world.logins.signIn(opened.value.terminal as ExecutionId, account);
      return opened.value.terminal;
    },
    heard: () => [...world.cli.conversations.values()],
    launches: () =>
      [...world.runner.executions.values()].filter(({ spec }) => spec.kind === "agent"),
    async restart() {
      program.dead = true;
      program = world.live();
      world.boot(program);
    },
  };
}

export const answered = (question: string, text: string) =>
  `You asked: ${question}\nAnswer: ${text}`;
