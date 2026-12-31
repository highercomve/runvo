import { expect, test } from "bun:test";
import { pipelineText, repairPlan } from "../pipeline";
import { type AttemptState, type Given, id, type Result, type RunFacts } from "../types";
import { runRules } from ".";

const value = <T>(result: Result<T>) => {
  if (!result.ok) throw new Error(result.problems[0]?.text);
  return result.value;
};

const script = (id: string, extra = "") =>
  `  - {id: ${id}, type: script, image: alpine, run: check${extra}}\n`;

const check = { agent: "codex", model: "chosen", effort: "high", note: "Keep the test." };
let sequence = 0;

const given: Given = {
  now: 10,
  newId: () => `01900000-0000-7000-8000-${String(++sequence).padStart(12, "0")}`,
};

const owner = { user: id<"user">().parse(given.newId()) };

function facts(yaml: string, states: Record<string, AttemptState>) {
  const compiled = value(
    pipelineText.compile(value(pipelineText.read(`version: 1\nname: Checks\nsteps:\n${yaml}`))),
  );
  const run = runRules.begin(id<"run">().parse(given.newId()), compiled, {}, given).facts;
  run.state = "failed";
  run.attempts = run.attempts.map((attempt) => {
    const state = states[attempt.step] ?? "pending";
    return { ...attempt, state, mayHaveRun: state === "succeeded" || state === "failed" };
  });
  return run;
}

const tap = (run: RunFacts, step: string) =>
  runRules.next(
    run,
    { is: "tap", button: "fix_failure", step, by: owner, basis: run.basis, repair: check },
    given,
  );

test("a tap inserts one repair with an ordinary result and fences work behind it", () => {
  const run = facts(
    script("check", ", secrets: [HIDDEN]") +
      script("after", ', env: {STATUS: "${{ steps.check.status }}"}'),
    { check: "failed", after: "succeeded" },
  );
  expect(value(repairPlan(run, "check"))).toMatchObject({
    runsAgain: ["check", "after"],
    warning: expect.stringContaining("secrets"),
  });
  const next = value(tap(run, "check"));
  expect(next.facts.compiled.steps.map(({ step }) => step.id)).toEqual([
    "check",
    "check-fix-1",
    "check-2",
    "check-result",
    "after",
  ]);
  expect(next.facts.compiled.steps[1]).toMatchObject({
    step: {
      agent: check.agent,
      model: check.model,
      effort: check.effort,
      when: { "@failed": ["check"] },
    },
    repair: { round: 1, note: check.note },
  });
  expect(next.facts.compiled.steps.at(-1)?.step).toMatchObject({
    env: { STATUS: "${{ steps.check|check-2.status }}" },
  });
  expect(next.facts.restart).toMatchObject({ step: "check-fix-1" });
  const fenced = value(runRules.next(next.facts, { is: "time" }, given)).facts;
  expect(fenced.attempts.findLast(({ step }) => step === "after")).toMatchObject({
    state: "pending",
    epoch: 2,
  });
  expect(run.attempts[0]?.toleratedBy).toBeUndefined();
  expect(next.facts.basis).toBe(run.basis + 1);
});

test("the name of a run reads the repaired step after a tap", () => {
  const run = facts(`${script("check")}title: "On \${{ steps.check.output }}"\n`, {
    check: "failed",
  });
  expect(value(tap(run, "check")).facts.compiled.pipeline.title).toBe(
    "On ${{ steps.check|check-2.output }}",
  );
});

const group = (second: string) =>
  `  - id: checks\n    parallel:\n      - { id: check, type: script, image: alpine, run: check }\n      - ${second}\n`;

test("all scripts in a parallel group are repeated behind the repair", () => {
  const run = facts(group("{ id: other, type: script, image: alpine, run: check }"), {
    check: "failed",
    other: "failed",
  });
  const next = value(tap(run, "check")).facts;
  expect(
    next.compiled.steps.slice(2).map(({ step, after, group }) => [step.id, after, group]),
  ).toEqual([
    ["checks-fix-1", ["check", "other"], undefined],
    ["check-2", ["checks-fix-1"], "checks-2"],
    ["other-2", ["checks-fix-1"], "checks-2"],
    ["checks-result", ["check-2", "other-2"], undefined],
  ]);
  expect(next.attempts.slice(0, 2).every((attempt) => attempt.toleratedBy)).toBe(true);
});

test("in a mixed group only the failed script repeats", () => {
  const run = facts(group("{ id: deploy, type: agent, agent: claude, prompt: Deploy }"), {
    check: "failed",
    deploy: "succeeded",
  });
  expect(value(tap(run, "check")).facts.compiled.steps.map(({ step }) => step.id)).toEqual([
    "check",
    "deploy",
    "check-fix-1",
    "check-2",
    "check-result",
  ]);
});

test.each(["stopped", "lost", "failed"] as const)(
  "a %s sibling that blocks the group must be settled first",
  (state) => {
    const run = facts(group("{ id: deploy, type: agent, agent: claude, prompt: Deploy }"), {
      check: "failed",
      deploy: state,
    });
    expect(tap(run, "check")).toMatchObject({
      ok: false,
      problems: [{ text: "Settle the step deploy first." }],
    });
  },
);

test("the fix limit includes YAML rounds and a declined repair uses the last check that ran", () => {
  let run = facts(script("check", ", fix: {agent: claude, model: first, rounds: 3}"), {
    check: "failed",
    "check-fix-1": "succeeded",
    "check-fix-2": "succeeded",
    "check-fix-3": "skipped",
    "check-2": "failed",
    "check-3": "skipped",
    "check-4": "skipped",
    "check-result": "failed",
  });
  expect(value(repairPlan(run, "check-result")).defaults).toMatchObject({
    agent: "claude",
    model: "first",
  });
  for (const round of [4, 5]) {
    run = value(tap(run, "check-result")).facts;
    expect(
      run.compiled.steps.find(({ step }) => step.id === `check-fix-${round}`)?.repair?.checks,
    ).toEqual(["check-2"]);
    run = {
      ...run,
      state: "failed",
      restart: undefined,
      attempts: run.attempts.map((attempt) =>
        attempt.state !== "pending"
          ? attempt
          : { ...attempt, state: attempt.step === "check-result" ? "failed" : "skipped" },
      ),
    };
  }
  expect(tap(run, "check-result")).toMatchObject({
    ok: false,
    problems: [{ text: "This check has used all five fix rounds." }],
  });
});

test("colliding generated names, a lost check and approvals cannot be repaired", () => {
  const run = facts(script("check") + script("check-fix-1"), { check: "failed" });
  expect(tap(run, "check")).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("check-fix-1") }],
  });
  expect(tap(facts(script("check"), { check: "lost" }), "check").ok).toBe(false);
  expect(
    tap(
      facts("  - { id: approval, type: approval, message: Approve }", { approval: "failed" }),
      "approval",
    ).ok,
  ).toBe(false);
  const rejected = facts(group("{ id: approval, type: approval, message: Approve }"), {
    check: "failed",
    approval: "failed",
  });
  expect(tap(rejected, "check")).toMatchObject({
    ok: false,
    problems: [{ text: "Settle the step approval first." }],
  });
});

test("a mixed group still requires its other failed script to pass after another round", () => {
  const yaml =
    group("{ id: deploy, type: agent, agent: claude, prompt: Deploy }") +
    "      - { id: other, type: script, image: alpine, run: check }\n";
  const run = facts(yaml, { check: "failed", deploy: "succeeded", other: "failed" });
  const first = value(tap(run, "check")).facts;
  const settled: RunFacts = {
    ...first,
    state: "failed",
    restart: undefined,
    attempts: first.attempts.map((attempt) =>
      attempt.state !== "pending"
        ? attempt
        : { ...attempt, state: attempt.step === "check-fix-1" ? "succeeded" : "failed" },
    ),
  };
  const second = value(tap(settled, "check-result")).facts;
  expect(second.compiled.steps.find(({ fixResult }) => fixResult === "check")?.step.when).toEqual({
    "@failed": ["check|check-2|check-3", "other"],
  });
});

test.each(["succeeded", "failed"] as const)(
  "a %s sibling's pending YAML round doesn't block a whole-group fix",
  (state) => {
    const run = facts(
      group(
        "{ id: other, type: script, image: alpine, run: check, fix: { agent: claude, rounds: 1 } }",
      ),
      { check: "failed", other: state },
    );
    const plan = value(repairPlan(run, "check", check));
    expect(plan.compiled.steps.map(({ step }) => step.id)).toEqual([
      "check",
      "other",
      "checks-fix-2",
      "check-3",
      "other-3",
      "other-fix-1",
      "other-2",
      "checks-result",
      "other-result",
    ]);
    expect(plan.compiled.steps.find(({ step }) => step.id === "other-fix-1")?.step.when).toEqual({
      "@failed": ["other|other-3"],
    });
    expect(plan.compiled.steps.find(({ step }) => step.id === "other-result")?.step.when).toEqual({
      "@failed": ["other|other-3|other-2"],
    });
  },
);

test("a script with no network field warns, and an explicitly offline check doesn't", () => {
  expect(value(repairPlan(facts(script("check"), { check: "failed" }), "check")).warning).toContain(
    "network",
  );
  expect(
    value(repairPlan(facts(script("check", ", network: []"), { check: "failed" }), "check"))
      .warning,
  ).toBeUndefined();
});

test("the default manual agent inherits the resolved YAML agent's tools", () => {
  const run = facts(script("check", ", fix: {agent: claude, rounds: 1}"), {
    check: "failed",
    "check-fix-1": "succeeded",
    "check-2": "failed",
    "check-result": "failed",
  });
  const configured = run.compiled.steps.find(({ repair }) => repair)?.step;
  if (configured?.type !== "agent") throw new Error("Missing YAML fixer.");
  configured.tools = ["gh"];
  const plan = value(repairPlan(run, "check-result", { agent: "claude" }));
  expect(plan.compiled.steps.find(({ step }) => step.id === "check-fix-2")?.step).toMatchObject({
    tools: ["gh"],
  });
});
