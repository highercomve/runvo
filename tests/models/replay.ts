import { deepStrictEqual } from "node:assert/strict";
import { type Actor, type Attempt, type ButtonName, type Compiled, type Given, id, type RunEvent, type RunFacts, type RunJob, runRules, type ScriptStep } from "../../packages/core/src";
import { fakeClock } from "../fakes/src/clock";

export type Move<S> = { name: string; to: S };
export type Model<S> = { start: S; moves(state: S): Move<S>[] };
export const owner: Actor = { user: id<"user">().parse("01890f3d-4f4a-7000-8000-000000000000") };
export const days14 = 14 * 24 * 60 * 60 * 1000;

export function entry<T>(list: T[], index: number): T {
  const value = list[index];
  if (value === undefined) throw new Error(`Missing entry ${index}`);
  return value;
}

export function fixture(retry = 0) {
  const clock = fakeClock();
  const given: Given = { now: clock.now(), newId: clock.newId };
  const names = ["first", "second"];
  const steps: ScriptStep[] = names.map((id, i) => ({ id, type: "script", run: "true", image: "test", retry: i === 0 ? retry : 0 }));
  const compiled: Compiled = {
    pipeline: { name: "Replay", version: 1, steps },
    steps: steps.map((step, i) => ({ step, after: names.slice(0, i) })),
  };
  const run = id<"run">().parse(given.newId());
  const begin = () => runRules.begin(run, compiled, {}, given);
  const fresh = (step: string, state: Attempt["state"], epoch = 1): Attempt => ({
    id: id<"attempt">().parse(given.newId()),
    step,
    state,
    epoch,
    tries: 0,
    held: false,
    quiet: true,
  });
  return { given, names, begin, fresh };
}

export function replay<S>(model: Model<S>, check: (from: S, move: Move<S>) => void) {
  const seen = new Set([JSON.stringify(model.start)]);
  const pending = [model.start];
  let moves = 0;
  for (let from = pending.pop(); from !== undefined; from = pending.pop()) {
    for (const move of model.moves(from)) {
      try {
        check(from, move);
      } catch (cause) {
        throw new Error(`${move.name} from ${JSON.stringify(from)}: ${String(cause)}`, { cause });
      }
      moves++;
      const key = JSON.stringify(move.to);
      if (!seen.has(key)) {
        seen.add(key);
        pending.push(move.to);
      }
    }
  }
  return { situations: seen.size, moves };
}

export const latest = (facts: RunFacts, step: string): Attempt => {
  const attempt = facts.attempts.findLast((attempt) => attempt.step === step);
  if (!attempt) throw new Error(`Missing attempt for ${step}`);
  return attempt;
};

export function driver(start: RunFacts, given: Given) {
  let facts = start;
  const jobs: RunJob[] = [];
  const event = (event: RunEvent, now = given.now) => {
    const next = runRules.next(facts, event, { ...given, now });
    if (!next.ok) throw new Error(JSON.stringify(next.problems));
    facts = next.value.facts;
    jobs.push(...next.value.jobs);
  };
  const tap = (button: ButtonName, step?: string) => event({ is: "tap", button, step, by: owner, basis: facts.basis });
  const time = () => event({ is: "time" });
  const ended = (attempt: Attempt, outcome: "ok" | "bad" | "unknown" | "stopped", powerCut = false) =>
    event({ is: "ended", attempt: attempt.id, powerCut, ending: outcome === "unknown" ? { known: false } : { known: true, success: outcome === "ok", endedBeforeSignal: outcome !== "stopped" } });
  const publish = (step: string) => event({ is: "publishing", attempt: latest(facts, step).id });
  const save = (step: string) => {
    const attempt = latest(facts, step);
    event({ is: "saved", attempt: attempt.id, output: "", files: attempt.publicationFile });
  };
  const confirm = (steps: string[]) => {
    for (const step of steps) event({ is: "epoch_confirmed", attempt: latest(facts, step).id });
  };
  const work = (name: RunJob["do"], attempts: Attempt[]) =>
    deepStrictEqual(
      jobs.flatMap((job) => (job.do === name && "attempt" in job ? [job.attempt] : [])),
      attempts.map((attempt) => attempt.id),
    );
  return {
    get facts() {
      return facts;
    },
    jobs,
    event,
    tap,
    time,
    ended,
    publish,
    save,
    confirm,
    work,
  };
}
