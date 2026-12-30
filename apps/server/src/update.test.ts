import { expect, test } from "bun:test";
import { id, type LoginId } from "@runvo/core";
import {
  fakeAgents,
  fakeBackend,
  fakeClock,
  fakeFiles,
  fakeLogins,
  fakeLogs,
  fakeStore,
} from "@runvo/fakes";
import { makeServices } from "@runvo/services";
import { serveMaintenance, updateStatus } from "./update";

test("an update waits for an open sign-in, but not for the ended one that a login came from", async () => {
  const [store, clock, runner] = [fakeStore(), fakeClock(), fakeBackend()];
  const logins = fakeLogins(runner, clock);
  const list = async () => [...logins.terminals.values()].map(({ facts }) => facts);
  const backend: typeof runner = new Proxy(runner, {
    get: (target, name) =>
      name === "list" ? list : (Reflect.get(logins.requests, name) ?? Reflect.get(target, name)),
  });
  const services = makeServices({
    store,
    clock,
    backend,
    files: fakeFiles(),
    logs: fakeLogs(),
    agents: fakeAgents,
  });
  const login = "01890000-0000-7000-8000-00000000000a" as LoginId;
  const opened = await backend.auth_session({ login, agent: "claude", command: [], hosts: [] });
  if (!opened.ok) throw new Error("no sign-in");
  const { execution, folder } = opened.value;
  store.change((tx) =>
    tx
      .table("logins")
      .add({ id: login, agent: "claude", signIn: { step: "terminal", execution, folder } }),
  );
  expect(await updateStatus({ store, clock, backend }, services, "status")).toEqual([
    "Sign-in to claude",
  ]);
  logins.signIn(execution, "me@example.com");
  store.change((tx) =>
    tx
      .table("logins")
      .replace(
        { id: login, agent: "claude", signIn: { step: "terminal", execution, folder } },
        { id: login, agent: "claude", folder, madeBy: execution },
      ),
  );
  expect(await updateStatus({ store, clock, backend }, services, "status")).toEqual([]);
});

test("maintenance gives browsers a refreshing page and other callers a retryable 503", async () => {
  const maintenance = serveMaintenance({ port: 0, hostname: "127.0.0.1" });
  try {
    const page = await fetch(new URL("/run/one", maintenance.url), {
      headers: { accept: "text/html" },
    });
    expect(page.status).toBe(503);
    expect(await page.text()).toContain('http-equiv="refresh"');
    expect((await fetch(new URL("/hooks/test", maintenance.url), { method: "POST" })).status).toBe(
      404,
    );
    for (const path of ["/api/run.press", "/api/system.status", "/api/live", "/assets/app.js"]) {
      const response = await fetch(new URL(path, maintenance.url), {
        method: path.endsWith(".press") ? "POST" : "GET",
      });
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("3");
      expect(response.headers.get("x-runvo-maintenance")).toBe("1");
      expect(await response.json()).toMatchObject({
        ok: false,
        problems: [{ text: "Runvo is being updated." }],
      });
    }
  } finally {
    maintenance.stop(true);
  }
});

test("an update names a chat that works, and doesn't wait for one that is idle", async () => {
  const [store, clock, runner] = [fakeStore(), fakeClock(), fakeBackend()];
  const services = makeServices({
    store,
    clock,
    backend: runner,
    files: fakeFiles(),
    logs: fakeLogs(),
    agents: fakeAgents,
  });
  const conversation = id<"conversation">().parse(clock.newId());
  const execution = id<"execution">().parse(clock.newId());
  const login = id<"login">().parse(clock.newId());
  const box = {
    id: execution,
    generation: 1,
    agent: "claude",
    login,
    folder: "f",
    model: "m",
    cursor: 0,
    turn: 1,
    idleAt: 0,
    ready: true,
  } as const;
  store.change((tx) =>
    tx.table("conversations").add({
      id: conversation,
      title: "Private title",
      request: "r",
      at: 0,
      box: { ...box, message: "one" },
    }),
  );
  await runner.launch({
    owner: `main/${conversation}`,
    conversation,
    execution,
    startKey: "k",
    generation: 1,
    epoch: 0,
    kind: "main_agent",
    image: "agent",
    env: {},
    secrets: [],
    tools: [],
    hosts: "any_public",
    files: { from: "none", siblings: {} },
    limits: { seconds: 1, memoryMb: 1, diskMb: 1, logMb: 1, cpu: 1 },
  });
  const status = () => updateStatus({ store, clock, backend: runner }, services, "status");
  expect(await status()).toEqual(["Chat with the main agent"]);
  expect(runner.executions.get(execution)?.facts.state).toBe("running");
  store.change((tx) => {
    const row = tx.table("conversations").get(conversation);
    if (row) tx.table("conversations").replace(row, { ...row, box });
  });
  await status();
  expect(runner.executions.get(execution)?.facts.state).toBe("over");
});
