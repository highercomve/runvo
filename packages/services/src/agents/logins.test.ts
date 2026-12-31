import { expect, test } from "bun:test";
import type { ExecutionId } from "@runvo/core";
import { askIdOf } from "@runvo/fakes";
import { agent, LOGIN, who } from "../runs/world.test";
import { story } from "./story.test";

const removed = (s: Awaited<ReturnType<typeof story>>) =>
  [...s.world.logins.terminals.values()].filter((one) => one.removed).map((one) => one.folder);

test("a step waits for somebody to sign in, and then starts with that login", async () => {
  const s = await story([agent("one")], { signedOut: true });
  await s.quiet();
  expect(s.latest().state).toBe("starting");
  expect(s.launches()).toEqual([]);
  expect(s.asks()).toMatchObject([{ kind: "sign_in", run: s.run }]);
  expect((await s.view()).steps[0]?.reason).toBe("Sign in to Claude Code. Then this step starts.");
  expect(await s.login()).toMatchObject({ state: "signed_out", working: 0 });
  await s.signIn("me@example.com");
  await s.becomes("succeeded");
  expect(await s.login()).toMatchObject({ state: "ready", account: "me@example.com" });
  expect(s.launches()[0]?.spec.login).toMatchObject({ folder: "folder-1" });
  expect(s.asks()).toEqual([]);
  await s.quiet();
  // The runner keeps a login no longer than the terminal it was made in.
  expect(removed(s)).toEqual([]);
});

test("two pages get the same terminal, and a sign-in without anybody changes nothing", async () => {
  const s = await story([agent("one")]);
  const { agents } = s.services();
  const open = () => agents["agent.sign_in"](who, { agent: "claude" }, s.next());
  const [one, two] = await Promise.all([open(), open()]);
  expect(one).toEqual(two);
  expect(await open()).toEqual(one);
  if (!one.ok) return;
  expect(agents.terminal(one.value.terminal)).toBe(one.value.terminal as ExecutionId);
  expect(agents.terminal("something else")).toBeUndefined();
  s.world.logins.signIn(one.value.terminal as ExecutionId);
  await s.quiet();
  expect(agents.terminal(one.value.terminal)).toBeUndefined();
  expect(await s.login()).toMatchObject({
    state: "ready",
    account: "me@example.com",
    problem: "The sign-in wasn't finished. Open it again.",
  });
  expect(removed(s)).toEqual(["folder-1"]);
  expect(s.world.logins.current.get(LOGIN)).toBe("folder of before");
});

test("another account is used only if the owner says so", async () => {
  const s = await story([agent("one")]);
  await s.becomes("succeeded");
  let last = LOGIN as string as ExecutionId;
  const decide = async (accept: boolean) => {
    await s.signIn("other@example.com");
    await s.quiet();
    expect(await s.login()).toMatchObject({
      state: "other_account",
      account: "me@example.com",
      newAccount: "other@example.com",
    });
    const { candidate } = await s.login();
    if (!candidate) throw new Error("nothing to accept");
    expect(
      (
        await s
          .services()
          .agents["agent.accept"](who, { login: LOGIN, candidate, accept }, s.next())
      ).ok,
    ).toBe(true);
    last = candidate;
    await s.quiet();
  };
  await decide(false);
  expect(await s.login()).toMatchObject({ state: "ready", account: "me@example.com" });
  expect(removed(s)).toEqual(["folder-1"]);
  await decide(true);
  expect(await s.login()).toMatchObject({ state: "ready", account: "other@example.com" });
  expect(s.world.logins.current.get(LOGIN)).toBe("folder-2");
  expect(
    (
      await s
        .services()
        .agents["agent.accept"](who, { login: LOGIN, candidate: last, accept: true }, s.next())
    ).ok,
  ).toBe(false);
});

test("a tap is only for the account that its page showed", async () => {
  const s = await story([agent("one")]);
  await s.becomes("succeeded");
  await s.signIn("x@example.com");
  await s.quiet();
  const { candidate } = await s.login();
  if (!candidate) throw new Error("nothing to accept");
  await s.signIn("y@example.com");
  await s.quiet();
  for (const accept of [true, false])
    expect(
      await s.services().agents["agent.accept"](who, { login: LOGIN, candidate, accept }, s.next()),
    ).toMatchObject({
      problems: [
        {
          code: "changed_meanwhile",
          text: "This sign-in was replaced by a newer one. Look at the account again.",
        },
      ],
    });
  await s.quiet();
  expect(await s.login()).toMatchObject({
    state: "other_account",
    account: "me@example.com",
    newAccount: "y@example.com",
  });
});

test("Stop everything ends open sign-ins too, and says stopped only when they are", async () => {
  const s = await story([agent("one")]);
  await s.becomes("succeeded");
  await s.quiet();
  const { agents, system } = s.services();
  const opened = await agents["agent.sign_in"](who, { agent: "claude" }, s.next());
  if (!opened.ok) throw new Error("no terminal");
  const status = async () => {
    const answer = await system["system.status"](who, {}, s.next());
    return answer.ok ? answer.value.stopping : undefined;
  };
  await system["system.stop_everything"](who, {}, s.next());
  expect(agents.terminal(opened.value.terminal)).toBeUndefined();
  expect(await status()).toMatchObject({ left: 1, done: false });
  await s.quiet();
  expect([...s.world.logins.terminals.values()][0]?.facts.state).toBe("over");
  expect(await status()).toMatchObject({ left: 0, done: true });
  expect(await s.login()).toMatchObject({ state: "ready", account: "me@example.com" });
});

test("a sign-in that was being opened while everything was stopped doesn't stay open", async () => {
  const s = await story([agent("one")]);
  await s.becomes("succeeded");
  const { agents, system } = s.services();
  const opening = agents["agent.sign_in"](who, { agent: "claude" }, s.next());
  await system["system.stop_everything"](who, {}, s.next());
  expect(await opening).toMatchObject({ ok: false, problems: [{ code: "paused" }] });
  await s.quiet();
  expect([...s.world.logins.terminals.values()].map(({ facts }) => facts.state)).toEqual(["over"]);
});

test("a sign-in that the runner doesn't take any more is asked for again", async () => {
  const s = await story([agent("one")], {
    signedOut: true,
    change: () => ({
      async use_login() {
        throw new Error("too old");
      },
    }),
  });
  await s.signIn("me@example.com");
  await s.quiet();
  expect(await s.login()).toMatchObject({
    state: "signed_out",
    problem: "This sign-in can't be used any more. Sign in again.",
  });
  expect(s.launches()).toEqual([]);
});

test("a login that ends in the middle: the step waits, and goes on with the new one", async () => {
  const s = await story([agent("one")], {
    think: (heard) => (heard.length === 1 ? { how: "sign_in", calls: ["ls"] } : {}),
  });
  await s.becomes("waiting_input");
  await s.quiet();
  expect((await s.view()).steps[0]?.waitsFor).toMatchObject([{ kind: "sign_in" }]);
  expect(s.asks()).toMatchObject([{ kind: "sign_in", run: s.run }]);
  expect(await s.login()).toMatchObject({
    state: "signed_out",
    problem: "Claude Code doesn't accept this sign-in any more. Sign in again.",
  });
  await s.signIn("me@example.com");
  await s.becomes("succeeded");
  const [first, second] = s.launches();
  expect(second?.spec.login?.folder).toBe("folder-1");
  expect(second?.spec.files.goOnWith).toBe(first?.spec.execution);
  expect(s.heard()).toEqual([["Do one.", "Continue."]]);
  expect(s.asks()).toEqual([]);
});

test.each(["expires", "is removed"] as const)(
  "a step waiting for a slot gets an Inbox item when its login %s",
  async (change) => {
    const s = await story([agent("one")], {
      prepare: (world) =>
        world.store.change((tx) =>
          tx.table("settings").add({ id: "app", value: { maxAgents: 1 } }),
        ),
      think: (heard) => (heard.length === 1 ? { asks: ["Which way?"] } : { how: "sign_in" }),
    });
    await s.until(() => s.asks().some(({ kind }) => kind === "question"));
    const pipeline = s.world.store.read((tx) => tx.table("runs").get(s.run)?.pipeline);
    if (!pipeline) throw new Error("No pipeline.");
    const started = await s.services().starts["start.now"](who, { pipeline, inputs: {} }, s.next());
    const second = started.ok && started.value.run;
    if (!second) throw new Error("No second run.");
    const view = () => s.services().runs["run.get"](who, { id: second }, s.next());
    await s.until(() => s.world.rows().some((row) => row.run === second && row.waitReason));
    expect(await view()).toMatchObject({
      value: { steps: [{ reason: "Waiting for other steps with Claude Code (1 run at a time)." }] },
    });
    if (change === "expires") {
      expect(
        (
          await s
            .services()
            .inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next())
        ).ok,
      ).toBe(true);
      await s.until(() =>
        s.world.store.read((tx) => tx.table("logins").get(LOGIN)?.expired === true),
      );
    } else {
      expect(
        (await s.services().agents["agent.sign_out"](who, { login: LOGIN }, s.next())).ok,
      ).toBe(true);
    }
    expect(s.asks()).toContainEqual(expect.objectContaining({ kind: "sign_in", run: second }));
    expect(await view()).toMatchObject({
      value: { steps: [{ reason: "Sign in to Claude Code. Then this step starts." }] },
    });
  },
);

test("signing out stops what works with the login, and removes its folder", async () => {
  const s = await story([agent("one")], { signedOut: true, think: () => ({ holds: true }) });
  await s.signIn("me@example.com");
  await s.until(() => s.latest().agent?.active === true);
  expect(await s.login()).toMatchObject({
    working: 1,
    workingOn: [{ run: s.run, name: "Build", step: "one" }],
  });
  expect((await s.services().agents["agent.sign_out"](who, { login: LOGIN }, s.next())).ok).toBe(
    true,
  );
  await s.quiet();
  expect(s.latest().state).toBe("stopped");
  expect(s.launches()[0]?.facts.state).toBe("over");
  expect(removed(s)).toEqual(["folder-1"]);
  expect(s.world.store.read((tx) => tx.table("logins").get(LOGIN))?.folder).toBeUndefined();
  expect(await s.login()).toMatchObject({ state: "signed_out", working: 0 });
});

const member = (id: string) =>
  `      - { id: ${id}, type: agent, agent: claude, prompt: Do ${id}. }\n`;

test("so many agents work with one login; the next waits, scripts don't", async () => {
  const s = await story(
    [
      "  - id: all\n    parallel:\n",
      ...["one", "two", "three"].map(member),
      "      - { id: four, type: script, image: alpine, run: ./four.sh }\n",
    ],
    {
      prepare: (world) =>
        world.store.change((tx) =>
          tx.table("settings").add({ id: "app", value: { maxAgents: 1 } }),
        ),
      think: (heard, step) =>
        step === "one" && heard.length === 1 ? { asks: ["Which way?"] } : {},
    },
  );
  await s.until(() => s.asks().length === 1);
  await s.becomes("succeeded", "four");
  expect(s.launches()).toHaveLength(1);
  expect((await s.view()).steps.find((step) => step.name === "two")?.reason).toBe(
    "Waiting for other steps with Claude Code (1 run at a time).",
  );
  await s
    .services()
    .inbox["inbox.answer"](who, { id: askIdOf("Which way?"), text: "left" }, s.next());
  await s.until(() => s.world.facts(s.run).state === "succeeded", 2000);
  expect(s.world.broken()).toEqual([]);
});

test("the models are those of the CLI; the last list stays when it can't be asked", async () => {
  const s = await story([agent("one")]);
  const choices = async (askAgain = false) => {
    const answer = s.services().agents["agent.choices"](who, { login: LOGIN, askAgain }, s.next());
    let done = false;
    void answer.finally(() => (done = true));
    await s.until(() => done);
    return answer;
  };
  const list = [{ id: "best", name: "Best", efforts: ["high"] }];
  expect(await choices()).toMatchObject({ ok: true, value: { models: list } });
  s.world.logins.models.set("claude", "nonsense");
  expect(await choices(true)).toMatchObject({ ok: true, value: { models: list } });
  const opened = await s.services().agents["agent.sign_in"](who, { agent: "claude" }, s.next());
  if (!opened.ok) throw new Error("no terminal");
  s.world.logins.models.set("claude", '[{"id":"new","name":"New"}]');
  expect(await choices(true)).toMatchObject({ ok: true, value: { models: [{ id: "new" }] } });
  expect(s.services().agents.terminal(opened.value.terminal)).toBeDefined();
  s.world.logins.signIn(opened.value.terminal as ExecutionId);
  await s.press("restart_step", "one");
  await s.quiet();
});

test("a model that the CLI doesn't offer fails the step and says what there is", async () => {
  const s = await story([agent("one", "    model: old\n")], {
    prepare: (world) =>
      world.store.change((tx) => {
        const login = tx.table("logins").get(LOGIN);
        if (login)
          tx.table("logins").replace(login, {
            ...login,
            models: [{ id: "best", name: "Best" }],
            modelsAt: 1,
          });
      }),
  });
  await s.becomes("failed");
  expect(s.latest().reason).toBe(
    'Claude Code doesn\'t offer the model "old". Choose one of these in the step: best.',
  );
  expect(s.launches()).toEqual([]);
});
