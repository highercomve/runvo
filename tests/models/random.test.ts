import { test } from "bun:test";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import {
  type Attempt,
  type AttemptId,
  type Button,
  id,
  pipelineText,
  type RunEvent,
  type RunFacts,
  type RunJob,
  type ScriptStep,
} from "../../packages/core/src";
import { driver, entry, fixture, latest, owner, runRules } from "./replay";

type Cell = {
  attempt: Attempt;
  phase: "queued" | "live" | "done";
  stopped: boolean;
  reads: AttemptId[];
};

type Delivery = { event: RunEvent; at: number };

const good = (a: Attempt) =>
  a.state === "succeeded" || a.state === "skipped" || a.toleratedBy !== undefined;

const active = (a: Attempt) => ["starting", "running", "collecting"].includes(a.state);
const terminalFailure = (a: Attempt) => !good(a) && ["failed", "lost", "stopped"].includes(a.state);

function neverTwoContainers(cells: Cell[]) {
  const live = cells.filter((cell) => cell.phase === "live");
  equal(
    new Set(live.map((cell) => cell.attempt.step)).size,
    live.length,
    "two live containers of the same step",
  );
}

function neverMoreOftenThanAllowed(
  cell: Cell,
  facts: RunFacts,
  starts: Set<AttemptId>,
  counts: Map<string, number>,
) {
  const attempt = cell.attempt;
  const key = `${attempt.step}/${attempt.epoch}`;
  const count = counts.get(key) ?? 0;
  ok(!starts.has(attempt.id) && count <= attempt.tries, "script began more often than allowed");
  const step = facts.compiled.steps.find(({ step }) => step.id === attempt.step)?.step;
  ok(step?.type === "script");
  ok(
    attempt.tries <= (step.retry ?? (step.replay_safe ? 2 : 0)),
    "retry exceeds the pipeline limit",
  );
  counts.set(key, count + 1);
  starts.add(attempt.id);
}

function stopMeansStop(facts: RunFacts, steps: Attempt[], attempt: Attempt) {
  ok(
    !facts.wantStop &&
      !facts.restart &&
      !facts.restarting &&
      !attempt.held &&
      !attempt.stopRequested,
    "launched while stopped or restarting",
  );
  ok(
    steps.slice(0, steps.indexOf(attempt)).every((step) => !step.held),
    "launched behind a held step",
  );
}

function unclearWaitsForYou(before: RunFacts, facts: RunFacts, event: RunEvent) {
  if (event.is !== "ended" || (event.ending.known && !event.powerCut && !event.filesUnsafe)) return;
  const old = before.attempts.find((a) => a.id === event.attempt);
  const ended = facts.attempts.find((a) => a.id === event.attempt);
  if (!old || !ended || !active(old) || old.state === "collecting") return;
  ok(ended.state === "lost" || ended.state === "stopped", "an unclear ending counted as a result");
  const step = facts.compiled.steps.find(({ step }) => step.id === old.step)?.step;
  const current = latest(facts, old.step);
  if (current.id !== old.id) {
    ok(
      step?.type === "script" && step.replay_safe && current.tries === old.tries + 1,
      "unclear step retried without replay_safe",
    );
  }
}

function nextStepWaitsForTheGroup(steps: Attempt[], attempt: Attempt) {
  ok(
    steps.slice(0, steps.indexOf(attempt)).every(good),
    "launched before its predecessor was good",
  );
}

function doneMeansFilesAreSafe(
  before: RunFacts,
  facts: RunFacts,
  event: RunEvent,
  observed: Set<AttemptId>,
) {
  for (const attempt of facts.attempts) {
    if (
      attempt.state !== "succeeded" ||
      before.attempts.some((old) => old.id === attempt.id && old.state === "succeeded")
    )
      continue;
    ok(
      event.is === "saved" && event.attempt === attempt.id && observed.has(attempt.id),
      "step succeeded before publication",
    );
    equal(attempt.files, event.files, "step lost its published generation");
  }
}

function buttonsNameAllReruns(facts: RunFacts, steps: Attempt[], button: Button) {
  if (!["restart_step", "resume_step", "resume_run"].includes(button.name)) return;
  const start = button.step
    ? steps.findIndex((a) => a.step === button.step)
    : steps.findIndex(terminalFailure);
  const expected =
    start < 0 ||
    (button.name === "resume_step" &&
      !["failed", "lost", "stopped"].includes(entry(steps, start).state))
      ? []
      : steps
          .slice(start)
          .filter((a) =>
            facts.attempts.some(
              (old) => old.step === a.step && old.epoch === a.epoch && old.mayHaveRun,
            ),
          )
          .map((a) => a.step);
  deepStrictEqual(button.runsAgain, expected, "button omitted attempts in the current epoch");
}

function nothingReleasedIsStillNeeded(
  facts: RunFacts,
  steps: Attempt[],
  released: Set<AttemptId>,
  cells: Iterable<Cell>,
) {
  for (const attempt of steps) {
    if (attempt.resumeFrom) ok(!released.has(attempt.resumeFrom), "resume needs a released source");
    if (attempt.resumeUntil)
      ok(!released.has(attempt.id), "retention belongs to a released attempt");
  }
  if (facts.restarting) {
    for (const old of facts.attempts)
      if (!old.quiet) ok(!released.has(old.id), "released a live execution");
  }
  for (const cell of cells) {
    if (cell.phase !== "done")
      for (const source of cell.reads)
        ok(!released.has(source), "released a generation that a launch can still read");
  }
}

function everyKeptFileHasAnEnd(steps: Attempt[], deliveries: Delivery[], facts: RunFacts) {
  for (const attempt of steps) {
    if (!attempt.resumeUntil || facts.restart?.step === attempt.step) continue;
    ok(
      deliveries.some(
        ({ event }) =>
          event.is === "resume_expired" &&
          event.attempt === attempt.id &&
          attempt.resumeUntil !== undefined,
      ),
      "kept file has no expiry",
    );
  }
}

function simulate(seed: number, rounds: number, count: number) {
  let word = seed;
  const pick = (max: number) => {
    word = (Math.imul(word, 1664525) + 1013904223) >>> 0;
    return Math.floor((word / 2 ** 32) * max);
  };

  function setup() {
    return fixture(
      2,
      count,
      (step, i): ScriptStep => ({
        ...step,
        retry: i % 3,
        replay_safe: i % 2 === 0,
        continue_on_error: i % 3 === 1,
        when:
          i === 1
            ? { "inputs.skip": { not: true } }
            : i === 3
              ? { "steps.first.status": "succeeded" }
              : undefined,
      }),
    );
  }
  let f = setup();
  let now = f.given.now;
  let initial = f.begin();
  let facts = initial.facts;
  const deliveries: Delivery[] = [];
  const cells = new Map<AttemptId, Cell>();
  const stopped = new Set<AttemptId>();
  const cleaned = new Set<AttemptId>();
  const published = new Set<AttemptId>();
  const released = new Set<AttemptId>();
  const starts = new Set<AttemptId>();
  const counts = new Map<string, number>();
  const history: RunEvent[] = [];
  let events: RunEvent[] = [];
  const epoch = new Map<string, number>();
  const send = (event: RunEvent, at = now) => deliveries.push({ event, at });

  function jobs(list: RunJob[]) {
    const steps = f.names.map((name) => latest(facts, name));
    for (const job of list) {
      if (job.do === "look_again") {
        send({ is: "time" }, job.at);
        continue;
      }
      const attempt = facts.attempts.find((a) => a.id === job.attempt);
      const cell = cells.get(job.attempt);
      switch (job.do) {
        case "launch": {
          ok(
            attempt && attempt.state === "starting" && attempt.mayHaveRun && !attempt.quiet,
            "launch has no live attempt",
          );
          equal(job.launchVersion, attempt.launchVersion, "launch omitted its dispatch version");
          stopMeansStop(facts, steps, attempt);
          nextStepWaitsForTheGroup(steps, attempt);
          ok(attempt.epoch <= (epoch.get(attempt.step) ?? 1), "launch before epoch was confirmed");
          ok(!cell || cell.phase === "done", "duplicate launch");
          const predecessor = steps
            .slice(0, steps.indexOf(attempt))
            .findLast((step) => step.state === "succeeded" && step.files !== undefined);
          const reads = [attempt.resumeFrom, predecessor?.id].filter(
            (source) => source !== undefined,
          );
          cells.set(job.attempt, { attempt, phase: "queued", stopped: false, reads });
          break;
        }
        case "raise_epoch":
          ok(attempt);
          send({ is: "epoch_confirmed", attempt: job.attempt });
          break;
        case "stop":
          ok(attempt?.stopRequested && !stopped.has(job.attempt), "extra or unrecorded stop");
          stopped.add(job.attempt);
          if (cell) cell.stopped = true;
          send({ is: "stop_confirmed", attempt: job.attempt });
          break;
        case "collect":
          send({ is: "publishing", attempt: job.attempt });
          break;
        case "publish":
          if (pick(5) === 0)
            send({ is: "publish_failed", attempt: job.attempt, reason: "Disk full." });
          else {
            published.add(job.attempt);
            send({
              is: "saved",
              attempt: job.attempt,
              files: attempt?.publicationFile,
              output: "{}",
            });
          }
          break;
        case "take_back":
          send({ is: "not_saved", attempt: job.attempt, reason: "Disk full." });
          break;
        case "cleanup":
          ok(!cleaned.has(job.attempt), "duplicate cleanup");
          cleaned.add(job.attempt);
          break;
        case "release_files":
          ok(!released.has(job.attempt), "duplicate release");
          released.add(job.attempt);
          break;
        case "expire_resume":
          send({ is: "resume_expired", attempt: job.attempt }, job.at);
          break;
      }
    }
  }

  function runner(cell: Cell) {
    const attempt = cell.attempt;
    const nowAttempt = facts.attempts.find((a) => a.id === attempt.id);
    if (cell.phase === "queued") {
      const outcome = pick(10);
      if (cell.stopped || nowAttempt?.state === "replaced" || outcome === 0) {
        cell.phase = "done";
        send({ is: "never_started", attempt: attempt.id });
      } else if (outcome === 1) {
        cell.phase = "done";
        send({
          is: "refused",
          attempt: attempt.id,
          again: true,
          reason: "Busy.",
          launchVersion: attempt.launchVersion,
        });
      } else {
        neverMoreOftenThanAllowed(cell, facts, starts, counts);
        cell.phase = "live";
        send({ is: "started", attempt: attempt.id });
      }
    } else {
      cell.phase = "done";
      const outcome = pick(5);
      const filesUnsafe = pick(8) === 0;
      send({
        is: "ended",
        attempt: attempt.id,
        ending:
          outcome === 0
            ? { known: false }
            : { known: true, success: outcome >= 2, endedBeforeSignal: !cell.stopped },
        ...(filesUnsafe && { filesUnsafe: true as const }),
      });
    }
  }

  jobs(initial.jobs);
  try {
    for (let i = 0; i < rounds; i++) {
      const steps = f.names.map((name) => latest(facts, name));
      const buttons = runRules.buttons(facts);
      const taps: RunEvent[] = buttons.map((button) => {
        buttonsNameAllReruns(facts, steps, button);
        const event: RunEvent = {
          is: "tap",
          button: button.name,
          step: button.step,
          basis: facts.basis,
          by: owner,
        };
        ok(runRules.next(facts, event, { ...f.given, now }).ok, "shown button was refused");
        return event;
      });
      const runnable = [...cells.values()].filter((cell) => cell.phase !== "done");
      const due = deliveries.filter((delivery) => delivery.at <= now);
      const action = pick(10);
      let event: RunEvent;
      if (action < 2 && taps.length) event = entry(taps, pick(taps.length));
      else if (action < 5 && runnable.length) {
        runner(entry(runnable, pick(runnable.length)));
        neverTwoContainers([...cells.values()]);
        continue;
      } else if (action === 9 && history.length) event = entry(history, pick(history.length));
      else if (due.length || deliveries.length) {
        const delivery = due.length
          ? entry(due, pick(due.length))
          : deliveries.reduce((a, b) => (a.at <= b.at ? a : b));
        if (delivery.at > now && runnable.length) {
          runner(entry(runnable, pick(runnable.length)));
          continue;
        }
        deliveries.splice(deliveries.indexOf(delivery), 1);
        now = Math.max(now, delivery.at);
        event = delivery.event;
      } else if (runnable.length) {
        runner(entry(runnable, pick(runnable.length)));
        neverTwoContainers([...cells.values()]);
        continue;
      } else if (taps.length && facts.state !== "succeeded" && pick(4) !== 0)
        event = entry(taps, pick(taps.length));
      else {
        ok(
          taps.length || facts.state === "succeeded",
          "run hung without any button or pending work",
        );
        f = setup();
        initial = f.begin();
        facts = initial.facts;
        now = f.given.now;
        deliveries.length = history.length = 0;
        events = [];
        cells.clear();
        starts.clear();
        counts.clear();
        epoch.clear();
        stopped.clear();
        cleaned.clear();
        published.clear();
        released.clear();
        jobs(initial.jobs);
        continue;
      }

      const before = facts;
      const result = runRules.next(facts, event, { ...f.given, now });
      if (!result.ok) {
        ok(
          event.is === "tap" && event.basis !== facts.basis,
          "current event was unexpectedly refused",
        );
        continue;
      }
      facts = result.value.facts;
      events.push(event);
      if (event.is !== "tap" && event.is !== "time" && !history.includes(event)) {
        history.push(event);
        if (history.length > 32) history.shift();
      }
      if (event.is === "epoch_confirmed") {
        const a = facts.attempts.find((entry) => entry.id === event.attempt);
        if (a) epoch.set(a.step, Math.max(a.epoch, epoch.get(a.step) ?? 1));
      }
      unclearWaitsForYou(before, facts, event);
      doneMeansFilesAreSafe(before, facts, event, published);
      jobs(result.value.jobs);
      const current = f.names.map((name) => latest(facts, name));
      if (
        current.every(good) &&
        !facts.wantStop &&
        !facts.restart &&
        !facts.restarting &&
        current.every((a) => !a.held)
      )
        equal(facts.state, "succeeded");
      if (facts.state === "succeeded")
        ok(current.every(good) && !facts.wantStop && current.every((a) => !a.held));
      nothingReleasedIsStillNeeded(facts, current, released, cells.values());
      everyKeptFileHasAnEnd(current, deliveries, facts);
      if (
        event.is === "ended" &&
        before.attempts.some(
          (a) => a.id === event.attempt && ["starting", "running"].includes(a.state),
        )
      ) {
        const a = facts.attempts.find((attempt) => attempt.id === event.attempt);
        if (event.filesUnsafe && a) {
          equal(a.resumeUntil, undefined, "unsafe files must not be kept for Resume");
          ok(a.filesReleased, "unsafe files must be released");
          ok(
            !runRules
              .buttons(facts)
              .some((b) => b.name === "resume_step" && b.step === a.step && !a.toleratedBy),
            "unsafe copy must not offer Resume",
          );
        }
        if (a && terminalFailure(a) && a.mayHaveRun)
          ok(cleaned.has(a.id), "ended execution was not cleaned");
      }
      if (events.length > 25) events.shift();
    }
  } catch (cause) {
    throw new Error(`Seed ${seed}, recent events ${JSON.stringify(events)}: ${String(cause)}`, {
      cause,
    });
  }
}

test("random runner preserves the run laws", () => {
  const rounds = Number(process.env.RUNVO_RANDOM_ROUNDS ?? 2000);
  for (const [i, seed] of [13, 29, 1927, 9041, 19403, 28411].entries())
    simulate(seed, rounds, 3 + (i % 3));
}, 20_000);

test("seeded resumes of tolerated steps name and reset every follower twice", () => {
  for (const [index, seed] of [13, 29, 1927, 9041, 19403, 28411].entries()) {
    const automatic = index % 2 === 0;
    const f = fixture(0, 3 + (index % 3), (step, i) => ({
      ...step,
      continue_on_error: automatic && i === 0,
    }));
    const first = entry(f.names, 0);
    const d = driver(f.begin().facts, f.given);
    d.time();
    for (let round = 0; round < 2; round++) {
      const failed = latest(d.facts, first);
      d.ended(failed, !automatic && round === 0 ? "unknown" : "bad");
      if (!automatic) d.tap("continue_anyway", first);
      ok(latest(d.facts, first).toleratedBy);
      for (const [i, follower] of f.names.slice(1).entries()) {
        d.time();
        const attempt = latest(d.facts, follower);
        equal(attempt.state, "starting");
        if (round === 1 && i === f.names.length - 2) d.tap("stop_run");
        d.ended(attempt, "ok");
        d.publish(follower);
        d.save(follower);
      }
      const buttons = runRules.buttons(d.facts);
      if (round === 1) deepStrictEqual(buttons.find((b) => b.name === "resume_run")?.runsAgain, []);
      const resume = buttons.find((b) => b.name === "resume_step" && b.step === first);
      deepStrictEqual(resume?.runsAgain, f.names);
      ok(resume?.warning);
      d.tap("resume_step", first);
      d.time();
      const offset = (seed + round) % f.names.length;
      const order = [...f.names.slice(offset), ...f.names.slice(0, offset)];
      const last = order.pop();
      ok(last);
      d.confirm(order);
      d.jobs.length = 0;
      d.time();
      d.work("launch", []);
      d.confirm([last, last]);
      d.time();
      d.time();
      const restarted = latest(d.facts, first);
      equal(restarted.resumeFrom, failed.id);
      equal(restarted.toleratedBy, undefined);
      d.work("launch", [restarted]);
      for (const follower of f.names.slice(1)) {
        const reset = latest(d.facts, follower);
        equal(reset.epoch, restarted.epoch);
        equal(reset.state, "pending");
      }
    }
  }
});

test("random approval groups stay open until the approval is closed", () => {
  const parsed = pipelineText.read(
    'version: 1\nname: approval group\nsteps:\n  - id: pair\n    parallel:\n      - { id: gate, type: approval, message: "Go?" }\n      - { id: work, type: script, image: alpine, run: "false" }\n',
  );
  if (!parsed.ok) throw new Error("Could not parse approval group");
  const compiled = pipelineText.compile(parsed.value);
  if (!compiled.ok) throw new Error("Could not compile approval group");
  for (let seed = 1; seed <= 100; seed++) {
    let serial = 1;
    const given = {
      now: seed * 1000,
      newId: () => `01890f3d-4f4a-7000-8000-${String(serial++).padStart(12, "0")}`,
    };
    let facts: RunFacts = runRules.begin(
      id<"run">().parse(given.newId()),
      compiled.value,
      {},
      given,
    ).facts;
    const move = (event: RunEvent) => {
      const result = runRules.next(facts, event, given);
      if (!result.ok) throw new Error("Approval move failed");
      facts = result.value.facts;
    };
    move({ is: "time" });
    move({ is: "time" });
    const work = facts.attempts.find((attempt) => attempt.step === "work");
    if (!work) throw new Error("No script");
    if (seed % 2)
      move({
        is: "ended",
        attempt: work.id,
        ending: { known: true, success: false, endedBeforeSignal: true },
      });
    else {
      move({ is: "tap", button: "stop_step", step: "work", by: owner, basis: facts.basis });
      move({ is: "ended", attempt: work.id, ending: { known: false } });
    }
    equal(facts.state, "waiting");
    equal(facts.endedAt, undefined);
    move({ is: "tap", button: "stop_run", by: owner, basis: facts.basis });
    ok(facts.attempts.every((attempt) => attempt.state !== "waiting_input"));
  }
});
