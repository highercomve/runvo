import { test } from "bun:test";
import { deepStrictEqual, equal } from "node:assert/strict";
import { type Attempt, type ButtonName, type RunFacts, runRules } from "../../packages/core/src";
import { driver, entry, fixture, latest, type Model, replay } from "./replay";

type Phase = "waiting" | "due" | "launched" | "restarting" | "succeeded" | "failed" | "lost" | "stopped" | "continued";
type Launch = { step: number; epoch: number; journal: string; docker: string };
type Situation = {
  steps: { phase: Phase; epoch: number; launch: number; minEpoch: number; held: boolean }[];
  launches: Launch[];
  wantStop: boolean;
};
const path = "../../plan/model/run.model.ts";
const {
  model,
  BUTTONS,
}: {
  model(launches: number, taps: number): Model<Situation>;
  BUTTONS: Record<string, { can(state: Situation, step: number): boolean }>;
} = await import(path);
const names = new Map<string, ButtonName>([
  ["Stop run", "stop_run"],
  ["Stop step", "stop_step"],
  ["Continue anyway", "continue_anyway"],
  ["Restart step", "restart_step"],
  ["Resume run", "resume_run"],
]);
const isQuiet = (launch: Launch) => launch.journal === "fencedNever" || ["exitOk", "exitBad", "killed", "vanished"].includes(launch.docker);

test("replays every run-model move", () => {
  const { given, begin, fresh, names: steps } = fixture();
  const { facts: initial, jobs } = begin();
  deepStrictEqual(jobs, [{ do: "look_again", at: given.now }]);
  const run = model(3, 2);

  function project(facts: RunFacts, s: Situation) {
    equal(facts.wantStop, s.wantStop);
    for (const [i, name] of steps.entries()) {
      const expected = entry(s.steps, i);
      const attempt = latest(facts, name);
      const goodParent =
        i === 0 ||
        (["succeeded", "failed", "lost"].includes(latest(facts, entry(steps, 0)).state) &&
          (latest(facts, entry(steps, 0)).state === "succeeded" || latest(facts, entry(steps, 0)).toleratedBy !== undefined) &&
          !latest(facts, entry(steps, 0)).held &&
          !facts.wantStop);
      let phase: Phase;
      if (facts.restarting === name) phase = "restarting";
      else if (attempt.toleratedBy) phase = "continued";
      else if (attempt.state === "pending") phase = goodParent ? "due" : "waiting";
      else if (attempt.state === "starting" || attempt.state === "running" || attempt.state === "collecting") phase = "launched";
      else if (attempt.state === "succeeded" || attempt.state === "failed" || attempt.state === "lost" || attempt.state === "stopped") phase = attempt.state;
      else throw new Error(`Unexpected step state ${attempt.state}`);
      equal(phase, expected.phase, name);
      equal(attempt.epoch, expected.epoch);
      equal(attempt.held, expected.held);
    }
  }
  project(initial, run.start);

  let prior: Situation | undefined;
  let before = initial;
  let launches: Attempt[] = [];
  const counts = replay(run, (s, { name, to }) => {
    if (prior !== s) {
      prior = s;
      launches = s.launches.map((launch) => ({ ...fresh(entry(steps, launch.step), "replaced", launch.epoch), quiet: isQuiet(launch), mayHaveRun: launch.journal !== "fencedNever" }));
      const current = s.steps.map((step, i) => {
        const state = step.phase === "continued" ? "failed" : step.phase === "launched" ? "starting" : ["waiting", "due", "restarting"].includes(step.phase) ? "pending" : step.phase;
        const attempt =
          step.phase === "launched" ? entry(launches, step.launch) : fresh(entry(steps, i), state === "waiting" || state === "due" || state === "restarting" ? "pending" : state, step.epoch);
        attempt.state = state === "waiting" || state === "due" || state === "restarting" ? "pending" : state;
        attempt.held = step.held;
        attempt.epochConfirmed = step.minEpoch >= step.epoch;
        if (step.phase === "continued") attempt.toleratedBy = { service: "app", id: "model" };
        if (step.phase !== "launched") attempt.mayHaveRun = s.launches.some((launch) => launch.step === i && launch.epoch === step.epoch && launch.journal !== "fencedNever");
        if (attempt.mayHaveRun && ["failed", "lost", "stopped"].includes(attempt.state)) attempt.resumeUntil = given.now + 1000;
        return attempt;
      });
      const restarting = s.steps.findIndex((step) => step.phase === "restarting");
      before = { ...initial, wantStop: s.wantStop, restarting: steps[restarting], attempts: [...launches.filter((attempt) => !current.includes(attempt)), ...current] };
      const actual = runRules
        .buttons(before)
        .filter((button) => button.name !== "resume_step")
        .map((button) => [button.name, button.step]);
      const expected = [...names].flatMap<[ButtonName, string | undefined]>(([label, button]) => {
        const rule = BUTTONS[label];
        if (!rule) throw new Error(`Missing model button ${label}`);
        if (label.endsWith("run")) return rule.can(s, 0) ? [[button, undefined]] : [];
        return steps.flatMap((step, i) => (rule.can(s, i) ? [[button, step]] : []));
      });
      deepStrictEqual(actual.sort(), expected.sort());
    }
    const d = driver(before, given);
    const i = name.endsWith(" 2") || name.includes("step 2 ") ? 1 : 0;
    const step = entry(steps, i);
    const attempt = latest(before, step);
    if (name.startsWith("app: launch")) {
      d.time();
      d.work("launch", [attempt]);
    } else if (name.startsWith("app: result")) {
      const launch = entry(s.launches, entry(s.steps, i).launch);
      if (launch.journal === "fencedNever") d.event({ is: "never_started", attempt: attempt.id });
      else if (launch.docker === "exitOk") {
        d.ended(attempt, "ok");
        d.work("collect", [attempt]);
        d.publish(step);
        d.work("publish", [attempt]);
        d.save(step);
      } else d.ended(attempt, launch.docker === "exitBad" ? "bad" : "unknown");
    } else if (name.endsWith("may start again")) {
      d.time();
      d.work("launch", []);
    } else if (name.startsWith("OWNER: ")) {
      const label = name.slice(7).replace(/ [12]$/, "");
      const button = names.get(label);
      if (!button) throw new Error(`Unknown model button ${label}`);
      d.tap(button, label.endsWith("run") ? undefined : step);
      if (d.facts.restart) {
        const start = steps.indexOf(d.facts.restart.step);
        d.time();
        d.work(
          "raise_epoch",
          steps.slice(start).map((name) => latest(d.facts, name)),
        );
      }
      const stopped = s.steps.flatMap((p, index) => {
        const launch = s.launches[p.launch];
        return p.phase === "launched" && launch && !isQuiet(launch) && (button === "stop_run" || (button === "stop_step" && index === i)) ? [entry(launches, p.launch)] : [];
      });
      d.work("stop", stopped);
    } else {
      const raise = /^runner: gets "raise (\d+) \d+"$/.exec(name);
      const stop = /^runner: gets "stop (\d+)"$/.exec(name);
      const started = /^docker: (\d+) begins$/.exec(name);
      if (raise) d.confirm([entry(steps, Number(raise[1]))]);
      if (stop) d.event({ is: "stop_confirmed", attempt: entry(launches, Number(stop[1])).id });
      if (started) d.event({ is: "started", attempt: entry(launches, Number(started[1])).id });
      for (const [index, launch] of to.launches.entries()) {
        if (!isQuiet(entry(s.launches, index)) && isQuiet(launch) && entry(launches, index).state === "replaced") {
          d.event({ is: "quiet", attempt: entry(launches, index).id });
        }
      }
    }
    project(d.facts, to);
  });
  equal(counts.situations, 13_415);
});
