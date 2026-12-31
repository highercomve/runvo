import type { LiveEvent, Operations, RunView, StepView, Topic } from "@runvo/api";
import type { Client, Loaded, Session, Watched } from "@runvo/client";
import type { Action, Compiled, ExecutionId, Id, Problem, Result } from "@runvo/core";
import { refuse } from "@runvo/core";

/** A value that can be watched and set. */
export function box<T>(first: T): Watched<T> & { set(value: T): void } {
  let value = first;
  const listeners = new Set<() => void>();
  return {
    now: () => value,
    changed(tell) {
      listeners.add(tell);
      return () => void listeners.delete(tell);
    },
    set(next) {
      value = next;
      for (const tell of [...listeners]) tell();
    },
  };
}

type Answers = { [A in Action]?: (input: Operations[A]["in"]) => Result<Operations[A]["out"]> };

/**
 * A client without a server, for screens and pages. `tell` sends a live event and asks every open
 * view again.
 */
export function fakeClient(
  answers: Answers,
): Client & { asked: { action: Action; input: unknown }[]; tell(event: LiveEvent): void } {
  const asked: { action: Action; input: unknown }[] = [];
  const followers = new Set<(event: LiveEvent) => void>();
  const again = new Set<() => void>();
  const ask = <A extends Action>(
    action: A,
    input: Operations[A]["in"],
  ): Result<Operations[A]["out"]> =>
    answers[action]?.(input) ?? refuse("unavailable", `${action} isn't there yet.`);
  const state = box<ReturnType<Session["state"]["now"]>>("signed_in");
  return {
    asked,
    async call(action, input) {
      asked.push({ action, input });
      return ask(action, input);
    },
    watch<A extends Action>(action: A, input: Operations[A]["in"]) {
      const view = box<Loaded<Operations[A]["out"]>>({ is: "loading" });
      const load = () => {
        const result = ask(action, input);
        view.set(
          result.ok
            ? { is: "ready", value: result.value, old: false }
            : { is: "failed", problems: result.problems satisfies Problem[] },
        );
      };
      queueMicrotask(load);
      again.add(load);
      return { ...view, close: () => void again.delete(load) };
    },
    live: {
      follow(_topics: Topic[], got) {
        followers.add(got);
        return () => void followers.delete(got);
      },
      state: box("connected"),
    },
    transfers: {
      upload: () => ({
        answer: Promise.resolve(refuse("unavailable", "no upload here")),
        stop() {},
      }),
      download: async () => (async function* () {})(),
      downloadKnowledge: async () => (async function* () {})(),
      terminal: async () => {
        throw new Error("no terminal here");
      },
    },
    session: {
      state,
      async signIn(proof) {
        if ("password" in proof && proof.password === "wrong")
          return refuse("not_allowed", "That password isn't right.");
        state.set("signed_in");
        return { ok: true, value: null };
      },
      async signOut() {
        state.set("signed_out");
        return { ok: true, value: null };
      },
    },
    tell(event) {
      for (const got of followers) got(event);
      for (const load of again) load();
    },
  };
}

export const sampleId = <K extends string>(n: number) =>
  `01900000-0000-7000-8000-${String(n).padStart(12, "0")}` as Id<K>;

/** A run with three steps: one done, one running, one that hasn't begun. */
export function sampleRun(change: Partial<RunView> = {}): RunView {
  const script = (name: string, run: string) => ({
    id: name,
    type: "script" as const,
    image: "oven/bun:1",
    run,
  });
  const steps = [
    script("prepare", "bun install"),
    script("test", "bun test"),
    script("publish", "./publish.sh"),
  ];
  const compiled: Compiled = {
    pipeline: { version: 1, name: "Build the site", steps },
    steps: steps.map((step, i) => ({ step, after: steps.slice(i - 1, i).map((s) => s.id) })),
  };
  const step = (name: string, state: StepView["state"], n: number): StepView => ({
    name,
    state,
    continuedAnyway: false,
    executions: state === "waiting" ? [] : [sampleId<"execution">(n) as ExecutionId],
  });
  return {
    id: sampleId(1),
    project: sampleId(3),
    pipeline: sampleId(2),
    name: "Build the site",
    state: "running",
    startedBy: "Sam",
    begin: Date.UTC(2027, 0, 1),
    trust: "trusted",
    version: 3,
    compiled,
    inputs: { branch: "main" },
    progress: [
      { name: "prepare", state: "succeeded" },
      { name: "test", state: "running" },
      { name: "publish", state: "waiting" },
    ],
    steps: [
      step("prepare", "succeeded", 11),
      step("test", "running", 12),
      step("publish", "waiting", 13),
    ],
    buttons: [
      { name: "stop_run", runsAgain: [] },
      { name: "restart_step", step: "prepare", runsAgain: ["prepare", "test"] },
    ],
    basis: "7",
    ...change,
  };
}
