import { expect, test } from "bun:test";
import { type AttemptId, id, onPoint, type Result } from "@runvo/core";
import { fakeAgents } from "@runvo/fakes";
import { changeLogin } from "../agents/logins";
import { story } from "../agents/story.test";
import { byOwner } from "../starts/request";
import { startWaiting } from "./change";
import { agentLoginsFor, pickForAttempt } from "./modelPick";
import {
  addOwner,
  agent,
  LOGIN,
  makeWorld,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "./world.test";

const CODEX = id<"login">().parse("01890000-0000-7000-8000-00000000000b");

const choices =
  "[[{agent: claude, model: opus, effort: medium}, {agent: codex, model: gpt, effort: medium}]]";

const picked = (pick = choices, extra = "") =>
  `  - id: one\n    type: agent\n    pick_from: ${pick}\n    prompt: Work\n${extra}`;

const parallel = (...steps: string[]) =>
  `  - id: both\n    parallel:\n${steps.map((step) => step.replace(/^ {2}/gm, "      ")).join("")}`;

const answer = (used: number, resetsAt?: number) => [
  { name: "Week", used, counts: "all" as const, resetsAt },
];

type World = ReturnType<typeof makeWorld>;

function usage(
  world: World,
  claude: number,
  codex: number,
  options: { age?: number; reset?: number } = {},
) {
  const at = world.clock.now() - (options.age ?? 0);
  world.store.change((tx) => {
    const table = tx.table("logins");
    const first = table.get(LOGIN);
    if (!first) throw new Error("missing login");
    table.replace(first, { ...first, usage: { at, windows: answer(claude, options.reset) } });
    const before = table.get(CODEX);
    const row = {
      id: CODEX,
      agent: "codex",
      folder: "codex-folder",
      usage: { at, windows: answer(codex, options.reset) },
    };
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
  expect(s.launches().map(({ spec }) => spec.agent)).toMatchObject([
    { agent: "codex", model: "gpt", effort: "medium" },
  ]);
  const selection = {
    choice: { agent: "codex", model: "gpt", effort: "medium" },
    reasons: ["Claude Code (opus, medium): 62% used", "Codex (gpt, medium): 42% used"],
  };
  expect((await s.view()).steps.find(({ name }) => name === "one")?.modelPick).toEqual(selection);
  expect(
    value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next())),
  ).toMatchObject({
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
    const attempts = row.facts.attempts.map((attempt) =>
      attempt.step === "one" ? { ...attempt, modelPick: selection } : attempt,
    );
    runs.replace(row, { ...row, facts: { ...row.facts, attempts } });
  });
  expect(
    value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next())),
  ).toMatchObject({ pickReasons: selection.reasons });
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
  expect(
    [...s.world.runner.executions.values()].map(
      ({ spec }) => spec.ask?.command.join(" ") ?? spec.agent?.agent,
    ),
  ).toEqual(["claude usage", "codex usage", "codex"]);
  expect(s.latest().modelPick?.reasons).toEqual([
    "Claude Code (opus, medium): usage unknown",
    "Codex (gpt, medium): 73% used",
  ]);
  expect(
    value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next())),
  ).toMatchObject({
    pickReasons: [
      expect.stringContaining("the chosen model had known quota left"),
      expect.stringContaining("Picked because"),
    ],
  });
});

test.each([
  [choices, 40, "the chosen model came first at this level"],
  [
    "[[{agent: claude, model: opus}], [{agent: codex, model: gpt}]]",
    10,
    "a higher level had an available choice",
  ],
] as const)(
  "Given explains why Claude won with %s and Codex usage %i",
  async (levels, codex, reason) => {
    const s = await story([picked(levels)], { prepare: (world) => usage(world, 40, codex) });
    await s.becomes("succeeded");
    expect(
      value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next())),
    ).toMatchObject({
      agent: "claude",
      pickReasons: [expect.stringContaining("Picked because"), expect.stringContaining(reason)],
    });
  },
);

test.each([true, false])(
  "a question without a reply is bounded to 30 seconds (cached usage: %s)",
  async (cached) => {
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
    if (asked === undefined || launched === undefined)
      throw new Error("missing usage question or launch");
    expect(launched - asked).toBeGreaterThanOrEqual(29_500);
    expect(launched - asked).toBeLessThanOrEqual(30_500);
    expect(s.launches()[0]?.spec.agent?.agent).toBe(cached ? "claude" : "codex");
  },
);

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
  const lastNotice = () =>
    s.world.store.read((tx) => tx.table("projects").find()[0]?.webhooks?.[0]?.last?.at);
  await s.until(() => lastNotice() !== undefined);
  const notifiedAt = lastNotice();
  await s.becomes("waiting_input");
  expect(s.launches()).toHaveLength(0);
  expect(s.asks()).toMatchObject([
    { kind: "model_pick", text: "Waiting for the next usage reset." },
  ]);
  expect((await s.view()).steps[0]?.modelPick?.reasons[1]).toContain("95% used, left out");
  expect(
    value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next())),
  ).toMatchObject({
    pickReasons: [
      expect.stringContaining("reached the 90% usage limit"),
      expect.stringContaining("95% used. Left out because it reached the 90% usage limit."),
    ],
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
  expect(s.latest().modelPick?.reasons).toEqual([
    "Claude Code (opus, medium): model unavailable, left out",
    "Codex (gpt, medium): sign in first, left out",
  ]);
  expect(s.latest().modelPickAt).toBeUndefined();
  expect(s.launches()).toHaveLength(0);
  usage(s.world, 21, 36);
  value(await s.press("try_now", "one"));
  await s.becomes("succeeded");
  expect(s.launches()[0]?.spec.agent?.agent).toBe("codex");
});

test("Resume keeps a conversation's pick and Restart chooses again", async () => {
  const s = await story([picked()], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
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

test.each([true, false])(
  "other_maker_than only excludes a CLI that actually ran (%s)",
  async (ran) => {
    const s = await story(
      [
        script("before"),
        agent("maker", ran ? "" : "    when: {steps.before.status: failed}\n"),
        picked(choices, "    other_maker_than: maker\n"),
      ],
      {
        prepare: (world) => usage(world, 12, 50),
      },
    );
    await s.becomes("succeeded");
    expect(s.launches().at(-1)?.spec.agent?.agent).toBe(ran ? "codex" : "claude");
  },
);

test.each([false, true])(
  "approved candidates use restricted hosts and a changed folder invalidates the approval (%s)",
  async (replaceFolder) => {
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
      tx.table("start_requests").add({
        ...start,
        id: startKey,
        version: 1,
        state: "checking",
        at: world.clock.now(),
      });
      const logins = tx.table("logins");
      const codex = logins.get(CODEX);
      if (!codex) throw new Error("missing login");
      if (replaceFolder) logins.replace(codex, { ...codex, folder: "new-codex-folder" });
      return program.services.runs.create(tx, start, compiled, "run_as_trusted", approved, [
        "approved.example",
      ]);
    });
    world.boot(program);
    if (!replaceFolder) {
      expect(await world.pass(200, () => world.facts(run).state === "succeeded")).toBe(true);
      expect(
        [...world.runner.executions.values()].filter(({ spec }) => spec.kind === "agent"),
      ).toMatchObject([
        {
          spec: {
            hosts: ["api.codex.example", "approved.example"],
            agent: { agent: "codex", noProviderWebSearch: true },
          },
        },
      ]);
      const basis = String(world.facts(run).basis);
      expect(
        await program.services.runs["run.press"](
          who,
          { id: run, basis, button: "restart_step", step: "one" },
          request("restart step"),
        ),
      ).toMatchObject({
        ok: false,
        problems: [{ text: "Starting again needs a new Run as trusted approval." }],
      });
      expect(
        await program.services.runs["run.press"](
          who,
          { id: run, basis, button: "restart_run" },
          request("restart run"),
        ),
      ).toMatchObject({
        ok: false,
        problems: [{ text: "Starting again needs a new Run as trusted approval." }],
      });
      return;
    }
    expect(await world.pass(200, () => world.facts(run).state === "waiting")).toBe(true);
    expect(
      [...world.runner.executions.values()].filter(({ spec }) => spec.kind === "agent"),
    ).toEqual([]);
    expect(world.facts(run).attempts[0]?.modelPick?.reasons).toEqual([
      "Claude Code (opus, medium): login needs approval, left out",
      "Codex (gpt, medium): login needs approval, left out",
    ]);
  },
);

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
  expect(s.latest("check-fix-1").modelPick?.choice).toEqual({
    agent: "codex",
    model: "gpt",
    effort: "medium",
  });
  expect(s.world.launched("check")).toHaveLength(2);
});

test("Try again after the picked agent hits a limit keeps its conversation and choice", async () => {
  const s = await story([picked()], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  await s.until(() => s.latest().agent?.active === true);
  const first = s.launches()[0]?.spec;
  const shim = first && s.world.runner.shims.get(first.execution);
  if (!shim) throw new Error("no running agent");
  const pick = s.latest().modelPick;
  shim.emit({
    is: "turn_ended",
    turn: 1,
    how: "quota",
    promptRefused: true,
    until: s.world.clock.now() + 60_000,
    calls: { total: 0, open: [], failed: [] },
    used: { calls: 0, milliseconds: 0 },
  });
  await s.becomes("waiting_input");
  usage(s.world, 75, 12);
  await s.until(() => shim.commands.some(({ do: kind }) => kind === "checkpoint"));
  shim.emit({ is: "checkpointed" });
  await s.until(() => s.latest().quiet);
  value(await s.press("try_now", "one"));
  await s.until(() => s.launches().length === 2);
  expect(s.latest().modelPick).toEqual(pick);
  expect(s.launches()[1]?.spec.agent).toMatchObject({
    agent: "claude",
    model: "opus",
    effort: "medium",
  });
});

test("the installation's usage limit can skip the best level", async () => {
  const s = await story(
    [picked("[[{agent: claude, model: opus}], [{agent: codex, model: gpt}]]")],
    {
      prepare(world) {
        usage(world, 71, 65);
        world.store.change((tx) =>
          tx.table("settings").add({ id: "app", value: { modelPickUsageLimit: 70 } }),
        );
      },
    },
  );
  await s.becomes("succeeded");
  expect(s.latest().modelPick).toMatchObject({
    choice: { agent: "codex" },
    reasons: ["Claude Code (opus): 71% used, left out", "Codex (gpt): 65% used"],
  });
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
  const s = await story([script("before"), picked("[[{agent: claude, model: opus}]]")], {
    prepare: (world) => usage(world, 12, 60),
  });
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
    tx.table("start_requests").add({
      ...start,
      id: start.startKey,
      version: 1,
      state: "checking",
      at: world.clock.now(),
    });
    return program.services.runs.create(
      tx,
      start,
      compiled,
      "run_as_trusted",
      agentLoginsFor(tx, compiled),
      ["approved.example"],
    );
  });
  const unsubscribe = world.store.saved(() => {
    if (!world.facts(run).attempts[0]?.modelPick?.choice) return;
    unsubscribe();
    world.store.change((tx) => changeLogin(tx, world.clock, LOGIN, { expired: true }));
  });
  world.boot(program);
  expect(
    await world.pass(200, () => world.rows().some((row) => row.waitReason?.startsWith("Sign in"))),
  ).toBe(true);
  expect(
    world.store.read((tx) => tx.table("asks").find({ run, kind: "sign_in", state: "open" })),
  ).toHaveLength(1);
  expect([...world.runner.executions.values()].filter(({ spec }) => spec.kind === "agent")).toEqual(
    [],
  );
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
  expect([...world.runner.executions.values()].filter(({ spec }) => spec.kind === "agent")).toEqual(
    [],
  );
});

test("other_maker_than still sees the CLI of a resumed maker with no execution of its own", async () => {
  const s = await story(
    [agent("maker"), script("before"), picked(choices, "    other_maker_than: maker\n")],
    {
      prepare: (world) => usage(world, 12, 50),
    },
  );
  await s.becomes("running", "before");
  // Resume can leave a successful attempt with the maker's result and no new execution.
  s.world.store.change((tx) => {
    const table = tx.table("runs");
    const row = table.get(s.run);
    const maker = row?.facts.attempts.find(({ step }) => step === "maker");
    if (!row || !maker || maker.state !== "succeeded") throw new Error("missing completed maker");
    const resumed = {
      ...maker,
      id: id<"attempt">().parse(s.world.clock.newId()),
      resumeFrom: maker.id,
    };
    table.replace(row, {
      ...row,
      facts: { ...row.facts, attempts: [...row.facts.attempts, resumed] },
    });
  });
  await s.becomes("succeeded");
  expect(s.latest().modelPick?.choice?.agent).toBe("codex");
});

test("a restricted pick excludes a CLI that cannot disable provider web search", async () => {
  const s = await story([script("before"), picked(choices)]);
  const agy = id<"login">().parse(s.world.clock.newId());
  const catalog = { ...fakeAgents, list: () => [...fakeAgents.list(), "agy"] };
  s.world.store.change((tx) =>
    tx.table("logins").add({ id: agy, agent: "agy", folder: "agy-folder" }),
  );
  const pick = s.world.store.read((tx) => {
    const run = tx.table("runs").get(s.run);
    const step = run?.facts.compiled.steps.find(({ step }) => step.id === "one")?.step;
    if (!run || step?.type !== "agent" || !Array.isArray(step.pick_from))
      throw new Error("missing model choices");
    const approved = {
      ...run,
      trust: "run_as_trusted" as const,
      approvedAgentLogins: [
        ...agentLoginsFor(tx, run.facts.compiled),
        { id: agy, folder: "agy-folder" },
      ],
    };
    return pickForAttempt(
      tx,
      approved,
      { ...step, pick_from: [[{ agent: "agy", model: "gemini" }], ...step.pick_from] },
      catalog,
      s.world.clock.now(),
    );
  });
  expect(pick.reasons[0]).toContain("cannot disable provider web search");
  expect(pick.choice?.agent).toBe("claude");
});

test("a long quota wait on an opted-in list continues on clean files after the first container ends", async () => {
  const s = await story([script("before"), picked(choices, "    on_limit: next\n    retry: 2\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  await s.until(() => s.latest().agent?.active === true);
  const first = s.launches()[0]?.spec;
  const shim = first && s.world.runner.shims.get(first.execution);
  if (!first || !shim) throw new Error("no running agent");
  const original = s.latest();
  shim.emit({
    is: "turn_ended",
    turn: 1,
    how: "quota",
    until: s.world.clock.now() + 3_600_000,
    calls: { total: 1, open: [], failed: [] },
    used: { calls: 1, milliseconds: 100 },
  });
  await s.until(() => shim.commands.some(({ do: kind }) => kind === "checkpoint"));
  expect(s.launches()).toHaveLength(1);
  s.world.runner.holdCheckpointExit(first.execution);
  shim.emit({ is: "checkpointed" });
  await s.until(() => s.latest().agent?.checkpointed === true);
  await s.world.pass(20, () => false);
  expect(s.world.runner.executions.get(first.execution)?.facts.state).toBe("running");
  expect(s.launches()).toHaveLength(1);
  s.world.runner.end(first.execution, { success: false });
  await s.until(() => s.launches().length === 2);
  const second = s.launches()[1]?.spec;
  expect(second?.agent).toMatchObject({ agent: "codex", model: "gpt" });
  expect(second?.agent?.session).toBeUndefined();
  expect(second?.files).toEqual(first.files);
  await s.until(() => s.latest().agent?.active === true);
  expect(s.heard()).toEqual([
    ["Work"],
    [expect.stringContaining("Replaced after the model reached its usage limit.")],
  ]);
  expect(s.latest()).toMatchObject({ tries: original.tries });
  expect(s.world.facts(s.run).attempts.find(({ id }) => id === original.id)).toMatchObject({
    state: "replaced",
    reason: expect.stringContaining("usage limit"),
    quiet: true,
  });
  expect(
    value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next())),
  ).toMatchObject({
    agent: "codex",
    pickReasons: [
      expect.stringContaining("usage limit"),
      expect.stringContaining("Picked because"),
    ],
  });
});

type QuotaStory = Awaited<ReturnType<typeof story>>;

async function reachQuota(s: QuotaStory, minutes: number, open?: string[]): Promise<number>;
async function reachQuota(s: QuotaStory, minutes: undefined): Promise<undefined>;

async function reachQuota(s: QuotaStory, minutes: number | undefined, open: string[] = []) {
  await s.until(() => s.latest().agent?.active === true);
  const execution = s.launches().at(-1)?.spec.execution;
  const shim = execution && s.world.runner.shims.get(execution);
  if (!execution || !shim) throw new Error("no running agent");
  const until = minutes === undefined ? undefined : s.world.clock.now() + minutes * 60_000;
  shim.emit({
    is: "turn_ended",
    turn: 1,
    how: "quota",
    until,
    calls: { total: 1, open, failed: [] },
    used: { calls: 1, milliseconds: 100 },
  });
  if (!open.length) {
    await s.until(() => shim.commands.some(({ do: kind }) => kind === "checkpoint"));
    shim.emit({ is: "checkpointed" });
  }
  await s.until(() => s.world.runner.executions.get(execution)?.facts.state === "over");
  return until;
}

test.each(["default", "explicit wait", "30 minutes", "no choices", "unapproved login"])(
  "a quota stop waits with %s",
  async (mode) => {
    const policy =
      mode === "default"
        ? ""
        : mode === "explicit wait"
          ? "    on_limit: wait\n"
          : "    on_limit: next\n";
    const s = await story([picked(choices, policy)], {
      prepare: (world) => usage(world, 15, mode === "no choices" ? 95 : 55),
      think: () => ({ holds: true }),
    });
    await s.until(() => s.latest().agent?.active === true);
    const first = s.latest().id;
    if (mode === "unapproved login")
      s.world.store.change((tx) => {
        const table = tx.table("runs");
        const run = table.get(s.run);
        if (run)
          table.replace(run, {
            ...run,
            trust: "run_as_trusted",
            approvedAgentLogins: [{ id: LOGIN, folder: "folder of before" }],
          });
      });
    const reset = await reachQuota(s, mode === "30 minutes" ? 30 : 60);
    await s.quiet();
    await s.until(() => s.latest().id !== first || s.latest().quotaReached?.choices !== undefined);
    const page = await s.view();
    expect(page.steps[0]?.quotaUntil).toBe(reset);
    expect(page.buttons.some(({ name }) => name === "next_model")).toBe(
      !["no choices", "unapproved login"].includes(mode),
    );
    expect(s.latest().id).toBe(first);
    expect(s.launches()).toHaveLength(1);
    expect(s.asks()).toEqual([]);
  },
);

test("the owner can choose another listed model while the default waits", async () => {
  const s = await story([picked()], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  await reachQuota(s, 60);
  await s.quiet();
  await s.until(() => Boolean(s.latest().quotaReached?.choices?.length));
  const { basis, buttons } = await s.view();
  const model = { agent: "codex", model: "gpt", effort: "medium" };
  expect(buttons).toContainEqual({
    name: "next_model",
    step: "one",
    runsAgain: [],
    models: [model],
  });
  expect(buttons).toContainEqual({ name: "try_now", step: "one", runsAgain: [] });
  const press = (nextModel: typeof model) =>
    s
      .services()
      .runs["run.press"](
        who,
        { id: s.run, basis, step: "one", button: "next_model", nextModel },
        s.next(),
      );
  expect((await press({ ...model, model: "outside-the-list" })).ok).toBe(false);
  value(await press(model));
  expect((await press(model)).ok).toBe(false);
  await s.until(() => s.launches().length === 2);
  expect((await s.view()).steps[0]?.quotaChanges).toMatchObject([{ from: "opus", to: "gpt" }]);
  expect(
    value(await s.services().runs["run.given"](who, { id: s.run, step: "one" }, s.next())),
  ).toMatchObject({
    pickReasons: [
      expect.stringContaining("usage limit"),
      expect.stringContaining("Picked by the owner"),
    ],
  });
});

test.each(["go on", "wait", "expire", "unfinished call"])(
  "quota switch question accepts %s without restarting on its own",
  async (decision) => {
    const inDoubt = decision === "unfinished call";
    const step = picked(
      choices,
      `    on_limit: next\n${inDoubt ? "" : "    network: [example.com]\n"}`,
    );
    const s = await story([step], {
      prepare: (world) => usage(world, 15, 55),
      think: () => ({ holds: true }),
    });
    const reset = await reachQuota(s, 60, inDoubt ? ["write_remote"] : []);
    await s.until(() => s.asks().some(({ kind }) => kind === "quota_switch"));
    const ask = s.asks().find(({ kind }) => kind === "quota_switch");
    if (!ask) throw new Error("no quota question");
    expect(ask).toMatchObject({
      choices: ["Go on with gpt on clean files", "Wait"],
      text: expect.stringContaining("may repeat"),
    });
    expect(ask.text).not.toContain("\n");
    expect(s.launches()).toHaveLength(1);
    const answer = (goOn: boolean) =>
      s.services().inbox["inbox.allow_more_work"](who, { id: ask.id, goOn }, s.next());
    if (decision === "expire") {
      s.world.clock.pass(reset - s.world.clock.now());
      await s.until(() => s.launches().length === 2);
      expect((await answer(true)).ok).toBe(false);
      expect(s.launches().at(-1)?.spec.agent).toMatchObject({
        agent: "claude",
        session: "session 1",
      });
    } else if (decision === "wait") {
      value(await answer(false));
      expect(s.asks()).toEqual([]);
      expect(s.launches()).toHaveLength(1);
    } else {
      if (inDoubt) expect(s.latest().state).toBe("lost");
      value(await answer(true));
      await s.until(() => s.launches().length === 2);
      expect(s.launches().at(-1)?.spec.agent).toMatchObject({ agent: "codex" });
      expect((await answer(true)).ok).toBe(false);
    }
  },
);

test("three quota replacements do not spend a normal retry, and a fourth waits", async () => {
  const s = await story([picked(choices, "    on_limit: next\n    retry: 2\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  for (let change = 1; change <= 3; change++) {
    usage(s.world, 15, 55);
    const reset = await reachQuota(s, 60);
    await s.until(() => s.launches().length === change + 1);
    s.world.clock.pass(Math.max(0, reset - s.world.clock.now() + 1));
  }
  await reachQuota(s, 60);
  await s.world.pass(40, () => false);
  expect(s.launches().map(({ spec }) => spec.agent?.agent)).toEqual([
    "claude",
    "codex",
    "claude",
    "codex",
  ]);
  expect(s.latest()).toMatchObject({ tries: 0, state: "waiting_input" });
  expect((await s.view()).buttons.map(({ name }) => name)).not.toContain("next_model");
});

test("a crash after saving a quota replacement dispatches it once", async () => {
  const s = await story([picked(choices, "    on_limit: next\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  let crash: { attempt: AttemptId; launches: number } | undefined;
  onPoint((point) => {
    if (point === "server.quota_switch_saved" && !crash) {
      crash = { attempt: s.latest().id, launches: s.launches().length };
      void s.restart();
      throw new Error("Crash before dispatch");
    }
  });
  try {
    await reachQuota(s, 60);
    await s.until(() => crash !== undefined);
    expect(crash?.launches).toBe(1);
    await s.until(() => s.launches().length === 2);
    if (!crash) throw new Error("The crash point was not reached.");
    expect(s.latest().id).toBe(crash.attempt);
    expect(s.world.facts(s.run).attempts).toHaveLength(2);
  } finally {
    onPoint(() => {});
  }
});

test("when the only alternative is full, the step waits until that login's earlier reset", async () => {
  const s = await story([picked(choices, "    on_limit: next\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  await s.until(() => s.latest().agent?.active === true);
  const earlier = s.world.clock.now() + 10 * 60_000;
  usage(s.world, 15, 99, { reset: earlier });
  await reachQuota(s, 90);
  await s.until(() => s.latest().quotaReached?.retryAt === earlier);
  expect(s.launches()).toHaveLength(1);
  s.world.clock.pass(earlier - s.world.clock.now());
  await s.until(() => s.launches().length === 2);
  expect(s.launches().at(-1)?.spec.agent?.agent).toBe("codex");
});

test("an unfinished tool call still needs the owner after the quota reset", async () => {
  const s = await story([picked(choices, "    on_limit: next\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  const reset = await reachQuota(s, 60, ["write_remote"]);
  await s.until(() => s.asks().some(({ kind }) => kind === "quota_switch"));
  s.world.clock.pass(reset - s.world.clock.now());
  await s.until(() => !s.asks().some(({ kind }) => kind === "quota_switch"));
  expect(s.latest().state).toBe("lost");
  expect(s.launches()).toHaveLength(1);
});

test("a quota switch leaves an accepted answer in its original conversation", async () => {
  const s = await story([picked(choices, "    on_limit: next\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  await s.until(() => s.latest().agent?.active === true);
  const execution = s.launches()[0]?.spec.execution;
  const shim = execution && s.world.runner.shims.get(execution);
  if (!shim) throw new Error("no running agent");
  const ask = id<"ask">().parse(s.world.clock.newId());
  shim.emit({ is: "asks", ask, kind: "question", text: "Which branch?" });
  await s.until(() => s.asks().some(({ id }) => id === ask));
  const reset = s.world.clock.now() + 60 * 60_000;
  shim.emit({
    is: "turn_ended",
    turn: 1,
    how: "quota",
    until: reset,
    calls: { total: 1, open: [], failed: [] },
    used: { calls: 1, milliseconds: 100 },
  });
  await s.until(() => shim.commands.some(({ do: kind }) => kind === "checkpoint"));
  value(await s.services().inbox["inbox.answer"](who, { id: ask, text: "main" }, s.next()));
  const first = s.latest().id;
  shim.emit({ is: "checkpointed" });
  await s.until(
    () =>
      (s.latest().quiet && s.latest().quotaReached?.choices !== undefined) ||
      s.latest().id !== first,
  );
  expect(s.latest().id).toBe(first);
  expect((await s.view()).buttons.map(({ name }) => name)).not.toContain("next_model");
  s.world.clock.pass(reset - s.world.clock.now());
  await s.until(() =>
    s
      .heard()
      .flat()
      .some((text) => text.includes("Answer: main")),
  );
  expect(s.latest().id).toBe(first);
});

test("after switching, the old login is excluded until its earlier reset", async () => {
  const s = await story([picked(choices, "    on_limit: next\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  const earlier = await reachQuota(s, 60);
  await s.until(() => s.launches().length === 2);
  const retry = s.world.store.read((tx) => {
    const run = tx.table("runs").get(s.run);
    const step = run?.facts.compiled.steps.find(({ step }) => step.id === "one")?.step;
    if (!run || step?.type !== "agent") throw new Error("no agent step");
    return pickForAttempt(tx, run, step, fakeAgents, s.world.clock.now());
  });
  expect(retry.reasons).toContainEqual(expect.stringContaining("login reached its usage limit"));
  expect(retry.choice?.agent).toBe("codex");
  await reachQuota(s, 300);
  await s.until(() => s.latest().quotaReached?.choices !== undefined);
  expect(s.launches()).toHaveLength(2);
  expect(s.latest().quotaReached?.retryAt).toBe(earlier);
  s.world.clock.pass(earlier - s.world.clock.now());
  await s.until(() => s.launches().length === 3);
  expect(s.launches().at(-1)?.spec.agent?.agent).toBe("claude");
});

test("manual choices appear when an alternate login resets during a default wait", async () => {
  const s = await story([picked()], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  const earlier = s.world.clock.now() + 10 * 60_000;
  usage(s.world, 15, 99, { reset: earlier });
  await reachQuota(s, 90);
  await s.until(() => s.latest().quotaReached?.choices !== undefined);
  expect((await s.view()).buttons.map(({ name }) => name)).not.toContain("next_model");
  s.world.clock.pass(earlier - s.world.clock.now());
  await s.until(() => !!s.latest().quotaReached?.choices?.length);
  expect((await s.view()).buttons.map(({ name }) => name)).toContain("next_model");
  expect(s.launches()).toHaveLength(1);
});

test("an unknown reset uses the opted-in replacement policy", async () => {
  const s = await story([picked(choices, "    on_limit: next\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  await reachQuota(s, undefined);
  await s.until(() => s.launches().length === 2);
  expect(s.launches().at(-1)?.spec.agent?.agent).toBe("codex");
});

test("a quota question describes the work even when token usage was reported last", async () => {
  const s = await story([picked(choices, "    on_limit: next\n    network: [example.com]\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  await s.until(() => s.latest().agent?.active === true);
  const execution = s.launches()[0]?.spec.execution;
  const shim = execution && s.world.runner.shims.get(execution);
  if (!shim) throw new Error("no running agent");
  const begin = s.world.clock.now();
  shim.emit({
    is: "activity",
    activity: { id: "push", kind: "command", status: "done", title: "git push", begin },
  });
  shim.emit({
    is: "activity",
    activity: {
      id: "tokens",
      kind: "usage",
      status: "done",
      title: "1200 tokens read, 30 written",
      begin,
    },
  });
  await reachQuota(s, 60);
  await s.until(() => s.asks().some(({ kind }) => kind === "quota_switch"));
  const text = s.asks().find(({ kind }) => kind === "quota_switch")?.text;
  expect(text).toContain("git push");
  expect(text).toContain("1 tool call");
  expect(text).not.toContain("tokens");
});

test("a quota switch asks about work left in doubt before Resume", async () => {
  const s = await story([picked(choices, "    on_limit: next\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  await s.until(() => s.latest().agent?.active === true);
  const execution = s.launches()[0]?.spec.execution;
  const shim = execution && s.world.runner.shims.get(execution);
  if (!shim) throw new Error("no running agent");
  shim.emit({
    is: "turn_ended",
    turn: 1,
    how: "error",
    calls: { total: 1, open: ["write_remote"], failed: [] },
    used: { calls: 1, milliseconds: 100 },
  });
  await s.becomes("lost");
  value(await s.press("resume_step", "one"));
  await reachQuota(s, 60);
  await s.until(() => s.asks().some(({ kind }) => kind === "quota_switch"));
  expect(s.launches()).toHaveLength(2);
});

test.each(["stop_step", "try_now"] as const)(
  "%s closes an open quota switch question",
  async (button) => {
    const s = await story([picked(choices, "    on_limit: next\n    network: [example.com]\n")], {
      prepare: (world) => usage(world, 15, 55),
      think: () => ({ holds: true }),
    });
    await reachQuota(s, 60);
    await s.until(() => s.asks().some(({ kind }) => kind === "quota_switch"));
    const ask = s.asks().find(({ kind }) => kind === "quota_switch");
    if (!ask) throw new Error("no quota question");
    value(await s.press(button, "one"));
    const closed = s.world.store.read((tx) => tx.table("asks").get(ask.id));
    expect(closed?.state).toBe("cancelled");
    expect(
      (await s.services().inbox["inbox.allow_more_work"](who, { id: ask.id, goOn: true }, s.next()))
        .ok,
    ).toBe(false);
  },
);

test("Go on queues a finished unclear run behind the current holder of its key", async () => {
  const s = await story(
    [picked(choices, "    on_limit: next\n"), "concurrency: { key: shared, on_conflict: queue }\n"],
    {
      prepare: (world) => usage(world, 15, 55),
      think: () => ({ holds: true }),
    },
  );
  await reachQuota(s, 60, ["write_remote"]);
  await s.until(() => s.asks().some(({ kind }) => kind === "quota_switch"));
  const ask = s.asks().find(({ kind }) => kind === "quota_switch");
  const first = s.world.store.read((tx) => tx.table("runs").get(s.run));
  if (!ask || !first) throw new Error("no quota question");
  expect(first.state).toBe("failed");
  const next = value(
    await s.services().starts["start.now"](who, { pipeline: first.pipeline, inputs: {} }, s.next()),
  ).run;
  if (!next) throw new Error("no second run");
  await s.until(() => s.launches().length === 2);
  value(
    await s.services().inbox["inbox.allow_more_work"](who, { id: ask.id, goOn: true }, s.next()),
  );
  expect((await s.view()).state).toBe("queued");
  expect(s.launches()).toHaveLength(2);
  const holder = value(await s.services().runs["run.get"](who, { id: next }, s.next()));
  value(
    await s
      .services()
      .runs["run.press"](who, { id: next, basis: holder.basis, button: "stop_run" }, s.next()),
  );
  await s.until(() => s.launches().length === 3);
  expect(s.launches().at(-1)?.spec.agent?.agent).toBe("codex");
});

test.each(["go on", "wait"])(
  "fail_fast waits for a quota switch decision and the owner chooses %s",
  async (decision) => {
    const s = await story(
      [
        parallel(picked(choices, "    on_limit: next\n"), script("sibling")).replace(
          "    parallel:",
          "    fail_fast: true\n    parallel:",
        ),
      ],
      {
        prepare: (world) => usage(world, 15, 55),
        think: () => ({ holds: true }),
        play: () => "never",
      },
    );
    await s.becomes("running", "sibling");
    await reachQuota(s, 60, ["write_remote"]);
    await s.until(() => s.asks().some(({ kind }) => kind === "quota_switch"));
    const ask = s.asks().find(({ kind }) => kind === "quota_switch");
    if (!ask) throw new Error("no quota question");
    expect(ask.text).toContain("still needs your decision after the reset");
    expect(
      value(await s.services().inbox["inbox.list"](who, {}, s.next())).items.find(
        ({ id }) => id === ask.id,
      )?.waitLeavesUnclear,
    ).toBe(true);
    await s.world.pass(20, () => false);
    expect(s.latest("sibling").state).toBe("running");
    value(
      await s
        .services()
        .inbox["inbox.allow_more_work"](who, { id: ask.id, goOn: decision === "go on" }, s.next()),
    );
    if (decision === "go on") {
      await s.until(() => s.launches().length === 2);
      expect(s.latest("sibling").state).toBe("running");
    } else await s.becomes("stopped", "sibling");
  },
);

test("the default wait keeps cached alternate usage until the owner picks", async () => {
  const s = await story([picked()], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  await s.until(() => s.latest().agent?.active === true);
  usage(s.world, 15, 55, { age: 11 * 60_000 });
  await reachQuota(s, 60);
  await s.until(() => !!s.latest().quotaReached?.choices?.length);
  const usageAtWait = s.world.store.read((tx) => tx.table("logins").get(CODEX));
  expect(usageAtWait?.usageAsk).toBeUndefined();
  expect(usageAtWait?.usageFailedAt).toBeUndefined();
  const { basis, buttons } = await s.view();
  const model = buttons.find(({ name }) => name === "next_model")?.models?.[0];
  if (!model) throw new Error("no next model");
  const pressed = s
    .services()
    .runs["run.press"](
      who,
      { id: s.run, basis, step: "one", button: "next_model", nextModel: model },
      s.next(),
    );
  await s.until(() =>
    s.world.store.read(
      (tx) =>
        !!tx.table("logins").get(CODEX)?.usageAsk ||
        tx.table("logins").get(CODEX)?.usageFailedAt !== undefined,
    ),
  );
  await s.until(() => s.launches().length === 2);
  value(await pressed);
});

test("manual choices refresh when another login signs in during a quota wait", async () => {
  const s = await story([picked()], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  await s.until(() => s.latest().agent?.active === true);
  s.world.store.change((tx) => changeLogin(tx, s.world.clock, CODEX, { folder: undefined }));
  await reachQuota(s, 60);
  await s.until(() => s.latest().quotaReached?.choices !== undefined);
  expect((await s.view()).buttons.map(({ name }) => name)).not.toContain("next_model");
  s.world.store.change((tx) => changeLogin(tx, s.world.clock, CODEX, { folder: "codex-folder" }));
  await s.until(() => !!s.latest().quotaReached?.choices?.length);
  expect((await s.view()).buttons.map(({ name }) => name)).toContain("next_model");
});

test("a replaced attempt offers its retained workspace and the replacement starts with clean input", async () => {
  const s = await story([picked(choices, "    on_limit: next\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
    change: () => ({
      async *read_workspace(execution) {
        yield execution;
      },
    }),
  });
  await s.until(() => s.latest().agent?.active === true);
  const old = s.latest().id;
  const execution = s.launches()[0]?.spec.execution;
  await reachQuota(s, 60);
  await s.until(() => s.launches().length === 2);
  expect(s.launches()[1]?.spec.files).toEqual(s.launches()[0]?.spec.files);
  expect((await s.view()).steps[0]?.quotaChanges).toMatchObject([{ attempt: old, files: true }]);
  const read = value(s.services().runs.workspace(who, s.run, old));
  expect((await read[Symbol.asyncIterator]().next()).value).toBe(execution);
  expect(s.services().runs.workspace(who, s.run, s.latest().id).ok).toBe(false);
});

test("an unanswered agent question survives a quota wait on an opted-in list", async () => {
  const s = await story([picked(choices, "    on_limit: next\n")], {
    prepare: (world) => usage(world, 15, 55),
    think: () => ({ holds: true }),
  });
  await s.until(() => s.latest().agent?.active === true);
  const execution = s.launches()[0]?.spec.execution;
  const shim = execution && s.world.runner.shims.get(execution);
  if (!shim) throw new Error("no running agent");
  const ask = id<"ask">().parse(s.world.clock.newId());
  shim.emit({ is: "asks", ask, kind: "question", text: "Which branch?" });
  await s.until(() => s.asks().some(({ id }) => id === ask));
  const first = s.latest().id;
  await reachQuota(s, 60);
  await s.until(() => s.latest().quotaReached?.choices !== undefined || s.latest().id !== first);
  expect(s.latest().id).toBe(first);
  expect(s.asks().map(({ id }) => id)).toContain(ask);
});

test.each(["button", "Inbox"])(
  "a crash after a quota switch from the %s dispatches one replacement",
  async (source) => {
    const extra = source === "Inbox" ? "    on_limit: next\n    network: [example.com]\n" : "";
    const s = await story([picked(choices, extra)], {
      prepare: (world) => usage(world, 15, 55),
      think: () => ({ holds: true }),
    });
    await reachQuota(s, 60);
    await s.until(() => !!s.latest().quotaReached?.choices?.length);
    const first = s.latest().id;
    const model = s.latest().quotaReached?.choices?.[0];
    const ask = s.asks().find(({ kind }) => kind === "quota_switch");
    const { basis } = await s.view();
    if (!model || (source === "Inbox" && !ask)) throw new Error("no offered replacement");
    let saved: AttemptId | undefined;
    onPoint((point) => {
      if (point === "server.quota_switch_saved") {
        saved = s.latest().id;
        expect(s.launches()).toHaveLength(1);
        throw new Error("Crash before dispatch");
      }
    });
    try {
      const choose =
        source === "Inbox" && ask
          ? s.services().inbox["inbox.allow_more_work"](who, { id: ask.id, goOn: true }, s.next())
          : s
              .services()
              .runs["run.press"](
                who,
                { id: s.run, step: "one", basis, button: "next_model", nextModel: model },
                s.next(),
              );
      await expect(choose).rejects.toThrow("Crash before dispatch");
    } finally {
      onPoint(() => {});
    }
    expect(saved).toBeDefined();
    await s.restart();
    await s.until(() => s.launches().length === 2);
    await s.world.pass(20, () => false);
    const replacement = s.latest().id;
    expect(saved).toBe(replacement);
    expect(s.world.facts(s.run).attempts.map(({ id }) => id)).toEqual([first, replacement]);
    expect(s.launches()).toHaveLength(2);
  },
);
