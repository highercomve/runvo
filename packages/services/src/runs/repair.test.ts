import { expect, test } from "bun:test";
import { type Caller, id, onPoint, type Result, type RunState } from "@runvo/core";
import { fakeVault } from "@runvo/fakes";
import { STANDBY_REFUSAL } from "../system/backup";
import {
  addOwner,
  LOGIN,
  makeWorld,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "./world.test";

const value = <T>(result: Result<T>) => {
  if (!result.ok) throw new Error(result.problems[0]?.text);
  return result.value;
};

const fileId = id<"file">().parse;

const answer = (fixed: boolean) => ({
  says: JSON.stringify({ fixed, why: fixed ? "Repaired." : "Unrelated failure." }),
});

const success = (fixed = true) =>
  makeWorld(
    (step, time) => ({ success: step === "rules" ? time > 1 : !step.includes("CHECK_0") }),
    undefined,
    undefined,
    () => answer(fixed),
  );

async function setup(
  world: ReturnType<typeof makeWorld>,
  yaml = pipeline(script("rules"), script("last")),
  before?: (app: ReturnType<typeof world.live>) => Promise<void>,
) {
  const app = world.live();
  addOwner(world);
  await before?.(app);
  const id = await savePipeline(app, yaml);
  world.boot(app);
  let seq = 0;
  const next = () => request(`manual-fix-${++seq}`);
  const start = async () => {
    const { run } = value(
      await app.services.starts["start.now"](who, { pipeline: id, inputs: {} }, next()),
    );
    if (!run) throw new Error("No run.");
    return run;
  };
  const run = await start();
  const until = async (state: RunState) =>
    expect(await world.pass(600, () => world.facts(run).state === state)).toBe(true);
  const view = async () => value(await app.services.runs["run.get"](who, { id: run }, next()));
  const press = (step: string, basis: string, note?: string, caller: Caller = who) =>
    app.services.runs["run.press"](
      caller,
      { id: run, step, basis, button: "fix_failure", repair: { agent: "claude", note } },
      next(),
    );

  const launches = (name: string) =>
    [...world.runner.executions.values()].filter(
      ({ spec }) => spec.owner.endsWith(`/${name}`) && spec.run === run,
    );
  return { app, id, run, start, until, view, press, launches, next };
}

test("a failed run from YAML without fix runs to its last step with the repaired files", async () => {
  const world = success();
  const s = await setup(world);
  await s.until("failed");
  const shown = await s.view();
  expect(shown.buttons).toContainEqual(
    expect.objectContaining({
      name: "fix_failure",
      step: "rules",
      runsAgain: ["rules"],
      warning: expect.stringContaining("network"),
    }),
  );
  expect(value(await s.press("rules", shown.basis)).state).toBe("running");
  expect(value(await s.app.services.runs["run.list"](who, {}, s.next())).items[0]).toMatchObject({
    id: s.run,
    state: "running",
  });
  await s.until("succeeded");
  const file = s.launches("rules-fix-1")[0]?.files;
  expect(file).toBeDefined();
  expect(s.launches("rules-2")[0]?.spec.files.from).toBe(fileId(file));
  expect(s.launches("last")[0]?.spec.files.from).toBe(fileId(s.launches("rules-2")[0]?.files));
  expect(s.launches("rules")).toHaveLength(1);
  expect(
    value(await s.app.services.pipelines["pipeline.get"](who, { id: s.id }, s.next())),
  ).toMatchObject({ version: 1, yaml: pipeline(script("rules"), script("last")) });
  expect(
    world.store.read((tx) => tx.table("audit").find({ action: "run.fix_failure" })),
  ).toHaveLength(1);
});

test("fixed false leaves the required check failed, with Explain and another fix available on the result", async () => {
  const world = success(false);
  const s = await setup(world);
  await s.until("failed");
  value(await s.press("rules", (await s.view()).basis));
  await s.until("failed");
  const shown = await s.view();
  expect(s.launches("rules-2")).toHaveLength(0);
  expect(s.launches("last")).toHaveLength(0);
  expect(shown.steps.find(({ name }) => name === "rules-result")).toMatchObject({
    state: "failed",
    explain: { available: true },
  });
  expect(shown.buttons).toContainEqual(
    expect.objectContaining({ name: "fix_failure", step: "rules-result" }),
  );
});

test("a second fix uses the recheck's evidence and starts one new round", async () => {
  const world = makeWorld(
    (step, time) => ({ success: step === "rules" ? time > 2 : !step.includes("CHECK_0") }),
    undefined,
    undefined,
    () => answer(true),
  );
  const s = await setup(world);
  await s.until("failed");
  value(await s.press("rules", (await s.view()).basis));
  await s.until("failed");
  value(await s.press("rules-result", (await s.view()).basis));
  await s.until("succeeded");
  expect(s.launches("rules-fix-1")).toHaveLength(1);
  expect(s.launches("rules-fix-2")).toHaveLength(1);
  expect([...world.cli.conversations.values()].at(-1)?.[0]).toContain(
    '"check":"rules","step":"rules-2"',
  );
  expect(s.launches("last")).toHaveLength(1);
});

test("fix reruns later work on a succeeded run with a tolerated failure, and only one tap can use a basis", async () => {
  const s = await setup(
    success(),
    pipeline(
      script("rules", "    continue_on_error: true\n"),
      script("last", "    network: [example.com]\n"),
    ),
  );
  await s.until("succeeded");
  const { basis, buttons } = await s.view();
  expect(buttons).toContainEqual(
    expect.objectContaining({
      name: "fix_failure",
      runsAgain: ["rules", "last"],
      warning: expect.stringContaining("last"),
    }),
  );
  const pressed = await Promise.all([s.press("rules", basis), s.press("rules", basis)]);
  expect(pressed.filter(({ ok }) => ok)).toHaveLength(1);
  expect(pressed.find(({ ok }) => !ok)).toMatchObject({
    problems: [{ code: "changed_meanwhile" }],
  });
  await s.until("succeeded");
  expect(s.launches("rules-fix-1")).toHaveLength(1);
  expect(s.launches("last")).toHaveLength(2);
  expect(s.launches("last")[1]?.spec.files.from).toBe(fileId(s.launches("rules-2")[0]?.files));
});

test("untrusted, expired, standby, locked and CLI requests are refused", async () => {
  const world = success();
  const s = await setup(world);
  await s.until("failed");
  const set = (trust: "trusted" | "untrusted", expired = false) =>
    world.store.change((tx) => {
      const table = tx.table("runs");
      const row = table.get(s.run);
      if (row)
        table.replace(row, { ...row, trust, facts: { ...row.facts, restartsExpired: expired } });
    });

  const attempt = async (caller = who, app = s.app) =>
    app.services.runs["run.press"](
      caller,
      {
        id: s.run,
        step: "rules",
        basis: (await s.view()).basis,
        button: "fix_failure",
        repair: { agent: "claude" },
      },
      s.next(),
    );
  set("untrusted");
  expect((await s.view()).buttons.some(({ name }) => name === "fix_failure")).toBe(false);
  expect(await attempt()).toMatchObject({
    ok: false,
    problems: [{ text: "Only trusted runs can use a fixing agent." }],
  });
  set("trusted", true);
  expect((await s.view()).buttons.some(({ name }) => name === "fix_failure")).toBe(false);
  expect(await attempt()).toMatchObject({
    ok: false,
    problems: [{ text: "The files for this run have expired." }],
  });
  set("trusted");
  const reader: Caller = {
    ...who,
    entry: "cli",
    key: { id: "cli-key", projects: "all", name: "Test key", may: "read_and_run" },
  };
  expect(await attempt(reader)).toMatchObject({ ok: false, problems: [{ code: "not_allowed" }] });
  world.store.change((tx) => tx.table("settings").add({ id: "standby", value: { originals: [] } }));
  expect(await attempt(who, world.live())).toMatchObject({
    ok: false,
    problems: [{ text: STANDBY_REFUSAL }],
  });
  world.store.change((tx) => {
    tx.table("settings").remove("standby");
    tx.table("settings").add({ id: "locked", value: "Test lock." });
  });
  expect(await attempt(who, world.live())).toMatchObject({
    ok: false,
    problems: [{ text: "The app is locked: Test lock." }],
  });
  expect(s.launches("rules-fix-1")).toHaveLength(0);
});

test("a fix takes the queue key without replacing the newer run", async () => {
  const world = makeWorld(
    (step, time) =>
      step === "rules" && time === 2 ? "never" : { success: step !== "rules" || time > 1 },
    undefined,
    undefined,
    () => answer(true),
  );
  const yaml = pipeline(script("rules"), script("last")).replace(
    "steps:",
    'concurrency: { key: "same", on_conflict: cancel_previous }\nsteps:',
  );
  const s = await setup(world, yaml);
  await s.until("failed");
  const newer = await s.start();
  expect(
    await world.pass(600, () =>
      world
        .launched("rules")
        .some(({ spec, facts }) => spec.run === newer && facts.state === "running"),
    ),
  ).toBe(true);
  const own = value(await s.press("rules", (await s.view()).basis));
  expect(own).toMatchObject({ state: "queued", waitingFor: { id: newer } });
  expect((await s.press("rules", own.basis)).ok).toBe(false);
  const current = world.launched("rules").find(({ spec }) => spec.run === newer);
  if (!current) throw new Error("Missing newer run.");
  expect(current.facts.state).toBe("running");
  expect(s.launches("rules-fix-1")).toHaveLength(0);
  world.runner.end(current.spec.execution, { success: true });
  await s.until("succeeded");
  expect(s.launches("rules-fix-1")).toHaveLength(1);
});

test("a crash just after the tap keeps the masked note and log and launches the saved round once", async () => {
  const standIn = "private test value to mask";
  const world = makeWorld(
    (step, time) => (step === "rules" && time === 1 ? "never" : { success: true }),
    undefined,
    fakeVault(),
    () => answer(true),
  );
  const s = await setup(world, pipeline(script("rules"), script("last")), async ({ services }) => {
    value(
      await services.connections["secret.save"](
        who,
        { name: "HIDDEN", value: standIn },
        request("secret"),
      ),
    );
  });
  expect(await world.pass(600, () => s.launches("rules").length === 1)).toBe(true);
  const execution = s.launches("rules")[0]?.spec.execution;
  if (!execution) throw new Error("Missing check.");
  world.runner.say(execution, `Log says ${standIn}`);
  world.runner.end(execution, { success: false });
  await s.until("failed");
  const { basis } = await s.view();
  onPoint((point) => {
    if (point !== "server.restart_saved") return;
    s.app.dead = true;
    throw new Error("Killed after saving the tap.");
  });
  try {
    await expect(
      s.press("rules", basis, `Keep ${standIn} safe. ${"${{ inputs.literal }}"}`),
    ).rejects.toThrow("Killed after saving the tap.");
  } finally {
    onPoint(() => {});
  }
  expect(s.launches("rules-fix-1")).toHaveLength(0);
  const saved = world.facts(s.run).compiled.steps.find(({ repair }) => repair)?.repair;
  expect(saved?.note).toMatch(/Keep \*+ safe\./);
  const restarted = world.live();
  world.boot(restarted);
  await s.until("succeeded");
  expect(s.launches("rules-fix-1")).toHaveLength(1);
  expect(s.launches("last")).toHaveLength(1);
  const heard = [...world.cli.conversations.values()].flat().join("\n");
  expect(heard).toMatch(/Keep \*+ safe\. \$\{\{ inputs\.literal \}\}/);
  expect(heard).toMatch(/Log says \*+/);
  expect(heard).not.toContain(standIn);
});

test("a signed-out repair asks for sign-in, and Stop everything stops it", async () => {
  const world = success();
  const s = await setup(world);
  await s.until("failed");
  world.store.change((tx) => tx.table("logins").remove(LOGIN));
  value(await s.press("rules", (await s.view()).basis));
  expect(
    await world.pass(600, () =>
      world.store.read(
        (tx) => tx.table("asks").find({ run: s.run, kind: "sign_in", state: "open" }).length === 1,
      ),
    ),
  ).toBe(true);
  world.store.change((tx) => s.app.services.runs.stopAll(tx));
  await s.until("stopped");
  expect(s.launches("rules-fix-1")).toHaveLength(0);
  expect(s.launches("rules-2")).toHaveLength(0);
});

test("a failed group's YAML result can add one round that repeats its publisher and all checks", async () => {
  const world = makeWorld(
    (step, time) => ({
      success: step === "rules" ? time > 2 : !step.includes("CHECK_0"),
      output: `${step} ${time}`,
    }),
    undefined,
    undefined,
    () => answer(true),
  );
  const s = await setup(
    world,
    pipeline(
      script("prep"),
      `  - id: checks
    fix: { agent: claude, rounds: 1, prompt: Keep every check. }
    parallel:
      - { id: gen, type: script, image: alpine:3, run: ./gen.sh, publish: true, replay_safe: true }
      - { id: rules, type: script, image: alpine:3, run: ./rules.sh }
`,
      script("last", '    env: { CHECK_OUTPUT: "${{ steps.rules.output }}" }\n'),
    ),
  );
  await s.until("failed");
  const shown = await s.view();
  expect(shown.buttons).toContainEqual(
    expect.objectContaining({
      name: "fix_failure",
      step: "checks-result",
      warning: expect.stringContaining("gen"),
    }),
  );
  value(await s.press("checks-result", shown.basis));
  await s.until("succeeded");
  expect(s.launches("gen-3")).toHaveLength(1);
  expect(s.launches("rules-3")).toHaveLength(1);
  expect(s.launches("last")[0]?.spec).toMatchObject({
    env: { CHECK_OUTPUT: "rules 3" },
    files: { from: s.launches("gen-3")[0]?.files },
  });
});

const parallel = (...members: string[]) =>
  `  - id: checks\n    parallel:\n${members.map((member) => `      - ${member}\n`).join("")}`;

const rules = "{ id: rules, type: script, image: alpine:3, run: ./rules.sh";
const other = "{ id: other, type: script, image: alpine:3, run: ./other.sh";
const agent = "{ id: deploy, type: agent, agent: claude, prompt: Deploy }";

test("a manual round preserves Continue anyway on another script in a mixed group", async () => {
  const world = makeWorld(
    (step, time) => ({ success: step !== "other" && (step !== "rules" || time > 1) }),
    undefined,
    undefined,
    () => answer(true),
  );
  const s = await setup(
    world,
    pipeline(parallel(`${rules}, continue_on_error: true }`, `${other} }`, agent), script("last")),
  );
  await s.until("failed");
  value(
    await s.app.services.runs["run.press"](
      who,
      { id: s.run, step: "other", basis: (await s.view()).basis, button: "continue_anyway" },
      s.next(),
    ),
  );
  await s.until("succeeded");
  value(await s.press("rules", (await s.view()).basis));
  await s.until("succeeded");
  expect(world.facts(s.run).attempts.findLast(({ step }) => step === "other")?.toleratedBy).toEqual(
    who.actor,
  );
  expect(s.launches("rules-fix-1")[0]?.spec.files.siblings.other).toBeUndefined();
  expect(s.launches("rules-result")).toHaveLength(0);
  expect(s.launches("last")).toHaveLength(2);
});

test("a manual fix keeps completed YAML repairs in a mixed group, even if its own result fails again", async () => {
  const world = makeWorld(
    (step, time) => ({
      success: step === "other" ? time > 1 : step === "deploy" || step === "last",
    }),
    undefined,
    undefined,
    () => answer(true),
  );
  const yamlFix = ", fix: { agent: claude, rounds: 1 } }";
  const s = await setup(
    world,
    pipeline(parallel(rules + yamlFix, other + yamlFix, agent), script("last")),
  );
  await s.until("failed");
  const shown = await s.view();
  const button = shown.buttons.find(
    ({ name, step }) => name === "fix_failure" && step === "rules-result",
  );
  expect(button?.runsAgain).toEqual(["rules-2", "rules-result"]);
  value(await s.press("rules-result", shown.basis));
  await s.until("failed");
  expect(s.launches("other-fix-1")).toHaveLength(1);
  expect(s.launches("other-2")).toHaveLength(1);
  expect((await s.view()).steps.find(({ name }) => name === "other-2")?.state).toBe("succeeded");
});

test("the manual fixer receives a failed sibling's published workspace even after a crash during publication", async () => {
  const world = makeWorld(
    (step, time) => ({ success: step !== "rules" || time > 1 }),
    undefined,
    undefined,
    () => answer(true),
  );
  const s = await setup(
    world,
    pipeline(
      parallel(`${rules} }`, `${other}, fix: { agent: claude, rounds: 1 } }`),
      script("last"),
    ),
  );
  await s.until("failed");
  const { basis } = await s.view();
  onPoint((point) => {
    if (point !== "server.published") return;
    s.app.dead = true;
    throw new Error("Killed after publishing the sibling's files.");
  });
  try {
    value(await s.press("rules", basis));
    expect(await world.pass(600, () => s.app.dead)).toBe(true);
  } finally {
    onPoint(() => {});
  }
  expect(s.launches("checks-fix-2")).toHaveLength(0);
  world.boot(world.live());
  await s.until("succeeded");
  expect(s.launches("rules-3")).toHaveLength(1);
  expect(s.launches("other-3")).toHaveLength(1);
  expect(s.launches("other-fix-1")).toHaveLength(0);
  const snapshot = fileId(s.launches("rules")[0]?.files);
  expect(s.launches("checks-fix-2")[0]?.spec).toMatchObject({
    files: { siblings: { rules: snapshot } },
    env: { RUNVO_FAILED_SIBLINGS: "rules" },
  });
  expect(s.launches("last")).toHaveLength(1);
});

test.each(["Stop", "Stop everything"])(
  "%s cancels a fix waiting for its queue key",
  async (action) => {
    const world = makeWorld(
      (step, time) =>
        step === "rules" && time === 2 ? "never" : { success: step !== "rules" || time > 1 },
      undefined,
      undefined,
      () => answer(true),
    );
    const yaml = pipeline(script("rules"), script("last")).replace(
      "steps:",
      'concurrency: { key: "same", on_conflict: cancel_previous }\nsteps:',
    );
    const s = await setup(world, yaml);
    await s.until("failed");
    const newer = await s.start();
    expect(
      await world.pass(600, () =>
        world
          .launched("rules")
          .some(({ spec, facts }) => spec.run === newer && facts.state === "running"),
      ),
    ).toBe(true);
    expect(value(await s.press("rules", (await s.view()).basis)).state).toBe("queued");
    if (action === "Stop") {
      const stopped = value(
        await s.app.services.runs["run.press"](
          who,
          { id: s.run, basis: (await s.view()).basis, button: "stop_run" },
          s.next(),
        ),
      );
      expect(stopped.state).toBe("stopped");
    } else world.store.change((tx) => s.app.services.runs.stopAll(tx));
    expect((await s.view()).state).toBe("stopped");
    const current = world.launched("rules").find(({ spec }) => spec.run === newer);
    if (!current) throw new Error("Missing newer run.");
    if (action === "Stop") world.runner.end(current.spec.execution, { success: true });
    expect(
      await world.pass(600, () => ["succeeded", "stopped"].includes(world.facts(newer).state)),
    ).toBe(true);
    expect((await s.view()).state).toBe("stopped");
    expect(s.launches("rules-fix-1")).toHaveLength(0);
  },
);

test.each(["claude", "codex"])(
  "a manual round with %s reports the saved agent only when it keeps that agent",
  async (agent) => {
    const world = success(false);
    const yaml = pipeline(
      script("rules", "    fix: { use: fixer@1, rounds: 1 }\n"),
      script("last"),
    );
    const s = await setup(world, yaml, async ({ services }) => {
      value(
        await services.agents["agent.save"](
          who,
          {
            name: "fixer",
            purpose: "Repair failed rules",
            definition: { cli: "claude", knowledge: "off", max_tool_calls: 12 },
          },
          request("save-fixer"),
        ),
      );
    });
    await s.until("failed");
    const { basis } = await s.view();
    value(
      await s.app.services.runs["run.press"](
        who,
        { id: s.run, step: "rules-result", basis, button: "fix_failure", repair: { agent } },
        s.next(),
      ),
    );
    const given = value(
      await s.app.services.runs["run.given"](who, { id: s.run, step: "rules-fix-2" }, s.next()),
    );
    const definition = world
      .facts(s.run)
      .compiled.steps.find(({ step }) => step.id === "rules-fix-2")?.step;
    if (agent === "claude") {
      expect(given).toMatchObject({ agent, saved: { name: "fixer", version: 1 }, callLimit: 12 });
      expect(definition).toMatchObject({ knowledge: "off" });
    } else {
      expect(given).toMatchObject({ agent });
      expect(given).not.toHaveProperty("saved");
    }
  },
);

test("a crash before committing the tap leaves the run, the queue and the audit unchanged", async () => {
  const world = success();
  const yaml = pipeline(script("rules"), script("last")).replace(
    "steps:",
    'concurrency: { key: "same", on_conflict: queue }\nsteps:',
  );
  const s = await setup(world, yaml);
  await s.until("failed");
  const shown = await s.view();
  const durable = world.store.everything();
  world.store.failNext();
  await expect(s.press("rules", shown.basis)).rejects.toThrow("crash before saving");
  s.app.dead = true;
  expect(world.store.everything()).toEqual(durable);
  const restarted = world.live();
  world.boot(restarted);
  value(
    await restarted.services.runs["run.press"](
      who,
      {
        id: s.run,
        step: "rules",
        basis: shown.basis,
        button: "fix_failure",
        repair: { agent: "claude" },
      },
      s.next(),
    ),
  );
  await s.until("succeeded");
  expect(s.launches("rules-fix-1")).toHaveLength(1);
});
