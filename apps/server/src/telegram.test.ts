import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Operations } from "@runvo/api";
import { telegramConnect } from "@runvo/connectors";
import {
  type Action,
  type AgentSpoolEvent,
  id,
  onPoint,
  type Point,
  pipelineText,
  type Result,
  type Trust,
} from "@runvo/core";
import { createStore, openStore, openVault } from "@runvo/db";
import {
  fakeAgents,
  fakeBackend,
  fakeClock,
  fakeFiles,
  fakeLogs,
  fakeTelegram,
} from "@runvo/fakes";
import type { Ports } from "@runvo/ports";
import { makeServices, pollTelegram } from "@runvo/services";

const reserve = 1024 * 1024;
const minute = 60_000;
const waitStep = '  - { id: gate, type: approval, message: "Ship this?" }';
const lastStep = '  - { id: ship, type: script, image: "alpine:3", run: echo shipped }';
const cleanups: (() => Promise<void>)[] = [];

const use = <T>(reply: Result<T>): T => {
  if (!reply.ok) throw new Error(reply.problems.map(({ text }) => text).join(" "));
  return reply.value;
};

afterEach(async () => {
  onPoint(() => {});
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runvo-telegram-"));
  const file = join(root, "app.db");
  createStore(file, undefined, reserve);
  const timer = fakeClock();
  let jump = 0;
  const clock = { ...timer, now: () => timer.now() + jump };
  const remote = fakeTelegram();
  const backend = fakeBackend();
  const shared = {
    clock,
    backend,
    agents: fakeAgents,
    files: fakeFiles(),
    logs: fakeLogs(),
    telegram: {
      connect: telegramConnect((url, init) => remote.fetch(url, init, clock.now())),
      address: "https://runvo.example",
    },
  };
  let store = openStore(file, undefined, reserve);
  const open = () => ({ ...shared, store, vault: use(openVault(store, root)) });
  let ports = open();
  let services = makeServices(ports);
  let worker: ReturnType<typeof services.runs.work> | undefined;
  let polling: ReturnType<typeof pollTelegram> | undefined;
  let stopped: Promise<unknown> | undefined;
  let handedOff = false;
  let writes = 0;
  const pollStore = (): Ports => ({
    ...ports,
    store: {
      ...store,
      change(work) {
        writes++;
        return store.change(work);
      },
    },
  });

  const start = () => {
    void services.runs.reconcile().then(() => {
      if (polling) worker = services.runs.work();
    });
    polling = pollTelegram(pollStore(), () => services.system.locked() !== undefined);
  };

  const stop = () => {
    stopped = Promise.all([worker?.stop(), polling?.stop()]);
    worker = undefined;
    polling = undefined;
  };
  cleanups.push(async () => {
    stop();
    await stopped;
    if (!handedOff) store.close();
    rmSync(root, { force: true, recursive: true });
  });
  const signedIn = use(
    await services.people.open(
      { code: services.people.setUpCode() ?? "", password: "fake test password", name: "Sam" },
      "local",
      "127.0.0.1",
    ),
  );
  const caller = use(services.people.callerOf({ cookie: signedIn.cookie, write: false }, "local"));
  if (!("user" in caller.actor)) throw new Error("No owner");
  const who = { caller, session: signedIn.cookie, listener: "local" as const, address: "local" };
  const call = <A extends Action>(action: A, input: Operations[A]["in"]) =>
    services.door.handle(who, action, input, id<"request">().parse(clock.newId()));
  const project = use(await call("project.save", { name: "Our project" })).id;
  const token = `10000:${clock.secret()}`;
  const tick = async (milliseconds = 500) => {
    clock.pass(milliseconds);
    await Bun.sleep(0);
  };

  const until = async (check: () => unknown, label: string) => {
    for (let i = 0; i < 75; i++) {
      if (await check()) return;
      await tick();
    }
    throw new Error(`Did not see ${label}`);
  };
  const status = async () => use(await call("notification.telegram_status", {}));
  async function pair() {
    use(
      await call("notification.telegram_save", {
        token,
        projects: "all",
        notices: ["waiting", "failed", "unclear"],
      }),
    );
    const pairing = use(await call("person.pair", { with: "telegram" }));
    remote.text(pairing.code);
    await until(() => remote.sent.length === 1, "pairing message");
  }

  async function launch(
    steps = waitStep,
    options: { trust?: Trust; stranger?: boolean; name?: string; project?: typeof project } = {},
  ) {
    const yaml = `version: 1\nname: ${options.name ?? "Build"}\nsteps:\n${steps}\n`;
    const compiled = use(pipelineText.compile(use(pipelineText.read(yaml))));
    const pipeline = id<"pipeline">().parse(clock.newId());
    const startKey = clock.newId();
    const where = options.project ?? project;
    const origin = {
      starter: options.stranger ? ("stranger" as const) : ("owner" as const),
      code: { none: true as const },
      text: [],
    };
    const run = store.change((tx) => {
      tx.table("pipelines").add({
        id: pipeline,
        project: where,
        name: compiled.pipeline.name,
        on: true,
        version: 1,
      });
      const images = Object.fromEntries(
        compiled.steps.flatMap(({ step }) =>
          step.type === "script"
            ? [[step.image, { digest: `alpine@sha256:${"a".repeat(64)}` }]]
            : [],
        ),
      );
      tx.table("pipeline_versions").add({
        id: `${pipeline}/1`,
        pipeline,
        version: 1,
        compiled,
        yaml,
        images,
        by: caller.actor,
        at: clock.now(),
      });
      tx.table("start_requests").add({
        id: startKey,
        pipeline,
        version: 1,
        inputs: {},
        by: caller.actor,
        startKey,
        origin,
        state: "checking",
        at: clock.now(),
      });
      const run = services.runs.create(
        tx,
        { pipeline, inputs: {}, by: caller.actor, startKey, origin, tapped: true },
        compiled,
        options.trust ?? "trusted",
      );
      use(services.runs.apply(tx, run, { is: "time" }));
      return run;
    });
    const attempt = store.read((tx) => tx.table("runs").get(run)?.facts.attempts[0]?.id);
    if (!attempt) throw new Error("No attempt");
    const ask = () => store.read((tx) => tx.table("asks").find({ run })[0]);
    const launchVersion = () =>
      store.read(
        (tx) =>
          tx
            .table("runs")
            .get(run)
            ?.facts.attempts.find((item) => item.id === attempt)?.launchVersion ?? 0,
      );
    return { run, attempt, ask, launchVersion };
  }

  const tap = (label: string, index = remote.sent.length - 1) => {
    const source = remote.sent[index];
    const button = source?.reply_markup.inline_keyboard.flat().find(({ text }) => text === label);
    if (!source || !button) throw new Error(`No button named ${label}`);
    return remote.tap(button.callback_data, { message: source.id });
  };
  return {
    remote,
    clock,
    token,
    call,
    start,
    stop,
    tick,
    until,
    status,
    pair,
    tap,
    launch,
    backend,
    project,
    writes: () => writes,
    jump: (milliseconds: number) => {
      jump += milliseconds;
    },
    get services() {
      return services;
    },
    get store() {
      return store;
    },
    pollStore,
    async handOff() {
      stop();
      await stopped;
      store.close();
      handedOff = true;
      return { root, cookie: signedIn.cookie, now: clock.now() };
    },
    async restart() {
      if (!stopped) stop();
      await stopped;
      stopped = undefined;
      // Let callbacks from the stopped worker finish before opening the same SQLite file.
      await Bun.sleep(0);
      store.close();
      store = openStore(file, undefined, reserve);
      ports = open();
      services = makeServices(ports);
      start();
    },
  };
}

test("Telegram tests a sealed token, reports plain errors and switches, replaces, removes and unlinks immediately", async () => {
  const f = await fixture();
  f.start();
  expect((await f.status()).notices).toEqual(["failed", "unclear", "waiting"]);
  expect(await f.call("notification.telegram_test", {})).toMatchObject({ ok: false });
  await f.pair();
  const problems = async () =>
    use(await f.call("system.status", {})).problems.map(({ text }) => text);
  expect(await problems()).toEqual([]);
  expect(use(await f.call("notification.telegram_test", {}))).toEqual({
    name: "runvo_test_bot",
    sent: true,
  });
  expect(f.remote.sent.at(-1)).toMatchObject({ text: "Runvo: a test. Messages arrive here." });
  expect(JSON.stringify(await f.status()).includes(f.token)).toBe(false);
  expect(
    f.store.read((tx) => JSON.stringify(tx.table("telegram_bot").find()).includes(f.token)),
  ).toBe(false);
  expect(JSON.stringify(use(await f.call("system.audit", {}))).includes(f.token)).toBe(false);
  f.remote.testError(401);
  expect(await f.call("notification.telegram_test", {})).toMatchObject({
    problems: [{ text: "Telegram rejected the bot token. Check it with BotFather." }],
  });
  use(await f.call("notification.telegram_unlink", {}));
  expect((await f.status()).account).toBeUndefined();
  expect(await problems()).toEqual([expect.stringContaining("isn't linked, so nothing is sent")]);
  const before = f.remote.sent.length;
  f.remote.text("/help");
  await f.tick(3000);
  expect(f.remote.sent).toHaveLength(before);
  use(await f.call("notification.telegram_switch", { on: false }));
  expect((await f.status()).on).toBe(false);
  const pollCalls = f.remote.polled.length;
  await f.tick(10_000);
  expect(f.remote.polled).toHaveLength(pollCalls);
  use(
    await f.call("notification.telegram_save", {
      token: `22:${f.clock.secret()}`,
      projects: "all",
      notices: [],
    }),
  );
  expect(await f.status()).toMatchObject({ saved: true, on: false, notices: [] });
  use(await f.call("notification.telegram_remove", {}));
  expect(await f.status()).toMatchObject({ saved: false, on: false });
});

test("a new token ends every use of the old one", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  expect(new Set(f.remote.tokens)).toEqual(new Set([f.token]));
  const next = `20000:${"b".repeat(35)}`;
  use(
    await f.call("notification.telegram_save", {
      token: next,
      projects: "all",
      notices: ["waiting"],
    }),
  );
  const before = f.remote.tokens.length;
  await f.until(() => f.remote.tokens.length > before + 1, "polls with the new token");
  expect(new Set(f.remote.tokens.slice(before))).toEqual(new Set([next]));
  expect((await f.status()).account).toBeUndefined();
});

test("Telegram pairing expires, locks after five wrong attempts, uses the code once and only serves the numeric account in DMs", async () => {
  const f = await fixture();
  f.start();
  use(await f.call("notification.telegram_save", { token: f.token, projects: "all", notices: [] }));
  const make = async () => use(await f.call("person.pair", { with: "telegram" }));
  const old = await make();
  expect(old.code.length).toBeGreaterThanOrEqual(8);
  expect(old.until - f.clock.now()).toBe(10 * minute);
  await f.tick(10 * minute);
  f.remote.text(old.code);
  await f.tick();
  expect((await f.status()).account).toBeUndefined();

  const chosen = await make();
  for (let i = 0; i < 5; i++) f.remote.text("wrong code");
  f.remote.text(chosen.code);
  await f.tick();
  expect((await f.status()).account).toBeUndefined();
  expect(f.remote.sent).toHaveLength(0);

  const fresh = await make();
  f.remote.text(fresh.code, { type: "group" });
  f.remote.text(fresh.code, { type: "channel" });
  f.remote.text(fresh.code, { account: 41, name: "Sam Owner", username: "first_name" });
  f.remote.text(fresh.code, { account: 42, username: "first_name" });
  await f.until(() => f.remote.sent.length === 1, "paired private message");
  expect((await f.status()).account).toEqual({ id: "41", name: "Sam Owner" });
  const saved = f.store.read((tx) => tx.table("telegram_updates").find());
  expect(saved).toHaveLength(1);
  expect(JSON.stringify(saved).includes(fresh.code)).toBe(false);
  f.remote.text("/help", { account: 42, username: "first_name" });
  f.remote.text("/help", { account: 41, type: "supergroup" });
  f.remote.text("/help", { account: 41, username: "changed_name" });
  await f.until(() => f.remote.sent.length === 2, "help for same numeric account");
  expect(f.remote.sent[1]?.text).toContain("/runs");
  expect(f.store.read((tx) => tx.table("telegram_updates").find())).toHaveLength(2);
});

test("messages are protected until the owner says otherwise, and the choice survives other settings and a new bot", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const protectedNow = async () => {
    const count = f.remote.sent.length;
    f.remote.text("/help");
    await f.until(() => f.remote.sent.length > count, "help");
    return f.remote.sent.at(-1)?.protect_content;
  };
  expect(use(await f.call("notification.telegram_status", {})).protect).toBe(true);
  expect(await protectedNow()).toBe(true);
  use(
    await f.call("notification.telegram_save", {
      projects: "all",
      notices: ["failed"],
      protect: false,
    }),
  );
  expect(await protectedNow()).toBe(false);
  use(await f.call("notification.telegram_save", { projects: "all", notices: ["waiting"] }));
  expect(await protectedNow()).toBe(false);
  use(await f.call("notification.telegram_remove", {}));
  use(await f.call("notification.telegram_save", { token: f.token, projects: "all", notices: [] }));
  expect(use(await f.call("notification.telegram_status", {})).protect).toBe(false);
});

test("Telegram says a run's name and the last words of its failed script, but not those of a run from outside", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const fail = async (
    words: string,
    from: { trust?: Trust; stranger?: boolean } = {},
    code = 1,
  ) => {
    const run = await f.launch(lastStep, from);
    f.store.change((tx) => {
      const row = tx.table("runs").get(run.run);
      if (!row) throw new Error("No run");
      const { compiled } = row.facts;
      tx.table("runs").replace(row, {
        ...row,
        facts: {
          ...row.facts,
          inputs: { number: 56 },
          compiled: {
            ...compiled,
            pipeline: { ...compiled.pipeline, title: "#${{ inputs.number }} Desktop app" },
          },
        },
      });
      use(f.services.runs.apply(tx, run.run, { is: "admitted", attempt: run.attempt }));
      use(
        f.services.runs.apply(tx, run.run, {
          is: "ended",
          attempt: run.attempt,
          ending: {
            known: true,
            success: false,
            endedBeforeSignal: true,
            reason: `exit code ${code}`,
          },
          words,
        }),
      );
    });
  };
  await fail("main moved during the validation. Start it again.");
  await f.until(() => f.remote.sent.length === 2, "the words");
  expect(f.remote.sent[1]?.text).toContain("#56 Desktop app");
  expect(f.remote.sent[1]?.text).toContain(
    " · ship\nRun failed\n“main moved during the validation. Start it again.”",
  );
  expect(f.remote.sent[1]?.text).not.toContain("exit code");
  await fail("timeout");
  await f.until(
    () => f.remote.sent.some(({ text }) => text.includes("timeout")),
    "a word of Runvo",
  );
  expect(f.remote.sent.find(({ text }) => text.includes("timeout"))?.text).toContain("“timeout”");
  await fail("Chromium is missing.", {}, 75);
  await f.until(
    () => f.remote.sent.some(({ text }) => text.includes("Chromium")),
    "a missed check",
  );
  expect(f.remote.sent.find(({ text }) => text.includes("Chromium"))?.text).toContain(
    "Run couldn’t check",
  );
  await fail("Bearer abcdefghijkl");
  await fail("words from outside", { trust: "untrusted" });
  await fail("words of a stranger", { stranger: true });
  await f.tick(120_000);
  f.remote.text("/runs");
  await f.until(
    () => f.remote.sent.some(({ text }) => text.includes("ship: “Bearer ***”")),
    "the list of runs",
  );
  expect(f.remote.sent.some(({ text }) => /words (from|of)/.test(text))).toBe(false);
});

test("Telegram batches waits and endings, honors selected projects and step notify, and excludes text from untrusted runs and strangers", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  use(
    await f.call("notification.telegram_save", {
      projects: [f.project],
      notices: ["failed", "unclear"],
    }),
  );
  const other = use(await f.call("project.save", { name: "Excluded project" })).id;
  await f.launch(waitStep, { name: "Waiting skipped" });
  await f.launch(
    waitStep
      .replace("Ship this?", "Other project")
      .replace(" }", ", interaction: { notify: [telegram] } }"),
    { project: other },
  );
  await f.launch(
    waitStep
      .replace("Ship this?", "Explicitly enabled")
      .replace(" }", ", interaction: { notify: [telegram] } }"),
  );
  const script = lastStep.replace("ship", "build");
  const unclear = await f.launch(script);
  const failed = await f.launch(script);
  use(
    await f.call("secret.save", {
      project: f.project,
      name: "DEPLOY",
      value: "a-secret-of-the-owner",
    }),
  );
  const bad = await f.launch(script, { trust: "untrusted", name: "Untrusted title" });
  const stranger = await f.launch(script, { stranger: true, name: "Stranger title" });
  f.store.change((tx) => {
    use(f.services.runs.apply(tx, unclear.run, { is: "admitted", attempt: unclear.attempt }));
    use(
      f.services.runs.apply(tx, unclear.run, {
        is: "ended",
        attempt: unclear.attempt,
        ending: { known: false },
      }),
    );
    for (const item of [failed, bad, stranger])
      use(
        f.services.runs.apply(tx, item.run, {
          is: "refused",
          attempt: item.attempt,
          again: false,
          reason: `problem a-secret-of-the-owner **plain** ${f.token}\u202e ${Buffer.from(f.token).toString("base64")}`,
        }),
      );
  });
  await f.until(() => f.remote.sent.length === 2, "batched Telegram notice");
  const notice = f.remote.sent[1]?.text ?? "";
  expect(notice).toContain("Explicitly enabled");
  expect(notice).toContain("The step\x27s result is unclear.");
  expect(notice).toContain("Run stopped as unclear");
  expect(notice).toContain("Run failed");
  expect(notice).toMatch(/problem \*+ \*\*plain\*\* \*\*\*\[U\+202E\]/);
  expect(notice.match(/problem/g)).toHaveLength(1);
  expect(notice).toContain(`https://runvo.example/runs/${stranger.run}`);
  for (const excluded of [
    "Waiting skipped",
    "Other project",
    "Untrusted title",
    "Stranger title",
    "a-secret-of-the-owner",
    f.token,
    Buffer.from(f.token).toString("base64"),
  ])
    expect(notice.includes(excluded)).toBe(false);
  expect(f.remote.sent[1]).toMatchObject({ link_preview_options: { is_disabled: true } });
  await f.tick(5000);
  expect(f.remote.sent).toHaveLength(2);
});

test("a step sends at most one Telegram message a minute, and none about what is answered before", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const waiting = await f.launch(
    '  - { id: agent, type: agent, agent: claude, prompt: "Ask something" }',
  );
  const ask = (text: string) =>
    f.store.change((tx) => {
      const user = tx.table("users").find()[0]?.id;
      if (!user) throw new Error("No owner");
      return f.services.inbox.ask(tx, {
        run: waiting.run,
        attempt: waiting.attempt,
        kind: "question",
        text,
        mayAnswer: [user],
      });
    });
  ask("First question?");
  await f.until(() => f.remote.sent.length === 2, "first question");
  const second = ask("Second question?");
  await f.tick(10_000);
  ask("Third question?");
  await f.tick(10_000);
  expect(f.remote.sent).toHaveLength(2);
  f.store.change((tx) => f.services.inbox.close(tx, second, "cancelled"));
  await f.tick(50_000);
  await f.until(() => f.remote.sent.length === 3, "the others a minute later");
  expect(f.remote.sent[2]?.text).toContain("Third question?");
  const alone = ask("Fourth question?");
  f.store.change((tx) => f.services.inbox.close(tx, alone, "cancelled"));
  await f.tick(70_000);
  await f.tick();
  expect(f.remote.sent).toHaveLength(3);
});

async function asking(f: Awaited<ReturnType<typeof fixture>>) {
  const target = await f.launch(
    '  - { id: agent, type: agent, agent: claude, prompt: "Ask something" }',
  );
  // Its login is missing, which is a message of its own.
  await f.until(() => f.remote.sent.length === 2, "the sign-in notice");
  await f.tick(2 * minute);
  return (text: string, choices?: string[]) =>
    f.store.change((tx) => {
      const user = tx.table("users").find()[0]?.id;
      if (!user) throw new Error("No owner");
      return f.services.inbox.ask(tx, {
        run: target.run,
        attempt: target.attempt,
        kind: "question",
        text,
        choices,
        mayAnswer: [user],
      });
    });
}

const gaps = (times: number[]) => times.slice(1).map((at, index) => at - (times[index] ?? 0));

test("the minute counts from when a message really went out, also for failures, many questions and after being offline", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const ask = await asking(f);
  const from = f.remote.sendTimes.length;
  for (let n = 1; n <= 9; n++) ask(`Question ${n}?`);
  await f.until(() => f.remote.sent.length === 3, "eight questions");
  // Longer than the minute, in steps short enough to see a message that is too early.
  const later = async () => {
    for (let i = 0; i < 40; i++) await f.tick(2000);
  };
  await later();
  await f.until(() => f.remote.sent.length === 4, "the ninth");
  expect(f.remote.sent[2]?.text).toContain("Question 8?");
  expect(f.remote.sent[3]?.text).toContain("Question 9?");
  expect(gaps(f.remote.sendTimes.slice(from))[0]).toBeGreaterThanOrEqual(minute);

  await f.tick(2 * minute);
  f.remote.sendError("offline");
  ask("Before the network went?");
  for (let i = 0; i < 20; i++) await f.tick(2500);
  f.remote.sendError(0);
  await f.until(() => f.remote.sent.length === 5, "sent when the network is back");
  const back = f.remote.sendTimes.at(-1) ?? 0;
  ask("And one more?");
  await later();
  await f.until(() => f.remote.sent.length === 6, "the next one");
  expect((f.remote.sendTimes.at(-1) ?? 0) - back).toBeGreaterThanOrEqual(minute);

  const script = await f.launch(lastStep);
  const sent = f.remote.sent.length;
  const facts = () => {
    const found = f.store.read((tx) => tx.table("runs").get(script.run))?.facts;
    if (!found) throw new Error("No run");
    return found;
  };

  const fail = () => {
    const attempts = facts().attempts;
    const attempt = attempts.at(-1)?.id ?? script.attempt;
    f.store.change((tx) => {
      if (attempts.length === 1)
        use(
          f.services.runs.apply(tx, script.run, {
            is: "refused",
            attempt,
            again: false,
            reason: "It broke.",
          }),
        );
      else
        use(
          f.services.runs.apply(tx, script.run, {
            is: "ended",
            attempt,
            ending: { known: true, success: false, endedBeforeSignal: true },
          }),
        );
    });
  };
  fail();
  await f.until(() => f.remote.sent.length === sent + 1, "the first failure");
  const failed = f.remote.sendTimes.at(-1) ?? 0;
  await f.tick(4000);
  use(
    await f.call("run.press", {
      id: script.run,
      button: "restart_step",
      step: "ship",
      basis: String(facts().basis),
    }),
  );
  await f.until(() => facts().attempts[1]?.state === "running", "the step again");
  fail();
  await later();
  await f.until(() => f.remote.sent.length === sent + 2, "the second failure");
  expect((f.remote.sendTimes.at(-1) ?? 0) - failed).toBeGreaterThanOrEqual(minute);
  await f.tick(2 * minute);
  await f.tick();
  expect(
    f.store.read((tx) =>
      tx
        .table("telegram_messages")
        .find()
        .filter(({ items }) => items?.some((item) => "run" in item)),
    ),
  ).toEqual([]);
});

test("a question that is answered while Telegram can't be reached isn't sent any more", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const ask = await asking(f);
  f.remote.sendError("offline");
  const id = ask("Still wanted?");
  const tries = f.remote.sendTimes.length;
  await f.until(() => f.remote.sendTimes.length > tries + 1, "two tries");
  f.store.change((tx) => f.services.inbox.close(tx, id, "answered"));
  f.remote.sendError(0);
  for (let i = 0; i < 20; i++) await f.tick(10_000);
  expect(f.remote.sent).toHaveLength(2);
});

test("choices that are too long for a button are written out, and each has its button", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const ask = await asking(f);
  const long = `Keep the old address and ${"send everybody a letter ".repeat(3)}`.trim();
  const id = ask("What now?", [long, "Stop"]);
  await f.until(() => f.remote.sent.length === 3, "the question");
  expect(f.remote.sent[2]?.text).toContain(`1) ${long}\n2) Stop`);
  const labels =
    f.remote.sent[2]?.reply_markup.inline_keyboard.flat().map(({ text }) => text) ?? [];
  expect(labels).toHaveLength(2);
  expect(labels[0]?.length).toBeLessThanOrEqual(60);
  const actions = f.store.read((tx) =>
    tx
      .table("telegram_messages")
      .find()
      .flatMap(({ actions }) => Object.values(actions ?? {})),
  );
  expect(actions).toEqual(
    [0, 1].map((choice) => expect.objectContaining({ kind: "ask", ask: id, choice })),
  );
});

test("an approval says when its message quotes earlier steps", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  await f.launch(waitStep);
  await f.until(() => f.remote.sent.length === 2, "plain approval");
  expect(f.remote.sent[1]?.text).toContain("\nApproval: Ship this?");
  const quoting = await f.launch(waitStep);
  f.store.change((tx) => {
    const run = tx.table("runs").get(quoting.run);
    const steps = run?.facts.compiled.steps.map((entry) =>
      entry.step.type === "approval"
        ? { ...entry, step: { ...entry.step, message: "Review says: ${{ steps.review.output }}" } }
        : entry,
    );
    if (run && steps)
      tx.table("runs").replace(run, {
        ...run,
        facts: { ...run.facts, compiled: { ...run.facts.compiled, steps } },
      });
  });
  await f.until(() => f.remote.sent.length === 3, "quoting approval");
  expect(f.remote.sent[2]?.text).toContain("\nApproval, with text that earlier steps wrote: ");
});

test("Telegram uses full approval results, only links for long approvals, and edits buttons away when a request closes", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const first = await f.launch();
  const long = await f.launch(waitStep.replace("Ship this?", "x".repeat(4500)));
  await f.until(() => f.remote.sent.length === 2, "approval message");
  const message = f.remote.sent[1];
  expect(message?.text).toContain("Approval: Ship this?");
  expect(message?.text).toContain(
    `Open in the app\nhttps://runvo.example/inbox?ask=${long.ask()?.id}`,
  );
  expect(message?.reply_markup.inline_keyboard.flat().map(({ text }) => text)).toEqual([
    "1. Approve",
    "1. Reject",
  ]);
  const ask = first.ask();
  if (!ask || !message) throw new Error("No request");
  f.remote.text("approve", { replyTo: message.id });
  await f.until(() => f.remote.sent.length === 3, "no approval by text");
  expect(first.ask()?.state).toBe("open");
  use(await f.call("inbox.approve", { id: ask.id, basis: ask.basis, approve: true }));
  await f.until(() => f.remote.edited.length === 1, "edited approval");
  expect(f.remote.edited[0]).toMatchObject({
    message_id: message.id,
    reply_markup: { inline_keyboard: [] },
  });
  expect(f.remote.edited[0]?.text).toContain("This was already answered.");
  f.tap("1. Approve", 1);
  await f.until(() => f.remote.feedback.length === 1, "already answered");
  expect(f.remote.feedback[0]?.text).toBe("This was already answered.");
  f.remote.tap("old-button");
  await f.until(() => f.remote.feedback.length === 2, "old button");
  expect(f.remote.feedback[1]?.text).toContain("old");
});

test.each(["server.telegram_before_answer", "server.telegram_answer_saved"] as const)(
  "row 64: app and Telegram decide at the same time across %s",
  async (crash) => {
    const f = await fixture();
    f.start();
    await f.pair();
    const first = await f.launch(`${waitStep}\n${lastStep}`);
    await f.until(() => f.remote.sent.length === 2, "approval");
    const ask = first.ask();
    if (!ask) throw new Error("No request");
    let app: Promise<Result<null>> | undefined;
    let hit = false;
    onPoint((point) => {
      if (hit || point !== crash) return;
      hit = true;
      app = f.call("inbox.approve", { id: ask.id, basis: ask.basis, approve: true });
      f.stop();
      throw new Error("Restart test");
    });
    f.tap("Approve");
    await f.until(() => hit, crash);
    expect((await app)?.ok).toBe(crash === "server.telegram_before_answer");
    await f.restart();
    await f.until(() => f.remote.feedback.length === 1, "acknowledgement after restart");
    expect(f.remote.feedback[0]?.text).toBe(
      crash === "server.telegram_before_answer" ? "This was already answered." : "Done.",
    );
    expect(first.ask()?.answer).toBe("approved");
    const followed = () =>
      [...f.backend.executions.values()].filter(({ spec }) => spec.script === "echo shipped")
        .length;
    await f.until(() => followed() === 1, "follower");
    await f.tick(60_000);
    expect(followed()).toBe(1);
    const audit = use(await f.call("system.audit", {})).items.filter(
      ({ action, who }) => action === "inbox.approve" && who.includes("Telegram"),
    );
    expect(audit).toHaveLength(crash === "server.telegram_before_answer" ? 0 : 1);
  },
);

test.each([
  "server.telegram_update_saved",
  "server.telegram_before_send",
  "server.telegram_sent",
] as Point[])("Telegram retry survives %s", async (crash) => {
  const f = await fixture();
  f.start();
  await f.pair();
  let hit = false;
  onPoint((point) => {
    if (hit || point !== crash) return;
    hit = true;
    f.stop();
    throw new Error("Restart test");
  });
  const remote = f.remote.text("/help");
  await f.until(() => hit, crash);
  if (crash === "server.telegram_update_saved") {
    expect(f.remote.polled.at(-1)).toBeLessThanOrEqual(remote);
    expect(f.store.read((tx) => tx.table("telegram_updates").find({ remote }))).toHaveLength(1);
  }
  await f.restart();
  await f.until(() => f.remote.sent.length >= 2, "response after restart");
  await f.tick(60_000);
  expect(f.remote.sent).toHaveLength(crash === "server.telegram_sent" ? 3 : 2);
  expect(f.store.read((tx) => tx.table("telegram_updates").find({ remote }))).toHaveLength(1);
});

test("Telegram retries offline with growing delays, obeys retry_after, and shows a missed delivery after one day", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  f.remote.sendError("offline");
  f.remote.text("/help");
  await f.until(() => f.remote.sendTimes.length >= 4, "offline retries");
  const times = f.remote.sendTimes.slice(1);
  expect((times[2] ?? 0) - (times[1] ?? 0)).toBeGreaterThan((times[1] ?? 0) - (times[0] ?? 0));
  f.remote.sendError(429, 31);
  await f.until(() => f.remote.sendTimes.length >= 5, "rate limited send");
  const last = f.remote.sendTimes.at(-1) ?? 0;
  f.remote.sendError(0);
  await f.tick(30_000);
  expect(f.remote.sendTimes.at(-1)).toBe(last);
  await f.until(() => f.remote.sent.length === 2, "delivery after rate limit");
  f.remote.sendError(503);
  f.remote.text("/help");
  await f.until(() => f.remote.sendTimes.length >= 7, "second offline request");
  f.jump(24 * 60 * minute + 500);
  await f.tick();
  await f.until(async () => Boolean((await f.status()).delivery), "visible failure");
});

test("Telegram doesn't poll in development or standby, stays quiet on idle polls, and reports a conflicting poller", async () => {
  const f = await fixture();
  use(await f.call("notification.telegram_save", { token: f.token, projects: "all", notices: [] }));
  const dev = pollTelegram(
    { ...f.pollStore(), telegram: { connect: telegramConnect(f.remote.fetch), development: true } },
    () => false,
  );
  await f.tick(3000);
  await dev.stop();
  expect(f.remote.polled).toEqual([]);
  f.store.change((tx) => tx.table("settings").add({ id: "standby", value: { originals: [] } }));
  f.start();
  // Each tick lets the loop go on by one answer: a poll would show within a few.
  for (let i = 0; i < 12; i++) await f.tick(3000);
  expect(f.remote.methods).toEqual([]);
  f.store.change((tx) => tx.table("settings").remove("standby"));
  await f.until(() => f.remote.polled.length === 1, "live poll");
  f.remote.idle();
  await f.until(() => f.remote.polled.length === 2, "quiet poll");
  expect(f.writes()).toBe(0);
  f.remote.pollError(409);
  await f.until(async () => (await f.status()).problem, "conflict in settings");
  expect((await f.status()).problem).toBe("Another program is polling Telegram with this token.");
  const polls = f.remote.polled.length;
  f.remote.pollError(0);
  await f.tick(120_000);
  expect(f.remote.polled.length).toBeGreaterThan(polls);
  f.remote.idle();
  await f.until(async () => !(await f.status()).problem, "conflict clears after a successful poll");
});

test("Telegram commands show live and recent runs, require confirmation for start and stop, and refuse required inputs", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const save = (name: string, inputs = "") =>
    f.call("pipeline.save", {
      project: f.project,
      yaml: `version: 1\nname: ${name}\n${inputs}steps:\n${waitStep}\n`,
    });
  use(await save("Ready to go"));
  use(await save("Needs input", "inputs:\n  title: { type: string, required: true }\n"));
  f.remote.text("/run Needs input");
  await f.until(() => f.remote.sent.length === 2, "required inputs");
  expect(f.remote.sent[1]?.text).toContain("needs inputs");
  f.remote.text("/run Ready to go");
  await f.until(() => f.remote.sent.length === 3, "start confirmation");
  expect(use(await f.call("run.list", {})).items).toHaveLength(0);
  f.tap("Start run");
  await f.until(() => f.remote.feedback.length === 1, "start reply");
  const run = use(await f.call("run.list", {})).items[0];
  expect(run?.name).toBe("Ready to go");
  f.tap("Start run", 2);
  await f.until(() => f.remote.feedback.length === 2, "old start button");
  expect(use(await f.call("run.list", {})).items).toHaveLength(1);
  f.remote.text("/stop");
  await f.until(
    () => f.remote.sent.some(({ text }) => text.startsWith("Confirm which run")),
    "stop confirmation",
  );
  const stop = f.remote.sent.findIndex(({ text }) => text.startsWith("Confirm which run"));
  expect(use(await f.call("run.list", {})).items[0]?.state).toBe("waiting");
  f.tap("Stop run", stop);
  await f.until(() => f.remote.feedback.length === 3, "stop reply");
  expect(use(await f.call("run.list", {})).items[0]).toMatchObject({
    state: "stopped",
    stop: expect.stringMatching(/^Stopped by .+ · Telegram · /),
  });
  f.remote.text("/runs");
  await f.until(() => f.remote.sent.some(({ text }) => text.includes("Last ended")), "recent runs");
  expect(f.remote.sent.find(({ text }) => text.includes("Last ended"))?.text).toContain(
    "Ready to go",
  );
  for (const name of ["Oldest", "Older", "Newer", "Newest"]) {
    const { run } = await f.launch(waitStep, { name });
    const basis = String(f.store.read((tx) => tx.table("runs").get(run)?.facts.basis));
    use(await f.call("run.press", { id: run, button: "stop_run", basis }));
    await f.tick(1000);
    if (name === "Newest")
      f.store.change((tx) => {
        const row = tx.table("runs").get(run);
        if (!row) throw new Error("No run.");
        const attempts = row.facts.attempts.map((attempt) => ({
          ...attempt,
          state: "failed" as const,
          couldntCheck: true as const,
          reason: "Chromium is missing.",
        }));
        const facts = { ...row.facts, wantStop: false, attempts };
        tx.table("runs").replace(row, { ...row, state: "failed", facts });
      });
  }
  f.remote.text("/runs");
  await f.until(() => f.remote.sent.some(({ text }) => text.includes("Newest")), "the last three");
  const ended =
    f.remote.sent.find(({ text }) => text.includes("Newest"))?.text.split("Last ended")[1] ?? "";
  expect(ended).toMatch(/couldn’t check · Newest\n.*: Chromium is missing\./);
  expect(ended).not.toContain("failed");
  expect(["Newest", "Newer", "Older", "Oldest"].map((name) => ended.indexOf(name) > 0)).toEqual([
    true,
    true,
    true,
    false,
  ]);
  f.remote.text("/new");
  await f.until(
    () => f.remote.sent.some(({ text }) => text.startsWith("Use /runs")),
    "supported commands",
  );
  expect(
    f.remote.sent.find(({ text }) => text.startsWith("Use /runs"))?.text.split("\n"),
  ).toHaveLength(1);
  const entries = use(await f.call("system.audit", {})).items.filter(({ who }) =>
    who.includes("Telegram"),
  );
  expect(entries.map(({ action }) => action)).toEqual(
    expect.arrayContaining(["start.now", "run.press"]),
  );
});

test("Telegram routes agent choices, a numbered free reply, and a permission through the inbox", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  f.store.change((tx) =>
    tx.table("logins").add({
      id: id<"login">().parse(f.clock.newId()),
      agent: "claude",
      folder: "fixture-login",
      account: "Test",
    }),
  );
  const run = await f.launch(
    '  - { id: agent, type: agent, agent: claude, prompt: "Ask something", interaction: { notify: [telegram] } }',
  );
  const choice = id<"ask">().parse(f.clock.newId());
  const question = id<"ask">().parse(f.clock.newId());
  const permission = id<"ask">().parse(f.clock.newId());
  const at = f.clock.now();
  const events: AgentSpoolEvent[] = [
    { is: "ready", number: 1, at },
    {
      is: "asks",
      kind: "question",
      ask: choice,
      choices: ["Try", "Skip"],
      text: "**Pick one**",
      number: 2,
      at,
    },
    { is: "asks", kind: "question", ask: question, text: "Type something", number: 3, at },
    {
      is: "asks",
      kind: "permission",
      ask: permission,
      text: "May I read the result?",
      number: 4,
      at,
    },
  ];
  const launchVersion = run.launchVersion();
  f.store.change((tx) => {
    use(f.services.runs.apply(tx, run.run, { is: "admitted", attempt: run.attempt }));
    for (const event of events)
      use(
        f.services.runs.apply(tx, run.run, {
          is: "agent",
          attempt: run.attempt,
          launchVersion,
          event: { is: "spool", event },
        }),
      );
  });
  await f.until(() => f.remote.sent.length === 2, "agent questions");
  const message = f.remote.sent[1];
  if (!message) throw new Error("No agent question message");
  expect(message.text).toContain("Agent: **Pick one**");
  expect(message.text).toContain("Reply with 2:");
  f.remote.text("allow", { replyTo: message.id });
  await f.until(() => f.remote.sent.length === 3, "no permission by text");
  expect(f.store.read((tx) => tx.table("asks").get(permission)?.state)).toBe("open");
  f.remote.text("2: the reply", { replyTo: message.id });
  f.tap("1. Skip", 1);
  f.tap("3. Deny", 1);
  await f.until(() => f.remote.feedback.length === 2, "choice and permission");
  const rows = f.store.read((tx) =>
    [choice, question, permission].map((id) => tx.table("asks").get(id)?.state),
  );
  expect(rows).toEqual(["answered", "answered", "answered"]);
  const recorded = f.store.read((tx) =>
    tx
      .table("runs")
      .get(run.run)
      ?.facts.attempts[0]?.agent?.messages.map(({ text }) => text),
  );
  expect(recorded).toEqual(expect.arrayContaining(["the reply", "Skip"]));
});

test("Telegram buttons grant more work and finish interactive agent steps", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  f.store.change((tx) =>
    tx.table("logins").add({
      id: id<"login">().parse(f.clock.newId()),
      agent: "claude",
      folder: "fixture-login",
      account: "Test",
    }),
  );
  const run = await f.launch(
    '  - { id: agent, type: agent, agent: claude, prompt: "Check our work", interactive: true }',
  );
  const spool = (target: typeof run, how: "work_limit" | "normal") => {
    const launchVersion = target.launchVersion();
    return f.store.change((tx) => {
      const at = f.clock.now();
      const event = (event: AgentSpoolEvent) =>
        use(
          f.services.runs.apply(tx, target.run, {
            is: "agent",
            attempt: target.attempt,
            launchVersion,
            event: { is: "spool", event },
          }),
        );
      use(f.services.runs.apply(tx, target.run, { is: "admitted", attempt: target.attempt }));
      event({ is: "ready", number: 1, at });
      const prompt = tx.table("runs").get(target.run)?.facts.attempts[0]?.agent?.command?.wire.id;
      if (!prompt) throw new Error("No agent prompt.");
      event({ is: "turn_began", number: 2, at, turn: 1, message: prompt });
      event({
        is: "turn_ended",
        number: 3,
        at,
        turn: 1,
        how,
        calls: { total: 1, open: [], failed: [] },
      });
    });
  };
  spool(run, "work_limit");
  await f.until(() => f.remote.sent.length === 2, "work limit");
  f.tap("Allow more work");
  await f.until(() => f.remote.feedback.length === 1, "more work decision");
  expect(f.remote.feedback[0]?.text).toBe("Done.");
  const next = await f.launch(
    '  - { id: agent, type: agent, agent: claude, prompt: "Review this", interactive: true }',
  );
  spool(next, "normal");
  await f.until(() => f.remote.sent.length === 3, "finish interaction");
  f.tap("Finish");
  await f.until(() => f.remote.feedback.length === 2, "finish decision");
  expect(f.remote.feedback[1]?.text).toBe("Done.");
  const audit = use(await f.call("system.audit", {})).items.filter(({ who }) =>
    who.includes("Telegram"),
  );
  expect(audit.map(({ action }) => action)).toEqual(
    expect.arrayContaining(["inbox.allow_more_work", "inbox.finish"]),
  );
});

test("Telegram run success is opt-in and an approval includes its complete saved result", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const launched = await f.launch(
    `${lastStep}\n${waitStep.replace("Ship this?", "Review the result").replace(" }", ", show: [steps.ship.output] }")}`,
  );
  const executing = () =>
    [...f.backend.executions.values()].find(({ spec }) => spec.run === launched.run)?.spec
      .execution;
  await f.until(executing, "first step");
  const execution = executing();
  if (!execution) throw new Error("No first execution");
  f.backend.end(execution, { success: true, output: "Entire result\nwith two lines" });
  await f.until(() => f.remote.sent.length === 2, "approval with result");
  expect(f.remote.sent[1]?.text).toContain("steps.ship.output\nEntire result\nwith two lines");
  const ask = launched.ask();
  if (!ask) throw new Error("No request");
  use(await f.call("inbox.approve", { id: ask.id, basis: ask.basis, approve: true }));
  await f.tick(8000);
  expect(f.remote.sent).toHaveLength(2);
  use(
    await f.call("notification.telegram_save", {
      projects: "all",
      notices: ["waiting", "succeeded"],
    }),
  );
  const next = await f.launch();
  const open = next.ask();
  if (!open) throw new Error("No request");
  use(await f.call("inbox.approve", { id: open.id, basis: open.basis, approve: true }));
  await f.until(() => f.remote.sent.length === 3, "successful ending");
  expect(f.remote.sent[2]?.text).toContain("Run succeeded");
});

test("Telegram keeps its cursor after an idle poll", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const ignored = f.remote.text("Stranger", { account: 42 });
  await f.until(() => f.remote.polled.at(-1) === ignored + 1, "skipped update cursor");
  f.remote.idle();
  await f.tick();
  expect(f.remote.polled.at(-1)).toBe(ignored + 1);
});

test("Telegram numbers batched approvals and shows their facts", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  await f.launch(`${waitStep}\n${lastStep}`, { name: "First" });
  await f.launch(waitStep, { name: "Second" });
  await f.until(() => f.remote.sent.length === 2, "batched approvals");
  const message = f.remote.sent[1];
  expect(message?.text).toContain("1. Our project · First");
  expect(message?.text).toContain("2. Our project · Second");
  expect(message?.text).toContain("Started by: Sam");
  expect(message?.text).toContain("Next: ship");
  expect(message?.reply_markup.inline_keyboard.flat().map(({ text }) => text)).toEqual([
    "1. Approve",
    "1. Reject",
    "2. Approve",
    "2. Reject",
  ]);
});

test("Telegram closes an approval answered while the bot is switched off", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const run = await f.launch();
  await f.until(() => f.remote.sent.length === 2, "approval");
  use(await f.call("notification.telegram_switch", { on: false }));
  const ask = run.ask();
  if (!ask) throw new Error("No approval");
  use(await f.call("inbox.approve", { id: ask.id, basis: ask.basis, approve: true }));
  use(await f.call("notification.telegram_switch", { on: true }));
  await f.until(() => f.remote.edited.length === 1, "closed approval");
  expect(f.remote.edited[0]?.text).toContain("This was already answered.");
  expect(f.remote.edited[0]?.reply_markup.inline_keyboard).toEqual([]);
});

test("Telegram refuses a Stop confirmation for a run that has since ended", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const run = await f.launch();
  f.remote.text("/stop");
  await f.until(
    () => f.remote.sent.some(({ text }) => text.startsWith("Confirm which run")),
    "stop confirmation",
  );
  const confirmation = f.remote.sent.findIndex(({ text }) => text.startsWith("Confirm which run"));
  const ask = run.ask();
  if (!ask) throw new Error("No approval");
  use(await f.call("inbox.approve", { id: ask.id, basis: ask.basis, approve: true }));
  expect(use(await f.call("run.get", { id: run.run })).state).toBe("succeeded");
  f.tap("Stop run", confirmation);
  await f.until(() => f.remote.feedback.length === 1, "stale confirmation");
  expect(f.remote.feedback[0]?.text).toContain("old");
  expect(use(await f.call("run.get", { id: run.run })).state).toBe("succeeded");
});

test("Telegram keeps retrying timeouts, connection resets and non-JSON gateway errors", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  f.remote.sendError("timeout");
  f.remote.text("/help");
  await f.until(() => f.remote.sendTimes.length === 3, "two timeouts");
  f.remote.sendError("reset");
  await f.until(() => f.remote.sendTimes.length === 4, "reset");
  f.remote.sendError("proxy");
  await f.until(() => f.remote.sendTimes.length === 5, "gateway error");
  expect((await f.status()).delivery).toBeUndefined();
  f.remote.sendError(0);
  await f.until(() => f.remote.sent.length === 2, "reply after reconnecting");
});

test("Telegram resumes a delivery aborted by the lock", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  f.remote.holdSend();
  f.remote.text("/help");
  await f.until(() => f.remote.sendTimes.length === 2, "in-flight request");
  let locked = true;
  f.services.system.locked = () => (locked ? "Test lock" : undefined);
  f.store.change((tx) =>
    tx.events.add({ at: f.clock.now(), about: {}, is: "changed", data: { what: "system" } }),
  );
  await f.tick();
  expect(f.remote.sent).toHaveLength(1);
  locked = false;
  f.store.change((tx) =>
    tx.events.add({ at: f.clock.now(), about: {}, is: "changed", data: { what: "system" } }),
  );
  await f.tick(minute);
  await f.until(() => f.remote.sent.length === 2, "delivery after the lock clears");
});

test("Telegram saves preferences and replaces the token after selected projects disappear", async () => {
  const f = await fixture();
  const deleted = use(await f.call("project.save", { name: "Deleted" })).id;
  const archived = use(await f.call("project.save", { name: "Archived" })).id;
  const projects = [f.project, deleted, archived];
  use(
    await f.call("notification.telegram_save", { token: f.token, projects, notices: ["failed"] }),
  );
  use(await f.call("project.delete", { id: archived }));
  f.store.change((tx) => tx.table("projects").remove(deleted));
  expect((await f.status()).projects).toEqual([f.project]);
  use(
    await f.call("notification.telegram_save", {
      token: `10001:${f.clock.secret()}`,
      projects,
      notices: ["unclear"],
    }),
  );
  expect(await f.status()).toMatchObject({
    projects: [f.project],
    notices: ["unclear"],
    saved: true,
  });
});

test("Telegram paginates /runs and /stop", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  use(await f.call("notification.telegram_save", { projects: "all", notices: [] }));
  const oldest = await f.launch(waitStep, { name: "First active run" });
  for (let i = 0; i < 8; i++) await f.launch(waitStep, { name: `Another run ${i}` });
  f.remote.text("/runs");
  await f.until(() => f.remote.sent.length === 2, "first page");
  expect(f.remote.sent[1]?.text).toContain("/runs 2");
  f.remote.text("/runs 2");
  await f.until(() => f.remote.sent.length === 3, "second page");
  expect(f.remote.sent[2]?.text).toContain("First active run");
  f.remote.text("/stop");
  await f.until(() => f.remote.sent.length === 4, "stop page");
  expect(f.remote.sent[3]?.text).toContain("/stop 2");
  f.remote.text("/stop 2");
  await f.until(() => f.remote.sent.length === 5, "second stop page");
  f.tap("Stop run");
  await f.until(() => f.remote.feedback.length === 1, "stop reply");
  expect(use(await f.call("run.get", { id: oldest.run })).state).toBe("stopped");
});

test("Telegram reports no runs when the last one ends while /stop is being prepared", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const run = await f.launch();
  const ask = run.ask();
  if (!ask) throw new Error("No approval");
  const handle = f.services.door.handle;
  f.services.door.handle = async (who, action, data, request) => {
    if (action === "run.get" && who.caller?.entry === "telegram")
      use(await f.call("inbox.approve", { id: ask.id, basis: ask.basis, approve: true }));
    return handle(who, action, data, request);
  };
  f.remote.text("/stop");
  await f.until(() => f.remote.sent.length === 2, "stop response");
  expect(f.remote.sent[1]?.text).toBe("No runs to stop.");
});

async function waitForWorker(check: () => unknown, label: string) {
  for (let i = 0; i < 350; i++) {
    if (await check()) return;
    await Bun.sleep(5);
  }
  throw new Error(`Did not see ${label}`);
}

async function withCrashWorker(
  f: Awaited<ReturnType<typeof fixture>>,
  ask?: { id: string; basis: string },
) {
  const { root, cookie, now } = await f.handOff();
  const api = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) =>
      f.remote.fetch(request.url, {
        body: await request.text(),
        signal: request.signal,
      }),
  });
  cleanups.push(() => api.stop(true));
  const arm = join(root, "arm");
  let time = now;

  return async (point?: Point, appFirst = false, waitForReady = true) => {
    if (point) writeFileSync(arm, point);
    const messages: unknown[] = [];
    const crashTests = join(import.meta.dir, "../../../tests/crash");
    const child = Bun.spawn(
      [
        process.execPath,
        "--preload",
        join(crashTests, "point.ts"),
        join(crashTests, "telegram-worker.ts"),
      ],
      {
        env: {
          ...process.env,
          RUNVO_C1_ARM: arm,
          RUNVO_TEST_TELEGRAM_ROOT: root,
          RUNVO_TEST_TELEGRAM_REMOTE: api.url.href,
          RUNVO_TEST_TELEGRAM_COOKIE: cookie,
          RUNVO_TEST_TELEGRAM_TIME: String(time),
          RUNVO_TEST_TELEGRAM_ASK: ask?.id,
          RUNVO_TEST_TELEGRAM_BASIS: ask?.basis,
          RUNVO_TEST_TELEGRAM_HOLD_APP: point && ask ? "yes" : undefined,
          RUNVO_TEST_TELEGRAM_APP_FIRST: appFirst ? "yes" : undefined,
        },
        ipc(message) {
          messages.push(message);
        },
        stderr: "inherit",
      },
    );
    time += 30_000;
    cleanups.push(async () => {
      child.kill("SIGKILL");
      await child.exited;
    });
    if (!waitForReady) return { url: "", messages, child };
    await waitForWorker(
      () => messages.length || child.exitCode !== null || child.signalCode !== null,
      "crash worker start",
    );
    const url = messages[0];
    if (typeof url !== "string") throw new Error("Crash worker didn't start.");
    return { url, messages, child };
  };
}

test.each(["server.telegram_before_answer", "server.telegram_answer_saved"] as const)(
  "row 64 kills the worker at %s while approval is in flight from both channels",
  async (point) => {
    const f = await fixture();
    f.start();
    await f.pair();
    const run = await f.launch(`${waitStep}\n${lastStep}`);
    await f.until(() => f.remote.sent.length === 2, "approval");
    const ask = run.ask();
    if (!ask) throw new Error("No approval");
    const boot = await withCrashWorker(f, ask);
    const first = await boot(point);
    const app = fetch(first.url, { method: "POST" }).catch(() => undefined);
    await waitForWorker(() => first.messages.includes("app waiting"), "app request in flight");
    f.tap("Approve");
    await first.child.exited;
    expect(first.child.signalCode).toBe("SIGKILL");
    expect(await app).toBeUndefined();

    const before = point === "server.telegram_before_answer";
    const second = await boot(undefined, before);
    expect(await (await fetch(second.url, { method: "POST" })).json()).toMatchObject({
      ok: before,
    });
    await waitForWorker(
      () => f.remote.feedback.length === 1,
      "Telegram acknowledgement after SIGKILL",
    );
    expect(f.remote.feedback[0]?.text).toBe(before ? "This was already answered." : "Done.");
    await waitForWorker(
      async () => (await (await fetch(second.url)).json()).launches === 1,
      "one follower launch",
    );
    await f.tick();
    expect(await (await fetch(second.url)).json()).toEqual({ launches: 1, answer: "approved" });
  },
  10_000,
);

test.each(["server.telegram_before_send", "server.telegram_sent"] as const)(
  "Telegram survives SIGKILL at %s",
  async (point) => {
    const f = await fixture();
    f.start();
    await f.pair();
    const boot = await withCrashWorker(f);
    for (let i = 0; i < 2; i++) {
      if (i === 1 && point === "server.telegram_sent") break;
      const { child } = await boot(point, false, i === 0);
      if (i === 0) f.remote.text("/help");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
    }
    expect(f.remote.sent).toHaveLength(point === "server.telegram_sent" ? 2 : 1);
    await boot();
    await waitForWorker(
      () => f.remote.sent.length === (point === "server.telegram_sent" ? 3 : 2),
      "reply after SIGKILL",
    );
  },
  10_000,
);

test("A reply to the first copy still answers the question after Telegram loses the send response", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  f.store.change((tx) =>
    tx.table("logins").add({
      id: id<"login">().parse(f.clock.newId()),
      agent: "claude",
      folder: "fixture-login",
      account: "Test",
    }),
  );
  const run = await f.launch(
    '  - { id: agent, type: agent, agent: claude, prompt: "Ask something" }',
  );
  const ask = id<"ask">().parse(f.clock.newId());
  const at = f.clock.now();
  const launchVersion = run.launchVersion();
  f.remote.sendError("lost response");
  f.store.change((tx) => {
    use(f.services.runs.apply(tx, run.run, { is: "admitted", attempt: run.attempt }));
    const events: AgentSpoolEvent[] = [
      { is: "ready", number: 1, at },
      { is: "asks", kind: "question", ask, text: "Type something", number: 2, at },
    ];
    for (const event of events)
      use(
        f.services.runs.apply(tx, run.run, {
          is: "agent",
          attempt: run.attempt,
          launchVersion,
          event: { is: "spool", event },
        }),
      );
  });
  await f.until(() => f.remote.sent.length === 2, "first copy");
  f.remote.sendError(0);
  await f.until(() => f.remote.sent.length === 3, "second copy");
  const [first, second] = f.remote.sent.slice(1);
  if (!first || !second) throw new Error("Missing copies");
  f.remote.text("my answer", { replyTo: first.id });
  await f.until(() => f.remote.edited.length === 2, "both copies edited");
  expect(f.remote.edited.map(({ message_id }) => message_id).sort()).toEqual(
    [first.id, second.id].sort(),
  );
  expect(f.remote.edited.every(({ text }) => text.includes("This was already answered."))).toBe(
    true,
  );
  expect(f.store.read((tx) => tx.table("asks").get(ask)?.state)).toBe("answered");
  f.jump(24 * 60 * minute);
  await f.tick();
  await f.until(
    () => f.store.read((tx) => tx.table("telegram_questions").find({ ask })).length === 0,
    "closed question delivery expires",
  );
});

test("Telegram preserves the reason and step from the ending that queued the notice", async () => {
  const f = await fixture();
  f.start();
  await f.pair();
  const run = await f.launch(lastStep);
  f.store.change((tx) => {
    use(
      f.services.runs.apply(tx, run.run, {
        is: "refused",
        attempt: run.attempt,
        again: false,
        reason: "Original failure",
      }),
    );
    const table = tx.table("runs");
    const saved = table.get(run.run);
    if (!saved) throw new Error("No run");
    table.replace(saved, { ...saved, facts: { ...saved.facts, attempts: [] } });
  });
  await f.until(() => f.remote.sent.length === 2, "original ending");
  expect(f.remote.sent[1]?.text).toContain(" · ship\nRun failed\nOriginal failure");
  const other = await f.launch(lastStep);
  f.store.change((tx) =>
    use(
      f.services.runs.apply(tx, other.run, {
        is: "refused",
        attempt: other.attempt,
        again: false,
        reason: `I gave up. ${"Because. ".repeat(60)}`,
      }),
    ),
  );
  await f.until(
    () => f.remote.sent.some(({ text }) => text.includes("I gave up.")),
    "a long reason",
  );
  expect(f.remote.sent.find(({ text }) => text.includes("I gave up."))?.text.length).toBeLessThan(
    500,
  );
});

test.each([false, true])(
  "Telegram handles an ignored unclear notice through delivery (sent: %s)",
  async (sent) => {
    const f = await fixture();
    f.start();
    await f.pair();
    const { run, attempt, ask } = await f.launch(lastStep);
    f.store.change((tx) => {
      use(f.services.runs.apply(tx, run, { is: "started", attempt }));
      use(f.services.runs.apply(tx, run, { is: "ended", attempt, ending: { known: false } }));
    });
    const unclear = ask();
    if (unclear?.kind !== "unclear") throw new Error("Missing unclear entry.");
    if (sent) await f.until(() => f.remote.sent.length === 2, "unclear notice");
    const delivered = f.remote.sent[1];
    expect(use(await f.call("inbox.ignore", { ids: [unclear.id] }))).toHaveLength(1);
    if (sent) {
      expect(delivered?.text).toContain("Run stopped as unclear");
      expect(delivered?.text).toContain(`/inbox?ask=${unclear.id}`);
      await f.until(() => f.remote.edited.length === 1, "closed notice");
      expect(f.remote.edited[0]).toMatchObject({
        message_id: delivered?.id,
        text: expect.stringContaining("This request is closed."),
        reply_markup: { inline_keyboard: [] },
      });
      expect(f.remote.edited[0]?.text).not.toContain("answered");
    } else {
      await f.launch();
      await f.until(
        () => f.remote.sent.some(({ text }) => text.includes("Ship this?")),
        "approval notice",
      );
      expect(f.remote.sent).toHaveLength(2);
      expect(f.remote.sent[1]?.text).not.toMatch(/Run stopped as unclear|This request is closed/);
    }
    expect(ask()?.state).toBe("open");
  },
);

test.each(["queued", "queued after a retry", "sent in a batch", "sent after upgrade"])(
  "Telegram handles a pre-upgrade unclear notice (%s)",
  async (when) => {
    const f = await fixture();
    f.start();
    await f.pair();
    const batched = when === "sent in a batch";
    if (batched) await f.launch();
    const earlier = id<"ask">().parse(f.clock.newId());
    const { run, attempt, ask } = await f.launch(lastStep);
    f.store.change((tx) => {
      use(f.services.runs.apply(tx, run, { is: "started", attempt }));
      use(f.services.runs.apply(tx, run, { is: "ended", attempt, ending: { known: false } }));
    });
    if (batched) await f.until(() => f.remote.sent.length === 2, "legacy batch delivered");
    f.store.change((tx) => {
      const entry = tx.table("asks").find({ run, kind: "unclear" })[0];
      if (!entry) throw new Error("Missing unclear entry.");
      if (when === "queued after a retry")
        tx.table("asks").add({
          ...entry,
          id: earlier,
          attempt: id<"attempt">().parse(f.clock.newId()),
          state: "cancelled",
        });
      const index = tx.table("telegram_questions").find({ ask: entry.id })[0];
      const table = tx.table("telegram_messages");
      const row = index && table.get(index.message);
      if (!index || !row?.items) throw new Error("Missing Telegram notice.");
      const items = row.items.map((item) =>
        "unclear" in item
          ? { run, state: "unclear" as const, step: entry.step, ...item.unclear }
          : item,
      );
      table.replace(row, {
        ...row,
        items,
        question: items.some((item) => "ask" in item) || undefined,
      });
      tx.table("telegram_questions").remove(index.id);
    });
    await f.restart();
    if (when === "sent after upgrade")
      await f.until(
        () => f.remote.sent.length === 2,
        "queued legacy notice delivered after upgrade",
      );
    const delivered = f.remote.sent[1];
    const entry = ask();
    if (!entry) throw new Error("Missing unclear entry.");
    expect(use(await f.call("inbox.ignore", { ids: [entry.id] }))).toHaveLength(1);
    if (!when.startsWith("queued")) {
      expect(delivered?.text).toContain("Run stopped as unclear");
      await f.until(() => f.remote.edited.length === 1, "legacy notice closed");
      expect(f.remote.edited[0]).toMatchObject({
        message_id: delivered?.id,
        text: expect.stringContaining("This request is closed."),
      });
      if (batched) expect(f.remote.edited[0]?.text).toContain("Ship this?");
      expect(f.remote.edited[0]?.text).not.toMatch(/Run stopped as unclear|already answered/);
      expect(f.remote.edited[0]?.reply_markup).toEqual(delivered?.reply_markup);
    } else {
      await f.launch();
      await f.until(
        () => f.remote.sent.some(({ text }) => text.includes("Ship this?")),
        "unrelated approval notice",
      );
      expect(f.remote.sent).toHaveLength(2);
      expect(f.remote.sent[1]?.text).not.toMatch(/Run stopped as unclear|This request is closed/);
    }
  },
);
