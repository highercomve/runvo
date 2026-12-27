import { expect, test } from "bun:test";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { type Attempt, type Button, type ButtonName, type Compiled, type Given, id, type RunFacts, type ScriptStep } from "../../packages/core/src";
import { fakeClock } from "../fakes/src/clock";
import { days14, driver, entry, latest, type Model, replay, runRules } from "./replay";

type Phase = "ready" | "running" | "stopping" | "done" | "failed" | "unclear" | "stopped" | "continued" | "waiting";
type ModelStep = { p: Phase; tries: number; held: boolean; ran: number; allowed: number; again: boolean };
type Situation = { s: [ModelStep, ModelStep, ModelStep]; wantStop: boolean; run: "going" | "succeeded" | "failed" | "stopped"; taps: number; wronglyStopped: boolean };
type Setup = { failFast: boolean; mayFail: boolean; retry: number };

const groupModelPath = "../../plan/model/group.model.ts";
const { model, SETUPS }: { model(c: Setup, maxTaps: number): Model<Situation>; SETUPS: Setup[] } = await import(groupModelPath);

const STEP_NAMES = ["first", "second", "third"] as const;
const busy = (p: Phase) => p === "running" || p === "stopping";
const under = (p: Phase) => busy(p) || p === "ready";
const passed = (c: Setup, x: ModelStep, i: number) => x.p === "done" || x.p === "continued" || (x.p === "failed" && i === 0 && c.mayFail);
const blocks = (c: Setup, x: ModelStep, i: number) => ["failed", "unclear", "stopped"].includes(x.p) && !passed(c, x, i);

function groupFixture(
  c: Setup,
  extra?: {
    groupWhen?: Record<string, string | number | boolean | (string | number | boolean)[] | { not: string | number | boolean }>;
    stepWhen?: Partial<Record<(typeof STEP_NAMES)[number], Record<string, string | number | boolean | (string | number | boolean)[] | { not: string | number | boolean }>>>;
    extraSteps?: ScriptStep[];
  },
) {
  const clock = fakeClock();
  const given: Given = { now: clock.now(), newId: clock.newId };
  const s1: ScriptStep = { id: "first", type: "script", image: "test", run: "true", retry: c.retry, continue_on_error: c.mayFail, ...(extra?.stepWhen?.first && { when: extra.stepWhen.first }) };
  const s2: ScriptStep = { id: "second", type: "script", image: "test", run: "true", retry: 0, ...(extra?.stepWhen?.second && { when: extra.stepWhen.second }) };
  const s3: ScriptStep = { id: "third", type: "script", image: "test", run: "true", retry: 0, ...(extra?.stepWhen?.third && { when: extra.stepWhen.third }) };
  const trailing = extra?.extraSteps ?? [];
  const compiled: Compiled = {
    pipeline: {
      name: "Group",
      version: 1,
      steps: [{ id: "pair", parallel: [s1, s2], fail_fast: c.failFast, ...(extra?.groupWhen && { when: extra.groupWhen }) }, s3, ...trailing],
    },
    steps: [
      { step: s1, after: [], group: "pair" },
      { step: s2, after: [], group: "pair" },
      { step: s3, after: ["first", "second"] },
      ...trailing.map((step, i) => ({ step, after: [i === 0 ? "third" : entry(trailing, i - 1).id] })),
    ],
  };
  const runId = id<"run">().parse(given.newId());
  const names = [...STEP_NAMES, ...trailing.map((s) => s.id)];
  const begin = (inputs: Record<string, string | number | boolean> = {}) => runRules.begin(runId, compiled, inputs, given);
  const fresh = (step: string, state: Attempt["state"], epoch = 1): Attempt => ({
    id: id<"attempt">().parse(given.newId()),
    step,
    state,
    epoch,
    tries: 0,
    held: false,
    quiet: true,
  });
  return { given, names, compiled, begin, fresh };
}

function buildFacts(base: RunFacts, fresh: (step: string, state: Attempt["state"], epoch?: number) => Attempt, c: Setup, s: Situation, now: number): RunFacts {
  const attempts: Attempt[] = [];
  for (const [i, name] of STEP_NAMES.entries()) {
    const ms = entry(s.s, i);
    let state: Attempt["state"];
    if (ms.p === "waiting" || ms.p === "ready") state = "pending";
    else if (ms.p === "running" || ms.p === "stopping") state = "starting";
    else if (ms.p === "done") state = "succeeded";
    else if (ms.p === "continued") state = "failed";
    else if (ms.p === "unclear") state = "lost";
    else state = ms.p;
    const a = fresh(name, state, 1);
    a.held = ms.held;
    a.tries = i === 0 ? Math.max(0, c.retry - ms.tries) : 0;
    if (ms.p === "running" || ms.p === "stopping") {
      a.quiet = false;
      a.mayHaveRun = true;
      a.stopRequested = ms.p === "stopping";
    } else if (ms.p === "done" || ms.p === "failed" || ms.p === "unclear" || ms.p === "continued") {
      a.quiet = true;
      a.mayHaveRun = true;
      if (ms.p === "failed" || ms.p === "unclear" || ms.p === "continued") a.resumeUntil = now + days14;
    } else if (ms.p === "stopped") {
      a.quiet = true;
      a.mayHaveRun = ms.ran > 0;
      if (ms.ran > 0) a.resumeUntil = now + days14;
    }
    if (ms.p === "continued") a.toleratedBy = { service: "app", id: "model" };
    else if (ms.p === "failed" && i === 0 && c.mayFail) a.toleratedBy = { service: "app", id: "continue_on_error" };
    attempts.push(a);
  }
  const hasActive = s.s.some((x) => busy(x.p));
  const hasHeld = s.s.some((x) => x.held);
  const runState: RunFacts["state"] = hasActive
    ? "running"
    : s.wantStop || hasHeld
      ? "stopped"
      : s.s.some((x, i) => blocks(c, x, i) && x.p !== "stopped")
        ? "failed"
        : s.s.some((x) => x.p === "stopped")
          ? "stopped"
          : s.s.every((x, i) => passed(c, x, i))
            ? "succeeded"
            : "running";
  return { ...base, state: runState, wantStop: s.wantStop, attempts };
}

const modelButtons: [string, ButtonName, boolean, (c: Setup, s: Situation, i: number) => boolean][] = [
  ["Stop run", "stop_run", false, (_c, s) => !s.wantStop && s.s.some((x) => under(x.p))],
  ["Stop step", "stop_step", true, (_c, s, i) => !entry(s.s, i).held && under(entry(s.s, i).p) && entry(s.s, i).p !== "stopping"],
  ["Continue anyway", "continue_anyway", true, (c, s, i) => blocks(c, entry(s.s, i), i) && entry(s.s, i).p !== "stopped" && !entry(s.s, i).held && !s.wantStop],
  ["Resume run", "resume_run", false, (c, s) => s.run !== "succeeded" && !s.s.some((x) => under(x.p)) && (s.wantStop || s.s.some((x, i) => blocks(c, x, i) || x.held))],
  ["Restart step", "restart_step", true, (_c, s, i) => !under(entry(s.s, i).p) && entry(s.s, i).p !== "waiting" && !busy(s.s[2].p) && !s.wantStop],
];

function checkPhase(c: Setup, facts: RunFacts, s: Situation) {
  equal(facts.wantStop, s.wantStop);
  for (const [i, name] of STEP_NAMES.entries()) {
    const expected = entry(s.s, i);
    const attempt = latest(facts, name);
    const parentsOk = i < 2 || (passed(c, s.s[0], 0) && passed(c, s.s[1], 1) && !s.wantStop && !s.s[0].held && !s.s[1].held);
    let actual: Phase;
    if (attempt.state === "pending") actual = parentsOk ? "ready" : "waiting";
    else if (attempt.state === "starting" || attempt.state === "running" || attempt.state === "collecting") actual = attempt.stopRequested ? "stopping" : "running";
    else if (attempt.state === "succeeded") actual = "done";
    else if (attempt.toleratedBy) {
      actual = "service" in attempt.toleratedBy && attempt.toleratedBy.service === "app" && attempt.toleratedBy.id === "continue_on_error" ? "failed" : "continued";
    } else if (attempt.state === "lost") actual = "unclear";
    else if (attempt.state === "stopped") actual = "stopped";
    else if (attempt.state === "failed") actual = "failed";
    else throw new Error(`Unexpected state ${attempt.state} for ${name}`);
    equal(actual, expected.p, `step ${name} phase`);
    equal(attempt.held, expected.held, `step ${name} held`);
  }
}

test("replays every group-model move across all setups", () => {
  let totalSituations = 0;
  for (const c of SETUPS) {
    const f = groupFixture(c);
    const initial = f.begin().facts;
    const g = model(c, 2);

    const counts = replay(g, (s, { name, to }) => {
      const before = buildFacts(initial, f.fresh, c, s, f.given.now);

      // Verify model buttons match production buttons (excluding resume_step, and allowing restart_step in more cases per run.model.ts).
      const actualButtons = runRules.buttons(before);
      for (const [label, btnName, each, can] of modelButtons) {
        if (btnName === "restart_step") {
          for (const i of [0, 1, 2]) {
            if (!can(c, s, i)) continue;
            const found: Button | undefined = actualButtons.find((b) => b.name === btnName && b.step === STEP_NAMES[i]);
            ok(found, `missing ${label} ${i + 1}`);
            const expectedRunsAgain: string[] = (i < 2 ? [0, 1, 2].filter((j) => j === i || j === 2) : [2])
              .filter((j) => latest(before, entry([...STEP_NAMES], j)).mayHaveRun)
              .map((j) => entry([...STEP_NAMES], j));
            deepStrictEqual(found.runsAgain, expectedRunsAgain, `restart runsAgain for ${STEP_NAMES[i]}`);
          }
          continue;
        }
        if (each) {
          for (const i of [0, 1, 2]) {
            // run.model.ts keeps stop_step available while a step is already stopping (so the owner can also set held).
            if (btnName === "stop_step" && entry(s.s, i).p === "stopping") continue;
            const actualHas = actualButtons.some((b) => b.name === btnName && b.step === STEP_NAMES[i]);
            equal(actualHas, can(c, s, i), `${label} ${i + 1} (${JSON.stringify(c)})`);
          }
        } else {
          // run.model.ts keeps resume_run available when a step is held even if all steps finished.
          if (btnName === "resume_run" && s.run === "succeeded" && s.s.some((x) => x.held)) continue;
          const actualHas = actualButtons.some((b) => b.name === btnName);
          equal(actualHas, can(c, s, 0), `${label} (${JSON.stringify(c)})`);
        }
      }

      const d = driver(before, f.given);
      const stepMatch = /^(step ([123]) )/.exec(name);
      if (name.endsWith(" starts") && stepMatch) {
        const i = Number(stepMatch[2]) - 1;
        const step = entry([...STEP_NAMES], i);
        // When both group members are ready, tick launches step 1 before step 2.
        if (i === 1 && s.s[0].p === "ready" && !s.s[0].held) {
          d.time();
          d.work("launch", [latest(d.facts, "first")]);
          d.jobs.length = 0;
        }
        d.time();
        const launched = latest(d.facts, step);
        equal(launched.state, "starting");
        d.work("launch", [launched]);
        return;
      }

      if (name.endsWith(" ends well") && stepMatch) {
        const i = Number(stepMatch[2]) - 1;
        const step = entry([...STEP_NAMES], i);
        const attempt = latest(before, step);
        d.ended(attempt, "ok");
        d.work("collect", [attempt]);
        d.publish(step);
        d.work("publish", [attempt]);
        d.save(step);
        d.work("cleanup", [attempt]);
        checkPhase(c, d.facts, to);
        return;
      }

      if (name.endsWith(" fails") && stepMatch) {
        const i = Number(stepMatch[2]) - 1;
        const step = entry([...STEP_NAMES], i);
        const attempt = latest(before, step);
        d.ended(attempt, "bad");
        const willRetry = attempt.tries < (i === 0 ? c.retry : 0) && !s.wantStop && !attempt.held && !attempt.stopRequested;
        if (willRetry) {
          const retried = latest(d.facts, step);
          equal(retried.state, "pending");
          equal(retried.tries, attempt.tries + 1);
          d.work("stop", []);
          d.work("release_files", [attempt]);
          d.work("cleanup", [attempt]);
        } else {
          const expectedStops: Attempt[] = [];
          if (i < 2 && c.failFast && !passed(c, entry(to.s, i), i)) {
            const sibIdx = 1 - i;
            const sib = latest(before, entry([...STEP_NAMES], sibIdx));
            if (entry(s.s, sibIdx).p === "running") expectedStops.push(sib);
          }
          d.work("stop", expectedStops);
          d.work("expire_resume", [attempt]);
          d.work("cleanup", [attempt]);
        }
        checkPhase(c, d.facts, to);
        return;
      }

      if (name.endsWith(" the computer crashes") && stepMatch) {
        const i = Number(stepMatch[2]) - 1;
        const step = entry([...STEP_NAMES], i);
        const attempt = latest(before, step);
        d.ended(attempt, "unknown");
        const expectedStops: Attempt[] = [];
        if (i < 2 && c.failFast) {
          const sibIdx = 1 - i;
          const sib = latest(before, entry([...STEP_NAMES], sibIdx));
          if (entry(s.s, sibIdx).p === "running") expectedStops.push(sib);
        }
        d.work("stop", expectedStops);
        d.work("expire_resume", [attempt]);
        d.work("cleanup", [attempt]);
        checkPhase(c, d.facts, to);
        return;
      }

      if (name.endsWith(" is stopped") && stepMatch) {
        const i = Number(stepMatch[2]) - 1;
        const attempt = latest(before, entry([...STEP_NAMES], i));
        d.ended(attempt, "stopped");
        d.work("stop", []);
        d.work("expire_resume", [attempt]);
        d.work("cleanup", [attempt]);
        checkPhase(c, d.facts, to);
        return;
      }

      if (name === "the run ends") {
        // run.model.ts classifies a run with wantStop or a held step as "stopped".
        const expectedState: RunFacts["state"] = s.wantStop || s.s.some((x) => x.held) ? "stopped" : to.run === "going" ? "running" : to.run;
        equal(before.state, expectedState, `run end state for ${JSON.stringify(c)}`);
        return;
      }

      if (name === "OWNER: Stop run") {
        d.tap("stop_run");
        const expectedStops = STEP_NAMES.flatMap((step, i) => (entry(s.s, i).p === "running" ? [latest(before, step)] : []));
        d.work("stop", expectedStops);
        checkPhase(c, d.facts, to);
        return;
      }

      if (name.startsWith("OWNER: Stop step ")) {
        const i = Number(name.slice(-1)) - 1;
        const step = entry([...STEP_NAMES], i);
        d.tap("stop_step", step);
        const expectedStops = entry(s.s, i).p === "running" ? [latest(before, step)] : [];
        d.work("stop", expectedStops);
        checkPhase(c, d.facts, to);
        return;
      }

      if (name.startsWith("OWNER: Continue anyway ")) {
        const i = Number(name.slice(-1)) - 1;
        const step = entry([...STEP_NAMES], i);
        d.tap("continue_anyway", step);
        checkPhase(c, d.facts, to);
        return;
      }

      if (name === "OWNER: Resume run") {
        d.tap("resume_run");
        if (d.facts.restart) {
          const roots = d.facts.restart.steps ?? [d.facts.restart.step];
          const expectedBlocked = STEP_NAMES.filter((_name, i) => blocks(c, entry(s.s, i), i));
          deepStrictEqual(roots, expectedBlocked, "resume_run restarts every blocked member");
          d.time();
          const resetNames = roots.some((r) => r !== "third") ? [...new Set([...roots, "third"])] : ["third"];
          d.confirm(resetNames);
          d.time();
          // Verify sibling that was NOT blocked was NOT restarted.
          for (const sib of STEP_NAMES) {
            if (!resetNames.includes(sib)) equal(latest(d.facts, sib).epoch, 1, `untouched sibling ${sib}`);
            else equal(latest(d.facts, sib).epoch, 2, `restarted step ${sib}`);
          }
        }
        checkPhase(c, d.facts, to);
        return;
      }

      if (name.startsWith("OWNER: Restart step ")) {
        const i = Number(name.slice(-1)) - 1;
        const step = entry([...STEP_NAMES], i);
        d.tap("restart_step", step);
        ok(d.facts.restart);
        d.time();
        const resetNames = i < 2 ? [step, "third"] : ["third"];
        d.confirm(resetNames);
        d.time();
        if (i < 2) {
          const sib = entry([...STEP_NAMES], 1 - i);
          equal(latest(d.facts, sib).epoch, 1, `sibling ${sib} untouched by restart of ${step}`);
        }
        checkPhase(c, d.facts, to);
      }
    });
    totalSituations += counts.situations;
  }
  ok(totalSituations > 1000, `expected > 1000 group situations, got ${totalSituations}`);
});

test("row 51: last member fails with retry and continue_on_error, next step starts once after last try", () => {
  const f = groupFixture({ failFast: false, mayFail: true, retry: 2 });
  const d = driver(f.begin().facts, f.given);
  // Launch both group members.
  d.time();
  d.time();
  // Second finishes well; third must wait for first.
  const second = latest(d.facts, "second");
  d.ended(second, "ok");
  d.publish("second");
  d.save("second");
  d.jobs.length = 0;
  d.time();
  d.work("launch", []);

  // First fails twice (retried each time); third must NOT start.
  for (let t = 0; t < 2; t++) {
    const first = latest(d.facts, "first");
    d.ended(first, "bad");
    equal(latest(d.facts, "first").tries, t + 1);
    d.jobs.length = 0;
    d.time();
    d.work("launch", [latest(d.facts, "first")]);
  }

  // Final failure of first is tolerated by continue_on_error -> third launches once.
  d.ended(latest(d.facts, "first"), "bad");
  ok(latest(d.facts, "first").toleratedBy);
  d.jobs.length = 0;
  d.time();
  d.work("launch", [latest(d.facts, "third")]);
});

test("row 88: fail_fast stops a sibling with retry that fails by itself at the same moment", () => {
  const f = groupFixture({ failFast: true, mayFail: false, retry: 0 });
  // Give second a retry.
  const s2 = f.compiled.steps[1]?.step;
  if (s2?.type === "script") s2.retry = 2;
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.time();
  const first = latest(d.facts, "first");
  const second = latest(d.facts, "second");
  d.ended(first, "bad");
  d.work("stop", [second]);
  equal(latest(d.facts, "second").stopRequested, true);
  // Second fails by itself before signal lands -> must NOT retry.
  d.ended(second, "bad");
  equal(latest(d.facts, "second").id, second.id);
  equal(latest(d.facts, "second").state, "failed");
});

test("row 65: group when is decided once per epoch and skips all members together", () => {
  const f = groupFixture({ failFast: false, mayFail: false, retry: 0 }, { groupWhen: { "inputs.run": true } });
  const d = driver(f.begin({ run: false }).facts, f.given);
  d.time();
  equal(latest(d.facts, "first").state, "skipped");
  equal(latest(d.facts, "second").state, "skipped");
  ok(latest(d.facts, "first").when);
  ok(latest(d.facts, "second").when);
  d.jobs.length = 0;
  d.time();
  d.work("launch", [latest(d.facts, "third")]);
});

test("row 71: when on skipped step, tolerated failure (including not), and missing field", () => {
  const f = groupFixture(
    { failFast: false, mayFail: true, retry: 0 },
    {
      stepWhen: { third: { "steps.first.output.verdict": { not: "PASS" } } },
    },
  );
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.time();
  d.ended(latest(d.facts, "first"), "bad");
  ok(latest(d.facts, "first").toleratedBy);
  d.ended(latest(d.facts, "second"), "ok");
  d.publish("second");
  d.save("second");
  d.time();
  // Output field of tolerated failure must never match, not even with `not`.
  equal(latest(d.facts, "third").state, "skipped");

  // Missing field on succeeded step fails the step with when.
  const f2 = groupFixture({ failFast: false, mayFail: false, retry: 0 }, { stepWhen: { third: { "steps.second.output.missing": "yes" } } });
  const d2 = driver(f2.begin().facts, f2.given);
  d2.time();
  d2.time();
  d2.ended(latest(d2.facts, "first"), "ok");
  d2.publish("first");
  d2.save("first");
  d2.ended(latest(d2.facts, "second"), "ok");
  d2.publish("second");
  d2.save("second");
  d2.time();
  equal(latest(d2.facts, "third").state, "failed");
});

test("row 38: resume of a tolerated group member while its sibling runs and after followers run", () => {
  const f = groupFixture({ failFast: false, mayFail: true, retry: 0 }, { extraSteps: [{ id: "fourth", type: "script", image: "test", run: "true", retry: 0 }] });
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.time();
  const first = latest(d.facts, "first");
  const second = latest(d.facts, "second");
  d.ended(first, "bad");
  ok(latest(d.facts, "first").toleratedBy);
  // While second is still running, Resume on first is offered and never names second.
  const whileRunning = runRules.buttons(d.facts).find((b) => b.name === "resume_step" && b.step === "first");
  ok(whileRunning);
  deepStrictEqual(whileRunning.runsAgain, ["first"]);

  // Resume first while second continues running.
  d.tap("resume_step", "first");
  d.time();
  d.confirm(["first", "third", "fourth"]);
  d.time();
  d.time();
  equal(latest(d.facts, "second").id, second.id);
  equal(latest(d.facts, "second").epoch, 1);
  equal(latest(d.facts, "first").epoch, 2);
  equal(latest(d.facts, "third").epoch, 2);
  equal(latest(d.facts, "fourth").epoch, 2);

  // Now fail first again (tolerated), let second, third, fourth finish.
  d.ended(latest(d.facts, "first"), "bad");
  d.ended(second, "ok");
  d.publish("second");
  d.save("second");
  d.time();
  d.ended(latest(d.facts, "third"), "ok");
  d.publish("third");
  d.save("third");
  d.time();
  d.ended(latest(d.facts, "fourth"), "ok");
  d.publish("fourth");
  d.save("fourth");

  const afterFollowers = runRules.buttons(d.facts).find((b) => b.name === "resume_step" && b.step === "first");
  ok(afterFollowers);
  deepStrictEqual(afterFollowers.runsAgain, ["first", "third", "fourth"]);
  expect(afterFollowers.runsAgain).not.toContain("second");
});

test("stop_step on a group member blocks the next step while sibling still finishes", () => {
  const f = groupFixture({ failFast: false, mayFail: false, retry: 0 });
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.time();
  const second = latest(d.facts, "second");
  d.tap("stop_step", "first");
  d.ended(latest(d.facts, "first"), "stopped");
  d.ended(second, "ok");
  d.publish("second");
  d.save("second");
  d.jobs.length = 0;
  d.time();
  d.work("launch", []);
  equal(latest(d.facts, "third").state, "pending");
  equal(d.facts.state, "stopped");
});
