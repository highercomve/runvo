import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Operations } from "@runvo/api";
import {
  type Action,
  id,
  type ProjectId,
  pipelineText,
  type Result,
  type RunEvent,
  webhookEndings,
} from "@runvo/core";
import { createStore, openStore, openVault } from "@runvo/db";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs, fakeStore } from "@runvo/fakes";
import { makeServices } from "@runvo/services";
import { runWebhooks } from "./webhooks";

const value = <T>(result: Result<T>) => {
  if (!result.ok) throw new Error(result.problems.map(({ text }) => text).join(" "));
  return result.value;
};

const local = {
  listener: "local" as const,
  address: "http://localhost:8080",
  port: 8080,
  hostname: "127.0.0.1",
};

const privateWeb = {
  listener: "private" as const,
  address: "https://runvo.example",
  port: 8081,
  hostname: "127.0.0.1",
};
setDefaultTimeout(90_000);

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function fixture({
  usePrivate = true,
  disk = false,
  resolveHost,
}: {
  usePrivate?: boolean;
  disk?: boolean;
  resolveHost?: (host: string) => Promise<string[]>;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "runvo-webhook-"));
  const file = join(root, "app.db");
  const clock = fakeClock();
  const webhooks = runWebhooks(usePrivate ? [local, privateWeb] : [local], resolveHost);
  const received: {
    raw: string;
    signature?: string | string[];
    method?: string;
    contentType?: string;
  }[] = [];
  let reply = 204;
  let held: ServerResponse | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({
      raw: Buffer.concat(chunks).toString(),
      signature: req.headers["x-runvo-signature"],
      method: req.method,
      contentType: req.headers["content-type"],
    });
    if (!reply) return req.socket.destroy();
    if (reply === -1) {
      held = res;
      return;
    }
    res.writeHead(reply, { location: "/redirect-must-stay-unused" });
    if (reply === 401) res.write("Only the receiver knows this");
    else res.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("The test receiver didn't bind.");
  const address = `http://127.0.0.1:${bound.port}/receive?q=${randomUUID()}`;
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  if (disk) createStore(file, undefined, 1024 * 1024);
  let store = disk ? openStore(file, undefined, 1024 * 1024) : fakeStore();
  const ports = { clock, webhooks, files: fakeFiles(), logs: fakeLogs(), backend: fakeBackend() };
  const open = () => makeServices({ ...ports, store, vault: value(openVault(store, root)) });
  let services = open();
  let worker: ReturnType<typeof services.runs.work> | undefined;
  cleanups.push(async () => {
    await worker?.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { cookie } = value(
    await services.people.open(
      { code: services.people.setUpCode() ?? "", password: randomUUID(), name: "Owner" },
      "local",
      "127.0.0.1",
    ),
  );
  const caller = value(services.people.callerOf({ cookie, write: false }, "local"));
  const visitor = { caller, session: cookie, listener: "local" as const, address: "127.0.0.1" };
  const call = <A extends Action>(
    action: A,
    input: Operations[A]["in"],
    request = id<"request">().parse(clock.newId()),
  ) => services.door.handle(visitor, action, input, request);
  const { id: project } = value(await call("project.save", { name: "Release" }));
  const list = async () => value(await call("notification.webhook_list", { project })).addresses;
  const defaults = {
    project,
    address,
    name: "Monitor",
    ownNetwork: true,
    pipelines: "all" as const,
    endings: [...webhookEndings],
    waits: true,
    sign: false,
  };
  const save = async (changes: Partial<Operations["notification.webhook_save"]["in"]> = {}) => {
    const created = value(await call("notification.webhook_save", { ...defaults, ...changes }));
    const row = (await list()).at(-1);
    if (!row) throw new Error("Address missing after save.");
    return { ...row, ...created };
  };

  function pipeline(step: string, name = "Build", forProject: ProjectId = project, settings = "") {
    const compiled = value(
      pipelineText.compile(
        value(
          pipelineText.read(
            `version: 1\nname: ${name}\n${settings}steps:\n  - { id: build, ${step} }\n`,
          ),
        ),
      ),
    );
    const pipeline = id<"pipeline">().parse(clock.newId());
    store.change((tx) =>
      tx.table("pipelines").add({ id: pipeline, project: forProject, name, on: true, version: 1 }),
    );
    return {
      pipeline,
      launch() {
        const run = store.change((tx) => {
          const startKey = clock.newId();
          const origin = { starter: "owner" as const, code: { none: true as const }, text: [] };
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
            {
              pipeline,
              inputs: {},
              by: caller.actor,
              startKey,
              origin,
              tapped: true,
            },
            compiled,
            "trusted",
          );
          value(services.runs.apply(tx, run, { is: "time" }));
          return run;
        });
        const attempt = store.read((tx) => tx.table("runs").get(run)?.facts.attempts[0]?.id);
        if (!attempt) throw new Error("No attempt.");
        return { run, attempt };
      },
    };
  }

  const apply = (run: ReturnType<ReturnType<typeof pipeline>["launch"]>["run"], event: RunEvent) =>
    store.change((tx) => value(services.runs.apply(tx, run, event)));

  const standby = async () => {
    await worker?.stop();
    store.change((tx) =>
      tx.table("settings").add({
        id: "standby",
        value: { backupAt: clock.now(), originals: ["other"], interrupted: 0 },
      }),
    );
    services = open();
  };
  return {
    call,
    project,
    clock,
    save,
    list,
    address,
    defaults,
    pipeline,
    apply,
    standby,
    received,
    get services() {
      return services;
    },
    get store() {
      return store;
    },
    response(status: number) {
      reply = status;
    },
    finishResponse(status: number) {
      if (!held) throw new Error("Receiver has no open response.");
      held.writeHead(status).end();
    },
    work() {
      worker = services.runs.work();
    },
    async stopWork() {
      await worker?.stop();
      worker = undefined;
    },
    async restart(between: (file: string) => Promise<void>) {
      await worker?.stop();
      worker = undefined;
      store.close();
      try {
        await between(file);
      } finally {
        store = openStore(file, undefined, 1024 * 1024);
        services = open();
      }
    },
    async saw(count: number) {
      for (let spin = 0; spin < 100 && received.length < count; spin++) {
        await Bun.sleep(10);
        clock.pass(10);
      }
      expect(received).toHaveLength(count);
    },
    async last() {
      for (let spin = 0; spin < 100; spin++) {
        const found = (await list())[0]?.last;
        if (found) return found;
        await Bun.sleep(10);
      }
      throw new Error("Delivery result missing.");
    },
    filesContain(text: string) {
      return [file, `${file}-wal`].some((path) => readFileSync(path).includes(text));
    },
  };
}

test("the owner can save five sealed addresses, see only the mask and signature once, and manage them through audited actions", async () => {
  const f = await fixture({ usePrivate: false, disk: true });
  const request = id<"request">().parse(f.clock.newId());
  const settings = {
    ...f.defaults,
    address: f.address.replace("127.0.0.1", "localhost"),
    sign: true,
  };
  const [first, duplicate] = await Promise.all([
    f.call("notification.webhook_save", settings, request),
    f.call("notification.webhook_save", settings, request),
  ]);
  const { signingSecret } = value(first);
  if (!signingSecret) throw new Error("Signing secret missing.");
  expect(value(duplicate)).toEqual({});
  expect(value(await f.call("notification.webhook_save", settings, request))).toEqual({});
  const row = (await f.list())[0];
  if (!row) throw new Error("Address missing.");
  expect(row).toEqual({
    id: row.id,
    host: new URL(settings.address).host,
    lastFour: f.address.slice(-4),
    ownNetwork: true,
    sign: true,
    name: "Monitor",
    pipelines: "all",
    endings: [...webhookEndings],
    waits: true,
    on: true,
  });
  expect(f.filesContain(settings.address)).toBe(false);
  expect(f.filesContain(new URL(f.address).search.slice(1))).toBe(false);
  expect(f.filesContain(signingSecret)).toBe(false);
  const { key } = value(
    await f.call("person.make_key", { name: "CLI", may: "read_and_run", projects: "all" }),
  );
  const caller = value(f.services.people.callerByKey(key, "local", "127.0.0.1"));
  const cli = { caller, listener: "local" as const, address: "127.0.0.1" };
  expect(
    (
      await f.services.door.handle(
        cli,
        "notification.webhook_save",
        settings,
        id<"request">().parse(f.clock.newId()),
      )
    ).ok,
  ).toBe(false);

  value(await f.call("notification.webhook_test", { project: f.project, id: row.id }));
  f.work();
  await f.saw(1);
  const sent = f.received[0];
  if (!sent) throw new Error("No delivery.");
  expect(sent.method).toBe("POST");
  expect(sent.contentType).toBe("application/json");
  expect(
    sent.signature ===
      `sha256=${createHmac("sha256", signingSecret).update(sent.raw).digest("hex")}`,
  ).toBe(true);
  expect(JSON.parse(sent.raw)).toEqual({
    id: expect.any(String),
    event: "test",
    run: null,
    pipeline: null,
    project: "Release",
    state: "test",
    at: expect.any(Number),
    url: `http://localhost:8080/projects/${f.project}`,
  });
  expect(await f.last()).toMatchObject({ status: 204, at: expect.any(Number) });
  for (let i = 0; i < 4; i++) await f.save({ name: `Monitor ${i + 2}` });
  expect((await f.call("notification.webhook_save", f.defaults)).ok).toBe(false);
  value(await f.call("notification.webhook_switch", { project: f.project, id: row.id, on: false }));
  expect((await f.call("notification.webhook_test", { project: f.project, id: row.id })).ok).toBe(
    false,
  );
  value(await f.call("notification.webhook_delete", { project: f.project, id: row.id }));
  expect(await f.list()).toHaveLength(4);
  const audit = value(await f.call("system.audit", {})).items;
  expect(audit.map((entry) => entry.action)).toEqual(
    expect.arrayContaining([
      "notification.webhook_save",
      "notification.webhook_switch",
      "notification.webhook_delete",
      "notification.webhook_test",
    ]),
  );
  expect(JSON.stringify(audit).includes(f.address)).toBe(false);
});

test("private, loopback, link-local and Runvo addresses are refused, including DNS names and IPv4-mapped IPv6", async () => {
  const transport = runWebhooks([local, privateWeb]);
  for (const url of [
    "https://localhost",
    "https://127.0.0.1",
    "https://10.2.3.4",
    "https://169.254.1.1",
    "https://[::ffff:127.0.0.1]",
    "https://[fe80::1]",
    "http://8.8.8.8",
  ]) {
    expect(await transport.valid(new URL(url), false)).toBe(false);
  }
  expect(await transport.valid(new URL("https://localhost:8443"), true)).toBe(true);
  expect(await transport.valid(new URL("http://8.8.8.8"), true)).toBe(false);
  expect(await transport.valid(new URL("http://localhost:0"), true)).toBe(false);
  for (const url of [
    "http://localhost:8080/api/live",
    "http://127.0.0.1:8080",
    "http://[::ffff:127.0.0.1]:8081",
    "https://runvo.example./runs/one",
  ]) {
    expect(await transport.valid(new URL(url), true)).toBe(false);
  }
  const f = await fixture();
  expect(
    (
      await f.call("notification.webhook_save", {
        ...f.defaults,
        address: f.address.replace("http://127.0.0.1", "https://localhost"),
        ownNetwork: false,
      })
    ).ok,
  ).toBe(false);
  const status = await transport.send(
    new URL(f.address.replace("http://127.0.0.1", "https://localhost")),
    false,
    {
      id: f.clock.newId(),
      event: "test",
      run: null,
      pipeline: null,
      project: "Release",
      state: "test",
      at: f.clock.now(),
    },
    f.project,
    undefined,
    () => true,
  );
  expect(status).toBe("blocked");
  expect(f.received).toHaveLength(0);
});

test("network errors, 429 and 5xx use the five retry delays with a stable id and stop after the sixth attempt", async () => {
  const f = await fixture();
  const { id: address } = await f.save();
  const waits = [10_000, 60_000, 300_000, 1_800_000, 7_200_000];
  const statuses = [0, 429, 503, 500, 429, 503];
  f.response(0);
  value(await f.call("notification.webhook_test", { project: f.project, id: address }));
  f.work();
  for (const [i, status] of statuses.entries()) {
    await f.saw(i + 1);
    const expected = status || "no_answer";
    for (let spin = 0; spin < 100; spin++) {
      const result = await f.last();
      if (result.status === expected) break;
      await Bun.sleep(10);
    }
    const result = await f.last();
    expect(result.status).toBe(expected);
    const delay = waits[i];
    if (delay === undefined) {
      expect(result.retryAt).toBeUndefined();
      break;
    }
    expect(result.retryAt).toBe(result.at + delay);
    f.response(statuses[i + 1] ?? 204);
    f.clock.pass(delay - 1000);
    await Bun.sleep(15);
    expect(f.received).toHaveLength(i + 1);
    f.clock.pass(1000);
  }
  f.clock.pass(7_200_000);
  await Bun.sleep(30);
  expect(f.received).toHaveLength(6);
  expect(new Set(f.received.map(({ raw }) => raw)).size).toBe(1);
});

test("a retry uses the checked address after a different address for the same name fails", async () => {
  let lookups = 0;
  const f = await fixture({
    async resolveHost(host) {
      expect(host).toBe("receiver.invalid");
      lookups++;
      return ["127.0.0.0", "127.0.0.1"];
    },
  });
  const row = await f.save({ address: f.address.replace("127.0.0.1", "receiver.invalid") });
  value(await f.call("notification.webhook_test", { project: f.project, id: row.id }));
  f.work();
  expect(await f.last()).toMatchObject({ status: "no_answer", retryAt: expect.any(Number) });
  expect(f.received).toHaveLength(0);
  f.clock.pass(10_000);
  await f.saw(1);
  expect(lookups).toBe(3);
});

test("a different DNS name for Runvo's advertised address is refused", async () => {
  const transport = runWebhooks([local, privateWeb], async () => ["192.168.23.5"]);
  expect(await transport.valid(new URL("https://a-different-name.invalid/receiver"), true)).toBe(
    false,
  );
});

test("editing filters and names preserves an in-flight result and its scheduled retry", async () => {
  const f = await fixture();
  const row = await f.save({ waits: false });
  const { address: _, ...settings } = f.defaults;
  const p = f.pipeline("type: script, run: 'exit 1', image: alpine");
  const first = p.launch();
  f.apply(first.run, { is: "refused", attempt: first.attempt, reason: "Failed", again: false });
  f.response(-1);
  f.work();
  await f.saw(1);
  value(
    await f.call("notification.webhook_save", {
      ...settings,
      id: row.id,
      name: "Renamed",
      waits: false,
      endings: ["stopped"],
    }),
  );
  f.finishResponse(503);
  const last = await f.last();
  expect(last).toMatchObject({ status: 503, retryAt: expect.any(Number) });
  value(
    await f.call("notification.webhook_save", {
      ...settings,
      id: row.id,
      name: "Renamed again",
      waits: false,
      endings: ["stopped"],
    }),
  );
  expect((await f.list())[0]?.last).toEqual(last);
  const second = p.launch();
  f.apply(second.run, {
    is: "refused",
    attempt: second.attempt,
    reason: "Failed again",
    again: false,
  });
  f.response(204);
  f.clock.pass(10_000);
  await f.saw(2);
  expect(f.received[1]?.raw).toBe(f.received[0]?.raw);
});

test("an unrecoverable restored address asks the owner to enter it again", async () => {
  const f = await fixture();
  const row = await f.save();
  f.store.change((tx) => {
    const table = tx.table("projects");
    const project = table.get(f.project);
    if (!project?.webhooks) throw new Error("Address missing.");
    table.replace(project, {
      ...project,
      webhooks: project.webhooks.map((entry) => ({ ...entry, on: false, sealed: "" })),
    });
  });
  const { address: _, ...settings } = f.defaults;
  const result = await f.call("notification.webhook_save", { ...settings, id: row.id });
  expect(result).toMatchObject({
    ok: false,
    problems: [{ text: "Runvo can't open this address. Enter it again." }],
  });
  await f.save({ id: row.id });
});

test("continuing past a last failed step announces success once even when another run holds the key", async () => {
  const f = await fixture();
  await f.save({ endings: ["succeeded"], waits: false });
  const p = f.pipeline(
    "type: script, run: 'exit 1', image: alpine",
    "Build",
    f.project,
    "concurrency: { key: shared, on_conflict: queue }\n",
  );
  const first = p.launch();
  f.apply(first.run, { is: "refused", attempt: first.attempt, reason: "Failed", again: false });
  const holder = p.launch();
  const before = value(await f.call("run.get", { id: first.run }));
  value(
    await f.call("run.press", {
      id: first.run,
      step: "build",
      button: "continue_anyway",
      basis: before.basis,
    }),
  );
  f.apply(holder.run, { is: "refused", attempt: holder.attempt, reason: "Failed", again: false });
  f.work();
  await f.saw(1);
  await f.last();
  f.clock.pass(60_000);
  await Bun.sleep(30);
  expect(f.received.map(({ raw }) => JSON.parse(raw))).toEqual([
    expect.objectContaining({ run: first.run, state: "succeeded" }),
  ]);
});

test("an approval announces a wait while an automatic quota pause does not", async () => {
  const f = await fixture();
  await f.save({ endings: [], waits: true });
  f.store.change((tx) =>
    tx
      .table("logins")
      .add({ id: id<"login">().parse(f.clock.newId()), agent: "claude", folder: "test-login" }),
  );
  const agent = f
    .pipeline("type: agent, agent: claude, prompt: Review the result", "Agent")
    .launch();
  const attempt = () => f.store.read((tx) => tx.table("runs").get(agent.run)?.facts.attempts[0]);
  const launchVersion = attempt()?.launchVersion;
  if (launchVersion === undefined) throw new Error("Agent did not launch.");
  f.apply(agent.run, {
    is: "agent",
    attempt: agent.attempt,
    launchVersion,
    event: { is: "spool", event: { is: "ready", number: 1, at: 0, session: "saved" } },
  });
  const message = attempt()?.agent?.command?.wire.id;
  if (!message) throw new Error("Agent prompt missing.");
  f.apply(agent.run, {
    is: "agent",
    attempt: agent.attempt,
    launchVersion,
    event: { is: "spool", event: { is: "turn_began", number: 2, at: 0, turn: 1, message } },
  });
  f.apply(agent.run, {
    is: "agent",
    attempt: agent.attempt,
    launchVersion,
    event: {
      is: "spool",
      event: {
        is: "turn_ended",
        number: 3,
        at: 0,
        turn: 1,
        how: "quota",
        calls: { total: 1, open: [], failed: [] },
        until: f.clock.now() + 900_000,
      },
    },
  });
  const approval = f.pipeline('type: approval, message: "Please review"').launch();
  expect(value(await f.call("run.get", { id: agent.run })).state).toBe("waiting");
  f.work();
  await f.saw(1);
  await f.last();
  expect(f.received.map(({ raw }) => JSON.parse(raw))).toEqual([
    expect.objectContaining({ run: approval.run, event: "run_waits" }),
  ]);
});

test.each([302, 401])("an HTTP %i is final and only its status is saved", async (status) => {
  const f = await fixture();
  const row = await f.save();
  f.response(status);
  value(await f.call("notification.webhook_test", { project: f.project, id: row.id }));
  f.work();
  await f.saw(1);
  expect(await f.last()).toEqual({ at: expect.any(Number), status });
  f.clock.pass(7_200_000);
  await Bun.sleep(20);
  expect(f.received).toHaveLength(1);
});

test("pipeline and ending filters allow waiting and success through, and Stop everything still tells the stopped ending", async () => {
  const f = await fixture();
  const chosen = f.pipeline('type: approval, message: "Only for the app"');
  const excluded = f.pipeline('type: approval, message: "Other"', "Other");
  const failed = f.pipeline("type: script, run: 'exit 1', image: alpine", "Fail");
  const row = await f.save({
    pipelines: [chosen.pipeline, failed.pipeline],
    endings: ["succeeded", "stopped"],
  });
  const one = chosen.launch();
  excluded.launch();
  const bad = failed.launch();
  f.apply(bad.run, { is: "refused", attempt: bad.attempt, reason: "Private reason", again: false });
  f.apply(one.run, {
    is: "approval_decided",
    attempt: one.attempt,
    approve: true,
    by: { service: "app", id: "test" },
  });
  const stopped = chosen.launch();
  value(await f.call("system.stop_everything", {}));
  f.work();
  await f.saw(4);
  const messages = f.received.map(({ raw }) => JSON.parse(raw));
  expect(messages).toContainEqual({
    id: expect.any(String),
    event: "run_ended",
    run: one.run,
    pipeline: "Build",
    project: "Release",
    state: "succeeded",
    at: expect.any(Number),
    url: `https://runvo.example/runs/${one.run}`,
  });
  expect(messages.map(({ run, state }) => [run, state])).toEqual(
    expect.arrayContaining([
      [one.run, "waiting"],
      [stopped.run, "waiting"],
      [stopped.run, "stopped"],
    ]),
  );
  expect(f.received.every(({ signature }) => signature === undefined)).toBe(true);
  value(await f.call("notification.webhook_switch", { project: f.project, id: row.id, on: false }));
  expect((await f.list())[0]?.on).toBe(false);
});

test("failed and unclear endings are distinct", async () => {
  const f = await fixture();
  await f.save({ waits: false });
  const pipeline = f.pipeline("type: script, run: 'exit 1', image: alpine");
  const failed = pipeline.launch();
  f.apply(failed.run, {
    is: "refused",
    attempt: failed.attempt,
    reason: "Private reason",
    again: false,
  });
  const unclear = pipeline.launch();
  f.apply(unclear.run, { is: "started", attempt: unclear.attempt });
  f.apply(unclear.run, { is: "ended", attempt: unclear.attempt, ending: { known: false } });
  f.work();
  await f.saw(2);
  expect(f.received.map(({ raw }) => JSON.parse(raw).state).sort()).toEqual(["failed", "unclear"]);
});

test("a saved delivery waits through a lock, and standby or switching an address off prevents sending", async () => {
  let lookups = 0;
  const f = await fixture({
    async resolveHost() {
      lookups++;
      return ["127.0.0.1"];
    },
  });
  const row = await f.save();
  const input = { project: f.project, id: row.id };
  value(await f.call("notification.webhook_test", input));
  f.store.change((tx) => tx.table("settings").add({ id: "locked", value: "Locked for backup" }));
  f.work();
  f.clock.pass(5000);
  await Bun.sleep(25);
  expect(f.received).toHaveLength(0);
  f.store.change((tx) => tx.table("settings").remove("locked"));
  f.clock.pass(60_000);
  await f.saw(1);
  f.response(429);
  value(await f.call("notification.webhook_test", input));
  await f.saw(2);
  value(await f.call("notification.webhook_switch", { ...input, on: false }));
  value(await f.call("notification.webhook_switch", { ...input, on: true }));
  f.clock.pass(60_000);
  await Bun.sleep(25);
  expect(f.received).toHaveLength(2);
  await f.stopWork();
  value(await f.call("notification.webhook_test", input));
  await f.standby();
  const ending = f.pipeline('type: approval, message: "Wait"').launch();
  f.apply(ending.run, {
    is: "approval_decided",
    attempt: ending.attempt,
    approve: true,
    by: { service: "app", id: "test" },
  });
  const queued = f.store.change((tx) => {
    const events: string[] = [];
    const now = f.clock.now();
    const taken = [];
    for (let job = tx.jobs.take(now, 60); job; job = tx.jobs.take(now, 60)) {
      taken.push(job);
      if (job.job.do === "webhook") events.push(job.job.message.event);
    }
    for (const job of taken) tx.jobs.again(job.id, job.lease, now);
    return events;
  });
  expect(queued).toEqual(["test"]);
  const beforeStandby = lookups;
  f.work();
  f.clock.pass(60_000);
  await Bun.sleep(40);
  expect(f.received).toHaveLength(2);
  expect(lookups).toBe(beforeStandby);
  expect((await f.call("notification.webhook_test", input)).ok).toBe(false);
  expect((await f.call("notification.webhook_switch", { ...input, on: true })).ok).toBe(false);
  const created = await f.save({ name: "Standby" });
  expect(created.on).toBe(false);
  value(await f.call("system.go_live", { confirmOriginalOff: true }));
  expect((await f.list()).find((row) => row.id === created.id)?.on).toBe(false);
  const restored = { project: f.project, id: created.id };
  expect((await f.call("notification.webhook_test", restored)).ok).toBe(false);
  value(await f.call("notification.webhook_switch", { ...restored, on: true }));
  f.response(204);
  value(await f.call("notification.webhook_test", restored));
  await f.saw(3);
});

test("entering standby during address lookup cancels the delivery without a later try", async () => {
  let duringLookup = () => {};
  const f = await fixture({
    async resolveHost() {
      duringLookup();
      return ["127.0.0.1"];
    },
  });
  const row = await f.save({ address: f.address.replace("127.0.0.1", "receiver.invalid") });
  value(await f.call("notification.webhook_test", { project: f.project, id: row.id }));
  let lookedUp = false;
  duringLookup = () => {
    f.store.change((tx) =>
      tx.table("settings").add({
        id: "standby",
        value: { backupAt: f.clock.now(), originals: ["other"], interrupted: 0 },
      }),
    );
    lookedUp = true;
  };
  f.work();
  for (let spin = 0; spin < 100 && !lookedUp; spin++) await Bun.sleep(10);
  expect(lookedUp).toBe(true);
  await Bun.sleep(25);
  await f.stopWork();
  expect(f.received).toHaveLength(0);
  const queued = f.store.change((tx) => {
    const jobs: string[] = [];
    for (
      let job = tx.jobs.take(f.clock.now() + 7_200_000, 60);
      job;
      job = tx.jobs.take(f.clock.now() + 7_200_000, 60)
    ) {
      jobs.push(job.job.do);
      tx.jobs.done(job.id, job.lease);
    }
    return jobs;
  });
  expect(queued).not.toContain("webhook");
});

test("the receiver has ten seconds even if it leaves the connection open", async () => {
  const f = await fixture();
  f.response(-1);
  const transport = runWebhooks([local]);
  const before = performance.now();
  const result = await transport.send(
    new URL(f.address),
    true,
    {
      id: f.clock.newId(),
      event: "test",
      run: null,
      pipeline: null,
      project: "Release",
      state: "test",
      at: f.clock.now(),
    },
    f.project,
    undefined,
    () => true,
  );
  const elapsed = performance.now() - before;
  expect(result).toBe("no_answer");
  expect(f.received).toHaveLength(1);
  expect(elapsed).toBeGreaterThanOrEqual(9900);
  expect(elapsed).toBeLessThan(12_000);
});

test("a process killed at the run commit leaves one webhook for the next process", async () => {
  const f = await fixture({ disk: true });
  await f.save({ waits: false });
  const { run } = f.pipeline('type: approval, message: "Wait"').launch();
  await f.restart(async (file) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { onPoint } from "@runvo/core";
      import { openStore } from "@runvo/db";
      import { fakeBackend, fakeFiles, fakeLogs } from "@runvo/fakes";
      import { makeServices } from "@runvo/services";
      import { realClock } from "./clock";
      const [file, run] = process.argv.slice(1);
      const store = openStore(file, undefined, 1024 * 1024);
      const services = makeServices({ store, clock: realClock, files: fakeFiles(), logs: fakeLogs(), backend: fakeBackend() });
      onPoint((point) => { if (point === "server.event_saved") process.kill(process.pid, "SIGKILL"); });
      store.change((tx) => {
        const row = tx.table("runs").get(run);
        if (!row) throw new Error("Run missing.");
        const result = services.runs.apply(tx, run, { is: "tap", button: "stop_run", by: row.by, basis: row.facts.basis });
        if (!result.ok) throw new Error("Run did not stop.");
      });
    `,
        file,
        run,
      ],
      { cwd: import.meta.dir, stdout: "ignore", stderr: "inherit" },
    );
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
  });
  f.work();
  await f.saw(1);
  expect(JSON.parse(f.received[0]?.raw ?? "{}")).toMatchObject({
    id: expect.any(String),
    event: "run_ended",
    state: "stopped",
    run,
  });
  f.clock.pass(7_200_000);
  await Bun.sleep(25);
  expect(f.received).toHaveLength(1);
});
