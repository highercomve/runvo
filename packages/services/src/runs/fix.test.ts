import { expect, test } from "bun:test";
import { type RunId, type RunState, id as runvoId } from "@runvo/core";
import { askIdOf, fakeStore, fakeVault } from "@runvo/fakes";
import {
  addOwner,
  agent,
  makeWorld,
  makeWorldOnStore,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "./world.test";

const answer = (fixed: boolean) => ({
  says: JSON.stringify({ fixed, why: fixed ? "Repaired the cause." : "Unrelated failure." }),
});

const group = (tolerate: boolean, mustPass = "types") =>
  pipeline(
    script("prep"),
    `  - id: checks
    fix: { agent: claude, rounds: 2, prompt: Keep every check. }
    parallel:
      - id: rules
        type: script
        image: alpine:3
        run: ./rules.sh
        continue_on_error: ${tolerate}
      - id: types
        type: script
        image: alpine:3
        run: ./types.sh
        continue_on_error: ${tolerate}
`,
    script(
      "after",
      `    when: { steps.${mustPass}.status: succeeded }
    env: { STATUS: "\${{ steps.rules.status }}", RESULT: "\${{ steps.rules.output }}" }
`,
    ),
  );

const publishedFile = runvoId<"file">().parse;
const resultScript = (step: string) => step.includes("CHECK_0");

async function setup(
  world: ReturnType<typeof makeWorldOnStore>,
  yaml: string,
  prepare?: (app: ReturnType<typeof world.live>) => Promise<void>,
) {
  const app = world.live();
  addOwner(world);
  await prepare?.(app);
  const id = await savePipeline(app, yaml);
  world.boot(app);
  const { starts, runs } = app.services;
  const start = await starts["start.now"](who, { pipeline: id, inputs: {} }, request("start"));
  if (!start.ok || !start.value.run) throw new Error("No run");
  const run: RunId = start.value.run;
  const view = async () => {
    const result = await runs["run.get"](who, { id: run }, request("view"));
    if (!result.ok) throw new Error("No run view");
    return result.value;
  };

  const press = async (
    button: "stop_run" | "stop_step" | "restart_step" | "resume_step" | "continue_anyway",
    step?: string,
  ) => {
    const { basis } = await view();
    expect(
      (await runs["run.press"](who, { id: run, button, step, basis }, request(button))).ok,
    ).toBe(true);
  };

  const until = async (state: RunState) => {
    expect(await world.pass(450, () => world.facts(run).state === state)).toBe(true);
  };

  const launches = (name: string) =>
    [...world.runner.executions.values()].filter(({ spec }) => spec.owner.endsWith(`/${name}`));
  return { run, view, press, until, launches, services: app.services, program: app };
}

test("passing checks start no fix and keep the group files and lookups", async () => {
  const world = makeWorld((name) => ({ success: true, output: name }));
  const { until, launches, view } = await setup(world, group(false));
  await until("succeeded");
  expect(launches("checks-fix-1")).toHaveLength(0);
  expect(launches("checks-result")).toHaveLength(0);
  expect(launches("after")[0]?.spec).toMatchObject({
    env: { STATUS: "succeeded", RESULT: "rules" },
    files: { from: launches("prep")[0]?.files },
  });
  expect((await view()).steps.find(({ name }) => name === "checks-fix-1")).toMatchObject({
    state: "skipped",
    reason: "No fix needed",
  });
});

test("a repair gets the group input, passes its files to the rechecks, and later steps see the repaired check", async () => {
  const world = makeWorld(
    (name, time) => ({ success: name !== "rules" || time > 1, output: `${name} ${time}` }),
    undefined,
    undefined,
    () => answer(true),
  );
  const { until, launches, view, press } = await setup(world, group(false, "rules"));
  await until("succeeded");
  expect(launches("checks-fix-1")[0]?.spec.files).toMatchObject({
    from: launches("prep")[0]?.files,
    siblings: { rules: launches("rules")[0]?.files, types: launches("types")[0]?.files },
  });
  const repairedFiles = launches("checks-fix-1")[0]?.files;
  if (!repairedFiles || repairedFiles === "copy" || repairedFiles === "none")
    throw new Error("The repair did not publish files");
  expect(launches("rules-2")[0]?.spec.files.from).toBe(repairedFiles);
  expect(launches("after")[0]?.spec.files.siblings).toEqual({
    rules: publishedFile(launches("rules-2")[0]?.files),
    types: publishedFile(launches("types-2")[0]?.files),
  });
  expect(launches("after")[0]?.spec).toMatchObject({
    env: { STATUS: "succeeded", RESULT: "rules 2" },
    files: { from: launches("checks-fix-1")[0]?.files },
  });
  expect(launches("checks-fix-2")).toHaveLength(0);
  const done = await view();
  expect(done.steps.find(({ name }) => name === "checks-fix-1")).toMatchObject({
    fix: { fixed: true, why: "Repaired the cause." },
  });
  expect(done.progress.some(({ state }) => state === "failed")).toBe(false);
  await press("restart_step", "rules-2");
  await until("succeeded");
  expect(launches("checks-fix-1")).toHaveLength(1);
  expect(launches("types-2")).toHaveLength(1);
  expect(launches("rules-2")).toHaveLength(2);
  expect(launches("after")[1]?.spec.env.RESULT).toBe("rules 3");

  await press("restart_step", "rules");
  await until("succeeded");
  expect(launches("checks-fix-1")).toHaveLength(1);
  expect(launches("types")).toHaveLength(1);
  expect(launches("after")[2]?.spec).toMatchObject({
    env: { RESULT: "rules 4" },
    files: { from: launches("prep")[0]?.files },
  });
});

for (const tolerate of [false, true]) {
  test(`failure after both rounds with continue_on_error: ${tolerate}`, async () => {
    const world = makeWorld(
      (name) => ({ success: name !== "rules" && !resultScript(name) }),
      undefined,
      undefined,
      () => answer(true),
    );
    const { until, launches, view, press } = await setup(world, group(tolerate));
    await until(tolerate ? "succeeded" : "failed");
    expect(launches("checks-fix-1")).toHaveLength(1);
    expect(launches("checks-fix-2")).toHaveLength(1);
    expect(launches("rules-3")).toHaveLength(1);
    if (!tolerate) {
      expect(launches("checks-result")[0]?.spec).toMatchObject({
        hosts: [],
        secrets: [],
        env: { CHECK_0: "failed", CHECK_1: "succeeded" },
      });
      expect(launches("after")).toHaveLength(0);
      await press("continue_anyway", "checks-result");
      await until("succeeded");
    } else {
      expect(launches("checks-result")).toHaveLength(0);
      expect((await view()).compiled.steps.some(({ fixResult }) => fixResult)).toBe(false);
    }
    expect(launches("after")[0]?.spec.env).toMatchObject({
      STATUS: "failed",
      RESULT: "",
      RUNVO_FAILED_SIBLINGS: "rules",
    });
    expect(launches("after")[0]?.spec.files.siblings.rules).toBe(
      publishedFile(launches("rules-3")[0]?.files),
    );
    expect(
      (await view()).progress
        .filter(({ continuedAnyway }) => continuedAnyway)
        .map(({ name }) => name),
    ).toEqual(tolerate ? ["rules-3"] : ["rules-3", "checks-result"]);
  });
}

test("fixed false stops further rounds and keeps the first failure", async () => {
  const world = makeWorld(
    (name) => ({ success: name !== "rules" && !resultScript(name) }),
    undefined,
    undefined,
    () => answer(false),
  );
  const { until, launches, view } = await setup(world, group(false));
  await until("failed");
  expect(launches("rules-2")).toHaveLength(0);
  expect(launches("checks-fix-2")).toHaveLength(0);
  expect(launches("checks-result")[0]?.spec.env.CHECK_0).toBe("failed");
  const done = await view();
  expect(done.steps.find(({ name }) => name === "checks-fix-1")).toMatchObject({
    fix: { fixed: false, why: "Unrelated failure." },
  });
  expect(done.steps.find(({ name }) => name === "checks-fix-2")).toMatchObject({
    state: "skipped",
    reason: "The agent made no fix.",
  });
});

test("an unclear check blocks any fix", async () => {
  const world = makeWorld((name) => (name === "rules" ? "unknown" : { success: true }));
  const { until, launches, view } = await setup(world, group(false));
  await until("failed");
  expect((await view()).steps.find(({ name }) => name === "rules")).toMatchObject({
    state: "lost",
    continuedAnyway: false,
  });
  expect(launches("checks-fix-1")).toHaveLength(0);
});

test("Stop during a repair never starts the rechecks", async () => {
  const world = makeWorld(
    (name) => ({ success: name !== "rules" }),
    undefined,
    undefined,
    () => ({ holds: true }),
  );
  const { until, launches, press } = await setup(world, group(false));
  expect(
    await world.pass(250, () =>
      [...world.cli.conversations.values()].some((messages) => messages.length > 0),
    ),
  ).toBe(true);
  await press("stop_run");
  await until("stopped");
  expect(launches("rules-2")).toHaveLength(0);
  expect(launches("checks-result")).toHaveLength(0);
});

test("the fixing agent only gets the masked recent log and never expands lookups from it", async () => {
  const standIn = "private test value to mask";
  const lookup = `\${{ inputs.not_given }}`;
  const world = makeWorld(
    (name) => (name === "rules" ? "never" : { success: true, output: "the workspace" }),
    undefined,
    fakeVault(),
    () => answer(false),
  );
  const { until, launches } = await setup(
    world,
    pipeline(
      script("prep"),
      script(
        "rules",
        `    replay_safe: true\n    retry: 0\n    continue_on_error: true\n    secrets: [HIDDEN]\n    fix: { agent: claude, prompt: 'Keep every check in \${{ steps.prep.output }}.' }\n`,
      ),
    ),
    async ({ services }) => {
      expect(
        (
          await services.connections["secret.save"](
            who,
            { name: "HIDDEN", value: standIn },
            request("secret"),
          )
        ).ok,
      ).toBe(true);
    },
  );
  expect(await world.pass(250, () => launches("rules").length > 0)).toBe(true);
  const id = launches("rules")[0]?.spec.execution;
  if (!id) throw new Error("No running check");
  for (let i = 0; i < 220; i++) world.runner.say(id, `line-${i}`);
  world.runner.say(id, `Literal ${lookup} and ${standIn}`);
  world.runner.end(id, { success: false });
  await until("succeeded");
  const text = [...world.cli.conversations.values()].flat().join("\n");
  expect(text).toContain("BEGIN CHECK EVIDENCE");
  expect(text).toContain("END CHECK EVIDENCE");
  expect(text).toContain(lookup);
  expect(text).toContain("The script failed.");
  expect(text).toContain("./rules.sh");
  expect(text).toContain("Keep every check in the workspace.");
  expect(text).toContain("line-219");
  expect(text).not.toContain('"line-0"');
  expect(text).not.toContain(standIn);
});

test("repair evidence keeps the newest 90 KB across logs, with 30 KB per check", async () => {
  const checkNames = ["a", "b", "c", "d"];
  const world = makeWorld(
    () => "never",
    (backend) => ({
      async *read_log(id, from) {
        for await (const line of backend.read_log(id, from)) {
          const marker = checkNames.indexOf(line.text.at(-1) ?? "");
          yield { ...line, at: marker + 1 };
        }
      },
    }),
    undefined,
    () => answer(false),
  );
  const yaml = pipeline(`  - id: checks
    fix: { agent: claude }
    parallel:
${checkNames.map((name) => `      - { id: ${name}, type: script, image: alpine:3, run: "./${name}.sh", continue_on_error: true }`).join("\n")}
`);
  const { until, launches } = await setup(world, yaml);
  expect(await world.pass(250, () => checkNames.every((name) => launches(name).length === 1))).toBe(
    true,
  );
  for (const name of checkNames.toReversed()) {
    const execution = launches(name)[0]?.spec.execution;
    if (!execution) throw new Error("Missing check");
    world.runner.say(execution, name.repeat(35_000));
    world.runner.end(execution, { success: false });
  }
  await until("succeeded");
  const text = [...world.cli.conversations.values()].flat().join("\n");
  const lengths = checkNames.map((name) =>
    text
      .match(new RegExp(`"${name}+"`, "g"))
      ?.reduce((max, entry) => Math.max(max, entry.length - 2), 0),
  );
  expect(lengths).toEqual([1, 29_999, 29_999, 29_999]);
});

for (const groupRepair of [true, false]) {
  test(`a ${groupRepair ? "declined group" : "successful member"} repair preserves a sibling's published files`, async () => {
    const world = makeWorld(
      (name, time) => ({ success: name !== "rules" || time > 1 }),
      undefined,
      undefined,
      () => answer(!groupRepair),
    );
    const yaml = pipeline(
      `  - id: build
    parallel:
      - { id: web, type: script, image: alpine:3, run: ./web.sh }
  - id: checks
${groupRepair ? "    fix: { agent: claude }\n" : ""}    parallel:
      - { id: gen, type: script, image: alpine:3, run: ./gen.sh, publish: true, replay_safe: true }
      - id: rules
        type: script
        image: alpine:3
        run: ./rules.sh
        continue_on_error: true
${groupRepair ? "" : "        fix: { agent: claude }\n"}`,
      script("after"),
    );
    const { until, launches } = await setup(world, yaml);
    await until("succeeded");
    const published = publishedFile(launches("gen")[0]?.files);
    const first = launches("rules")[0];
    const repair = launches(groupRepair ? "checks-fix-1" : "rules-fix-1")[0];
    expect(first?.spec.files.siblings).toEqual({ web: publishedFile(launches("web")[0]?.files) });
    expect(repair?.spec.files.siblings).toEqual({
      gen: published,
      rules: publishedFile(first?.files),
    });
    expect(launches("gen")).toHaveLength(1);
    const after = launches("after")[0]?.spec;
    if (groupRepair) {
      expect(repair?.spec.files.from).toBe("empty");
      expect(after).toMatchObject({
        files: { from: published, siblings: { gen: published, rules: first?.files } },
        env: { RUNVO_FAILED_SIBLINGS: "rules" },
      });
    } else {
      const recheck = launches("rules-2")[0];
      expect(repair?.spec.files.from).toBe(published);
      expect(recheck?.spec.files).toMatchObject({
        from: repair?.files,
        siblings: { web: launches("web")[0]?.files },
      });
      expect(after?.files).toMatchObject({
        from: repair?.files,
        siblings: { gen: published, rules: recheck?.files },
      });
      expect(after?.env.RUNVO_FAILED_SIBLINGS).toBeUndefined();
    }
  });
}

test("an approval shows the original check name with the last round's output", async () => {
  const world = makeWorld(
    (name, time) => ({ success: name !== "rules" || time > 1, output: `round ${time}` }),
    undefined,
    undefined,
    () => answer(true),
  );
  const yaml = pipeline(
    script("rules", "    fix: { agent: claude }\n"),
    "  - { id: approve, type: approval, message: Proceed?, show: [steps.rules.output] }\n",
  );
  const { until, view } = await setup(world, yaml);
  await until("waiting");
  expect((await view()).steps.find(({ name }) => name === "approve")?.approval?.shown).toEqual([
    { name: "steps.rules.output", value: "round 2" },
  ]);
  expect(
    world.store.read((tx) => tx.table("asks").find({ kind: "approval" })[0]?.parts?.results),
  ).toEqual([{ name: "steps.rules.output", value: "round 2" }]);
});

test("a lost check with replay consent still waits for the owner", async () => {
  const world = makeWorld(() => "unknown");
  const { until, launches, view } = await setup(
    world,
    pipeline(script("rules", "    replay_safe: true\n    fix: { agent: claude }\n")),
  );
  await until("failed");
  expect(launches("rules")).toHaveLength(1);
  expect(launches("rules-fix-1")).toHaveLength(0);
  expect((await view()).steps.find(({ name }) => name === "rules")?.state).toBe("lost");
});

test("a replacing conversation gets the original repair instructions and evidence", async () => {
  const question = "Which file should I change?";
  const world = makeWorld(
    () => ({ success: false }),
    (backend) => ({
      async launch(spec) {
        const launched = await backend.launch(spec);
        if (spec.agent?.session === "session 1")
          world.runner.end(spec.execution, { success: false });
        return launched;
      },
    }),
    undefined,
    (heard) =>
      heard[0]?.startsWith("Repair the cause") ? { asks: [question], holds: true } : answer(false),
  );
  const { until, launches, services, run } = await setup(
    world,
    pipeline(
      script(
        "rules",
        "    fix: { agent: claude, prompt: Keep the rules. }\n    continue_on_error: true\n",
      ),
    ),
  );
  const ask = askIdOf(question);
  expect(
    await world.pass(450, () =>
      world.store.read((tx) => tx.table("asks").get(ask)?.state === "open"),
    ),
  ).toBe(true);
  const execution = launches("rules-fix-1")[0]?.spec.execution;
  if (!execution) throw new Error("No fixing agent");
  world.runner.shims.get(execution)?.emit({
    is: "turn_ended",
    turn: 1,
    how: "normal",
    calls: { total: 0, open: [], failed: [] },
    used: { calls: 0, milliseconds: 0 },
  });
  await until("waiting");
  await services.agents.rest();
  expect(
    await world.pass(450, () =>
      world.facts(run).attempts.some(({ step, quiet }) => step === "rules-fix-1" && quiet),
    ),
  ).toBe(true);
  expect(
    (
      await services.inbox["inbox.answer"](
        who,
        { id: ask, text: "Only the source." },
        request("fix-answer"),
      )
    ).ok,
  ).toBe(true);
  expect(await world.pass(3000, () => world.cli.conversations.size === 2)).toBe(true);
  await until("succeeded");
  const newPrompt = world.cli.conversations.get("session 2")?.[0];
  expect(newPrompt).toContain("earlier conversation about this task can't be loaded");
  expect(newPrompt).toContain("Keep the rules.");
  expect(newPrompt).toContain('"log":["rules 1","rules 2","rules 3"]');
  expect(newPrompt?.match(/BEGIN CHECK EVIDENCE/g)).toHaveLength(1);
});

test.each([2, 3])(
  "after a crash between rounds, a repeated repair stops after round 2 (limit %s)",
  async (rounds) => {
    const world = makeWorld(
      (name) =>
        name === "rules-2" || name === "rules-3"
          ? "never"
          : { success: name !== "rules" && !resultScript(name), reason: "exit code 1" },
      undefined,
      undefined,
      () => ({
        says: JSON.stringify({
          fixed: true,
          why: [
            "types: No change to its compiler flags.",
            "rules: Adjusted the fixture.",
            "rules: " + "Other observations. ".repeat(30),
            "rules: Ruled out: the clock, because the fixture sets the date.",
          ].join("\n"),
        }),
      }),
    );
    const { run, launches, program } = await setup(
      world,
      group(false).replace("rounds: 2", `rounds: ${rounds}`),
    );
    const fail = (name: string, elapsed: string) => {
      const execution = launches(name)[0]?.spec.execution;
      if (!execution) throw new Error("No check");
      for (let i = 0; i < 300; i++)
        world.runner.say(execution, "Unchanged check output. ".repeat(12));
      world.runner.say(execution, `(fail) Calendar fixture [${elapsed}ms]`);
      world.runner.end(execution, { success: false, reason: "exit code 1" });
    };
    expect(await world.pass(450, () => launches("rules-2").length === 1)).toBe(true);
    fail("rules-2", "0.11");
    program.dead = true;
    const recovered = world.live();
    world.boot(recovered);
    expect(await world.pass(600, () => launches("rules-3").length === 1)).toBe(true);
    fail("rules-3", "0.12");
    expect(await world.pass(600, () => world.facts(run).state === "failed")).toBe(true);
    expect(launches("checks-fix-2")).toHaveLength(1);
    expect(launches("checks-fix-3")).toHaveLength(0);
    expect(launches("rules-4")).toHaveLength(0);
    const text = [...world.cli.conversations.values()].flat().at(-1);
    expect(text).toContain("Previous tries in this run");
    expect(text).toContain("Agent said");
    expect(text).toContain("Adjusted the fixture.");
    expect(text).toContain("Ruled out: the clock, because the fixture sets the date.");
    expect(text).not.toContain("No change to its compiler flags");
    expect(text).toContain("Already passed: types");
    const view = await recovered.services.runs["run.get"](who, { id: run }, request("recovered"));
    expect(view).toMatchObject({
      ok: true,
      value: {
        steps: expect.arrayContaining(
          ["checks-fix-2", "checks-result", ...(rounds === 3 ? ["checks-fix-3"] : [])].map((name) =>
            expect.objectContaining({
              name,
              reason:
                "No progress after round 2. A person should look at the failing checks: rules.",
            }),
          ),
        ),
        buttons: expect.not.arrayContaining([
          expect.objectContaining({ name: "restart_step", step: "checks-fix-3" }),
        ]),
      },
    });
  },
);

test("two silent rechecks with the same exit code stop a repair", async () => {
  const world = makeWorld(
    (name) =>
      name === "rules-2" || name === "rules-3"
        ? "never"
        : { success: name !== "rules" && !resultScript(name), reason: "exit code 1" },
    undefined,
    undefined,
    () => answer(true),
  );
  const { run, launches, until, view } = await setup(
    world,
    group(false).replace("rounds: 2", "rounds: 3"),
  );
  for (const name of ["rules-2", "rules-3"]) {
    expect(await world.pass(450, () => launches(name).length === 1)).toBe(true);
    const execution = launches(name)[0]?.spec.execution;
    if (!execution) throw new Error("No recheck");
    world.runner.end(execution, { success: false, reason: "exit code 1" });
  }
  await until("failed");
  expect(launches("checks-fix-3")).toHaveLength(0);
  expect((await view()).steps.find(({ name }) => name === "checks-result")?.reason).toContain(
    "No progress after round 2.",
  );
  expect(world.facts(run).attempts.find(({ step }) => step === "rules-3")?.failureLog).toMatch(
    /^[a-f0-9]{64}$/,
  );
});

test("an unattended step reports the tool limit on a server with an owner", async () => {
  const world = makeWorld(undefined, undefined, undefined, () => ({
    how: "work_limit",
    calls: Array.from({ length: 75 }, () => "Read a file"),
  }));
  const { until, view } = await setup(
    world,
    pipeline(agent("batch", "    max_tool_calls: 75\n    on_work_limit: fail\n")),
  );
  await until("failed");
  expect((await view()).steps[0]?.reason).toContain("Used all 75 tool calls");
  expect(world.store.read((tx) => tx.table("asks").find({ state: "open" }))).toEqual([]);
});

test("the next fixer hears of a round whose answer names none of its checks", async () => {
  const world = makeWorld(
    (name) => ({ success: name !== "rules" && name !== "rules-2" && !resultScript(name) }),
    undefined,
    undefined,
    () => ({ says: JSON.stringify({ fixed: true, why: "checks: Changed the caption." }) }),
  );
  const { until } = await setup(world, group(false));
  await until("failed");
  const text = [...world.cli.conversations.values()].at(-1)?.join("\n");
  expect(text).toMatch(/^checks-fix-1: succeeded\..* Its answer names none of these checks\.$/m);
});

test("a validation script gets comparable fingerprints for the failed checks it names", async () => {
  const world = makeWorld((name) => (name === "test-date" ? "never" : { success: true }));
  const { until, launches } = await setup(
    world,
    pipeline(
      script("test-date", "    continue_on_error: true\n"),
      script("verdict", '    env: { RUNVO_FAILURE_CHECKS: "test-date" }\n'),
    ),
  );
  expect(await world.pass(450, () => launches("test-date").length === 1)).toBe(true);
  const check = launches("test-date")[0]?.spec.execution;
  if (!check) throw new Error("No check");
  world.runner.say(check, "(fail) Calendar fixture [0.11ms]");
  world.runner.end(check, { success: false, reason: "exit code 1" });
  await until("succeeded");
  expect(launches("verdict")[0]?.spec.env.RUNVO_FAILURE_EVIDENCE).toMatch(
    /^test-date:[a-f0-9]{64}$/,
  );
});

test("validation fingerprints ignore timing and colours but keep causes, counts and lines", async () => {
  const fingerprint = async (lines: string[], code = 1) => {
    const world = makeWorld((name) => (name === "test-date" ? "never" : { success: true }));
    const { until, launches } = await setup(
      world,
      pipeline(
        script("test-date", "    continue_on_error: true\n"),
        script("verdict", '    env: { RUNVO_FAILURE_CHECKS: "test-date" }\n'),
      ),
    );
    expect(await world.pass(450, () => launches("test-date").length === 1)).toBe(true);
    const check = launches("test-date")[0]?.spec.execution;
    if (!check) throw new Error("No check");
    for (const line of lines) world.runner.say(check, line);
    world.runner.end(check, { success: false, reason: `exit code ${code}` });
    await until("succeeded");
    const evidence = launches("verdict")[0]?.spec.env.RUNVO_FAILURE_EVIDENCE;
    expect(evidence).toMatch(/^test-date:[a-f0-9]{64}$/);
    return evidence;
  };
  const original = [
    "1 failed, 4 passed in 0.11s",
    "Time: 0.11 s",
    "--- FAIL: TestDate (0.11s)",
    "test result: FAILED. 4 passed; 1 failed; finished in 1m0.11s",
    "(fail) Calendar fixture [110ms]",
    "Ran 5 tests across 1 file. [110ms]",
    "2026-12-31T23:59:59.111Z date.test.ts:12:34 expected today",
    "[11:59:59 PM] line 12:34 expected today",
  ];
  const same = original.map((line) =>
    line
      .replace("1m0.11s", "59.9s")
      .replaceAll("0.11", "1.2")
      .replaceAll("110ms", "1.2s")
      .replace("2026-12-31T23:59:59.111Z", "2027-01-01T00:00:00.222Z")
      .replace("11:59:59 PM", "12:00:00 AM"),
  );
  same[2] = "\u001b[31m" + same[2] + "\u001b[0m";
  const digest = await fingerprint(original);
  expect(await fingerprint(same)).toBe(digest);
  for (const lines of [
    original.map((line) => line.replace("expected today", "missing fixture")),
    original.map((line) => line.replace("1 failed", "2 failed")),
    original.map((line) => line.replace("Ran 5 tests", "Ran 6 tests")),
    original.map((line) => line.replace(":12:34", ":13:34")),
    original.map((line) => line.replace("line 12:34", "line 13:34")),
  ]) {
    expect(await fingerprint(lines)).not.toBe(digest);
  }
  const long = (cause: string) => {
    const quiet = Array.from({ length: 540 }, (_, i) => `step ${i}`);
    return [...quiet, cause, ...quiet];
  };
  expect(await fingerprint(long("missing calendar"))).not.toBe(
    await fingerprint(long("invalid JSON")),
  );
  const silent = await fingerprint([]);
  expect(await fingerprint([])).toBe(silent);
  expect(await fingerprint([], 2)).not.toBe(silent);
});

test("a missing secret version hides earlier evidence and prevents a failure fingerprint", async () => {
  const fixture = "fixture version removed by retention";
  const world = makeWorld(
    (name) => (name === "rules-2" ? "never" : { success: name !== "rules" }),
    undefined,
    fakeVault(),
    () => answer(true),
  );
  const yaml = group(false).replace(
    "    run: ./prep.sh",
    "    secrets: [HIDDEN]\n    run: ./prep.sh",
  );
  const { run, launches } = await setup(world, yaml, async ({ services }) => {
    expect(
      await services.connections["secret.save"](
        who,
        { name: "HIDDEN", value: fixture },
        request("save fixture version"),
      ),
    ).toMatchObject({ ok: true });
  });
  expect(await world.pass(450, () => launches("rules-2").length === 1)).toBe(true);
  const check = launches("rules-2")[0]?.spec.execution;
  if (!check) throw new Error("No recheck");
  world.runner.say(check, "Calendar fixture failed");
  expect(
    await world.pass(450, () =>
      world.store.read((tx) => (tx.table("executions").get(check)?.position ?? 0) > 0),
    ),
  ).toBe(true);
  world.store.change((tx) => {
    const secrets = tx.table("secrets");
    const secret = secrets.find({ name: "HIDDEN" })[0];
    const runs = tx.table("runs");
    const saved = runs.get(run);
    if (!saved || !secret) throw new Error("No earlier records");
    secrets.replace(secret, { ...secret, sealed: "", old: [] });
    // Historical records may still have words written before masking.
    const attempts = saved.facts.attempts.map((attempt) =>
      attempt.step === "checks-fix-1"
        ? { ...attempt, output: JSON.stringify({ fixed: true, why: `rules: ${fixture}` }) }
        : attempt,
    );
    runs.replace(saved, { ...saved, facts: { ...saved.facts, attempts } });
  });
  world.runner.end(check, { success: false, reason: "exit code 1" });
  expect(await world.pass(600, () => Boolean([...world.cli.conversations.values()][1]?.[0]))).toBe(
    true,
  );
  const text = [...world.cli.conversations.values()].at(-1)?.[0];
  expect(text).toContain("Previous tries in this run");
  expect(text).not.toContain(fixture);
  expect(text).not.toContain("Calendar fixture failed");
  expect(
    world.facts(run).attempts.find(({ step }) => step === "rules-2")?.failureLog,
  ).toBeUndefined();
});

test("a New Year failure on the baseline is shown with its check and leaves the files alone", async () => {
  const cause = "rules: The calendar test started failing on January 1 on main too.";
  const world = makeWorld(
    (name) => (name === "rules" ? "never" : { success: !resultScript(name) }),
    undefined,
    undefined,
    () => ({ says: JSON.stringify({ fixed: false, why: cause }) }),
  );
  const { until, launches, view } = await setup(world, group(false));
  expect(await world.pass(300, () => launches("rules").length === 1)).toBe(true);
  const execution = launches("rules")[0]?.spec.execution;
  if (!execution) throw new Error("No check");
  world.runner.say(execution, "Calendar test: expected last year.");
  world.runner.end(execution, { success: false, reason: "exit code 1" });
  await until("failed");
  const prompt = [...world.cli.conversations.values()][0]?.[0]?.split("BEGIN CHECK EVIDENCE")[1];
  expect(prompt).toContain('"check":"rules"');
  expect([...world.cli.conversations.values()][0]?.[0]).toContain(
    "same check on the target branch",
  );
  expect(prompt).toContain("Calendar test: expected last year.");
  expect(prompt).not.toContain("types 3");
  expect([...world.cli.conversations.values()][0]?.[0]).toContain("Already passed: types.");
  expect(launches("rules-2")).toHaveLength(0);
  expect((await view()).steps.find(({ name }) => name === "checks-fix-1")?.fix).toEqual({
    fixed: false,
    why: cause,
  });
  expect(world.store.read((tx) => tx.table("asks").find({ state: "open" }))).toEqual([]);
});

test("Resume after a crash gives the agent its unclear attempt, and a new run starts without it", async () => {
  let trips = 0;
  const world = makeWorld(undefined, undefined, undefined, () =>
    ++trips === 1 ? { dies: true } : {},
  );
  const { run, program, until } = await setup(
    world,
    pipeline("  - { id: agent, type: agent, agent: claude, prompt: Check the calendar. }\n"),
  );
  await until("failed");
  expect(world.facts(run).attempts.at(-1)?.state).toBe("lost");
  program.dead = true;
  const recovered = world.live();
  world.boot(recovered);
  const { runs } = recovered.services;
  const view = await runs["run.get"](who, { id: run }, request("before resume"));
  if (!view.ok) throw new Error("No run");
  expect(
    (
      await runs["run.press"](
        who,
        { id: run, step: "agent", button: "resume_step", basis: view.value.basis },
        request("resume"),
      )
    ).ok,
  ).toBe(true);
  await until("succeeded");
  expect([...world.cli.conversations.values()].flat().at(-1)).toContain("agent: unclear.");
  const finished = await runs["run.get"](who, { id: run }, request("before new"));
  if (!finished.ok) throw new Error("No finished run");
  expect(
    (
      await runs["run.press"](
        who,
        { id: run, button: "restart_run", basis: finished.value.basis },
        request("new run"),
      )
    ).ok,
  ).toBe(true);
  expect(await world.pass(450, () => trips === 3)).toBe(true);
  expect([...world.cli.conversations.values()].at(-1)?.[0]).toBe("Check the calendar.");
});

test("repeated steps get at most 2,000 characters of masked history, newest first", async () => {
  const fixture = 'fixture "private" value';
  let count = 0;
  const world = makeWorld(undefined, undefined, fakeVault(), () => ({
    calls: ["Read the calendar fixture"],
    says: `Tried approach ${++count} with ${fixture}. ${"details ".repeat(100)}`,
  }));
  const { press, until } = await setup(
    world,
    pipeline("  - { id: agent, type: agent, agent: claude, prompt: Do the work. }\n"),
    async ({ services }) => {
      expect(
        (
          await services.connections["secret.save"](
            who,
            { name: "HIDDEN", value: fixture },
            request("save fixture"),
          )
        ).ok,
      ).toBe(true);
    },
  );
  await until("succeeded");
  for (let i = 0; i < 7; i++) {
    await press("restart_step", "agent");
    await until("succeeded");
  }
  const history = [...world.cli.conversations.values()].at(-1)?.[0]?.split("\n\n")[1];
  if (!history) throw new Error("No history was delivered");
  expect(history.length).toBeLessThanOrEqual(2000);
  expect(history.split("\n")[1]).toContain('Agent said: "Tried approach 7 with');
  expect(history.split("\n")[1]).toContain(
    'Recorded calls (agent labels): "Read the calendar fixture" (done).',
  );
  expect(history.split("\n")[2]).toContain("Tried approach 6");
  expect(history).toContain("Some earlier details were left out.");
  expect(history).not.toContain("private");
  expect(history).not.toContain("Tried approach 1");
});

// A save can wake the worker before the previous job invocation has returned.
function onHistorySaved(notify: boolean, after: () => void = () => {}) {
  const disk = fakeStore();
  let watching = false;
  const store = {
    ...disk,
    change<T>(work: Parameters<typeof disk.change<T>>[0]) {
      const answer = disk.change((tx) => {
        const result = work(tx);
        if (
          watching &&
          tx
            .table("runs")
            .find({})
            .some(({ facts }) => facts.attempts.at(-1)?.historyGiven)
        ) {
          watching = false;
          if (notify) tx.events.add({ at: 0, about: {}, is: "changed", data: { what: "system" } });
          queueMicrotask(after);
        }
        return result;
      });
      return answer;
    },
  };
  return {
    store,
    watch: () => {
      watching = true;
    },
  };
}

test("a saved retry starts once without waiting for the clock even if a save wakes the worker", async () => {
  const { store, watch } = onHistorySaved(true);
  let asksToLaunch = 0;
  const world = makeWorldOnStore(store, undefined, (backend) => ({
    launch(spec) {
      asksToLaunch++;
      if (spec.epoch > 1) {
        const runId = spec.run;
        if (!runId) throw new Error("No run on the retry");
        const attempts = store.read((tx) => tx.table("runs").get(runId)?.facts.attempts);
        expect(attempts?.find(({ id }) => id === spec.attempt)?.historyGiven).toBe(true);
      }
      return backend.launch(spec);
    },
  }));
  const { press, until, launches, run } = await setup(world, pipeline(agent("agent")));
  await until("succeeded");
  const now = world.clock.now();
  watch();
  await press("restart_step", "agent");
  await new Promise((done) => setImmediate(done));
  expect(world.clock.now()).toBe(now);
  expect(world.facts(run).attempts.at(-1)?.historyGiven).toBe(true);
  expect(launches("agent")).toHaveLength(2);
  await until("succeeded");
  expect(launches("agent")).toHaveLength(2);
  expect(asksToLaunch).toBe(2);
});

test("resuming a restart stopped before launch lists each earlier try once, newest first", async () => {
  let stop = async () => {};
  const { store, watch } = onHistorySaved(false, () => void stop());
  const world = makeWorldOnStore(store, undefined, undefined, undefined, () => ({
    says: "The first try succeeded.",
  }));
  const { press, until, run } = await setup(world, pipeline(agent("agent")));
  await until("succeeded");
  stop = () => press("stop_step", "agent");
  watch();
  await press("restart_step", "agent");
  expect(await world.pass(450, () => world.facts(run).attempts.at(-1)?.state === "stopped")).toBe(
    true,
  );
  await press("resume_step", "agent");
  await until("succeeded");
  const prompt = [...world.cli.conversations.values()].at(-1)?.join("\n");
  expect(prompt?.match(/Previous tries in this run/g)).toHaveLength(1);
  expect(prompt?.match(/^agent: .*$/gm)).toEqual([
    expect.stringContaining("agent: stopped."),
    expect.stringContaining("agent: succeeded."),
  ]);
});

test("resuming a restart that had begun tells its conversation only what is new", async () => {
  let round = 0;
  const world = makeWorld(undefined, undefined, undefined, () =>
    ++round === 1
      ? { says: "The first try succeeded." }
      : { how: "work_limit", calls: ["Read a file"] },
  );
  const { press, until } = await setup(
    world,
    pipeline(agent("agent", "    max_tool_calls: 1\n    on_work_limit: fail\n")),
  );
  await until("succeeded");
  await press("restart_step", "agent");
  await until("failed");
  await press("resume_step", "agent");
  await until("failed");
  const told = [...world.cli.conversations.values()].at(-1)?.join("\n");
  expect(told?.match(/^agent: succeeded\./gm)).toHaveLength(1);
  expect(told?.match(/^agent: failed\./gm)).toHaveLength(1);
});
