import { expect, test } from "bun:test";
import { id, onPoint, type Result } from "@runvo/core";
import { fakeAgents } from "@runvo/fakes";
import { changeLogin } from "../agents/logins";
import { story } from "../agents/story.test";
import { byOwner } from "../starts/request";
import { startWaiting } from "./change";
import { agentLoginsFor, pickForAttempt } from "./modelPick";
import { addOwner, agent, LOGIN, makeWorld, pipeline, request, savePipeline, script, who } from "./world.test";

const CODEX = id<"login">().parse("01890000-0000-7000-8000-00000000000b");
const choices = "[[{agent: claude, model: opus, effort: medium}, {agent: codex, model: gpt, effort: medium}]]";
const picked = (pick = choices, extra = "") => `  - id: one\n    type: agent\n    pick_from: ${pick}\n    prompt: Work\n${extra}`;
const parallel = (...steps: string[]) => `  - id: both\n    parallel:\n${steps.map((step) => step.replace(/^ {2}/gm, "      ")).join("")}`;
const answer = (used: number, resetsAt?: number) => [{ name: "Week", used, counts: "all" as const, resetsAt }];
type World = ReturnType<typeof makeWorld>;

function usage(world: World, claude: number, codex: number, options: { age?: number; reset?: number } = {}) {
  const at = world.clock.now() - (options.age ?? 0);
  world.store.change((tx) => {
    const table = tx.table("logins");
    const first = table.get(LOGIN);
    if (!first) throw new Error("missing login");
    table.replace(first, { ...first, usage: { at, windows: answer(claude, options.reset) } });
    const before = table.get(CODEX);
    const row = { id: CODEX, agent: "codex", folder: "codex-folder", usage: { at, windows: answer(codex, options.reset) } };
    if (before) table.replace(before, row);
    else table.add(row);
  });
  world.logins.current.set(CODEX, "codex-folder");
}

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.value;
}

test("an attempt reads usage after the earlier step and records what it launches and gives", async () => {
  const s = await story([script("before"), picked()], { prepare: (world) => usage(world, 21, 40) });
  await s.until(() => s.world.launched("before").length > 0);
  expect(s.latest().modelPick).toBeUndefined();
  usage(s.world, 62, 42);
  await s.becomes("succeeded");
  expect(s.launches().map(({ spec }) => spec.agent)).toMatchObject([{ agent: "codex", model: "gpt", effort: "medium" }]);
  const selection = { choice: { agent: "codex", model: "gpt", effort: "medium" }, reasons: ["Claude Code (opus, medium): 62% used", "Codex (gpt, medium): 42% used"] };
  expect((await s.view()).steps.find(({ name }) => name === "one")?.modelPick).toEqual(selection);
  expect(value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next()))).toMatchObject({
    ...selection.choice,
    pickReasons: [
      "Claude Code (opus, medium): 62% used. Left out because the chosen model had more quota left.",
      "Codex (gpt, medium): 42% used. Picked because it had the most known quota left at the best available level.",
    ],
  });
  s.world.store.change((tx) => {
    const runs = tx.table("runs");
    const row = runs.get(s.run);
    if (!row) throw new Error("missing run");
    const attempts = row.facts.attempts.map((attempt) => (attempt.step === "one" ? { ...attempt, modelPick: selection } : attempt));
    runs.replace(row, { ...row, facts: { ...row.facts, attempts } });
  });
  expect(value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next()))).toMatchObject({ pickReasons: selection.reasons });
});

test("stale usage is asked before choosing and a failed question is unknown", async () => {
  const s = await story([picked()], {
    prepare(world) {
      usage(world, 21, 40, { age: 600_001 });
      world.logins.usage.set("claude", "No answer from provider");
      world.logins.usage.set("codex", JSON.stringify(answer(73)));
    },
  });
  await s.becomes("succeeded");
  expect([...s.world.runner.executions.values()].map(({ spec }) => spec.ask?.command.join(" ") ?? spec.agent?.agent)).toEqual(["claude usage", "codex usage", "codex"]);
  expect(s.latest().modelPick?.reasons).toEqual(["Claude Code (opus, medium): usage unknown", "Codex (gpt, medium): 73% used"]);
  expect(value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next()))).toMatchObject({
    pickReasons: [expect.stringContaining("the chosen model had known quota left"), expect.stringContaining("Picked because")],
  });
});

test.each([
  [choices, 40, "the chosen model came first at this level"],
  ["[[{agent: claude, model: opus}], [{agent: codex, model: gpt}]]", 10, "a higher level had an available choice"],
] as const)("Given explains why Claude won with %s and Codex usage %i", async (levels, codex, reason) => {
  const s = await story([picked(levels)], { prepare: (world) => usage(world, 40, codex) });
  await s.becomes("succeeded");
  expect(value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next()))).toMatchObject({
    agent: "claude",
    pickReasons: [expect.stringContaining("Picked because"), expect.stringContaining(reason)],
  });
});

test.each([true, false])("a question without a reply is bounded to 30 seconds (cached usage: %s)", async (cached) => {
  let asked: number | undefined;
  let launched: number | undefined;
  const s = await story([picked()], {
    prepare(world) {
      usage(world, 21, 40, { age: 600_001 });
      if (!cached)
        world.store.change((tx) => {
          const table = tx.table("logins");
          const row = table.get(LOGIN);
          if (row) table.replace(row, { ...row, usage: undefined });
        });
    },
    change(runner, clock) {
      return {
        async launch(spec) {
          if (spec.ask?.command[1] === "usage") {
            asked ??= clock.now();
            return new Promise<never>(() => {});
          }
          launched ??= clock.now();
          return runner.launch(spec);
        },
      };
    },
  });
  await s.becomes("succeeded");
  if (asked === undefined || launched === undefined) throw new Error("missing usage question or launch");
  expect(launched - asked).toBeGreaterThanOrEqual(29_500);
  expect(launched - asked).toBeLessThanOrEqual(30_500);
  expect(s.launches()[0]?.spec.agent?.agent).toBe(cached ? "claude" : "codex");
});

test("full choices wait at the limit, tell the owner once, and pick at reset", async () => {
  const s = await story([picked()], {
    prepare(world) {
      usage(world, 90, 95, { reset: world.clock.now() + 60_000 });
      world.store.saved(() => {
        world.store.change((tx) => {
          const projects = tx.table("projects");
          for (const project of projects.find()) {
            if (project.webhooks) continue;
            projects.replace(project, {
              ...project,
              webhooks: [
                {
                  id: "wait-notice",
                  revision: 1,
                  sealed: "fixture",
                  name: "Wait notices",
                  host: "example.com",
                  lastFour: "test",
                  ownNetwork: false,
                  sign: false,
                  waits: true,
                  pipelines: "all",
                  endings: [],
                  on: true,
                },
              ],
            });
          }
        });
      });
    },
  });
  const lastNotice = () => s.world.store.read((tx) => tx.table("projects").find()[0]?.webhooks?.[0]?.last?.at);
  await s.until(() => lastNotice() !== undefined);
  const notifiedAt = lastNotice();
  await s.becomes("waiting_input");
  expect(s.launches()).toHaveLength(0);
  expect(s.asks()).toMatchObject([{ kind: "model_pick", text: "Waiting for the next usage reset." }]);
  expect((await s.view()).steps[0]?.modelPick?.reasons[1]).toContain("95% used, left out");
  expect(value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next()))).toMatchObject({
    pickReasons: [expect.stringContaining("reached the 90% usage limit"), expect.stringContaining("95% used. Left out because it reached the 90% usage limit.")],
  });
  const ask = s.asks()[0]?.id;
  const reset = s.latest().modelPick?.retryAt;
  if (!ask || !reset) throw new Error("no notice or reset");
  s.world.clock.pass(5_000);
  usage(s.world, 91, 96);
  value(await s.press("try_now", "one"));
  await s.until(() => s.asks()[0]?.text === "Waiting for usage to reset.");
  await s.world.pass(10, () => false);
  expect(lastNotice()).toBe(notifiedAt);
  expect(s.asks().map(({ id }) => id)).toEqual([ask]);
  usage(s.world, 90, 95, { reset });
  value(await s.press("try_now", "one"));
  await s.until(() => s.latest().modelPickAt === reset);
  expect(s.launches()).toHaveLength(0);
  s.world.clock.pass(reset - s.world.clock.now());
  await s.becomes("succeeded");
  expect(s.launches()[0]?.spec.agent?.agent).toBe("claude");
  expect(s.asks()).toEqual([]);
});

test("an unoffered model and a missing login wait until the owner retries", async () => {
  const s = await story([script("before"), picked()], {
    prepare: (world) => usage(world, 21, 36),
  });
  await s.becomes("running", "before");
  {
    const world = s.world;
    world.store.change((tx) => {
      const table = tx.table("logins");
      const claude = table.get(LOGIN);
      const codex = table.get(CODEX);
      if (claude && codex) {
        table.replace(claude, { ...claude, models: [] });
        table.replace(codex, { ...codex, expired: true });
      }
    });
  }
  await s.becomes("waiting_input");
  expect(s.latest().modelPick?.reasons).toEqual(["Claude Code (opus, medium): model unavailable, left out", "Codex (gpt, medium): sign in first, left out"]);
  expect(s.latest().modelPickAt).toBeUndefined();
  expect(s.launches()).toHaveLength(0);
  usage(s.world, 21, 36);
  value(await s.press("try_now", "one"));
  await s.becomes("succeeded");
  expect(s.launches()[0]?.spec.agent?.agent).toBe("codex");
});

test("Resume keeps a conversation's pick and Restart chooses again", async () => {
  const s = await story([picked()], { prepare: (world) => usage(world, 15, 55), think: () => ({ holds: true }) });
  await s.until(() => s.latest().agent?.active === true);
  const pick = s.latest().modelPick;
  expect(pick?.choice?.agent).toBe("claude");
  value(await s.press("stop_step", "one"));
  await s.until(() => s.latest().state === "stopped" && s.latest().quiet);
  usage(s.world, 65, 15);
  value(await s.press("resume_step", "one"));
  await s.until(() => s.launches().length === 2);
  expect(s.latest().modelPick).toEqual(pick);
  expect(s.launches()[1]?.spec.agent?.agent).toBe("claude");
  value(await s.press("restart_step", "one"));
  await s.until(() => s.launches().length === 3);
  expect(s.launches()[2]?.spec.agent?.agent).toBe("codex");
  expect(s.latest().modelPick?.choice?.agent).toBe("codex");
});

test.each([true, false])("other_maker_than only excludes a CLI that actually ran (%s)", async (ran) => {
  const s = await story([script("before"), agent("maker", ran ? "" : "    when: {steps.before.status: failed}\n"), picked(choices, "    other_maker_than: maker\n")], {
    prepare: (world) => usage(world, 12, 50),
  });
  await s.becomes("succeeded");
  expect(s.launches().at(-1)?.spec.agent?.agent).toBe(ran ? "codex" : "claude");
});

test.each([false, true])("approved candidates use restricted hosts and a changed folder invalidates the approval (%s)", async (replaceFolder) => {
  const world = makeWorld();
  addOwner(world);
  usage(world, 70, 2);
  const program = world.live();
  const saved = await savePipeline(program, pipeline(picked()));
  const compiled = value(program.services.pipelines.compiled(saved)).compiled;
  const approved = world.store.read((tx) => agentLoginsFor(tx, compiled));
  expect(approved).toEqual([
    { agent: "claude", id: LOGIN, folder: "folder of before" },
    { agent: "codex", id: CODEX, folder: "codex-folder" },
  ]);
  const startKey = "approved start";
  const start = { pipeline: saved, inputs: {}, startKey, ...byOwner(who) };
  const run = world.store.change((tx) => {
    tx.table("start_requests").add({ ...start, id: startKey, version: 1, state: "checking", at: world.clock.now() });
    const logins = tx.table("logins");
    const codex = logins.get(CODEX);
    if (!codex) throw new Error("missing login");
    if (replaceFolder) logins.replace(codex, { ...codex, folder: "new-codex-folder" });
    return program.services.runs.create(tx, start, compiled, "run_as_trusted", approved, ["approved.example"]);
  });
  world.boot(program);
  if (!replaceFolder) {
    expect(await world.pass(200, () => world.facts(run).state === "succeeded")).toBe(true);
    expect([...world.runner.executions.values()].filter(({ spec }) => spec.kind === "agent")).toMatchObject([
      { spec: { hosts: ["api.codex.example", "approved.example"], agent: { agent: "codex", noProviderWebSearch: true } } },
    ]);
    const basis = String(world.facts(run).basis);
    expect(await program.services.runs["run.press"](who, { id: run, basis, button: "restart_step", step: "one" }, request("restart step"))).toMatchObject({
      ok: false,
      problems: [{ text: "Starting again needs a new Run as trusted approval." }],
    });
    expect(await program.services.runs["run.press"](who, { id: run, basis, button: "restart_run" }, request("restart run"))).toMatchObject({
      ok: false,
      problems: [{ text: "Starting again needs a new Run as trusted approval." }],
    });
    return;
  }
  expect(await world.pass(200, () => world.facts(run).state === "waiting")).toBe(true);
  expect([...world.runner.executions.values()].filter(({ spec }) => spec.kind === "agent")).toEqual([]);
  expect(world.facts(run).attempts[0]?.modelPick?.reasons).toEqual(["Claude Code (opus, medium): login needs approval, left out", "Codex (gpt, medium): login needs approval, left out"]);
});

test("a crash before dispatch keeps the saved pick and starts only one container", async () => {
  const s = await story([picked()], { prepare: (world) => usage(world, 15, 65) });
  let saved = false;
  onPoint((point) => {
    if (point === "server.launch_saved" && !saved) {
      saved = true;
      throw new Error("Crash before dispatch");
    }
  });
  try {
    await s.until(() => saved);
    const attempt = s.latest();
    expect(attempt.modelPick?.choice?.agent).toBe("claude");
    expect(s.launches()).toHaveLength(0);
    usage(s.world, 65, 15);
    await s.restart();
    await s.becomes("succeeded");
    expect(s.latest().id).toBe(attempt.id);
    expect(s.latest().modelPick).toEqual(attempt.modelPick);
    expect(s.launches().map(({ spec }) => spec.agent?.agent)).toEqual(["claude"]);
  } finally {
    onPoint(() => {});
  }
});

test("a check's automatic fix uses the picked model and its saved output to rerun the check", async () => {
  const s = await story([script("check", `    fix: {pick_from: ${choices}, rounds: 1}\n`)], {
    prepare: (world) => usage(world, 72, 28),
    play: (step, time) => ({ success: step !== "check" || time > 1 }),
    think: () => ({ says: '{"fixed":true,"why":"I repaired it."}' }),
  });
  await s.until(() => s.world.facts(s.run).state === "succeeded");
  expect(s.launches().map(({ spec }) => spec.agent?.agent)).toEqual(["codex"]);
  expect(s.latest("check-fix-1").modelPick?.choice).toEqual({ agent: "codex", model: "gpt", effort: "medium" });
  expect(s.world.launched("check")).toHaveLength(2);
});

test("Try again after the picked agent hits a limit keeps its conversation and choice", async () => {
  const s = await story([picked()], { prepare: (world) => usage(world, 15, 55), think: () => ({ holds: true }) });
  await s.until(() => s.latest().agent?.active === true);
  const first = s.launches()[0]?.spec;
  const shim = first && s.world.runner.shims.get(first.execution);
  if (!shim) throw new Error("no running agent");
  const pick = s.latest().modelPick;
  shim.emit({ is: "turn_ended", turn: 1, how: "quota", promptRefused: true, until: s.world.clock.now() + 60_000, calls: { total: 0, open: [], failed: [] }, used: { calls: 0, milliseconds: 0 } });
  await s.becomes("waiting_input");
  usage(s.world, 75, 12);
  await s.until(() => shim.commands.some(({ do: kind }) => kind === "checkpoint"));
  shim.emit({ is: "checkpointed" });
  await s.until(() => s.latest().quiet);
  value(await s.press("try_now", "one"));
  await s.until(() => s.launches().length === 2);
  expect(s.latest().modelPick).toEqual(pick);
  expect(s.launches()[1]?.spec.agent).toMatchObject({ agent: "claude", model: "opus", effort: "medium" });
});

test("the installation's usage limit can skip the best level", async () => {
  const s = await story([picked("[[{agent: claude, model: opus}], [{agent: codex, model: gpt}]]")], {
    prepare(world) {
      usage(world, 71, 65);
      world.store.change((tx) => tx.table("settings").add({ id: "app", value: { modelPickUsageLimit: 70 } }));
    },
  });
  await s.becomes("succeeded");
  expect(s.latest().modelPick).toMatchObject({ choice: { agent: "codex" }, reasons: ["Claude Code (opus): 71% used, left out", "Codex (gpt): 65% used"] });
});

test("Stop during a usage question prevents a late answer from starting the step", async () => {
  let finishQuestion: (() => void) | undefined;
  let cli: World["runner"] | undefined;
  const s = await story([picked()], {
    prepare(world) {
      cli = world.runner;
      usage(world, 21, 40, { age: 600_001 });
    },
    change(runner) {
      return {
        async launch(spec) {
          if (spec.ask?.command[1] === "usage") {
            if (spec.ask.agent === "claude")
              await new Promise<void>((done) => {
                finishQuestion = done;
              });
            const launched = await runner.launch(spec);
            cli?.say(spec.execution, JSON.stringify(answer(20)));
            cli?.end(spec.execution, { success: true });
            return launched;
          }
          return runner.launch(spec);
        },
      };
    },
  });
  await s.until(() => finishQuestion !== undefined);
  value(await s.press("stop_run"));
  finishQuestion?.();
  await s.becomes("stopped");
  await s.quiet();
  expect(s.launches()).toEqual([]);
  expect(s.latest().modelPick).toBeUndefined();
});

test("a step that becomes unclear after a model wait gets a new Inbox notice", async () => {
  const s = await story([picked()], {
    prepare: (world) => usage(world, 90, 95, { reset: world.clock.now() + 60_000 }),
    think: () => ({ dies: true }),
  });
  await s.becomes("waiting_input");
  expect(s.asks()).toMatchObject([{ kind: "model_pick" }]);
  s.world.clock.pass(60_000);
  await s.becomes("lost");
  expect(s.asks()).toMatchObject([{ kind: "unclear" }]);
});

test("the usage wait expires at its deadline even if the first reset is a day away", async () => {
  const s = await story([picked(choices, "    interaction: {timeout: 1m}\n")], {
    prepare: (world) => usage(world, 90, 95, { reset: world.clock.now() + 86_400_000 }),
  });
  await s.becomes("waiting_input");
  const deadline = (await s.view()).steps[0]?.quotaExpiresAt;
  if (!deadline) throw new Error("no usage wait deadline");
  s.world.clock.pass(30_000);
  value(await s.press("try_now", "one"));
  await s.until(() => !s.world.store.everything().jobs.some(({ job }) => job.do === "pick_model"));
  expect((await s.view()).steps[0]?.quotaExpiresAt).toBe(deadline);
  s.world.clock.pass(deadline - s.world.clock.now());
  await s.becomes("failed");
  expect(s.latest().reason).toBe("The usage limit wait expired.");
  expect(s.launches()).toEqual([]);
  expect(s.asks()).toEqual([]);
});

test("signing in wakes a model pick waiting for a login", async () => {
  const s = await story([picked("[[{agent: claude, model: opus}]]")], { signedOut: true });
  await s.becomes("waiting_input");
  expect(s.latest().modelPick?.reasons).toEqual(["Claude Code (opus): sign in first, left out"]);
  await s.signIn("me@example.com");
  await s.becomes("succeeded");
  expect(s.launches()[0]?.spec.agent?.agent).toBe("claude");
});

test("an open sign-in terminal leaves the current login eligible", async () => {
  const s = await story([script("before"), picked("[[{agent: claude, model: opus}]]")], { prepare: (world) => usage(world, 12, 60) });
  await s.becomes("running", "before");
  value(await s.services().agents["agent.sign_in"](who, { agent: "claude" }, s.next()));
  await s.becomes("succeeded");
  expect(s.launches()[0]?.spec.login?.folder).toBe("folder of before");
});

test("a pick retries a failed usage question even if the older answer is still fresh", async () => {
  const s = await story([picked()], {
    prepare(world) {
      usage(world, 12, 60);
      world.logins.usage.set("claude", JSON.stringify(answer(15)));
      world.store.change((tx) => {
        const table = tx.table("logins");
        const row = table.get(LOGIN);
        if (row) table.replace(row, { ...row, usageFailedAt: world.clock.now() });
      });
    },
  });
  await s.becomes("succeeded");
  expect(s.latest().modelPick?.reasons[0]).toContain("15% used");
  expect(s.launches()[0]?.spec.agent?.agent).toBe("claude");
});

test("a picked agent that needs sign-in keeps its conversation and uses the new login", async () => {
  const s = await story([picked()], {
    prepare: (world) => usage(world, 15, 60),
    think: (heard) => (heard.length === 1 ? { how: "sign_in", calls: ["ls"] } : {}),
  });
  await s.becomes("waiting_input");
  const choice = s.latest().modelPick?.choice;
  expect(s.asks()).toMatchObject([{ kind: "sign_in" }]);
  await s.signIn("me@example.com");
  await s.becomes("succeeded");
  const [first, second] = s.launches();
  expect(second?.spec.login?.folder).toBe("folder-1");
  expect(second?.spec.files.goOnWith).toBe(first?.spec.execution);
  expect(s.latest().modelPick?.choice).toEqual(choice);
});

test("Stop during a sibling's restart lets Resume schedule the interrupted pick again", async () => {
  let finishQuestion: (() => void) | undefined;
  let finishFence: (() => void) | undefined;
  const s = await story([parallel(script("sibling"), picked())], {
    prepare: (world) => usage(world, 21, 40, { age: 600_001 }),
    change(runner) {
      return {
        async launch(spec) {
          if (spec.ask?.command[1] === "usage" && !finishQuestion)
            await new Promise<void>((done) => {
              finishQuestion = done;
            });
          return runner.launch(spec);
        },
        async raise_epoch(...args) {
          await new Promise<void>((done) => {
            finishFence = done;
          });
          return runner.raise_epoch(...args);
        },
      };
    },
  });
  await s.becomes("succeeded", "sibling");
  await s.until(() => !!finishQuestion);
  value(await s.press("restart_step", "sibling"));
  await s.until(() => !!finishFence);
  value(await s.press("stop_run"));
  finishFence?.();
  finishQuestion?.();
  await s.until(() => s.world.facts(s.run).state === "stopped");
  await s.until(() => !s.world.store.everything().jobs.some(({ job }) => job.do === "pick_model"));
  value(await s.press("resume_run"));
  // Resuming the stopped sibling raises its epoch again.
  await s.until(() => s.world.facts(s.run).restarting !== undefined);
  await s.world.pass(5, () => false);
  finishFence?.();
  await s.becomes("succeeded");
  expect(s.launches()).toHaveLength(1);
});

test("an approved pick waits if the login signs out before slot assignment", async () => {
  const world = makeWorld();
  addOwner(world);
  usage(world, 20, 70);
  const program = world.live();
  const saved = await savePipeline(program, pipeline(picked()));
  const compiled = value(program.services.pipelines.compiled(saved)).compiled;
  const start = { pipeline: saved, inputs: {}, startKey: "approved start", ...byOwner(who) };
  const run = world.store.change((tx) => {
    tx.table("start_requests").add({ ...start, id: start.startKey, version: 1, state: "checking", at: world.clock.now() });
    return program.services.runs.create(tx, start, compiled, "run_as_trusted", agentLoginsFor(tx, compiled), ["approved.example"]);
  });
  const unsubscribe = world.store.saved(() => {
    if (!world.facts(run).attempts[0]?.modelPick?.choice) return;
    unsubscribe();
    world.store.change((tx) => changeLogin(tx, world.clock, LOGIN, { expired: true }));
  });
  world.boot(program);
  expect(await world.pass(200, () => world.rows().some((row) => row.waitReason?.startsWith("Sign in")))).toBe(true);
  expect(world.store.read((tx) => tx.table("asks").find({ run, kind: "sign_in", state: "open" }))).toHaveLength(1);
  expect([...world.runner.executions.values()].filter(({ spec }) => spec.kind === "agent")).toEqual([]);
  world.store.change((tx) => {
    const logins = tx.table("logins");
    const former = logins.get(LOGIN);
    if (!former) throw new Error("missing login");
    logins.remove(LOGIN);
    logins.add({ ...former, id: id<"login">().parse(world.clock.newId()), expired: undefined });
  });
  // The selected CLI has an active login again, but its new login ID was never approved.
  world.store.change((tx) => startWaiting(tx));
  expect(await world.pass(200, () => world.facts(run).state === "failed")).toBe(true);
  expect(world.facts(run).attempts[0]?.reason).toBe("This agent login needs approval.");
  expect([...world.runner.executions.values()].filter(({ spec }) => spec.kind === "agent")).toEqual([]);
});

test("other_maker_than still sees the CLI of a resumed maker with no execution of its own", async () => {
  const s = await story([agent("maker"), script("before"), picked(choices, "    other_maker_than: maker\n")], {
    prepare: (world) => usage(world, 12, 50),
  });
  await s.becomes("running", "before");
  // Resume can leave a successful attempt with the maker's result and no new execution.
  s.world.store.change((tx) => {
    const table = tx.table("runs");
    const row = table.get(s.run);
    const maker = row?.facts.attempts.find(({ step }) => step === "maker");
    if (!row || !maker || maker.state !== "succeeded") throw new Error("missing completed maker");
    const resumed = { ...maker, id: id<"attempt">().parse(s.world.clock.newId()), resumeFrom: maker.id };
    table.replace(row, { ...row, facts: { ...row.facts, attempts: [...row.facts.attempts, resumed] } });
  });
  await s.becomes("succeeded");
  expect(s.latest().modelPick?.choice?.agent).toBe("codex");
});

test("a restricted pick excludes a CLI that cannot disable provider web search", async () => {
  const s = await story([script("before"), picked(choices)]);
  const agy = id<"login">().parse(s.world.clock.newId());
  const catalog = { ...fakeAgents, list: () => [...fakeAgents.list(), "agy"] };
  s.world.store.change((tx) => tx.table("logins").add({ id: agy, agent: "agy", folder: "agy-folder" }));
  const pick = s.world.store.read((tx) => {
    const run = tx.table("runs").get(s.run);
    const step = run?.facts.compiled.steps.find(({ step }) => step.id === "one")?.step;
    if (!run || step?.type !== "agent" || !Array.isArray(step.pick_from)) throw new Error("missing model choices");
    const approved = { ...run, trust: "run_as_trusted" as const, approvedAgentLogins: [...agentLoginsFor(tx, run.facts.compiled), { id: agy, folder: "agy-folder" }] };
    return pickForAttempt(tx, approved, { ...step, pick_from: [[{ agent: "agy", model: "gemini" }], ...step.pick_from] }, catalog, s.world.clock.now());
  });
  expect(pick.reasons[0]).toContain("cannot disable provider web search");
  expect(pick.choice?.agent).toBe("claude");
});
