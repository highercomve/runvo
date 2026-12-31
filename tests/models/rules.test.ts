import { expect, test } from "bun:test";
import { driver, entry, fixture, latest, owner, runRules } from "./replay";

test("a restart waits for the later step's fence and its quiet execution", () => {
  const { given, begin, names } = fixture();
  const [first, second] = [entry(names, 0), entry(names, 1)];
  const d = driver(begin().facts, given);
  d.time();
  d.ended(latest(d.facts, first), "ok");
  d.publish(first);
  d.save(first);
  d.time();
  const oldSecond = latest(d.facts, second);
  const staleBasis = d.facts.basis;
  expect(runRules.buttons(d.facts)).toContainEqual({
    name: "restart_step",
    step: first,
    runsAgain: names,
  });

  d.tap("restart_step", first);
  d.time();
  d.confirm([first]);
  d.jobs.length = 0;
  d.time();
  d.work("launch", []);
  expect(d.facts.restarting).toBe(first);

  d.confirm([second]);
  d.event({ is: "stop_confirmed", attempt: oldSecond.id });
  d.time();
  d.work("launch", []);
  expect(d.facts.restarting).toBe(first);

  const stale = runRules.next(
    d.facts,
    { is: "tap", button: "restart_step", step: first, by: owner, basis: staleBasis },
    given,
  );
  expect(stale.ok ? null : stale.problems[0]?.code).toBe("changed_meanwhile");

  d.event({ is: "quiet", attempt: oldSecond.id });
  d.time();
  expect(d.facts.restarting).toBeUndefined();
  expect(d.jobs).toContainEqual({ do: "release_files", attempt: oldSecond.id });
  d.time();
  d.work("launch", [latest(d.facts, first)]);
  d.ended(oldSecond, "ok");
  expect(latest(d.facts, second).state).toBe("pending");
});

test("publication failure decides the retry only after the files are put back", () => {
  const { given, begin, names } = fixture(1);
  const first = entry(names, 0);
  const d = driver(begin().facts, given);
  d.time();
  const attempt = latest(d.facts, first);
  d.ended(attempt, "ok");
  d.publish(first);
  const files = latest(d.facts, first).publicationFile;
  expect(files).toBeDefined();

  d.event({ is: "publish_failed", attempt: attempt.id, reason: "Could not save an artifact." });
  d.event({ is: "saved", attempt: attempt.id, files, output: "" });
  d.time();
  expect(latest(d.facts, first).id).toBe(attempt.id);
  d.work("take_back", [attempt]);

  d.event({ is: "not_saved", attempt: attempt.id, reason: "Could not save an artifact." });
  const retry = latest(d.facts, first);
  expect(retry.id).not.toBe(attempt.id);
  expect(retry.tries).toBe(1);
  expect(retry.epoch).toBe(attempt.epoch);
  expect(retry.resumeFrom).toBeUndefined();
  d.time();
  d.work("launch", [attempt, retry]);
});

test("an open page stays valid while a step only goes on, and not when its buttons change", () => {
  const { given, begin, names } = fixture();
  const d = driver(begin().facts, given);
  d.time();
  const seen = d.facts.basis;
  const first = latest(d.facts, names[0] ?? "");
  d.event({ is: "started", attempt: first.id });
  expect(d.facts.basis).toBe(seen);
  d.ended(first, "bad");
  expect(d.facts.basis).not.toBe(seen);
});

test("a quiet restart still waits for epoch confirmation", () => {
  const f = fixture();
  const first = entry(f.names, 0);
  const d = driver(f.begin().facts, f.given);
  d.time();
  d.ended(latest(d.facts, first), "bad");
  d.tap("restart_step", first);
  d.time();
  d.time();
  expect(d.facts.restarting).toBe(first);
  d.confirm(f.names);
  d.time();
  expect(d.facts.restarting).toBeUndefined();
});
