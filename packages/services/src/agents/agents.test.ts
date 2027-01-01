import { expect, test } from "bun:test";
import type { Activity, ProjectId } from "@runvo/core";
import { askIdOf, fakeVault } from "@runvo/fakes";
import { DAY_MS, tidyUp } from "../retention";
import {
  agent,
  LOGIN,
  makeWorld,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "../runs/world.test";
import { answered, story } from "./story.test";

const asks = (text: string) => (heard: string[]) => (heard.length === 1 ? { asks: [text] } : {});
const question = "Which way?";
const grace = 600_000;

async function waitingForAnswer(more = "") {
  const s = await story([agent("one", `    interaction: { timeout: 20m${more} }\n`)], {
    think: asks(question),
  });
  await s.becomes("waiting_input");
  const first = s.launches()[0];
  const shim = first && s.world.runner.shims.get(first.spec.execution);
  if (!first || !shim) throw new Error("No container");
  const answer = () =>
    s.services().inbox["inbox.answer"](who, { id: askIdOf(question), text: "left" }, s.next());

  const checkpoint = async () => {
    s.world.clock.pass(grace);
    await s.until(() => shim.commands.some((command) => command.do === "checkpoint"));
  };
  return { s, first, shim, answer, checkpoint };
}

test("the owner can answer live just before the saved checkpoint deadline", async () => {
  const { s, first, shim, answer } = await waitingForAnswer();
  const deadline = s.latest().agent?.checkpointAt;
  if (deadline === undefined) throw new Error("No checkpoint deadline");
  s.world.clock.pass(deadline - s.world.clock.now() - 1);
  expect((await answer()).ok).toBe(true);
  await s.becomes("succeeded");
  expect(shim.commands.filter((command) => command.do === "checkpoint")).toEqual([]);
  expect(s.launches()).toEqual([first]);
  expect(s.heard()).toEqual([["Do one.", answered(question, "left")]]);
});

test("after a restart the grace period starts when the turn ended on disk", async () => {
  const s = await story([agent("one")], { think: () => ({ asks: [question], holds: true }) });
  await s.until(() => s.asks().length === 1);
  const shim = [...s.world.runner.shims.values()][0];
  if (!shim) throw new Error("No container");
  const clock = s.world.clock;
  clock.pass(60_000);
  const endedAt = clock.now();
  clock.pass(grace / 2);
  await s.restart();
  shim.emit({
    is: "turn_ended",
    at: endedAt,
    turn: 1,
    how: "normal",
    calls: { total: 0, open: [], failed: [] },
    used: { calls: 0, milliseconds: 0 },
  });
  await s.until(() => s.latest().agent?.active === false);
  expect(shim.commands.map(({ do: work }) => work)).toEqual(["message"]);
  clock.pass(endedAt + grace - clock.now());
  await s.until(() => shim.commands.some((command) => command.do === "checkpoint"), 20);
  shim.emit({ is: "checkpointed" });
  await s.until(() => s.latest().quiet);
});

test.each(["saving", "saved", "gone"] as const)(
  "an answer while the checkpoint is %s wakes the same attempt once",
  async (when) => {
    const { s, first, shim, answer, checkpoint } = await waitingForAnswer();
    const attempt = s.latest().id;
    if (when === "gone") await s.restart();
    await checkpoint();
    if (when === "saved") s.world.runner.holdCheckpointExit(first.spec.execution);
    if (when !== "saving") shim.emit({ is: "checkpointed" });
    if (when === "saved") await s.until(() => s.latest().agent?.checkpointed === true);
    if (when === "gone") {
      await s.until(() => s.latest().quiet);
      expect((await s.view()).steps[0]).toMatchObject({
        state: "waiting_input",
        waitsFor: [{ kind: "question", ask: askIdOf(question) }],
      });
    }
    expect((await answer()).ok).toBe(true);
    if (when === "saving") shim.emit({ is: "checkpointed" });
    expect((await answer()).ok).toBe(false);
    if (when === "saved") {
      expect(first.facts.state).toBe("running");
      expect(s.launches()).toHaveLength(1);
      expect(shim.commands.map(({ do: work }) => work)).toEqual(["message", "checkpoint"]);
      s.world.runner.end(first.spec.execution, { success: false });
    }
    await s.becomes("succeeded");
    expect(s.latest().id).toBe(attempt);
    expect(s.launches()).toHaveLength(2);
    const prompt = shim.commands.find((command) => command.do === "message");
    expect(s.launches()[1]?.spec).toMatchObject({
      agent: {
        session: "session 1",
        sessionCheck: { turns: [{ message: prompt?.id, ended: true }] },
      },
      files: { goOnWith: first.spec.execution },
    });
    expect(s.heard()).toEqual([["Do one.", answered(question, "left")]]);
  },
);

test("two answers given on either side of a checkpoint are delivered in answer order, and the slot is freed", async () => {
  const second = "Which colour?";
  const members = `  - id: both\n    parallel:\n      - { id: one, type: agent, agent: claude, prompt: Do one. }\n      - { id: two, type: agent, agent: claude, prompt: Do two. }\n`;
  const s = await story([members], {
    prepare: (world) =>
      world.store.change((tx) => tx.table("settings").add({ id: "app", value: { maxAgents: 1 } })),
    think: (heard, step) =>
      step === "one" && heard.length === 1 ? { asks: [question, second] } : {},
  });
  await s.until(() => s.asks().length === 2);
  const answer = (text: string, value: string) =>
    s.services().inbox["inbox.answer"](who, { id: askIdOf(text), text: value }, s.next());
  expect((await answer(second, "blue")).ok).toBe(true);
  expect(s.launches()).toHaveLength(1);
  expect(s.heard()).toEqual([["Do one."]]);
  const shim = [...s.world.runner.shims.values()][0];
  if (!shim) throw new Error("No container");
  s.world.clock.pass(grace);
  await s.until(() => shim.commands.some((command) => command.do === "checkpoint"));
  shim.emit({ is: "checkpointed" });
  await s.becomes("succeeded", "two");
  expect((await s.view()).steps[0]?.waitsFor).toMatchObject([
    { kind: "question", ask: askIdOf(question) },
  ]);
  expect((await answer(question, "left")).ok).toBe(true);
  await s.becomes("succeeded");
  expect(s.heard()).toEqual([
    ["Do one.", `${answered(second, "blue")}\n\n${answered(question, "left")}`],
    ["Do two."],
  ]);
});

test.each(["fail", "continue"] as const)(
  "a question expires with %s while there is no container",
  async (onTimeout) => {
    const { s, shim, answer, checkpoint } = await waitingForAnswer(`, on_timeout: ${onTimeout}`);
    await checkpoint();
    shim.emit({ is: "checkpointed" });
    await s.until(() => s.latest().quiet);
    const until = s.asks()[0]?.until;
    if (until === undefined) throw new Error("No wait deadline");
    s.world.clock.pass(until - s.world.clock.now());
    await s.becomes(onTimeout === "fail" ? "failed" : "succeeded");
    expect((await answer()).ok).toBe(false);
    expect(s.launches()).toHaveLength(onTimeout === "fail" ? 1 : 2);
    expect(s.heard()).toEqual([
      onTimeout === "fail"
        ? ["Do one."]
        : ["Do one.", answered(question, "No answer in time. Decide yourself.")],
    ]);
  },
);

test.each(["save failed", "container died"] as const)(
  "the answer survives when the checkpoint ends with %s",
  async (failure) => {
    const { s, first, shim, answer, checkpoint } = await waitingForAnswer();
    await checkpoint();
    if (failure === "save failed") {
      expect((await answer()).ok).toBe(true);
      shim.emit({ is: "checkpoint_failed" });
    } else {
      s.world.runner.end(first.spec.execution, "unknown");
      await s.until(() => s.latest().quiet);
      expect(s.latest().state).toBe("waiting_input");
      expect(s.launches()).toHaveLength(1);
      expect((await answer()).ok).toBe(true);
    }
    await s.becomes("succeeded");
    expect(s.launches()[1]?.spec.files.goOnWith).toBe(first.spec.execution);
    if (failure === "save failed") {
      expect(s.heard()).toEqual([
        ["Do one."],
        [expect.stringContaining(`Do one.\n\n${answered(question, "left")}`)],
      ]);
    } else expect(s.heard()).toEqual([["Do one.", answered(question, "left")]]);
  },
);

test("the owner can finish a checkpointed interactive step", async () => {
  const s = await story([agent("one", "    interactive: true\n")], {
    think: () => ({ says: "Ready" }),
  });
  await s.becomes("waiting_input");
  const shim = [...s.world.runner.shims.values()][0];
  const wait = s.asks()[0];
  if (!shim || !wait) throw new Error("No finish wait");
  s.world.clock.pass(grace);
  await s.until(() => shim.commands.some((command) => command.do === "checkpoint"));
  shim.emit({ is: "checkpointed" });
  await s.until(() => s.latest().quiet);
  expect((await s.services().inbox["inbox.finish"](who, { id: wait.id }, s.next())).ok).toBe(true);
  await s.becomes("succeeded");
  expect(s.launches()).toHaveLength(2);
  expect(s.heard()).toEqual([["Do one."]]);
  expect(s.latest().output).toBe("Ready");
});

test("a work-limit wait checkpoints without advancing to the grace deadline", async () => {
  const s = await story([agent("one", "    max_tool_calls: 1\n")], {
    think: (heard) => (heard.length === 1 ? { how: "work_limit", calls: ["one"] } : {}),
  });
  await s.becomes("waiting_input");
  const shim = [...s.world.runner.shims.values()][0];
  const wait = s.asks()[0];
  if (!shim || !wait) throw new Error("No work-limit wait");
  await s.until(() => shim.commands.some((command) => command.do === "checkpoint"), 20);
  shim.emit({ is: "checkpointed" });
  await s.until(() => s.latest().quiet);
  expect(
    (await s.services().inbox["inbox.allow_more_work"](who, { id: wait.id, goOn: true }, s.next()))
      .ok,
  ).toBe(true);
  await s.becomes("succeeded");
  expect(s.launches()).toHaveLength(2);
  expect(s.heard()).toEqual([["Do one.", "Continue."]]);
});

test("the launch says what the pipeline asks for, and nothing else", async () => {
  const s = await story([
    agent(
      "one",
      "    model: best\n    effort: high\n    max_tool_calls: 7\n    timeout: 5m\n    network: [example.com]\n    env: { WHO: me }\n",
    ),
  ]);
  await s.becomes("succeeded");
  expect(s.launches()[0]?.spec).toMatchObject({
    kind: "agent",
    image: "agent",
    agent: { agent: "claude", model: "best", effort: "high", permissions: "allow", callLimit: 7 },
    login: { folder: "folder of before" },
    hosts: ["api.claude.example", "example.com"],
    env: { WHO: "me" },
  });
  expect(s.launches()[0]?.spec.limits.seconds).toBe(300);
  expect((await s.view()).steps[0]).toMatchObject({ model: "best", calls: 0, callLimit: 7 });
});

test("an answer counts once: the second, a late one and one for another text are refused", async () => {
  const s = await story([agent("one", "    interaction: { permissions: ask, timeout: 1m }\n")], {
    think: (heard) =>
      heard.length === 1
        ? { asks: ["Which way?"] }
        : heard.length === 2
          ? { permission: "rm" }
          : {},
  });
  await s.becomes("waiting_input");
  const { inbox } = s.services();
  const id = askIdOf("Which way?");
  expect((await s.view()).steps[0]?.waitsFor).toMatchObject([{ kind: "question", ask: id }]);
  expect(await inbox["inbox.get"](who, { id }, s.next())).toMatchObject({
    ok: true,
    value: { message: "Which way?" },
  });
  expect(await inbox["inbox.permit"](who, { id, allow: true, basis: "" }, s.next())).toMatchObject({
    ok: false,
  });
  expect(await inbox["inbox.answer"](who, { id, text: "left" }, s.next())).toEqual({
    ok: true,
    value: null,
  });
  expect(await inbox["inbox.answer"](who, { id, text: "right" }, s.next())).toMatchObject({
    ok: false,
    problems: [{ text: "This was already answered." }],
  });
  await s.until(() => s.asks().some((ask) => ask.kind === "permission"));
  const permission = askIdOf("rm");
  expect(
    await inbox["inbox.permit"](who, { id: permission, allow: true, basis: "old" }, s.next()),
  ).toMatchObject({ problems: [{ code: "changed_meanwhile" }] });
  await s.becomes("failed");
  expect(s.latest().reason).toBe("Nobody answered its permission request in time.");
  expect(
    await inbox["inbox.permit"](
      who,
      { id: permission, allow: true, basis: s.asks()[0]?.basis ?? "" },
      s.next(),
    ),
  ).toMatchObject({ ok: false });
  expect(s.heard()).toEqual([["Do one.", answered("Which way?", "left")]]);
});

test("an interactive step ends only when the owner says so", async () => {
  const s = await story([agent("one", "    interactive: true\n")]);
  await s.becomes("waiting_input");
  const first = s.asks()[0];
  expect(first?.kind).toBe("finish");
  if (!first) return;
  expect(
    (await s.services().inbox["inbox.answer"](who, { id: first.id, text: "Do more." }, s.next()))
      .ok,
  ).toBe(true);
  await s.until(() => s.asks().some((ask) => ask.kind === "finish" && ask.id !== first.id));
  const second = s.asks()[0];
  if (second)
    expect((await s.services().inbox["inbox.finish"](who, { id: second.id }, s.next())).ok).toBe(
      true,
    );
  await s.becomes("succeeded");
  expect(s.heard()).toEqual([["Do one.", "Do more."]]);
});

const schema =
  "    output_schema: { type: object, required: [ok], properties: { ok: { type: boolean } } }\n";

test("Finish after a failed save gives the new conversation the task and schema", async () => {
  const output = '{ "ok": true }';
  const s = await story([agent("one", `    interactive: true\n${schema}`)], {
    think: (heard) => ({
      says: heard[0]?.startsWith("Your earlier conversation") ? output : "yes",
    }),
  });
  await s.becomes("waiting_input");
  const execution = s.launches()[0]?.spec.execution;
  const shim = execution && s.world.runner.shims.get(execution);
  const wait = s.asks()[0];
  if (!execution || !shim || !wait) throw new Error("No finish wait");
  s.world.clock.pass(grace);
  await s.until(() => shim.commands.some((command) => command.do === "checkpoint"));
  shim.emit({ is: "checkpoint_failed" });
  await s.until(() => s.latest().quiet);
  expect((await s.services().inbox["inbox.finish"](who, { id: wait.id }, s.next())).ok).toBe(true);
  await s.becomes("succeeded");
  expect(s.latest().output).toBe(output);
  expect(s.heard()[1]?.[0]).toContain("Do one.");
  expect(s.heard()[1]?.[0]).toContain("It must match this schema:");
});

test("an output that doesn't match may be corrected once", async () => {
  const s = await story(
    [agent("one", schema), script("two", `    when: { steps.one.output.ok: true }\n`)],
    { think: (heard) => ({ says: heard.length === 1 ? "yes" : '{ "ok": true }' }) },
  );
  await s.becomes("succeeded", "two");
  expect(s.heard()[0]).toHaveLength(2);
  expect(s.latest().output).toBe('{ "ok": true }');
});

test("an output that never matches fails the step", async () => {
  const s = await story([agent("one", schema)], { think: () => ({ says: '{ "ok": 1 }' }) });
  await s.becomes("failed");
  expect(s.heard()[0]).toHaveLength(2);
});

test("retry, continue_on_error, when and groups hold for agents as for scripts", async () => {
  const member = (id: string, more: string) =>
    `      - { id: ${id}, type: agent, agent: claude, prompt: Do ${id}., ${more} }\n`;
  const s = await story(
    [
      `  - id: both\n    parallel:\n${member("one", "retry: 1, continue_on_error: true")}${member("two", "")}`,
      agent("three"),
      agent("four", "    when: { steps.one.status: succeeded }\n"),
    ],
    {
      think: (_heard, step) => (step === "one" ? { how: "timeout" } : {}),
    },
  );
  await s.until(() => s.world.facts(s.run).state === "succeeded");
  await s.quiet();
  const states = ["one", "two", "three", "four"].map((step) => s.latest(step).state);
  expect(states).toEqual(["failed", "succeeded", "succeeded", "skipped"]);
  expect(s.latest().reason).toBe("timeout");
  const third = s.launches().find(({ spec }) => spec.owner.endsWith("/three"));
  expect(third?.spec.env).toEqual({ RUNVO_FAILED_SIBLINGS: "one" });
  expect(Object.keys(third?.spec.files.siblings ?? {}).sort()).toEqual(["two"]);
  expect(s.world.broken()).toEqual([]);
});

test("Resume goes on with the files and the conversation, Restart begins new ones", async () => {
  const s = await story([agent("one")], {
    think: (heard) => (heard.length === 1 ? { how: "timeout" } : {}),
  });
  await s.becomes("failed");
  expect((await s.press("resume_step", "one")).ok).toBe(true);
  await s.becomes("succeeded");
  const [first, second] = s.launches();
  expect(second?.spec.files.goOnWith).toBe(first?.spec.execution);
  expect(second?.spec.agent?.session).toBe("session 1");
  await s.quiet();
  expect((await s.press("restart_step", "one")).ok).toBe(true);
  await s.becomes("failed");
  expect(s.launches()[2]?.spec.agent?.session).toBeUndefined();
  expect(s.heard()).toEqual([
    ["Do one.", expect.stringMatching(/^Continue\.\n\nPrevious tries[\s\S]*one: failed\./)],
    [expect.stringMatching(/^Do one\.\n\nPrevious tries[\s\S]*one: succeeded\./)],
  ]);
});

test.each(["Try now", "reset time", "Try now after container loss"] as const)(
  "a quota wait goes on in the same attempt with %s",
  async (wake) => {
    const s = await story([agent("one")], {
      think: (heard) => (heard.length === 1 ? { holds: true } : {}),
    });
    await s.until(() => s.latest().agent?.active === true);
    const original = s.latest();
    const shim = [...s.world.runner.shims.values()][0];
    if (!shim) throw new Error("no shim");
    const until = s.world.clock.now() + 600_000;
    shim.emit({
      is: "turn_ended",
      turn: 1,
      how: "quota",
      until,
      reason: "You've hit your 5-hour limit.",
      calls: { total: 1, open: [], failed: [] },
      used: { calls: 1, milliseconds: 0 },
    });
    await s.becomes("waiting_input");
    await s.until(() =>
      shim.commands.some((command) => command.do === "checkpoint" && command.turn === 1),
    );
    const first = s.launches()[0];
    if (!first) throw new Error("No launch");
    if (wake === "Try now after container loss") {
      s.world.clock.pass(until - s.world.clock.now() - 30_000);
      s.world.runner.end(first.spec.execution, "unknown");
    } else {
      shim.emit({ is: "checkpointed" });
    }
    await s.until(() => s.latest().quiet);
    const view = await s.view();
    expect(s.latest().agent?.goingOn).toBe(0);
    expect(view.steps[0]?.quotaUntil).toBe(until);
    expect(view.steps[0]?.reason).toContain("You've hit your 5-hour limit.");
    expect(view.buttons).toContainEqual({ name: "try_now", step: "one", runsAgain: [] });
    expect(s.asks()).toEqual([]);
    if (wake !== "reset time") {
      const { door } = s.services();
      const input = { id: s.run, button: "try_now", step: "one", basis: view.basis } as const;
      const reader = {
        ...who,
        entry: "cli" as const,
        key: { id: "reader", name: "Read jobs", may: "read" as const, projects: "all" as const },
      };
      const visitor = { listener: "local" as const, address: "1.1.1.1" };
      expect((await door.handle({ ...visitor, caller: reader }, "run.get", { id: s.run })).ok).toBe(
        true,
      );
      expect(
        await door.handle({ ...visitor, caller: reader }, "run.press", input, s.next()),
      ).toMatchObject({ ok: false, problems: [{ code: "not_allowed" }] });
      const press = () => door.handle({ ...visitor, caller: who }, "run.press", input, s.next());
      const answers = await Promise.all([press(), press()]);
      expect(answers.filter(({ ok }) => ok)).toHaveLength(1);
      expect(answers).toContainEqual(
        expect.objectContaining({
          ok: false,
          problems: [
            {
              code: "changed_meanwhile",
              text: "The run changed. Check it again before choosing an action.",
            },
          ],
        }),
      );
    } else {
      s.world.clock.pass(until - s.world.clock.now());
    }
    await s.becomes("succeeded");
    expect(s.latest().id).toBe(original.id);
    expect(s.launches()).toHaveLength(2);
    expect(s.launches()[1]?.spec).toMatchObject({
      agent: { session: "session 1" },
      files: { goOnWith: first.spec.execution },
    });
    expect(s.heard()).toEqual([["Do one.", "Continue."]]);
    expect((await s.view()).steps[0]?.quotaUntil).toBeUndefined();
    if (wake !== "reset time") expect(s.world.clock.now()).toBeLessThan(until);
  },
);

const usageMinute = 60_000;
const usageText = "The usage limit was reached 5 times without a finished turn.";

async function quotaStory(interaction = "", limits = 5) {
  const s = await story([agent("one", interaction)], {
    think: (heard) => (heard.length <= limits ? { holds: true } : {}),
    prepare: ({ store }) =>
      store.change((tx) => {
        if ("user" in who.actor)
          tx.table("push_subscriptions").add({
            id: "quota-device",
            user: who.actor.user,
            device: "phone",
            session: "session",
            endpoint: "https://push.apple.com/endpoint",
            p256dh: "public",
            auth: "fixture",
          });
      }),
  });
  const { clock } = s.world;
  async function report(number: number, reset?: number) {
    await s.until(() => s.launches().length === number && s.latest().agent?.active === true);
    const launch = s.launches()[number - 1];
    const shim = launch && s.world.runner.shims.get(launch.spec.execution);
    if (!shim) throw new Error("Missing shim");
    const at = clock.now();
    shim.emit({
      is: "turn_ended",
      turn: 1,
      at,
      how: "quota",
      until: reset,
      calls: { total: 1, open: [], failed: [] },
      used: { calls: 1, milliseconds: 0 },
    });
    await s.until(() => shim.commands.some((command) => command.do === "checkpoint"));
    shim.emit({ is: "checkpointed" });
    await s.until(() => s.latest().quiet);
    return at;
  }

  function reach(at: number) {
    clock.pass(at - clock.now());
  }

  async function fourWaits() {
    for (const [index, delay] of [5, 10, 20, 40].entries()) {
      const at = await report(index + 1);
      expect(s.asks()).toEqual([]);
      expect((await s.view()).steps[0]?.quotaUntil).toBeGreaterThanOrEqual(
        at + delay * usageMinute,
      );
      expect((await s.press("try_now", "one")).ok).toBe(true);
    }
  }
  return { ...s, clock, report, reach, fourWaits };
}

test.each(["Try again", "Stop"] as const)(
  "the quota question offers %s without holding a container",
  async (choice) => {
    const s = await quotaStory("    interaction: { timeout: 1h }\n");
    await s.fourWaits();
    const original = s.latest();
    const reset = s.clock.now() + 2 * 60 * usageMinute;
    await s.report(5, reset);
    const listed = await s.services().inbox["inbox.list"](who, {}, s.next());
    const ask = listed.ok ? listed.value.items[0] : undefined;
    expect(ask).toMatchObject({
      kind: "work_limit",
      text: usageText,
      choices: ["Try again", "Stop"],
    });
    if (!ask) throw new Error("Missing Inbox question");
    expect(s.latest()).toMatchObject({ state: "waiting_input", quiet: true });
    expect(
      s.world.store.read((tx) =>
        tx
          .table("push_batches")
          .find()
          .flatMap((batch) => batch.pending),
      ),
    ).toContainEqual({ ask: ask.id });
    expect((await s.view()).buttons.some((button) => button.name === "try_now")).toBe(false);
    const answer = () =>
      s
        .services()
        .inbox["inbox.allow_more_work"](
          who,
          { id: ask.id, goOn: choice === "Try again" },
          s.next(),
        );
    const answers = await Promise.all([answer(), answer()]);
    expect(answers.filter(({ ok }) => ok)).toHaveLength(1);
    await s.restart();
    if (choice === "Try again") {
      expect((await s.view()).steps[0]?.quotaUntil).toBe(reset);
      if (ask.until === undefined) throw new Error("Missing quota deadline");
      s.reach(ask.until);
      await s.world.pass(20, () => s.latest().state === "failed");
      expect(s.latest().state).toBe("waiting_input");
      s.reach(reset - 1);
      expect(s.launches()).toHaveLength(5);
      s.reach(reset);
      await s.becomes("succeeded");
      expect(s.latest().id).toBe(original.id);
      expect(s.launches()).toHaveLength(6);
      expect(s.launches()[5]?.spec).toMatchObject({
        agent: { session: "session 1", callLimit: 495 },
        files: { goOnWith: s.launches()[4]?.spec.execution },
      });
      expect(s.heard()).toEqual([
        ["Do one.", "Continue.", "Continue.", "Continue.", "Continue.", "Continue."],
      ]);
    } else {
      await s.becomes("stopped");
      const stopped = await s.view();
      expect(stopped.stop).toMatch(/^Stopped by .+ · App · .+ · Stopped at the usage limit\.$/);
      expect(stopped.steps[0]?.reason).toBe(stopped.stop);
      s.reach(reset);
      await s.world.pass(20, () => s.launches().length > 5);
      expect(s.launches()).toHaveLength(5);
    }
    expect(s.asks()).toEqual([]);
  },
);

test("a quota answer at the first wait's deadline is too late even before the timer runs", async () => {
  const s = await quotaStory("    interaction: { timeout: 1h }\n");
  await s.fourWaits();
  await s.report(5);
  const ask = s.asks()[0];
  if (ask?.until === undefined) throw new Error("Missing quota deadline");
  s.reach(ask.until);
  expect(
    await s.services().inbox["inbox.allow_more_work"](who, { id: ask.id, goOn: true }, s.next()),
  ).toMatchObject({
    ok: false,
    problems: [{ code: "changed_meanwhile", text: "This expired before your answer." }],
  });
  await s.becomes("failed");
  expect(s.launches()).toHaveLength(5);
});

test("an interaction timeout runs across several automatic quota waits", async () => {
  const s = await quotaStory("    interaction: { timeout: 16m, on_timeout: continue }\n");
  const first = await s.report(1);
  for (const next of [2, 3]) {
    const until = (await s.view()).steps[0]?.quotaUntil;
    if (until === undefined) throw new Error("Missing quota retry time");
    s.reach(until);
    await s.report(next, next === 3 ? first + 5 * 60 * usageMinute : undefined);
  }
  expect((await s.view()).steps[0]).toMatchObject({ quotaExpiresAt: first + 16 * usageMinute });
  expect((await s.view()).steps[0]?.quotaUntil).toBeUndefined();
  s.reach(first + 16 * usageMinute);
  await s.becomes("failed");
  expect(s.latest().reason).toBe("The usage limit wait expired.");
  expect(s.launches()).toHaveLength(3);
});

test("a saved quota wait from the old format wakes at its original time after restart", async () => {
  const s = await quotaStory("", 3);
  await s.report(1);
  for (const next of [2, 3]) {
    expect((await s.press("try_now", "one")).ok).toBe(true);
    await s.report(next);
  }
  const until = (await s.view()).steps[0]?.quotaUntil;
  if (until === undefined) throw new Error("Missing quota retry time");
  const original = s.latest();
  s.world.store.change((tx) => {
    const table = tx.table("runs");
    const row = table.get(s.run);
    if (!row) throw new Error("Missing saved run");
    const attempts = row.facts.attempts.map((attempt) => {
      if (!attempt.agent) return attempt;
      const { quota: _, ...agent } = attempt.agent;
      return { ...attempt, agent: { ...agent, goingOn: 3 } };
    });
    table.replace(row, { ...row, facts: { ...row.facts, attempts } });
  });
  await s.restart();
  expect((await s.view()).steps[0]?.quotaUntil).toBe(until);
  s.reach(until);
  await s.becomes("succeeded");
  expect(s.latest().id).toBe(original.id);
  expect(s.launches()).toHaveLength(4);
});

test("a lost line, a runner that was away and a restart lose no event and repeat none", async () => {
  const s = await story([agent("one")], {
    think: (heard) => (heard.length < 4 ? { asks: [`Question ${heard.length}`] } : {}),
  });
  for (const [count, disturb] of [
    () => [...s.world.runner.shims.values()][0]?.loseLine(),
    () => {
      s.world.runner.power(false);
      s.world.clock.after(3000, () => s.world.runner.power(true));
    },
    s.restart,
  ].entries()) {
    const id = askIdOf(`Question ${count + 1}`);
    await s.until(() => s.asks().some((ask) => ask.id === id));
    disturb();
    expect((await s.services().inbox["inbox.answer"](who, { id, text: "yes" }, s.next())).ok).toBe(
      true,
    );
  }
  await s.becomes("succeeded");
  expect(s.heard()[0]?.slice(1)).toEqual(
    [1, 2, 3].map((count) => answered(`Question ${count}`, "yes")),
  );
});

test("a shim that repeats events or leaves one out changes nothing until it is right", async () => {
  let first = true;
  const s = await story([agent("one")], {
    think: asks("Which way?"),
    change: (backend) => ({
      async connect_shim(id) {
        const line = await backend.connect_shim(id);
        if (!first) return line;
        first = false;
        return {
          ...line,
          async *events(after) {
            for await (const event of line.events(after)) {
              yield event;
              yield event;
              yield { ...event, number: event.number + 2 };
            }
          },
        };
      },
    }),
  });
  await s.becomes("waiting_input");
  expect(s.asks()).toHaveLength(1);
  expect(
    (
      await s
        .services()
        .inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next())
    ).ok,
  ).toBe(true);
  await s.becomes("succeeded");
});

test("a container that only waits is let go for an update; the answer starts a new one with everything", async () => {
  const s = await story([agent("one")], { think: asks("Which way?") });
  await s.becomes("waiting_input");
  await s.services().agents.rest();
  await s.quiet();
  expect(s.launches().map(({ facts }) => facts.state)).toEqual(["over"]);
  expect(s.latest().state).toBe("waiting_input");
  expect(
    (
      await s
        .services()
        .inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next())
    ).ok,
  ).toBe(true);
  await s.becomes("succeeded");
  await s.quiet();
  const [first, second] = s.launches();
  expect(second?.spec.files.goOnWith).toBe(first?.spec.execution);
  expect(first?.files).toBe("none");
  expect(s.heard()).toEqual([["Do one.", answered("Which way?", "left")]]);
  expect(s.world.broken()).toEqual([]);
});

async function secondConversation(change?: (s: Awaited<ReturnType<typeof story>>) => void) {
  let runner: ReturnType<typeof makeWorld>["runner"] | undefined;
  const another = "What now?";
  const s = await story([agent("one", "    secrets: [HIDDEN]\n")], {
    think: (heard) => {
      if (heard.length !== 1) return {};
      return heard[0] === "Do one." ? { asks: ["Which way?"], holds: true } : { asks: [another] };
    },
    vault: fakeVault(),
    prepare: (world) => {
      runner = world.runner;
    },
    change: (backend) => ({
      async launch(spec) {
        const answer = await backend.launch(spec);
        if (spec.agent?.session === "session 1") runner?.end(spec.execution, { success: false });
        return answer;
      },
    }),
  });
  await s.becomes("running");
  await s.until(() => s.asks().length === 1);
  const shim = [...s.world.runner.shims.values()][0];
  const tell = (
    id: string,
    activity: Pick<Activity, "kind" | "title" | "result">,
    savedCall?: string,
  ) =>
    shim?.emit({
      is: "activity",
      activity: { id, status: "done", begin: 0, ...activity },
      savedCall,
    });
  tell("said", { kind: "message", title: "It uses…", result: "It uses verylonghiddenvalue here." });
  tell("thought", { kind: "thinking", title: "Hmm", result: "a private thought" });
  tell("read", { kind: "command", title: "cat a.ts", result: { text: "const a = 1" } }, "read");
  tell("usage", { kind: "usage", title: "Tokens used" }, undefined);
  shim?.emit({
    is: "turn_ended",
    turn: 1,
    how: "normal",
    calls: { total: 2, open: [], failed: [] },
    used: { calls: 2, milliseconds: 0 },
  });
  await s.becomes("waiting_input");
  await s.services().agents.rest();
  await s.quiet();
  change?.(s);
  await s
    .services()
    .inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next());
  // The second try comes after some minutes.
  await s.until(
    () => s.asks().some((ask) => ask.id === askIdOf(another)) && s.latest().agent?.active === false,
    3000,
  );
  const [first, retry, retried, fresh] = s.launches();
  expect(s.launches().map(({ spec }) => spec.agent?.session)).toEqual([
    undefined,
    "session 1",
    "session 1",
    undefined,
  ]);
  const previous =
    first &&
    s.world.runner.shims
      .get(first.spec.execution)
      ?.commands.find((command) => command.do === "message");
  const replacement =
    fresh &&
    s.world.runner.shims
      .get(fresh.spec.execution)
      ?.commands.find((command) => command.do === "message");
  expect(previous?.id).toBeString();
  expect(replacement?.id).toBeString();
  for (const one of [retry, retried]) {
    expect(one?.spec.agent?.sessionCheck).toEqual({
      turns: [{ message: previous?.id, ended: true }],
      call: "read",
    });
  }
  expect(fresh?.spec.agent?.sessionCheck).toBeUndefined();
  await s.services().agents.rest();
  await s.quiet();
  expect(
    (await s.services().inbox["inbox.answer"](who, { id: askIdOf(another), text: "go" }, s.next()))
      .ok,
  ).toBe(true);
  await s.becomes("succeeded");
  expect(s.launches()[4]?.spec.agent).toMatchObject({
    session: "session 2",
    sessionCheck: { turns: [{ message: replacement?.id, ended: true }] },
  });
  expect(s.launches()[4]?.spec.agent?.sessionCheck?.call).toBeUndefined();
  return s.heard()[1]?.[0] ?? "";
}

test("a conversation that can't be loaded twice goes on in a new one that knows the old, masked", async () => {
  const heard = await secondConversation();
  for (const part of ["Do one.", answered("Which way?", "left")]) expect(heard).toContain(part);
  expect(heard).toContain(
    'What you did:\nYou said: It uses ******************* here.\n- cat a.ts\n  Result: {"text":"const a = 1"}',
  );
  expect(heard).not.toContain("private thought");
  expect(heard).not.toContain("no longer known");
});

test("a new conversation is told when what the old one did was removed", async () => {
  const heard = await secondConversation((s) =>
    s.world.store.change((tx) => {
      for (const { id } of tx.table("activities").find()) tx.table("activities").remove(id);
    }),
  );
  expect(heard).toContain("Some of what you did is no longer known.");
  expect(heard).not.toContain("a.ts");
});

test("a full log ends the step for that reason, not as unclear", async () => {
  const s = await story([agent("one")], { think: () => ({ holds: true }) });
  await s.until(() => s.latest().agent?.active === true);
  const [execution, shim] = [...s.world.runner.shims][0] ?? [];
  shim?.emit({ is: "log_limit" });
  if (execution) s.world.runner.end(execution, { success: false });
  await s.becomes("failed");
  expect(s.latest().reason).toBe("log_limit");
  await s.quiet();
  expect((await s.press("resume_step", "one")).ok).toBe(true);
});

test("what the runner ends has its reason, and an end that nobody knows is unclear", async () => {
  const s = await story([agent("one"), agent("two")], { think: () => ({ holds: true }) });
  await s.becomes("running");
  const execution = s.launches()[0]?.spec.execution;
  if (execution) await s.world.runner.stop(execution, "It used too much disk.");
  await s.becomes("failed");
  expect(s.latest().reason).toBe("It used too much disk.");
  await s.quiet();
  await s.press("restart_step", "one");
  await s.until(() => s.launches().length === 2 && s.latest().agent?.active === true);
  const again = s.launches()[1]?.spec.execution;
  if (again) s.world.runner.end(again, "unknown");
  await s.becomes("lost");
  expect(s.asks().map((ask) => ask.kind)).toEqual(["unclear"]);
  expect((await s.view()).steps[0]?.inDoubt).toHaveLength(1);
  await s.press("continue_anyway", "one");
  expect(s.asks()).toEqual([]);
});

test("each Resume of an unclear step goes on from what was done last, also when a start was refused between", async () => {
  let refusals = 0;
  const s = await story([agent("one")], {
    think: (heard) => (heard.length < 3 ? { holds: true } : {}),
    change: (backend) => ({
      launch: async (spec) =>
        refusals-- > 0
          ? { admitted: false, why: "login_changed", again: true }
          : backend.launch(spec),
    }),
  });
  for (let time = 0; time < 2; time++) {
    await s.until(() => s.latest().agent?.active === true, 2000);
    const running = s.launches().at(-1)?.spec.execution;
    if (running) s.world.runner.end(running, "unknown");
    await s.becomes("lost");
    refusals = 2;
    expect((await s.press("resume_step", "one")).ok).toBe(true);
  }
  await s.until(() => s.latest().state === "succeeded", 2000);
  const launches = s.launches().map(({ spec }) => spec);
  expect(launches.map((spec) => spec.files.goOnWith)).toEqual([
    undefined,
    launches[0]?.execution,
    launches[1]?.execution,
  ]);
  const handed = launches
    .slice(0, 2)
    .map(
      (spec) =>
        s.world.runner.shims
          .get(spec.execution)
          ?.commands.find((command) => command.do === "message")?.id,
    );
  expect(handed).toEqual([expect.any(String), expect.any(String)]);
  expect(launches[1]?.agent?.sessionCheck).toEqual({
    turns: [{ message: handed[0], ended: false }],
  });
  expect(launches[2]?.agent?.sessionCheck).toEqual({
    turns: handed.map((message) => ({ message, ended: false })),
  });
  expect(s.world.broken()).toEqual([]);
});

test("what an agent did is kept masked, in its order, once for each id, and goes with its logs", async () => {
  const vault = fakeVault();
  const s = await story([agent("one", "    secrets: [HIDDEN]\n")], {
    think: () => ({ holds: true }),
    vault,
  });
  await s.until(() => s.latest().agent?.active === true);
  const [execution, shim] = [...s.world.runner.shims][0] ?? [];
  if (!execution || !shim) throw new Error("no shim");
  expect(s.launches()[0]?.spec.secrets).toMatchObject([
    { as: "HIDDEN", value: "verylonghiddenvalue" },
  ]);
  const attempt = s.latest().id;
  const tell = (id: string, status: "running" | "done", title: string) =>
    shim.emit({
      is: "activity",
      activity: {
        id,
        kind: "command",
        status,
        title,
        begin: 0,
        input: { command: ["echo", "verylonghiddenvalue"] },
      },
    });
  const live = s
    .services()
    .live.follow(who, [{ activity: attempt }])
    [Symbol.asyncIterator]();
  tell("a", "running", "echo verylonghiddenvalue");
  for (let i = 0; i < 120; i++) tell(`b${i}`, "done", `call ${i}`);
  tell("a", "done", "echo verylonghiddenvalue");
  await s.until(
    () =>
      s.world.store.read(
        (tx) => tx.table("activities").find({ attempt, key: "a" })[0]?.activity.status,
      ) === "done",
  );
  expect((await live.next()).value).toMatchObject({
    is: "activity",
    attempt,
    activity: { id: "a", status: "done" },
  });
  const { runs } = s.services();
  const listed = await runs["run.list"](who, {}, s.next());
  expect(listed).toMatchObject({
    ok: true,
    value: {
      items: [
        {
          progress: [
            {
              name: "one",
              state: "running",
              attempt,
              begin: expect.any(Number),
              doing: {
                title: expect.stringMatching(/^echo (?!verylong)/),
                kind: "command",
                at: expect.any(Number),
              },
            },
          ],
        },
      ],
    },
  });
  const first = await runs["run.activity"](who, { attempt }, s.next());
  if (!first.ok || !first.value.next) throw new Error("no second page");
  const second = await runs["run.activity"](who, { attempt, next: first.value.next }, s.next());
  const items = [...first.value.items, ...(second.ok ? second.value.items : [])];
  expect(items.map((item) => item.id)).toEqual([
    "a",
    ...Array.from({ length: 120 }, (_, i) => `b${i}`),
  ]);
  expect(items[0]).toMatchObject({
    status: "done",
    title: "echo *******************",
    input: { command: ["echo", "*******************"] },
  });
  expect(JSON.stringify(s.world.store.everything())).not.toContain("verylonghiddenvalue");
  expect((await s.view()).steps[0]?.calls).toBe(121);
  // A large one is sent when it is opened, and can still be found by its words.
  const after = s.world.store.read((tx) => tx.events.last());
  const later = s
    .services()
    .live.follow(who, [{ activity: attempt }], after)
    [Symbol.asyncIterator]();
  shim.emit({
    is: "activity",
    activity: {
      id: "big",
      kind: "command",
      status: "done",
      title: "cat",
      begin: 0,
      input: { command: "cat" },
      result: `${"x".repeat(30_000)} Needle verylonghiddenvalue`,
    },
  });
  await s.until(
    () =>
      s.world.store.read((tx) => tx.table("activities").find({ attempt, key: "big" }).length) === 1,
  );
  const sent = (await later.next()).value;
  expect(sent).toMatchObject({
    is: "activity",
    held: expect.any(Number),
    activity: { id: "big", input: { command: "cat" } },
  });
  expect(JSON.stringify(sent).length).toBeLessThan(1000);
  const ask = async (more: object) => {
    const page = await runs["run.activity"](who, { attempt, ...more }, s.next());
    if (!page.ok) throw new Error("refused");
    return page.value;
  };
  expect(await ask({ words: "needle" })).toMatchObject({ items: [], next: expect.any(String) });
  const found = (await ask({ words: "needle", next: first.value.next })).items;
  expect(found).toMatchObject([{ id: "big", held: expect.any(Number) }]);
  expect(found[0]).not.toHaveProperty("result");
  expect((await ask({ one: "big" })).items).toMatchObject([
    { id: "big", result: expect.stringMatching(/x Needle \*+$/) },
  ]);
  expect((await ask({ one: "none" })).items).toEqual([]);
  const project = s.world.store.read((tx) => tx.table("runs").get(s.run)?.project) ?? LOGIN;
  const seenBy = (projects: string) => {
    const caller = {
      ...who,
      entry: "cli" as const,
      key: { id: "k", name: "Job", may: "read" as const, projects: [projects as ProjectId] },
    };
    return s
      .services()
      .door.handle({ caller, listener: "local", address: "1.1.1.1" }, "run.activity", { attempt });
  };
  expect((await seenBy(project)).ok).toBe(true);
  expect(await seenBy(LOGIN)).toMatchObject({ ok: false, problems: [{ code: "not_found" }] });
  await s.press("stop_run");
  await s.becomes("stopped");
  await s.quiet();
  await tidyUp({
    ...s.world,
    backend: s.world.runner,
    clock: { ...s.world.clock, now: () => s.world.clock.now() + 40 * DAY_MS },
  });
  expect(s.world.store.read((tx) => tx.table("activities").find())).toEqual([]);
});

test("only so much activity is kept, and one line says so", async () => {
  const s = await story([agent("one")], { think: () => ({ holds: true }) });
  await s.becomes("running");
  const shim = [...s.world.runner.shims.values()][0];
  const attempt = s.latest().id;
  for (let i = 0; i < 7; i++)
    shim?.emit({
      is: "activity",
      activity: {
        id: `big ${i}`,
        kind: "command",
        status: "done",
        title: `${i}`,
        begin: 0,
        result: "x".repeat(8_000_000),
      },
    });
  const titles = () =>
    s.world.store
      .read((tx) => tx.table("activities").find({ attempt }))
      .map((row) => row.activity.title);
  await s.until(() => titles().length === 7);
  await s.world.pass(5, () => false);
  expect(titles().reverse()).toEqual([
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "There is more, but only this much of an agent's activity is kept.",
  ]);
});

test("what an agent step can't do yet is refused when it is saved", async () => {
  const world = makeWorld();
  const program = world.live();
  const project = await program.services.projects["project.save"](
    who,
    { name: "site" },
    request("p"),
  );
  if (!project.ok) throw new Error("no project");
  const step = (more: string) => pipeline(`  - id: one\n    type: agent\n    prompt: Go.\n${more}`);
  const cases = {
    "    use: reviewer\n": 'There is no saved agent named "reviewer".',
    "    agent: claude\n    tools: [github]\n": 'There is no tool named "github".',
    "    agent: claude\n    interaction: { notify: [telegram] }\n":
      "Questions of agents can't be sent to channels yet. They are in the Inbox.",
    "    agent: gemini\n": 'There is no agent "gemini". Use one of: claude, codex.',
    "    agent: claude\n    output_schema: { type: object, properties: { a: { pattern: x } } }\n":
      "output_schema.properties.a.pattern can't be checked. Use only type, properties, required, enum, items and additionalProperties.",
  };
  for (const [more, text] of Object.entries(cases)) {
    const input = { project: project.value.id, yaml: step(more) };
    expect(
      await program.services.pipelines["pipeline.save"](who, input, request(more)),
    ).toMatchObject({ ok: false, problems: [{ text }] });
    expect(
      await program.services.pipelines["pipeline.check"](who, input, request(more)),
    ).toMatchObject({ ok: true, value: { problems: [{ text, at: { step: "one" } }] } });
  }
  expect(
    await savePipeline(program, step("    agent: claude\n    knowledge: off\n")).catch(
      () => "refused",
    ),
  ).not.toBe("refused");
});

test("an answer that the agent got is never sent again by itself, however early its turn ended", async () => {
  for (const how of ["error", "quota", "sign_in"] as const) {
    const s = await story([agent("one")], {
      think: (heard) =>
        heard.length === 1 ? { asks: ["Which way?"] } : heard.length === 2 ? { how } : {},
    });
    await s.becomes("waiting_input");
    await s
      .services()
      .inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next());
    await s.becomes("lost");
    await s.quiet();
    const view = await s.view();
    expect(view.steps[0]?.inDoubt).toContainEqual({ kind: "answer" });
    expect(
      await s.services().runs["run.given"](who, { id: view.id, attempt: s.latest().id }, s.next()),
    ).toMatchObject({
      ok: true,
      value: { text: { messages: [{ kind: "answer", text: "left", inDoubt: true }] } },
    });
    if (how === "sign_in") await s.signIn("me@example.com");
    expect((await s.press("resume_step", "one", true)).ok).toBe(true);
    await s.becomes("succeeded");
    expect(s.heard()[0]?.filter((text) => text.includes("Answer: left"))).toHaveLength(2);
  }
});

test("the Inbox explains the two Resume choices when an answer is in doubt", async () => {
  const s = await story([agent("one")], {
    think: (heard) => (heard.length === 1 ? { asks: [question] } : { how: "error" }),
  });
  await s.becomes("waiting_input");
  expect(
    (
      await s
        .services()
        .inbox["inbox.answer"](who, { id: askIdOf(question), text: "left" }, s.next())
    ).ok,
  ).toBe(true);
  await s.becomes("lost");
  const run = await s.view();
  expect(run.steps[0]?.inDoubt).toContainEqual({ kind: "answer" });
  expect(run.buttons).toContainEqual(
    expect.objectContaining({ name: "resume_run", needsSendAgain: true }),
  );
  const inbox = await s.services().inbox["inbox.list"](who, {}, s.next());
  const text = inbox.ok && inbox.value.items.find((ask) => ask.kind === "unclear")?.text;
  expect(text).not.toMatch(/Resume run|Resume one/);
  expect(text).toContain(
    "Send my answer again goes on with the saved files and sends your answer again.",
  );
  expect(text).toContain(
    "Go on without it goes on with the saved files without sending your answer again.",
  );
});

test("the Inbox explains Stop run if a parallel step is still running", async () => {
  const s = await story(
    [
      "  - id: checks\n    parallel:\n      - { id: one, type: script, image: 'alpine:3', run: ./one.sh }\n      - { id: two, type: script, image: 'alpine:3', run: ./two.sh }\n",
    ],
    {
      play: (step) => (step === "one" ? "unknown" : "never"),
    },
  );
  await s.becomes("running", "two");
  await s.becomes("lost");
  expect((await s.view()).buttons).toContainEqual(expect.objectContaining({ name: "stop_run" }));
  const inbox = await s.services().inbox["inbox.list"](who, {}, s.next());
  const text = inbox.ok && inbox.value.items.find((ask) => ask.kind === "unclear")?.text;
  expect(text).toContain("Stop run stops the run and its active steps.");
});

test("Given for Resume includes an answer sent again and excludes an earlier answer", async () => {
  const s = await story([agent("one")], {
    think: (heard) => {
      if (heard.length === 1) return { asks: ["First?"] };
      if (heard.length === 2) return { asks: ["Second?"] };
      return heard.length === 3 ? { how: "error" } : {};
    },
  });
  for (const [question, text] of [
    ["First?", "first answer"],
    ["Second?", "second answer"],
  ] as const) {
    await s.becomes("waiting_input");
    expect(
      (await s.services().inbox["inbox.answer"](who, { id: askIdOf(question), text }, s.next())).ok,
    ).toBe(true);
    await s.until(() => !s.asks().some(({ id }) => id === askIdOf(question)));
  }
  await s.becomes("lost");
  await s.quiet();
  expect((await s.press("resume_step", "one", true)).ok).toBe(true);
  await s.becomes("succeeded");
  expect(
    await s.services().runs["run.given"](who, { id: s.run, attempt: s.latest().id }, s.next()),
  ).toMatchObject({
    ok: true,
    value: {
      text: {
        messages: [
          { kind: "answer", text: "second answer" },
          {
            kind: "continue",
            text: expect.stringMatching(/^Continue\.\n\nPrevious tries[\s\S]*one: unclear\./),
          },
        ],
      },
    },
  });
});

test("a decision that came too late still has its time limit", async () => {
  const s = await story([agent("one", "    interaction: { permissions: ask }\n")], {
    think: () => ({ holds: true }),
  });
  await s.until(() => s.latest().agent?.active === true);
  const shim = [...s.world.runner.shims.values()][0];
  const ask = askIdOf("rm");
  shim?.emit({ is: "asks", ask, kind: "permission", text: "rm" });
  await s.until(() => s.asks().length === 1);
  shim?.answerWith({ done: false, why: "too_late" });
  expect(
    (
      await s
        .services()
        .inbox["inbox.permit"](
          who,
          { id: ask, allow: true, basis: s.asks()[0]?.basis ?? "" },
          s.next(),
        )
    ).ok,
  ).toBe(true);
  await s.until(() => shim?.commands.some((command) => command.do === "decide") === true);
  await s.until(() => s.latest().state === "lost", 700);
  expect(s.latest().reason).toBe("The agent did not take the permission decision.");
});

test("a runner resource limit ends an idle agent and closes its question", async () => {
  for (const why of ["log_limit", "disk", "It ran out of memory."]) {
    const s = await story([agent("one")], { think: asks("Which way?") });
    await s.becomes("waiting_input");
    const found = [...s.world.runner.executions.values()][0];
    if (!found) throw new Error("no container");
    s.world.runner.end(found.spec.execution, "unknown");
    found.facts = { ...found.facts, why };
    await s.becomes("failed");
    expect(s.latest().reason).toBe(why === "disk" ? "The disk is full." : why);
    expect(s.latest().couldntCheck === true).toBe(why !== "log_limit");
    expect(s.asks()).toEqual([]);
    expect(
      await s
        .services()
        .inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next()),
    ).toMatchObject({ ok: false });
  }
});

test("a new container of the attempt has only what is left; Restart begins fresh", async () => {
  const limits = (s: Awaited<ReturnType<typeof story>>) =>
    s.launches().map(({ spec }) => [spec.agent?.callLimit, spec.limits.seconds]);
  const s = await story([agent("one", "    max_tool_calls: 5\n    timeout: 10m\n")], {
    think: (heard) =>
      heard.length === 1 ? { asks: ["Which way?"], calls: ["a", "b", "c"], worked: 240_000 } : {},
  });
  await s.becomes("waiting_input");
  await s.services().agents.rest();
  await s.quiet();
  await s
    .services()
    .inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next());
  await s.becomes("succeeded");
  await s.quiet();
  expect((await s.press("restart_step", "one")).ok).toBe(true);
  await s.becomes("waiting_input");
  expect(limits(s)).toEqual([
    [5, 600],
    [2, 360],
    [5, 600],
  ]);
});

test("nothing left for a new container: it asks for more calls, or has timed out, before it starts", async () => {
  const answerIn = async (more: Parameters<typeof story>[1]) => {
    const s = await story([agent("one", "    max_tool_calls: 2\n    timeout: 10m\n")], more);
    await s.becomes("waiting_input");
    await s.services().agents.rest();
    await s.quiet();
    await s
      .services()
      .inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next());
    return s;
  };
  const s = await answerIn({
    think: (heard) => (heard.length === 1 ? { asks: ["Which way?"], calls: ["a", "b"] } : {}),
  });
  await s.until(() => s.asks()[0]?.kind === "work_limit");
  await s.quiet();
  expect(s.launches()).toHaveLength(1);
  await s
    .services()
    .inbox["inbox.allow_more_work"](
      who,
      { id: s.asks()[0]?.id ?? askIdOf(""), goOn: true },
      s.next(),
    );
  await s.becomes("succeeded");
  const message = [...s.world.runner.shims.values()][1]?.commands[0];
  expect(message).toMatchObject({ do: "message", moreCalls: 2 });
  expect(message?.do === "message" && message.text).toContain("Answer: left");

  const late = await answerIn({ think: asksAfterWork });
  await late.becomes("failed");
  expect(late.latest().reason).toBe("timeout");
  expect(late.launches()).toHaveLength(1);
});

const asksAfterWork = (heard: string[]) =>
  heard.length === 1 ? { asks: ["Which way?"], worked: 600_000 } : {};

test("many activities are saved together, and pages hear only of what they can see", async () => {
  const s = await story([agent("one")], { think: () => ({ holds: true }) });
  await s.until(() => s.latest().agent?.active === true);
  const shim = [...s.world.runner.shims.values()][0];
  let saves = 0;
  s.world.store.saved(() => saves++);
  const from = s.world.store.read((tx) => tx.events.last());
  const told = (after: number) =>
    s.world.store
      .read((tx) => tx.events.after(after, 100_000))
      .filter((event) => event.is === "run").length;

  const tell = (count: number, key: string, kind: "command" | "message") => {
    for (let i = 0; i < count; i++)
      shim?.emit({
        is: "activity",
        activity: { id: `${key}${i}`, kind, status: "done", title: `${i}`, begin: 0 },
      });
  };
  tell(12_000, "a", "command");
  const spool = () => s.latest().agent?.spool ?? 0;
  await s.until(() => spool() >= 12_002);
  expect(saves).toBeLessThan(200);
  expect(told(from)).toBeGreaterThan(0);
  // From here on nothing new can be seen.
  const full = s.world.store.read((tx) => tx.events.last());
  tell(3000, "b", "command");
  await s.until(() => spool() >= 15_002);
  expect(told(full)).toBe(0);
  shim?.emit({ is: "asks", ask: askIdOf("Now?"), kind: "question", text: "Now?" });
  await s.until(() => s.asks().length === 1);
  expect(told(full)).toBeGreaterThan(0);
}, 30_000);

test("the start file requires no message from a turn that ended early without doing work", async () => {
  const s = await story([agent("one")], {
    think: (heard) => (heard.length === 1 ? { how: "error" } : {}),
  });
  await s.becomes("waiting_input");
  const first = s.launches()[0];
  if (!first) throw new Error("No container");
  s.world.runner.end(first.spec.execution, { success: false });
  await s.until(() => s.launches().length === 2, 2000);
  expect(s.launches()[1]?.spec.agent).toMatchObject({
    session: "session 1",
    sessionCheck: { turns: [] },
  });
});

test("a killed work-limit turn requires its message and result without requiring an end", async () => {
  const s = await story([agent("one")], {
    think: (heard) => (heard.length === 1 ? { holds: true } : {}),
  });
  await s.until(() => s.latest().agent?.active === true);
  const execution = s.launches()[0]?.spec.execution;
  const shim = execution && s.world.runner.shims.get(execution);
  if (!execution || !shim) throw new Error("No container");
  const message = shim.commands.find((command) => command.do === "message")?.id;
  shim.emit({
    is: "activity",
    activity: { id: "read", kind: "tool_call", status: "done", title: "Read", begin: 0 },
    savedCall: "read",
  });
  shim.emit({
    is: "turn_ended",
    turn: 1,
    how: "work_limit",
    cutOff: true,
    calls: { total: 1, open: [], failed: [] },
    used: { calls: 1, milliseconds: 1 },
  });
  await s.until(() => s.asks()[0]?.kind === "work_limit");
  s.world.runner.end(execution, { success: false });
  await s.quiet();
  expect(
    (
      await s
        .services()
        .inbox["inbox.allow_more_work"](
          who,
          { id: s.asks()[0]?.id ?? askIdOf(""), goOn: true },
          s.next(),
        )
    ).ok,
  ).toBe(true);
  await s.becomes("succeeded");
  expect(s.launches()[1]?.spec.agent?.sessionCheck).toEqual({
    turns: [{ message, ended: false }],
    call: "read",
  });
});

test.each([false, true])(
  "an answer refused before it reaches the CLI is excluded on Resume (send again: %s)",
  async (sendAgain) => {
    const s = await story([agent("one")], {
      think: (heard) =>
        heard.length === 1 ? { asks: [question] } : heard.length === 2 ? { holds: true } : {},
    });
    await s.becomes("waiting_input");
    await s.services().agents.rest();
    await s.quiet();
    expect(
      (
        await s
          .services()
          .inbox["inbox.answer"](who, { id: askIdOf(question), text: "left" }, s.next())
      ).ok,
    ).toBe(true);
    await s.until(() => s.latest().agent?.active === true);
    const [first, second] = s.launches();
    const message =
      first &&
      s.world.runner.shims
        .get(first.spec.execution)
        ?.commands.find((command) => command.do === "message")?.id;
    const shim = second && s.world.runner.shims.get(second.spec.execution);
    if (!shim) throw new Error("No container");
    shim.emit({
      is: "turn_ended",
      turn: 1,
      how: "sign_in",
      promptRefused: true,
      calls: { total: 0, open: [], failed: [] },
      used: { calls: 0, milliseconds: 1 },
    });
    await s.becomes("lost");
    await s.quiet();
    await s.signIn("me@example.com");
    expect((await s.press("resume_step", "one", sendAgain)).ok).toBe(true);
    await s.becomes("succeeded");
    expect(s.launches()[2]?.spec.agent?.sessionCheck).toEqual({
      turns: [{ message, ended: true }],
    });
    expect(
      s
        .heard()
        .flat()
        .filter((text) => text.includes("Answer: left")),
    ).toHaveLength(sendAgain ? 2 : 1);
  },
);
