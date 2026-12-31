import { expect, test } from "bun:test";
import { pipelineText } from "../pipeline";
import { type Attempt, id, type RunEvent, type RunFacts } from "../types";
import { runRules } from ".";

function story(fields = "", group = true) {
  let serial = 1;
  const given = {
    now: 1000,
    newId: () => `01890f3d-4f4a-7000-8000-${String(serial++).padStart(12, "0")}`,
  };
  const member = `      - id: a\n        type: script\n        image: alpine\n        run: "false"\n        continue_on_error: true\n${fields}`;
  const yaml = `version: 1\nname: test\nsteps:\n${group ? `  - id: pair\n    parallel:\n${member}      - { id: b, type: script, image: alpine, run: "true" }\n` : `  - id: a\n    type: script\n    image: alpine\n    run: "false"\n    continue_on_error: true\n${fields}`}  - { id: after, type: script, image: alpine, run: "true" }\n`;
  const parsed = pipelineText.read(yaml);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems));
  const compiled = pipelineText.compile(parsed.value);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.problems));
  let facts = runRules.begin(id<"run">().parse(given.newId()), compiled.value, {}, given).facts;
  const latest = (name: string): Attempt => {
    const attempt = facts.attempts.findLast((entry) => entry.step === name);
    if (!attempt) throw new Error(`Missing ${name}`);
    return attempt;
  };

  const event = (event: RunEvent) => {
    const next = runRules.next(facts, event, given);
    if (!next.ok) throw new Error(JSON.stringify(next.problems));
    facts = next.value.facts;
    return next.value.jobs;
  };

  const fail = (name: string, filesUnsafe = false) => {
    event({ is: "time" });
    return event({
      is: "ended",
      attempt: latest(name).id,
      ending: { known: true, success: false, endedBeforeSignal: true, reason: "exit 17" },
      ...(filesUnsafe && { filesUnsafe: true }),
    });
  };
  return {
    get facts(): RunFacts {
      return facts;
    },
    latest,
    event,
    fail,
  };
}

test("a final tolerated parallel failure publishes its files before the follower runs", () => {
  const s = story();
  expect(s.fail("a")).toContainEqual({ do: "collect", attempt: s.latest("a").id });
  expect(s.latest("a")).toMatchObject({ state: "collecting", failedAfterPublish: "exit 17" });
  expect(s.latest("after").state).toBe("pending");
  s.event({ is: "publishing", attempt: s.latest("a").id });
  const file = s.latest("a").publicationFile;
  expect(file).toBeDefined();
  s.event({ is: "saved", attempt: s.latest("a").id, files: file, output: "secret output" });
  expect(s.latest("a")).toMatchObject({
    state: "failed",
    reason: "exit 17",
    files: file,
    toleratedBy: { service: "app", id: "continue_on_error" },
  });
  expect(s.latest("a").output).toBeUndefined();
  expect(s.latest("after").state).toBe("pending");
  s.event({ is: "time" });
  expect(s.latest("after").state).toBe("pending");
});

test("approval waits without a launch, then a decision lets the next step start", () => {
  let serial = 1;
  const given = {
    now: 1000,
    newId: () => `01890f3d-4f4a-7000-8000-${String(serial++).padStart(12, "0")}`,
  };
  const parsed = pipelineText.read(
    'version: 1\nname: approval\nsteps:\n  - { id: gate, type: approval, message: "Go on?" }\n  - { id: after, type: script, image: alpine, run: "echo ok" }\n',
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems));
  const compiled = pipelineText.compile(parsed.value);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.problems));
  const started = runRules.begin(id<"run">().parse(given.newId()), compiled.value, {}, given);
  const waiting = runRules.next(started.facts, { is: "time" }, given);
  if (!waiting.ok) throw new Error(JSON.stringify(waiting.problems));
  expect(waiting.value.jobs.some((job) => job.do === "launch")).toBe(false);
  expect(waiting.value.facts.attempts[0]?.state).toBe("waiting_input");
  const gate = waiting.value.facts.attempts[0];
  if (!gate) throw new Error("Missing approval");
  const decided = runRules.next(
    waiting.value.facts,
    {
      is: "approval_decided",
      attempt: gate.id,
      approve: true,
      by: { user: id<"user">().parse(given.newId()) },
      comment: "Looks good",
    },
    given,
  );
  if (!decided.ok) throw new Error(JSON.stringify(decided.problems));
  expect(decided.value.facts.attempts[0]?.state).toBe("succeeded");
  expect(decided.value.facts.attempts[0]?.output).toContain('"answer":"approved"');
  expect(decided.value.jobs).toContainEqual({ do: "look_again", at: given.now });
});

test("an open approval keeps a failed or stopped group alive", () => {
  let serial = 1;
  const given = {
    now: 1000,
    newId: () => `01890f3d-4f4a-7000-8000-${String(serial++).padStart(12, "0")}`,
  };
  const parsed = pipelineText.read(
    'version: 1\nname: group\nsteps:\n  - id: pair\n    parallel:\n      - { id: gate, type: approval, message: "Go?" }\n      - { id: work, type: script, image: alpine, run: "false" }\n',
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems));
  const compiled = pipelineText.compile(parsed.value);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.problems));
  let facts = runRules.begin(id<"run">().parse(given.newId()), compiled.value, {}, given).facts;
  const step = (name: string) => facts.attempts.findLast((attempt) => attempt.step === name);
  for (let i = 0; i < 2; i++) {
    const result = runRules.next(facts, { is: "time" }, given);
    if (!result.ok) throw new Error("Could not start group");
    facts = result.value.facts;
  }
  const work = step("work");
  if (!work) throw new Error("Missing work");
  const failed = runRules.next(
    facts,
    {
      is: "ended",
      attempt: work.id,
      ending: { known: true, success: false, endedBeforeSignal: true },
    },
    given,
  );
  if (!failed.ok) throw new Error("Could not end work");
  expect(failed.value.facts.state).toBe("waiting");
  expect(failed.value.facts.endedAt).toBeUndefined();
});

test("an approval has a seven day default deadline and Stop can Resume it", () => {
  let serial = 1;
  const given = {
    now: 1000,
    newId: () => `01890f3d-4f4a-7000-8000-${String(serial++).padStart(12, "0")}`,
  };
  const parsed = pipelineText.read(
    'version: 1\nname: gate\nsteps:\n  - { id: gate, type: approval, message: "Go?" }\n',
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems));
  const compiled = pipelineText.compile(parsed.value);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.problems));
  const begun = runRules.begin(id<"run">().parse(given.newId()), compiled.value, {}, given);
  const waiting = runRules.next(begun.facts, { is: "time" }, given);
  if (!waiting.ok) throw new Error("Could not wait");
  expect(waiting.value.facts.attempts[0]?.approval?.until).toBe(given.now + 7 * 86_400_000);
  const stopped = runRules.next(
    waiting.value.facts,
    {
      is: "tap",
      button: "stop_run",
      by: { service: "app", id: "test" },
      basis: waiting.value.facts.basis,
    },
    given,
  );
  if (!stopped.ok) throw new Error("Could not stop");
  expect(runRules.buttons(stopped.value.facts).some((button) => button.name === "resume_run")).toBe(
    true,
  );
});

test("retry waits for the last failure; publication failure keeps the original reason and starts the follower without files", () => {
  const s = story("        retry: 1\n");
  const first = s.latest("a").id;
  expect(s.fail("a")).not.toContainEqual({ do: "collect", attempt: first });
  expect(s.latest("a").id).not.toBe(first);
  expect(s.latest("a").tries).toBe(1);
  expect(s.fail("a")).toContainEqual({ do: "collect", attempt: s.latest("a").id });
  s.event({ is: "publishing", attempt: s.latest("a").id });
  s.event({ is: "publish_failed", attempt: s.latest("a").id, reason: "copy failed" });
  s.event({ is: "not_saved", attempt: s.latest("a").id, reason: "copy failed" });
  expect(s.latest("a")).toMatchObject({
    state: "failed",
    reason: "exit 17",
    toleratedBy: { service: "app", id: "continue_on_error" },
  });
  expect(s.latest("a").files).toBeUndefined();
  expect(s.latest("a").failedAfterPublish).toBeUndefined();
});

test("only a final safe grouped failure with a workspace collects files", () => {
  for (const [fields, group, unsafe] of [
    ["        workspace: none\n", true, false],
    ["", false, false],
    ["", true, true],
  ] as const) {
    const s = story(fields, group);
    const jobs = s.fail("a", unsafe);
    expect(jobs.some((job) => job.do === "collect")).toBe(false);
    expect(s.latest("a").state).toBe(unsafe ? "lost" : "failed");
    expect(s.latest("a").files).toBeUndefined();
  }
});
