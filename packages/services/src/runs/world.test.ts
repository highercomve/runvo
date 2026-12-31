// For the tests of this folder: a server that can be killed at any point, and a runner, a disk and
// an owner that outlive it.
import {
  type Caller,
  type ExecutionId,
  type LoginId,
  onPoint,
  type RequestId,
  type RunFacts,
  type RunId,
  type UserId,
} from "@runvo/core";
import {
  fakeAgent,
  fakeAgents,
  fakeBackend,
  fakeClock,
  fakeFiles,
  fakeLogins,
  fakeLogs,
  fakeStore,
} from "@runvo/fakes";
import type { AgentCatalog, Backend, Clock, Ports, Store, Vault } from "@runvo/ports";
import { makeServices } from "..";
import type { Services } from "../interfaces";

export const who: Caller = {
  actor: { user: "01890000-0000-7000-8000-000000000009" as UserId },
  entry: "app",
};

export const request = (name: string) => name as RequestId;

export const pipeline = (...steps: string[]) =>
  `version: 1\nname: Build\nsteps:\n${steps.join("")}`;

export const script = (id: string, more = "") =>
  `  - id: ${id}\n    type: script\n    image: alpine:3\n    run: ./${id}.sh\n${more}`;

type Ending = Parameters<ReturnType<typeof fakeBackend>["end"]>[1];
/** What a script does the nth time it is started. "never": it goes on until it is stopped. */
export type Play = (step: string, time: number) => Ending | "never";
const forever = new Promise<never>(() => {});
onPoint(() => {});

export const LOGIN = "01890000-0000-7000-8000-00000000000a" as LoginId;

export const agent = (id: string, more = "") =>
  `  - id: ${id}\n    type: agent\n    agent: claude\n    prompt: Do ${id}.\n${more}`;

/**
 * `think`: what the agent does with what it hears. By default it is signed in and does its work in
 * one turn.
 */
export function makeWorld(
  play?: Play,
  change?: (backend: Backend, clock: Clock) => Partial<Backend>,
  vault?: Vault,
  think?: Parameters<typeof fakeAgent>[1],
  catalog?: AgentCatalog,
) {
  const store = fakeStore();
  const world = makeWorldOnStore(store, play, change, vault, think, catalog);
  const idle = () =>
    store
      .everything()
      .jobs.every(
        ({ job, notBefore }) =>
          job.do === "expire_resume" ||
          (["tidy_up", "agent_time", "ask_models"].includes(job.do) &&
            (notBefore ?? 0) > world.clock.now()),
      );
  return { ...world, idle };
}

export function makeWorldOnStore<S extends Store>(
  store: S,
  play: Play = (step) => ({ success: true, output: `from ${step}` }),
  change: (backend: Backend, clock: Clock) => Partial<Backend> = () => ({}),
  vault?: Vault,
  think: Parameters<typeof fakeAgent>[1] = () => ({}),
  catalog = fakeAgents,
) {
  const disk = { store, logs: fakeLogs(), files: fakeFiles(), clock: fakeClock() };
  const runner = fakeBackend();
  const logins = fakeLogins(runner, disk.clock);
  const cli = fakeAgent(runner, think);
  logins.current.set(LOGIN, "folder of before");
  disk.store.change((tx) =>
    tx
      .table("logins")
      .add({ id: LOGIN, agent: "claude", folder: "folder of before", account: "me@example.com" }),
  );
  const own: Partial<Backend> = { ...logins.requests, ...change(runner, disk.clock) };
  const backend = new Proxy(runner, {
    get: (target, name) => Reflect.get(own, name) ?? Reflect.get(target, name),
  }) as typeof runner;
  const age = new Map<ExecutionId, number>();
  const problems: string[] = [];

  /**
   * A program on that disk. It dies at the given point: before or after a request, or after a
   * transaction or a write to a log.
   */
  function live(killedAt = Number.POSITIVE_INFINITY) {
    const program = { points: 0, dead: false, services: undefined as unknown as Services };
    const point = () => {
      program.dead ||= ++program.points >= killedAt;
      return program.dead;
    };

    const mortal = <T extends object>(outside: T, names: string[]): T =>
      new Proxy(outside, {
        get(target, name) {
          const work: unknown = Reflect.get(target, name);
          if (typeof work !== "function") return work;
          if (!names.includes(String(name)))
            return (...what: unknown[]) => (program.dead ? forever : work(...what));
          return async (...what: unknown[]) => {
            if (program.dead || point()) return forever;
            const answer = await work(...what);
            return program.dead || point() ? forever : answer;
          };
        },
      });
    const { store, clock } = disk;
    const ports: Ports = {
      store: {
        ...store,
        change(work) {
          if (program.dead) throw new Error("dead");
          const answer = store.change(work);
          if (point()) throw new Error("killed");
          return answer;
        },
        read(work) {
          if (program.dead) throw new Error("dead");
          return store.read(work);
        },
        saved: (tell) => store.saved((upTo) => void (program.dead || tell(upTo))),
      },
      clock: {
        ...clock,
        after: (milliseconds, work) =>
          clock.after(milliseconds, () => void (program.dead || work())),
      },
      logs: mortal(disk.logs, ["create", "append", "confirm", "compare"]),
      files: mortal(disk.files, ["save"]),
      backend: mortal(backend, [
        "launch",
        "stop",
        "raise_epoch",
        "collect",
        "publish",
        "take_back",
        "cleanup",
        "inspect",
        "prepare_image",
        "set_allowed_images",
        "connect_shim",
        "use_login",
        "clean_login",
        "auth_session",
      ]),
      agents: catalog,
      ...(vault && { vault }),
    };
    program.services = makeServices(ports);
    return program;
  }

  function scriptsGoOn() {
    const alive = [...runner.executions.values()].filter(({ facts }) => facts.state === "running");
    if (new Set(alive.map(({ spec }) => spec.owner)).size < alive.length)
      problems.push("two of the same step at once");
    const runs = new Set(alive.map(({ spec }) => spec.run));
    const keys = disk.store.read((tx) =>
      [...runs].flatMap((run) => (run && tx.table("runs").get(run)?.queueKey) || []),
    );
    if (new Set(keys).size < keys.length) problems.push("two runs of one key at once");
    for (const { spec } of alive.filter(({ spec }) => spec.kind === "script")) {
      const step = spec.script?.slice(2, -3) ?? "";
      const seen = (age.get(spec.execution) ?? 0) + 1;
      age.set(spec.execution, seen);
      if (seen <= 3) runner.say(spec.execution, `${step} ${seen}`);
      const ending = play(
        step,
        launched(step).findIndex((entry) => entry.spec.execution === spec.execution) + 1,
      );
      if (seen === 4 && ending !== "never") runner.end(spec.execution, ending);
    }
  }

  const launched = (step: string) =>
    [...runner.executions.values()].filter(({ spec }) => spec.script === `./${step}.sh`);

  const boot = (program: ReturnType<typeof live>) =>
    void program.services.runs.reconcile().then(() => program.dead || program.services.runs.work());

  async function pass(
    rounds: number,
    until: () => boolean,
    each: () => Promise<void> | void = () => {},
  ): Promise<boolean> {
    for (let i = 0; i < rounds; i++) {
      for (let turn = 0; turn < 4; turn++) await new Promise((done) => setImmediate(done));
      await each();
      if (until()) return true;
      scriptsGoOn();
      cli.goOn();
      disk.clock.pass(250);
    }
    return false;
  }

  const facts = (run: RunId): RunFacts => {
    const row = disk.store.read((tx) => tx.table("runs").get(run));
    if (!row) throw new Error("no run");
    return row.facts;
  };
  const rows = () => disk.store.read((tx) => tx.table("executions").find()).reverse();

  /** Laws that hold in every world, whatever happened. */
  function broken(): string[] {
    const found = [...problems];
    const known = rows();
    for (const { spec, log, facts: end } of runner.executions.values()) {
      const row = known.find((entry) => entry.id === spec.execution);
      if (!row) found.push("the runner started something nobody knows");
      if (end.state === "over" && !row?.logOver)
        found.push(`the log of ${spec.script} isn't finished`);
      const saved = disk.logs.lines(spec.execution).map((line) => line.text);
      if (row?.logOver && !row.logMissing && saved.join() !== log.map((line) => line.text).join())
        found.push(`log of ${spec.script}: ${saved}`);
      if (row?.position !== saved.length) found.push("the saved position isn't the end of the log");
      const from = spec.files.from;
      if (
        from !== "empty" &&
        from !== "none" &&
        ![...runner.executions.values()].some(({ files }) => files === from)
      )
        found.push(`${spec.script} got files that weren't published`);
    }
    if (
      new Set(
        [...runner.executions.values()].map(({ spec }) => `${spec.attempt}/${spec.generation}`),
      ).size < runner.executions.size
    )
      found.push("an attempt was started twice");
    return found;
  }
  return { ...disk, runner, logins, cli, live, boot, pass, facts, rows, launched, broken };
}

/** Whoever answers questions must be a person of this installation. */
export const addOwner = ({ store }: Pick<Ports, "store">) =>
  store.change((tx) => {
    if ("user" in who.actor)
      tx.table("users").add({ id: who.actor.user, name: "Owner", secret: "", createdAt: 0 });
  });

/** Saves a pipeline in a new project and gives its id. */
export async function savePipeline({ services }: { services: Services }, yaml: string) {
  const project = await services.projects["project.save"](who, { name: "site" }, request("p"));
  if (!project.ok) throw new Error("no project");
  const saved = await services.pipelines["pipeline.save"](
    who,
    { project: project.value.id, yaml },
    request("s"),
  );
  if (!saved.ok) throw new Error(JSON.stringify(saved.problems));
  return saved.value.id;
}
