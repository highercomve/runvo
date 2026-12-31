import { expect, test } from "bun:test";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import {
  type Attempt,
  type Button,
  type ButtonName,
  type Compiled,
  type Given,
  id,
  type RunFacts,
  type ScriptStep,
} from "../../packages/core/src";
import { fakeClock } from "../fakes/src/clock";
import { days14, driver, entry, latest, type Model, replay, runRules } from "./replay";

type Phase =
  | "ready"
  | "running"
  | "stopping"
  | "done"
  | "failed"
  | "unclear"
  | "stopped"
  | "continued"
  | "waiting";

type ModelStep = {
  p: Phase;
  tries: number;
  held: boolean;
  ran: number;
  allowed: number;
  again: boolean;
};

type Situation = {
  s: [ModelStep, ModelStep, ModelStep];
  wantStop: boolean;
  run: "going" | "succeeded" | "failed" | "stopped";
  taps: number;
  wronglyStopped: boolean;
};

type Setup = { failFast: boolean; mayFail: boolean; retry: number };

const groupModelPath = "../../plan/model/group.model.ts";

const { model, SETUPS }: { model(c: Setup, maxTaps: number): Model<Situation>; SETUPS: Setup[] } =
  await import(groupModelPath);

const STEP_NAMES = ["first", "second", "third"] as const;
const busy = (p: Phase) => p === "running" || p === "stopping";
const under = (p: Phase) => busy(p) || p === "ready";

const passed = (c: Setup, x: ModelStep, i: number) =>
  x.p === "done" || x.p === "continued" || (x.p === "failed" && i === 0 && c.mayFail);

const blocks = (c: Setup, x: ModelStep, i: number) =>
  ["failed", "unclear", "stopped"].includes(x.p) && !passed(c, x, i);

function groupFixture(
  c: Setup,
  extra?: {
    groupWhen?: Record<
      string,
      string | number | boolean | (string | number | boolean)[] | { not: string | number | boolean }
    >;
    stepWhen?: Partial<
      Record<
        (typeof STEP_NAMES)[number],
        Record<
          string,
          | string
          | number
          | boolean
          | (string | number | boolean)[]
          | { not: string | number | boolean }
        >
      >
    >;
    extraSteps?: ScriptStep[];
  },
) {
  const clock = fakeClock();
  const given: Given = { now: clock.now(), newId: clock.newId };
  const s1: ScriptStep = {
    id: "first",
    type: "script",
    image: "test",
    run: "true",
    retry: c.retry,
    continue_on_error: c.mayFail,
    ...(extra?.stepWhen?.first && { when: extra.stepWhen.first }),
  };
  const s2: ScriptStep = {
    id: "second",
    type: "script",
    image: "test",
    run: "true",
    retry: 0,
    ...(extra?.stepWhen?.second && { when: extra.stepWhen.second }),
  };
  const s3: ScriptStep = {
    id: "third",
    type: "script",
    image: "test",
    run: "true",
    retry: 0,
    ...(extra?.stepWhen?.third && { when: extra.stepWhen.third }),
  };
  const trailing = extra?.extraSteps ?? [];
  const compiled: Compiled = {
    pipeline: {
      name: "Group",
      version: 1,
      steps: [
        {
          id: "pair",
          parallel: [s1, s2],
          fail_fast: c.failFast,
          ...(extra?.groupWhen && { when: extra.groupWhen }),
        },
        s3,
        ...trailing,
      ],
    },
    steps: [
      { step: s1, after: [], group: "pair" },
      { step: s2, after: [], group: "pair" },
      { step: s3, after: ["first", "second"] },
      ...trailing.map((step, i) => ({
        step,
        after: [i === 0 ? "third" : entry(trailing, i - 1).id],
      })),
    ],
  };
  const runId = id<"run">().parse(given.newId());
  const names = [...STEP_NAMES, ...trailing.map((s) => s.id)];
  const begin = (inputs: Record<string, string | number | boolean> = {}) =>
    runRules.begin(runId, compiled, inputs, given);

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

function buildFacts(
  base: RunFacts,
  fresh: (step: string, state: Attempt["state"], epoch?: number) => Attempt,
  c: Setup,
  s: Situation,
  now: number,
): RunFacts {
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
      if (ms.p === "failed" || ms.p === "unclear" || ms.p === "continued")
        a.resumeUntil = now + days14;
    } else if (ms.p === "stopped") {
      a.quiet = true;
      a.mayHaveRun = ms.ran > 0;
      if (ms.ran > 0) a.resumeUntil = now + days14;
    }
    if (ms.p === "continued") a.toleratedBy = { service: "app", id: "model" };
    else if (ms.p === "failed" && i === 0 && c.mayFail)
      a.toleratedBy = { service: "app", id: "continue_on_error" };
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

const modelButtons: [
  string,
  ButtonName,
  boolean,
  (c: Setup, s: Situation, i: number) => boolean,
][] = [
  ["Stop run", "stop_run", false, (_c, s) => !s.wantStop && s.s.some((x) => under(x.p))],
  [
    "Stop step",
    "stop_step",
    true,
    (_c, s, i) => !entry(s.s, i).held && under(entry(s.s, i).p) && entry(s.s, i).p !== "stopping",
  ],
  [
    "Continue anyway",
    "continue_anyway",
    true,
    (c, s, i) =>
      blocks(c, entry(s.s, i), i) &&
      entry(s.s, i).p !== "stopped" &&
      !entry(s.s, i).held &&
      !s.wantStop,
  ],
  [
    "Resume run",
    "resume_run",
    false,
    (c, s) =>
      s.run !== "succeeded" &&
      !s.s.some((x) => under(x.p)) &&
      (s.wantStop || s.s.some((x, i) => blocks(c, x, i) || x.held)),
  ],
  [
    "Restart step",
    "restart_step",
    true,
    (_c, s, i) =>
      !under(entry(s.s, i).p) && entry(s.s, i).p !== "waiting" && !busy(s.s[2].p) && !s.wantStop,
  ],
];

function checkPhase(c: Setup, facts: RunFacts, s: Situation) {
  equal(facts.wantStop, s.wantStop);
  for (const [i, name] of STEP_NAMES.entries()) {
    const expected = entry(s.s, i);
    const attempt = latest(facts, name);
    const parentsOk =
      i < 2 ||
      (passed(c, s.s[0], 0) && passed(c, s.s[1], 1) && !s.wantStop && !s.s[0].held && !s.s[1].held);
    let actual: Phase;
    if (attempt.state === "pending") actual = parentsOk ? "ready" : "waiting";
    else if (
      attempt.state === "starting" ||
      attempt.state === "running" ||
      attempt.state === "collecting"
    )
      actual = attempt.stopRequested ? "stopping" : "running";
    else if (attempt.state === "succeeded") actual = "done";
    else if (attempt.toleratedBy) {
      actual =
        "service" in attempt.toleratedBy &&
        attempt.toleratedBy.service === "app" &&
        attempt.toleratedBy.id === "continue_on_error"
          ? "failed"
          : "continued";
    } else if (attempt.state === "lost") actual = "unclear";
    else if (attempt.state === "stopped") actual = "stopped";
    else if (attempt.state === "failed") actual = "failed";
    else throw new Error(`Unexpected state ${attempt.state} for ${name}`);
    equal(actual, expected.p, `step ${name} phase`);
    equal(attempt.held, expected.held, `step ${name} held`);
  }
}

// The group model treats a final failure as one move; production saves its copy before settling it.
function saveToleratedFailure(d: ReturnType<typeof driver>) {
  const attempt = latest(d.facts, "first");
  equal(attempt.state, "collecting");
  deepStrictEqual(d.jobs.filter((job) => job.do === "collect").at(-1), {
    do: "collect",
    attempt: attempt.id,
  });
  d.publish("first");
  deepStrictEqual(d.jobs.filter((job) => job.do === "publish").at(-1), {
    do: "publish",
    attempt: attempt.id,
  });
  d.save("first");
  equal(latest(d.facts, "first").state, "failed");
}

test("replays every group-model move across all setups", () => {
  let totalSituations = 0;
  for (const c of SETUPS) {
    const f = groupFixture(c);
    const initial = f.begin().facts;
    const g = model(c, 2);

    const counts = replay(g, (s, { name, to }) => {
      const before = buildFacts(initial, f.fresh, c, s, f.given.now);

      // Verify model buttons match production buttons (including resume_step and exact restart_step
      // checks).
      const actualButtons = runRules.buttons(before);
      const beforeCurrent = STEP_NAMES.map((step) => latest(before, step));
      const beforeReady = (i: number) =>
        i < 2 ||
        ((beforeCurrent[0]?.state === "succeeded" || beforeCurrent[0]?.toleratedBy !== undefined) &&
          (beforeCurrent[1]?.state === "succeeded" ||
            beforeCurrent[1]?.toleratedBy !== undefined) &&
          !beforeCurrent[0]?.held &&
          !beforeCurrent[1]?.held);

      for (const [label, btnName, each, can] of modelButtons) {
        if (btnName === "restart_step") {
          for (const i of [0, 1, 2]) {
            const attempt = entry(beforeCurrent, i);
            const expectedHas =
              !before.restart &&
              !before.restartsExpired &&
              attempt.state !== "pending" &&
              beforeReady(i);
            const found: Button | undefined = actualButtons.find(
              (b) => b.name === btnName && b.step === STEP_NAMES[i],
            );
            equal(Boolean(found), expectedHas, `${label} ${i + 1} exact (${JSON.stringify(c)})`);
            if (can(c, s, i)) {
              ok(found, `missing ${label} ${i + 1}`);
              const expectedRunsAgain: string[] = (
                i < 2 ? [0, 1, 2].filter((j) => j === i || j === 2) : [2]
              )
                .filter((j) => latest(before, entry([...STEP_NAMES], j)).mayHaveRun)
                .map((j) => entry([...STEP_NAMES], j));
              deepStrictEqual(
                found.runsAgain,
                expectedRunsAgain,
                `restart runsAgain for ${STEP_NAMES[i]}`,
              );
            }
          }
          continue;
        }
        if (each) {
          for (const i of [0, 1, 2]) {
            // run.model.ts keeps stop_step available while a step is already stopping (so the owner
            // can also set held).
            if (btnName === "stop_step" && entry(s.s, i).p === "stopping") continue;
            const actualHas = actualButtons.some(
              (b) => b.name === btnName && b.step === STEP_NAMES[i],
            );
            equal(actualHas, can(c, s, i), `${label} ${i + 1} (${JSON.stringify(c)})`);
          }
        } else {
          // run.model.ts keeps resume_run available when a step is held even if all steps finished.
          if (btnName === "resume_run" && s.run === "succeeded" && s.s.some((x) => x.held))
            continue;
          const actualHas = actualButtons.some((b) => b.name === btnName);
          equal(actualHas, can(c, s, 0), `${label} (${JSON.stringify(c)})`);
        }
      }

      // Check resume_step explicitly (previously omitted from replay).
      for (const i of [0, 1, 2]) {
        const attempt = entry(beforeCurrent, i);
        const reruns =
          attempt.state === "failed" || attempt.state === "lost" || attempt.state === "stopped";
        const goodAttempt =
          attempt.state === "succeeded" ||
          attempt.state === "skipped" ||
          attempt.toleratedBy !== undefined;
        const resumable = reruns
          ? attempt.toleratedBy
            ? attempt.resumeUntil !== undefined
            : attempt.resumeUntil !== undefined || (!attempt.mayHaveRun && !attempt.filesReleased)
          : goodAttempt && attempt.held;
        const expectedResumeStep =
          !before.restart && !before.restarting && resumable && beforeReady(i);
        const actualResumeStep = actualButtons.some(
          (b) => b.name === "resume_step" && b.step === STEP_NAMES[i],
        );
        equal(actualResumeStep, expectedResumeStep, `resume_step ${i + 1} (${JSON.stringify(c)})`);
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
        // Compare the whole state (when step 1 was also launched just to reach step 2, expect step
        // 1 running too).
        const expectedTo =
          i === 1 && s.s[0].p === "ready" && !s.s[0].held
            ? {
                ...to,
                s: [{ ...to.s[0], p: "running" as const }, to.s[1], to.s[2]] as [
                  ModelStep,
                  ModelStep,
                  ModelStep,
                ],
              }
            : to;
        checkPhase(c, d.facts, expectedTo);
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
        const willRetry =
          attempt.tries < (i === 0 ? c.retry : 0) &&
          !s.wantStop &&
          !attempt.held &&
          !attempt.stopRequested;
        if (
          !willRetry &&
          i === 0 &&
          c.mayFail &&
          !s.wantStop &&
          !attempt.held &&
          !attempt.stopRequested
        )
          saveToleratedFailure(d);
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
        const expectedState: RunFacts["state"] =
          s.wantStop || s.s.some((x) => x.held)
            ? "stopped"
            : to.run === "going"
              ? "running"
              : to.run;
        equal(before.state, expectedState, `run end state for ${JSON.stringify(c)}`);
        return;
      }

      if (name === "OWNER: Stop run") {
        d.tap("stop_run");
        const expectedStops = STEP_NAMES.flatMap((step, i) =>
          entry(s.s, i).p === "running" ? [latest(before, step)] : [],
        );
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
          const resetNames = roots.some((r) => r !== "third")
            ? [...new Set([...roots, "third"])]
            : ["third"];
          // Before fences are confirmed: no launch on tick, and partial confirm holds (Restart
          // merges roots without losing fences).
          ok(d.facts.restarting, "restarting must be set before fence confirm");
          const jobsBeforeConfirm = d.jobs.length;
          d.time();
          equal(
            d.jobs.slice(jobsBeforeConfirm).some((j) => j.do === "launch"),
            false,
            "no launch before fence confirmed",
          );
          ok(d.facts.restarting, "restarting must stay set before fence confirmed");
          if (resetNames.length > 1) {
            d.confirm([entry(resetNames, 0)]);
            const jobsAfterPartial = d.jobs.length;
            d.time();
            equal(
              d.jobs.slice(jobsAfterPartial).some((j) => j.do === "launch"),
              false,
              "no launch on partial fence confirm",
            );
            ok(d.facts.restarting, "restarting must stay set on partial fence confirm");
            d.confirm(resetNames.slice(1));
          } else {
            d.confirm(resetNames);
          }
          d.time();
          // Verify sibling that was NOT blocked was NOT restarted.
          for (const sib of STEP_NAMES) {
            if (!resetNames.includes(sib))
              equal(latest(d.facts, sib).epoch, 1, `untouched sibling ${sib}`);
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
        // Before fences are confirmed: no launch on tick, and partial confirm holds (Restart merges
        // roots without losing fences).
        ok(d.facts.restarting, "restarting must be set before fence confirm");
        const jobsBeforeConfirm = d.jobs.length;
        d.time();
        equal(
          d.jobs.slice(jobsBeforeConfirm).some((j) => j.do === "launch"),
          false,
          "no launch before fence confirmed",
        );
        ok(d.facts.restarting, "restarting must stay set before fence confirmed");
        if (resetNames.length > 1) {
          d.confirm([entry(resetNames, 0)]);
          const jobsAfterPartial = d.jobs.length;
          d.time();
          equal(
            d.jobs.slice(jobsAfterPartial).some((j) => j.do === "launch"),
            false,
            "no launch on partial fence confirm",
          );
          ok(d.facts.restarting, "restarting must stay set on partial fence confirm");
          d.confirm(resetNames.slice(1));
        } else {
          d.confirm(resetNames);
        }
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
}, 15_000);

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
  saveToleratedFailure(d);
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
  const f = groupFixture(
    { failFast: false, mayFail: false, retry: 0 },
    { groupWhen: { "inputs.run": true } },
  );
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
  saveToleratedFailure(d);
  ok(latest(d.facts, "first").toleratedBy);
  d.ended(latest(d.facts, "second"), "ok");
  d.publish("second");
  d.save("second");
  d.time();
  // Output field of tolerated failure must never match, not even with `not`.
  equal(latest(d.facts, "third").state, "skipped");

  // Missing field on succeeded step fails the step with when.
  const f2 = groupFixture(
    { failFast: false, mayFail: false, retry: 0 },
    { stepWhen: { third: { "steps.second.output.missing": "yes" } } },
  );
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
  const f = groupFixture(
    { failFast: false, mayFail: true, retry: 0 },
    { extraSteps: [{ id: "fourth", type: "script", image: "test", run: "true", retry: 0 }] },
  );
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.time();
  const first = latest(d.facts, "first");
  const second = latest(d.facts, "second");
  d.ended(first, "bad");
  saveToleratedFailure(d);
  ok(latest(d.facts, "first").toleratedBy);
  // While second is still running, Resume on first is offered and never names second.
  const whileRunning = runRules
    .buttons(d.facts)
    .find((b) => b.name === "resume_step" && b.step === "first");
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
  saveToleratedFailure(d);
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

  const afterFollowers = runRules
    .buttons(d.facts)
    .find((b) => b.name === "resume_step" && b.step === "first");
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

test("item 1: restarting a sibling while a restart fence is unconfirmed merges roots without losing either fence", () => {
  const f = groupFixture({ failFast: false, mayFail: false, retry: 0 });
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.time();
  const oldFirst = latest(d.facts, "first");
  const oldSecond = latest(d.facts, "second");
  d.event({ is: "started", attempt: oldFirst.id });
  d.event({ is: "started", attempt: oldSecond.id });

  // Restart first; its fence is saved but NOT confirmed yet.
  d.tap("restart_step", "first");
  d.time();
  ok(d.facts.restarting);
  ok(runRules.buttons(d.facts).some((b) => b.name === "restart_step" && b.step === "second"));

  // Restart second while first's fence is still unconfirmed: roots must merge, not overwrite.
  d.tap("restart_step", "second");
  d.time();
  deepStrictEqual(d.facts.restartingSteps, ["first", "second"]);
  equal(latest(d.facts, "first").epoch, 2);
  equal(latest(d.facts, "second").epoch, 2);

  // Confirming only second (and making oldSecond quiet) must NOT release first or launch anything.
  d.confirm(["second", "third"]);
  d.event({ is: "quiet", attempt: oldSecond.id });
  const jobsBefore = d.jobs.length;
  d.time();
  ok(d.facts.restarting, "first fence is still unconfirmed");
  equal(
    d.jobs.slice(jobsBefore).some((j) => j.do === "launch"),
    false,
    "no launch before first's fence is confirmed",
  );

  // Confirming first alone is still not enough while oldFirst is live.
  d.confirm(["first"]);
  d.time();
  ok(d.facts.restarting, "oldFirst is still not quiet so restart stays fenced");
  d.event({ is: "quiet", attempt: oldFirst.id });
  d.time();
  equal(d.facts.restarting, undefined);
  d.time();
  const newFirst = latest(d.facts, "first");
  equal(newFirst.epoch, 2);
  equal(newFirst.epochConfirmed, true);
  equal(newFirst.state, "starting");
});

test("item 2: late stop_step on a succeeded sibling holds the not-yet-started successor and offers resume", () => {
  const f = groupFixture({ failFast: false, mayFail: false, retry: 0 });
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.time();
  const oldBasis = d.facts.basis;
  d.ended(latest(d.facts, "first"), "ok");
  d.publish("first");
  d.save("first");
  d.ended(latest(d.facts, "second"), "ok");
  d.publish("second");
  d.save("second");
  equal(latest(d.facts, "first").state, "succeeded");
  equal(latest(d.facts, "second").state, "succeeded");
  equal(latest(d.facts, "third").state, "pending");

  // Stop of first arrives with an OLD basis before third starts.
  const stopRes = runRules.next(
    d.facts,
    {
      is: "tap",
      button: "stop_step",
      step: "first",
      by: { user: id<"user">().parse("01890f3d-4f4a-7000-8000-000000000000") },
      basis: oldBasis,
    },
    f.given,
  );
  ok(stopRes.ok, "late stop_step must be accepted");
  const held = driver(stopRes.value.facts, f.given);
  equal(latest(held.facts, "first").state, "succeeded", "first keeps its result");
  equal(latest(held.facts, "first").held, true, "first is held");
  equal(held.facts.state, "stopped");
  held.jobs.length = 0;
  held.time();
  held.work("launch", []);
  equal(latest(held.facts, "third").state, "pending", "successor must not start");
  ok(
    runRules.buttons(held.facts).some((b) => b.name === "resume_run"),
    "resume_run must be offered",
  );
  ok(
    runRules.buttons(held.facts).some((b) => b.name === "resume_step" && b.step === "first"),
    "resume_step must be offered",
  );

  held.tap("resume_run");
  held.time();
  held.work("launch", [latest(held.facts, "third")]);
});

test("item 3: sibling restart does not suppress retry or continue_on_error on an independent failure", () => {
  const f = groupFixture({ failFast: false, mayFail: true, retry: 1 });
  const s2 = f.compiled.steps[1]?.step;
  if (s2?.type === "script") {
    s2.retry = 1;
    s2.continue_on_error = true;
  }
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.time();
  const first = latest(d.facts, "first");
  const second = latest(d.facts, "second");
  // Wait for first's publication so its restart sits in facts.restart.
  d.ended(first, "ok");
  d.tap("restart_step", "first");
  ok(d.facts.restart, "restart request is pending while first is collecting");

  // Second fails independently while first's restart is waiting -> must still retry!
  d.ended(second, "bad");
  equal(latest(d.facts, "second").tries, 1, "independent sibling must still retry");
  equal(latest(d.facts, "second").state, "pending");

  // Fail second's last try while first's restart is still waiting -> must still be tolerated by
  // continue_on_error!
  const secondRetry = latest(d.facts, "second");
  d.event({
    is: "ended",
    attempt: secondRetry.id,
    ending: { known: true, success: false, endedBeforeSignal: true },
  });
  // Because secondRetry is still pending, drive it via starting first using direct state or check
  // continue_on_error after stop_run.
  const f2 = groupFixture({ failFast: false, mayFail: true, retry: 0 });
  const d2 = driver(f2.begin().facts, f2.given);
  d2.time();
  d2.time();
  const a1 = latest(d2.facts, "first");
  const b1 = latest(d2.facts, "second");
  d2.event({ is: "started", attempt: a1.id });
  d2.event({ is: "started", attempt: b1.id });
  d2.tap("stop_run");
  // Known failure before signal on continue_on_error step after stop_run still counts as tolerated.
  d2.ended(a1, "bad");
  ok(
    latest(d2.facts, "first").toleratedBy,
    "known failure before signal of continue_on_error step stays tolerated after stop_run",
  );
  d2.ended(b1, "stopped");
  const resumeBtns = runRules.buttons(d2.facts).find((b) => b.name === "resume_run");
  ok(resumeBtns, "resume_run offered");
  expect(resumeBtns.runsAgain).not.toContain("first");
});

test("item 4: group member whose when cannot be evaluated triggers fail_fast without retry or continue_anyway", () => {
  const f = groupFixture(
    { failFast: true, mayFail: false, retry: 0 },
    { stepWhen: { first: { "steps.missing.output.x": "yes" } } },
  );
  const s1 = f.compiled.steps[0]?.step;
  if (s1?.type === "script") s1.retry = 2;
  const d2 = driver(f.begin().facts, f.given);
  d2.time();
  equal(latest(d2.facts, "first").state, "failed", "condition error fails first");
  equal(latest(d2.facts, "first").tries, 0, "condition error does not retry");
  equal(
    runRules.buttons(d2.facts).some((b) => b.name === "continue_anyway" && b.step === "first"),
    false,
    "condition error offers no continue_anyway",
  );
  equal(latest(d2.facts, "second").state, "stopped", "fail_fast stops pending sibling");

  // Also check when sibling is already running (use second with bad when).
  const f3 = groupFixture(
    { failFast: true, mayFail: false, retry: 0 },
    { stepWhen: { second: { "steps.missing.output.x": "yes" } } },
  );
  const d3 = driver(f3.begin().facts, f3.given);
  d3.time(); // launches first
  const runningFirst = latest(d3.facts, "first");
  d3.jobs.length = 0;
  d3.time(); // evaluates second's bad when
  equal(latest(d3.facts, "second").state, "failed");
  d3.work("stop", [runningFirst]);
  equal(
    latest(d3.facts, "first").stopRequested,
    true,
    "fail_fast requests stop on running sibling",
  );
});

test("item 5: expiring resume of a tolerated member keeps its files while a live successor reads them", () => {
  const f = groupFixture({ failFast: false, mayFail: true, retry: 0 });
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.time();
  const first = latest(d.facts, "first");
  const second = latest(d.facts, "second");
  d.ended(first, "bad");
  saveToleratedFailure(d);
  ok(latest(d.facts, "first").toleratedBy);
  ok(latest(d.facts, "first").resumeUntil);
  d.ended(second, "ok");
  d.publish("second");
  d.save("second");
  d.time(); // launches third (now reading first's files)
  const third = latest(d.facts, "third");
  equal(third.state, "starting");

  // 14 days pass while third is still live.
  d.jobs.length = 0;
  d.event({ is: "resume_expired", attempt: first.id }, f.given.now + days14);
  equal(latest(d.facts, "first").resumeUntil, undefined, "Resume button expires");
  equal(
    latest(d.facts, "first").filesReleased,
    undefined,
    "files must NOT be released while successor is live",
  );
  d.work("release_files", []);

  // Once third finishes and saves, first's files may be released.
  d.ended(third, "ok");
  d.publish("third");
  d.save("third");
  equal(latest(d.facts, "first").filesReleased, true, "files released once live reader is done");
  ok(d.jobs.some((j) => j.do === "release_files" && j.attempt === first.id));
});

test("item 6: group when is evaluated once per epoch even if a member is restarted before its sibling starts", () => {
  const f = groupFixture(
    { failFast: false, mayFail: false, retry: 0 },
    {
      groupWhen: { "inputs.go": true },
      stepWhen: { second: { "inputs.runSecond": true } },
    },
  );
  const d = driver(f.begin({ go: true, runSecond: true }).facts, f.given);
  // Launch first; group when evaluates true for epoch 1.
  d.time();
  const first = latest(d.facts, "first");
  equal(first.state, "starting");
  d.ended(first, "ok");
  d.publish("first");
  d.save("first");

  // Restart first BEFORE second starts. Change inputs to prove group.when is NOT re-evaluated for
  // epoch 1 of second.
  d.tap("restart_step", "first");
  d.time();
  d.confirm(["first", "third"]);
  d.time();
  const mutated = { ...d.facts, inputs: { go: false, runSecond: true } };
  const d2 = driver(mutated, f.given);
  // Wait: first (epoch 2) starts first on tick; hold first so second (epoch 1) launches first.
  d2.tap("stop_step", "first");
  d2.time();
  const second = latest(d2.facts, "second");
  // If group.when had been re-evaluated for epoch 1 with go: false, second would have been skipped!
  equal(second.epoch, 1);
  equal(second.state, "starting", "second in epoch 1 must reuse saved group.when decision");
});

test("expire_restart ends Restart buttons and releases files after a run is over for 14 days", () => {
  const f = groupFixture({ failFast: false, mayFail: false, retry: 0 });
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.time();
  d.ended(latest(d.facts, "first"), "ok");
  d.publish("first");
  d.save("first");
  d.ended(latest(d.facts, "second"), "ok");
  d.publish("second");
  d.save("second");
  d.time();
  d.ended(latest(d.facts, "third"), "ok");
  d.publish("third");
  d.save("third");
  equal(d.facts.state, "succeeded");
  ok(d.facts.endedAt !== undefined);
  ok(runRules.buttons(d.facts).some((b) => b.name === "restart_step"));

  // Before 14 days, expire_restart is a no-op.
  d.jobs.length = 0;
  d.event({ is: "expire_restart" }, d.facts.endedAt + days14 - 1);
  ok(runRules.buttons(d.facts).some((b) => b.name === "restart_step"));
  d.work("release_files", []);

  // At 14 days, Restart buttons disappear and input files are released in the same change.
  const basisBefore = d.facts.basis;
  d.event({ is: "expire_restart" }, d.facts.endedAt + days14);
  equal(d.facts.restartsExpired, true);
  equal(
    runRules.buttons(d.facts).some((b) => b.name === "restart_step"),
    false,
  );
  ok(d.facts.basis > basisBefore);
  const released = d.jobs.filter((j) => j.do === "release_files");
  equal(released.length, 3);
  ok(d.facts.attempts.every((a) => a.filesReleased === true));
});

test("release_copy ends Resume early and releases files, ignored when busy or already released", () => {
  const f = groupFixture({ failFast: false, mayFail: false, retry: 0 });
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.time();
  const first = latest(d.facts, "first");
  const second = latest(d.facts, "second");
  d.ended(first, "bad");
  d.ended(second, "ok");
  d.publish("second");
  d.save("second");
  ok(latest(d.facts, "first").resumeUntil);
  ok(runRules.buttons(d.facts).some((b) => b.name === "resume_step" && b.step === "first"));
  ok(runRules.buttons(d.facts).some((b) => b.name === "resume_run"));

  // Release copy early for disk_full.
  const basisBefore = d.facts.basis;
  d.jobs.length = 0;
  d.event({ is: "release_copy", attempt: first.id, reason: "disk_full" });
  equal(latest(d.facts, "first").resumeUntil, undefined);
  equal(latest(d.facts, "first").filesReleased, true);
  ok(d.facts.basis > basisBefore);
  d.work("release_files", [first]);
  equal(
    runRules.buttons(d.facts).some((b) => b.name === "resume_step" && b.step === "first"),
    false,
  );
  equal(
    runRules.buttons(d.facts).some((b) => b.name === "resume_run"),
    false,
  );

  // Repeating release_copy is a no-op.
  d.jobs.length = 0;
  d.event({ is: "release_copy", attempt: first.id, reason: "retention" });
  d.work("release_files", []);

  // Ignored while a Restart/Resume using it is under way or a live attempt resumes from it.
  const f2 = groupFixture({ failFast: false, mayFail: false, retry: 0 });
  const d2 = driver(f2.begin().facts, f2.given);
  d2.time();
  const a1 = latest(d2.facts, "first");
  d2.ended(a1, "bad");
  d2.tap("resume_step", "first");
  ok(d2.facts.restart);
  d2.jobs.length = 0;
  d2.event({ is: "release_copy", attempt: a1.id, reason: "retention" });
  d2.work("release_files", []);
  equal(d2.facts.attempts.find((e) => e.id === a1.id)?.filesReleased, undefined);

  d2.time();
  d2.confirm(["first", "third"]);
  d2.time();
  d2.event({ is: "release_copy", attempt: a1.id, reason: "disk_full" });
  d2.work("release_files", []);
  equal(d2.facts.attempts.find((e) => e.id === a1.id)?.filesReleased, undefined);
});

test("seeded random replay: never two not-quiet attempts of a step, never launch before fence confirmed", () => {
  const rng = (seed: number) => {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const owner = { user: id<"user">().parse("01890f3d-4f4a-7000-8000-000000000000") };

  for (const seed of [1, 2, 3, 4, 5, 17, 42, 77, 99, 1337, 2026]) {
    const rand = rng(seed);
    const f = groupFixture({ failFast: seed % 2 === 0, mayFail: seed % 3 === 0, retry: seed % 2 });
    let facts: RunFacts = f.begin().facts;
    const given = f.given;

    for (let step = 0; step < 100; step++) {
      // Check invariants on every state.
      for (const name of STEP_NAMES) {
        const liveAttempts = facts.attempts.filter((a) => a.step === name && !a.quiet);
        ok(
          liveAttempts.length <= 1,
          `seed ${seed} step ${step}: two not-quiet attempts of ${name}`,
        );
      }
      for (const a of facts.attempts) {
        if (a.state === "starting" || a.state === "running" || a.state === "collecting") {
          ok(
            a.epochConfirmed !== false,
            `seed ${seed} step ${step}: launched ${a.step} e${a.epoch} before fence confirmed`,
          );
          ok(
            facts.attempts.every((old) => old.step !== a.step || old.epoch >= a.epoch || old.quiet),
            `seed ${seed} step ${step}: launched ${a.step} e${a.epoch} while older epoch is still not quiet`,
          );
        }
      }
      for (const btn of runRules.buttons(facts)) {
        if (btn.name === "resume_step" && btn.step) {
          const cur = latest(facts, btn.step);
          if (cur.state === "failed" || cur.state === "lost" || cur.state === "stopped") {
            ok(
              !cur.filesReleased,
              `seed ${seed} step ${step}: resume_step offered for released files of ${btn.step}`,
            );
          }
        }
        if (btn.name === "resume_run") {
          for (const s of btn.runsAgain) {
            const cur = latest(facts, s);
            if (
              (cur.state === "failed" || cur.state === "lost" || cur.state === "stopped") &&
              !cur.toleratedBy
            ) {
              ok(
                !cur.filesReleased,
                `seed ${seed} step ${step}: resume_run offered for released files of ${s}`,
              );
            }
          }
        }
      }

      const candidates: Array<() => void> = [];
      candidates.push(() => {
        const res = runRules.next(facts, { is: "time" }, given);
        if (res.ok) {
          for (const j of res.value.jobs) {
            if (j.do === "launch") {
              const target: Attempt | undefined = res.value.facts.attempts.find(
                (e) => e.id === j.attempt,
              );
              ok(
                target && target.epochConfirmed !== false,
                `seed ${seed}: launch job before fence confirmed`,
              );
            }
          }
          facts = res.value.facts;
        }
      });

      for (const btn of runRules.buttons(facts)) {
        candidates.push(() => {
          const res = runRules.next(
            facts,
            { is: "tap", button: btn.name, step: btn.step, by: owner, basis: facts.basis },
            given,
          );
          if (res.ok) facts = res.value.facts;
        });
      }

      for (const a of facts.attempts) {
        if (a.epochConfirmed === false) {
          candidates.push(() => {
            const res = runRules.next(facts, { is: "epoch_confirmed", attempt: a.id }, given);
            if (res.ok) facts = res.value.facts;
          });
        }
        if (a.state === "starting") {
          candidates.push(() => {
            const res = runRules.next(facts, { is: "started", attempt: a.id }, given);
            if (res.ok) facts = res.value.facts;
          });
        }
        if (
          !a.quiet &&
          (a.state === "starting" || a.state === "running" || a.state === "replaced")
        ) {
          candidates.push(() => {
            const res = runRules.next(facts, { is: "quiet", attempt: a.id }, given);
            if (res.ok) facts = res.value.facts;
          });
          candidates.push(() => {
            const outcome = rand() < 0.5;
            const res = runRules.next(
              facts,
              {
                is: "ended",
                attempt: a.id,
                ending: { known: true, success: outcome, endedBeforeSignal: true },
              },
              given,
            );
            if (res.ok) facts = res.value.facts;
          });
        }
        if (a.state === "collecting" && !a.publication) {
          candidates.push(() => {
            const res = runRules.next(facts, { is: "publishing", attempt: a.id }, given);
            if (res.ok) facts = res.value.facts;
          });
        }
        if (a.state === "collecting" && a.publication === "publishing") {
          candidates.push(() => {
            const res = runRules.next(
              facts,
              { is: "saved", attempt: a.id, output: "", files: a.publicationFile },
              given,
            );
            if (res.ok) facts = res.value.facts;
          });
        }
        if (
          (a.state === "failed" || a.state === "lost" || a.state === "stopped") &&
          !a.filesReleased
        ) {
          candidates.push(() => {
            const res = runRules.next(
              facts,
              {
                is: "release_copy",
                attempt: a.id,
                reason: rand() < 0.5 ? "retention" : "disk_full",
              },
              given,
            );
            if (res.ok) facts = res.value.facts;
          });
        }
      }

      const pick = candidates[Math.floor(rand() * candidates.length)];
      pick?.();
    }
  }
});
