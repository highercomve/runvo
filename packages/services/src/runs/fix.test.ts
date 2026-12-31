import { expect, test } from "bun:test";
import { type RunId, type RunState, id as runvoId } from "@runvo/core";
import { askIdOf, fakeVault } from "@runvo/fakes";
import { addOwner, makeWorld, pipeline, request, savePipeline, script, who } from "./world.test";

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
  world: ReturnType<typeof makeWorld>,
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

  const press = async (button: "stop_run" | "restart_step" | "continue_anyway", step?: string) => {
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
  return { run, view, press, until, launches, services: app.services };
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
