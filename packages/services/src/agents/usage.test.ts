import { expect, test } from "bun:test";

import { agent, LOGIN, who } from "../runs/world.test";
import { story } from "./story.test";

const tenMinutes = 600_000;

async function page(options?: Parameters<typeof story>[1]) {
  const s = await story([agent("one")], options);
  const ask = async (refresh?: "stale" | "now") => {
    const { agents } = s.services();
    if (refresh) await agents["agent.refresh_usage"](who, { login: LOGIN, refresh }, s.next());
    return agents["agent.usage"](who, { login: LOGIN }, s.next());
  };

  const questions = () =>
    [...s.world.runner.executions.values()].filter(
      ({ spec }) => spec.kind === "ask_cli" && spec.ask?.command[1] === "usage",
    );
  return { ...s, ask, questions };
}

test("opening the page asks for stale usage, and two requests share one question", async () => {
  const s = await page();
  expect(await s.ask()).toMatchObject({ value: { checking: false, windows: [] } });
  expect(s.questions()).toHaveLength(0);
  expect(await Promise.all([s.ask("stale"), s.ask("now")])).toMatchObject([
    { value: { checking: true } },
    { value: { checking: true } },
  ]);
  await s.quiet();
  expect(s.questions()).toHaveLength(1);
  const spec = s.questions()[0]?.spec;
  expect(spec).toMatchObject({
    kind: "ask_cli",
    login: { id: LOGIN, folder: "folder of before" },
    files: { from: "none" },
    secrets: [],
    hosts: ["login.claude.example"],
  });
  expect(spec?.agent).toBeUndefined();
  expect(await s.ask("stale")).toMatchObject({
    value: { checking: false, windows: [{ name: "Week", used: 45, counts: "all" }], failed: false },
  });
  s.world.clock.pass(tenMinutes);
  await s.quiet();
  expect(s.questions()).toHaveLength(1);
  expect(await s.ask("stale")).toMatchObject({ value: { checking: true } });
  await s.quiet();
  expect(s.questions()).toHaveLength(2);
});

test("a failed question keeps its previous answer and limits automatic retries, even after a reset", async () => {
  const s = await page();
  const resetsAt = s.world.clock.now() + 2 * tenMinutes;
  s.world.logins.usage.set(
    "claude",
    JSON.stringify([{ name: "Week", used: 94, resetsAt, counts: "all" }]),
  );
  await s.ask("now");
  await s.quiet();
  const first = await s.ask();
  if (!first.ok) throw new Error("usage is missing");
  expect(first.value.windows[0]?.used).toBe(94);
  s.world.clock.pass(tenMinutes);
  s.world.logins.usage.set("claude", "Error: please sign in");
  await s.ask("stale");
  await s.quiet();
  expect(await s.ask("stale")).toMatchObject({
    value: {
      at: first.value.at,
      windows: [{ name: "Week", used: 94, resetsAt }],
      failed: true,
      checking: false,
    },
  });
  expect(s.questions()).toHaveLength(2);
  await s.ask("now");
  await s.quiet();
  expect(s.questions()).toHaveLength(3);
  s.world.clock.pass(tenMinutes);
  const stale = await s.ask();
  expect(stale).toMatchObject({ value: { windows: [{ name: "Week", resetsAt }] } });
  expect(stale.ok && stale.value.windows[0]?.used).toBeUndefined();
  await s.ask("stale");
  await s.quiet();
  expect(s.questions()).toHaveLength(4);
});

test("usage is asked after sign-in and cleared on sign-out or account replacement", async () => {
  const s = await page({ signedOut: true });
  expect(await s.ask("now")).toMatchObject({ value: { checking: false, windows: [] } });
  await s.signIn("me@example.com");
  await s.quiet();
  expect(s.questions()).toHaveLength(1);
  expect(await s.ask()).toMatchObject({ value: { windows: [{ used: 45 }] } });
  await s.signIn("other@example.com");
  expect(await s.ask("now")).toMatchObject({ value: { checking: false } });
  await s.quiet();
  const { candidate } = await s.login();
  if (!candidate) throw new Error("account confirmation is missing");
  await s.ask("now");
  expect(s.questions()).toHaveLength(1);
  s.world.logins.usage.set("claude", "");
  await s
    .services()
    .agents["agent.accept"](who, { login: LOGIN, candidate, accept: true }, s.next());
  await s.quiet();
  expect(s.questions()).toHaveLength(2);
  expect(await s.ask()).toMatchObject({ value: { windows: [], failed: true } });
  s.world.logins.usage.set("claude", '[{"name":"Week","used":25,"counts":"all"}]');
  await s.ask("now");
  await s.quiet();
  expect(await s.ask()).toMatchObject({ value: { windows: [{ used: 25 }] } });
  const pending = s
    .services()
    .agents["agent.refresh_usage"](who, { login: LOGIN, refresh: "now" }, s.next());
  await s.services().agents["agent.sign_out"](who, { login: LOGIN }, s.next());
  expect(await pending).toEqual({ ok: true, value: null });
  expect(await s.ask("now")).toEqual({
    ok: true,
    value: { windows: [], at: undefined, failed: false, checking: false },
  });
  await s.quiet();
  expect(s.questions()).toHaveLength(3);
});

test.each(["locked", "standby"] as const)(
  "the CLI isn't asked while Runvo is %s",
  async (state) => {
    const s = await page();
    await s.quiet();
    const saved = {
      locked: "The database is damaged.",
      standby: { originals: [], restoredAt: s.world.clock.now() },
    };
    s.world.store.change((tx) => tx.table("settings").add({ id: state, value: saved[state] }));
    await s.restart();
    expect(s.services().system[state]()).toBeDefined();
    expect(await s.ask("now")).toMatchObject({ value: { checking: false, windows: [] } });
    expect(s.questions()).toHaveLength(0);
  },
);

test("a subscription limit asks even with a recent successful answer", async () => {
  const s = await page({ think: () => ({ holds: true }) });
  await s.until(() => s.latest().agent?.active === true);
  await s.ask("now");
  await s.quiet();
  expect(s.questions()).toHaveLength(1);
  const execution = s.launches()[0]?.spec.execution;
  const shim = execution && s.world.runner.shims.get(execution);
  if (!shim) throw new Error("no agent");
  shim.emit({
    is: "turn_ended",
    turn: 1,
    how: "quota",
    until: s.world.clock.now() + tenMinutes,
    calls: { total: 0, open: [], failed: [] },
    used: { calls: 0, milliseconds: 0 },
  });
  await s.until(() => s.questions().length === 2);
  expect(s.questions()[1]?.spec.login).toMatchObject({ id: LOGIN, folder: "folder of before" });
});

test("a runner refusal is reported without another launch attempt", async () => {
  let tried = 0;
  const s = await page({
    change: (backend) => ({
      async launch(spec) {
        if (spec.ask?.command[1] !== "usage") return backend.launch(spec);
        tried++;
        return { admitted: false, why: "disk_full", again: true };
      },
    }),
  });
  await s.ask("now");
  await s.quiet();
  expect(await s.ask("stale")).toMatchObject({
    value: { failed: true, checking: false, windows: [] },
  });
  expect(tried).toBe(1);
});

test.each(["blocked", "update"] as const)(
  "a temporary %s refusal waits before asking the CLI",
  async (why) => {
    let tried = 0;
    const s = await page({
      change: (backend) => ({
        async launch(spec) {
          if (spec.ask?.command[1] !== "usage") return backend.launch(spec);
          if (++tried === 1) return { admitted: false, why, again: true };
          const started = await backend.launch(spec);
          s.world.runner.say(spec.execution, '[{"name":"Week","used":45,"counts":"all"}]');
          s.world.runner.end(spec.execution, { success: true });
          return started;
        },
      }),
    });
    await s.ask("now");
    await s.until(() => tried === 1);
    expect(await s.ask()).toMatchObject({ value: { checking: true, failed: false } });
    await s.quiet();
    expect(await s.ask()).toMatchObject({
      value: { checking: false, failed: false, windows: [{ used: 45 }] },
    });
    expect(tried).toBe(2);
  },
);

test("a lost launch reply reports failure and still stops the question before starting another", async () => {
  let loseReply = true;
  let canStop = false;
  const s = await page({
    prepare: ({ store }) =>
      store.change((tx) => {
        const login = tx.table("logins").get(LOGIN);
        if (login)
          tx.table("logins").replace(login, {
            ...login,
            usage: { windows: [{ name: "Week", used: 45, counts: "all" }], at: 1 },
          });
      }),
    change: (backend) => ({
      async launch(spec) {
        const answer = await backend.launch(spec);
        if (spec.ask?.command[1] === "usage" && loseReply) throw new Error("Connection closed.");
        return answer;
      },
      async stop(execution, reason) {
        if (!canStop) throw new Error("Runner unavailable.");
        return backend.stop(execution, reason);
      },
    }),
  });
  await s.ask("now");
  await s.until(() => s.questions().length === 1);
  expect(await s.ask()).toMatchObject({
    value: { checking: false, failed: true, at: 1, windows: [{ used: 45 }] },
  });
  expect(await s.ask("now")).toMatchObject({ value: { checking: false, failed: true } });
  expect(s.questions()[0]?.facts.state).toBe("running");
  canStop = true;
  loseReply = false;
  await s.quiet();
  expect(s.questions()).toHaveLength(1);
  expect(s.questions()[0]?.facts.state).toBe("over");
  expect(await s.ask("now")).toMatchObject({ value: { checking: true } });
  await s.until(() => s.questions().length === 2);
});

test.each([false, true])(
  "Stop everything cancels usage and waits for a running question (%s)",
  async (running) => {
    const s = await page({ change: (backend) => ({ launch: (spec) => backend.launch(spec) }) });
    await s.becomes("succeeded");
    await s.quiet();
    const { agents, system } = s.services();
    const status = () => system["system.status"](who, {}, s.next());
    const pending = agents["agent.refresh_usage"](who, { login: LOGIN, refresh: "now" }, s.next());
    if (running) await s.until(() => s.questions()[0]?.facts.state === "running");
    await system["system.stop_everything"](who, {}, s.next());
    await pending;
    expect(await status()).toMatchObject({
      value: { stopping: { left: running ? 1 : 0, done: !running } },
    });
    await s.quiet();
    expect(await status()).toMatchObject({ value: { stopping: { left: 0, done: true } } });
    expect(await s.ask("stale")).toMatchObject({ value: { checking: false, failed: false } });
    expect(s.questions()).toHaveLength(running ? 1 : 0);
    if (running) expect(s.questions()[0]?.facts.state).toBe("over");
  },
);

test("replacing a login of unknown identity clears its usage even if the new check fails", async () => {
  const s = await page({ signedOut: true });
  await s.signIn("");
  await s.quiet();
  expect(await s.ask()).toMatchObject({ value: { windows: [{ used: 45 }] } });
  s.world.logins.usage.set("claude", "");
  await s.signIn("");
  await s.quiet();
  expect(await s.ask()).toMatchObject({ value: { windows: [], at: undefined, failed: true } });
});

test("an expired login stops its running usage question so sign-in can open", async () => {
  const s = await page({
    think: () => ({ holds: true }),
    change: (backend) => ({ launch: (spec) => backend.launch(spec) }),
  });
  await s.until(() => s.latest().agent?.active === true);
  await s.ask("now");
  await s.until(() => s.questions()[0]?.facts.state === "running");
  const { agents } = s.services();
  const open = () => agents["agent.sign_in"](who, { agent: "claude" }, s.next());
  expect(await open()).toMatchObject({ ok: false, problems: [{ code: "changed_meanwhile" }] });

  const execution = s.launches()[0]?.spec.execution;
  const shim = execution && s.world.runner.shims.get(execution);
  if (!shim) throw new Error("no agent");
  shim.emit({
    is: "turn_ended",
    turn: 1,
    how: "sign_in",
    calls: { total: 0, open: [], failed: [] },
    used: { calls: 0, milliseconds: 0 },
  });
  await s.quiet();
  expect(s.questions()[0]?.facts.state).toBe("over");
  expect(await open()).toMatchObject({ ok: true });
});
