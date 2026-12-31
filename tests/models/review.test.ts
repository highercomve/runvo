import { expect, test } from "bun:test";
import { days14, driver, entry, fixture, latest, owner, runRules } from "./replay";

test("cancelling a restart holds a later publication and its successor", () => {
  const f = fixture(0, 3);
  const first = entry(f.names, 0);
  const second = entry(f.names, 1);
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.ended(latest(d.facts, first), "ok");
  d.publish(first);
  d.save(first);
  d.time();
  d.ended(latest(d.facts, second), "ok");
  d.publish(second);
  d.tap("restart_step", first);
  d.tap("stop_step", first);
  d.save(second);
  d.jobs.length = 0;
  d.time();
  d.work("launch", []);
  expect(d.facts.state).toBe("stopped");
});

test("cancelling a restart keeps an earlier Stop of the successor", () => {
  const f = fixture();
  const [first, second] = [entry(f.names, 0), entry(f.names, 1)];
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.ended(latest(d.facts, first), "ok");
  d.publish(first);
  d.save(first);
  d.time();
  const old = latest(d.facts, second);
  d.tap("stop_step", second);
  d.tap("restart_step", first);
  d.tap("stop_step", first);
  d.event({ is: "never_started", attempt: old.id });
  d.jobs.length = 0;
  d.time();
  d.work("launch", []);
  expect(latest(d.facts, second).held).toBe(true);
});

test("a refused resumed launch retains its source and the source expires after a later Stop", () => {
  const f = fixture();
  const first = entry(f.names, 0);
  const d = driver(f.begin().facts, f.given);
  d.time();
  const source = latest(d.facts, first);
  d.ended(source, "bad");
  d.tap("resume_step", first);
  d.time();
  d.confirm(f.names);
  d.time();
  d.time();
  const resumed = latest(d.facts, first);
  d.jobs.length = 0;
  d.event({ is: "refused", attempt: resumed.id, reason: "Busy.", again: false });
  d.work("release_files", []);
  expect(latest(d.facts, first).resumeFrom).toBe(source.id);
  d.event({ is: "resume_expired", attempt: resumed.id }, f.given.now + days14);
  d.work("release_files", [source]);
});

test("restart names a step that ran earlier in the epoch even if the retry never started", () => {
  const f = fixture(1);
  const first = entry(f.names, 0);
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.ended(latest(d.facts, first), "bad");
  d.tap("stop_run");
  expect(runRules.buttons(d.facts)).toContainEqual({
    name: "restart_step",
    step: first,
    runsAgain: [first],
  });
});

test("an invalid condition ends the step and records what it read", () => {
  const f = fixture(1, 2, (step, index) =>
    index === 0
      ? step
      : {
          ...step,
          retry: 1,
          continue_on_error: true,
          when: { "steps.first.output.missing": true },
        },
  );
  const [first, second] = [entry(f.names, 0), entry(f.names, 1)];
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.ended(latest(d.facts, first), "ok");
  d.publish(first);
  d.save(first);
  d.time();
  expect(latest(d.facts, second)).toMatchObject({
    state: "failed",
    tries: 0,
    when: { run: false, saw: expect.any(Object) },
  });
  expect(latest(d.facts, second).toleratedBy).toBeUndefined();
  expect(d.facts.state).toBe("failed");
});

test("transient refusal keeps the attempt and an early timer asks again", () => {
  const f = fixture();
  const first = entry(f.names, 0);
  const d = driver(f.begin().facts, f.given);
  d.time();
  const attempt = latest(d.facts, first);
  d.event({ is: "refused", attempt: attempt.id, reason: "Busy.", again: true });
  expect(latest(d.facts, first)).toMatchObject({
    id: attempt.id,
    state: "pending",
    nextTryAt: f.given.now + 60_000,
  });
  d.jobs.length = 0;
  d.time();
  expect(d.jobs).toEqual([{ do: "look_again", at: f.given.now + 60_000 }]);
});

test("a restart clears Stop at the tap and cleans up an already quiet execution", () => {
  const f = fixture();
  const first = entry(f.names, 0);
  const d = driver(f.begin().facts, f.given);
  d.time();
  const attempt = latest(d.facts, first);
  d.tap("stop_run");
  d.event({ is: "quiet", attempt: attempt.id });
  d.tap("restart_step", first);
  expect(d.facts.wantStop).toBe(false);
  expect(runRules.buttons(d.facts).some((button) => button.name === "stop_run")).toBe(true);
  d.time();
  d.work("cleanup", [attempt]);
});

test("neither kind of unsuccessful launch adds history over a day", () => {
  const f = fixture();
  const first = entry(f.names, 0);
  const d = driver(f.begin().facts, f.given);
  const size = d.facts.attempts.length;
  let now = f.given.now;
  for (let i = 0; i < 24 * 60; i++) {
    d.event({ is: "time" }, now);
    const attempt = latest(d.facts, first);
    expect(attempt.state).toBe("starting");
    d.event(
      i % 2
        ? { is: "never_started", attempt: attempt.id }
        : { is: "refused", attempt: attempt.id, again: true, reason: "Busy." },
      now,
    );
    const pending = latest(d.facts, first);
    expect(pending.state).toBe("pending");
    expect(d.facts.attempts.length).toBe(size);
    expect(pending.nextTryAt).toBeGreaterThan(now);
    expect(pending.nextTryAt).toBeLessThanOrEqual(now + 60_000);
    now += 60_000;
    d.jobs.length = 0;
  }
});

test("stopping a resumed attempt before launch gives the source an expiry", () => {
  const f = fixture();
  const first = entry(f.names, 0);
  const d = driver(f.begin().facts, f.given);
  d.time();
  const source = latest(d.facts, first);
  d.ended(source, "bad");
  d.tap("resume_step", first);
  d.time();
  d.confirm(f.names);
  d.time();
  const pending = latest(d.facts, first);
  d.tap("stop_step", first);
  expect(d.jobs).toContainEqual({
    do: "expire_resume",
    attempt: pending.id,
    at: f.given.now + days14,
  });
  d.event({ is: "resume_expired", attempt: pending.id }, f.given.now + days14);
  d.work("release_files", [source]);
});

test("a tolerated script failure retains its files until expiry", () => {
  const f = fixture(0, 2, (step) => ({ ...step, continue_on_error: true }));
  const first = entry(f.names, 0);
  const d = driver(f.begin().facts, f.given);
  d.time();
  const attempt = latest(d.facts, first);
  d.ended(attempt, "bad");
  expect(latest(d.facts, first).toleratedBy).toBeDefined();
  d.work("release_files", []);
  expect(
    runRules
      .buttons(d.facts)
      .some((button) => button.name === "resume_step" && button.step === first),
  ).toBe(true);
  d.event({ is: "resume_expired", attempt: attempt.id }, f.given.now + days14);
  d.work("release_files", [attempt]);
  expect(
    runRules
      .buttons(d.facts)
      .some((button) => button.name === "resume_step" && button.step === first),
  ).toBe(false);
});

test("Stop suppresses retry when an error was already recorded before the signal", () => {
  const f = fixture(2);
  const first = entry(f.names, 0);
  const d = driver(f.begin().facts, f.given);
  d.time();
  const attempt = latest(d.facts, first);
  d.tap("stop_step", first);
  expect(latest(d.facts, first).stopRequested).toBe(true);
  d.ended(attempt, "bad");
  expect(latest(d.facts, first).id).toBe(attempt.id);
  d.work("stop", [attempt]);
});

test("an earlier transient refusal cannot settle a later dispatch of the same launch key", () => {
  const f = fixture();
  const first = entry(f.names, 0);
  const d = driver(f.begin().facts, f.given);
  d.time();
  const firstDispatch = latest(d.facts, first);
  const refusal = {
    is: "refused",
    attempt: firstDispatch.id,
    reason: "Busy.",
    again: true,
    launchVersion: firstDispatch.launchVersion,
  } as const;
  d.event(refusal);
  d.jobs.length = 0;
  const now = f.given.now + 60_000;
  d.event({ is: "time" }, now);
  expect(d.jobs).toContainEqual({ do: "launch", attempt: firstDispatch.id, launchVersion: 2 });
  d.event(refusal, now);
  expect(latest(d.facts, first).state).toBe("starting");
});

test("an expiry that arrives during a Resume request is rearmed if Stop cancels it", () => {
  const f = fixture();
  const first = entry(f.names, 0);
  const d = driver(f.begin().facts, f.given);
  d.time();
  const source = latest(d.facts, first);
  d.ended(source, "bad");
  d.tap("resume_step", first);
  const at = f.given.now + days14;
  d.event({ is: "resume_expired", attempt: source.id }, at);
  d.work("release_files", []);
  d.jobs.length = 0;
  d.event({ is: "tap", button: "stop_run", by: owner, basis: d.facts.basis }, at);
  expect(d.jobs).toContainEqual({ do: "expire_resume", attempt: source.id, at });
  d.event({ is: "resume_expired", attempt: source.id }, at);
  d.work("release_files", [source]);
});
