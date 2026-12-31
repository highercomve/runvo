import { expect, setDefaultTimeout, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestId, Result } from "@runvo/core";
import {
  createBackup,
  createStore,
  openStore,
  openVault,
  prepareRestoredStore,
  verifyBackup,
} from "@runvo/db";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs } from "@runvo/fakes";
import { makeServices } from "@runvo/services";
import { realClock } from "./clock";
import { serveHooks } from "./hooks";

setDefaultTimeout(20_000);

const host = "127.0.0.1";
const req = (name: string) => name as RequestId;

const yaml = `version: 1
name: Incoming build
inputs:
  title: { type: string, required: true }
  count: { type: number, default: 3 }
steps:
  - id: build
    type: script
    image: alpine:3
    run: echo "$TITLE"
    env:
      TITLE: '\${{ inputs.title }}'
`;

const value = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(result.problems[0]?.text ?? "Action failed.");
  return result.value;
};

async function usingServer(work: (world: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "runvo-http-"));
  try {
    const world = await fixture(root);
    try {
      await work(world);
    } finally {
      world.server.stop();
      world.store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function fixture(root: string) {
  const db = join(root, "app.db");
  const keys = join(root, "keys");
  mkdirSync(keys, { mode: 0o700 });
  createStore(db, "http-original", 0);
  const store = openStore(db, "http-original", 0);
  const clock = { ...fakeClock(), secret: realClock.secret };
  const vault = value(openVault(store, keys));
  const backend = fakeBackend();
  const ports = {
    store,
    clock,
    vault,
    backend,
    files: fakeFiles(),
    logs: fakeLogs(),
    hooksAddress: "http://localhost:8082",
  };
  const services = makeServices(ports);
  const code = services.people.setUpCode();
  const opened = value(
    await services.people.open({ code, name: "Owner", password: clock.secret() }, "local", host),
  );
  const who = value(services.people.callerOf({ cookie: opened.cookie, write: false }, "local"));
  const visitor = {
    caller: who,
    address: host,
    listener: "local" as const,
    session: opened.cookie,
  };
  const project = value(
    await services.projects["project.save"](who, { name: "Builds" }, req("project")),
  ).id;
  const pipeline = value(
    await services.pipelines["pipeline.save"](who, { project, yaml }, req("pipeline")),
  ).id;
  const server = await serveHooks(services.triggers, clock, { hostname: host, port: 0 });
  const save = (settings: Record<string, unknown>, pipelineId = pipeline) =>
    services.door
      .handle(
        visitor,
        "trigger.save",
        {
          pipeline: pipelineId,
          kind: "http",
          on: true,
          settings: { name: "Build from a call", ...settings },
        },
        req(clock.newId()),
      )
      .then(value);

  const send = (
    trigger: string,
    headers: Record<string, string>,
    body = '{"title":"Build"}',
    port = server.port,
  ) =>
    fetch(`http://${host}:${port}/hooks/${trigger}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });

  const calls = () =>
    services.triggers["trigger.list"](who, { pipeline, kind: "http" }, req("list")).then(value);
  const row = (start: string) => store.read((tx) => tx.table("start_requests").get(start));
  return {
    server,
    store,
    services,
    ports,
    clock,
    db,
    keys,
    root,
    who,
    visitor,
    project,
    pipeline,
    save,
    send,
    calls,
    row,
  };
}

async function accepted(response: Response) {
  expect(response.status).toBe(202);
  const body: { id: string } = await response.json();
  return body.id;
}

function bearer(token: string | undefined) {
  if (!token) throw new Error("Expected a one-time token.");
  return { authorization: `Bearer ${token}` };
}

test("20 simultaneous deliveries with one key make one run; calls without a key make separate runs", () =>
  usingServer(async (w) => {
    const trigger = await w.save({ outside: false });
    const proof = bearer(trigger.credential);
    const key = w.clock.newId();
    const replies = await Promise.all(
      Array.from({ length: 20 }, () =>
        w.send(trigger.id, { ...proof, "idempotency-key": key }).then(accepted),
      ),
    );
    expect(new Set(replies).size).toBe(1);
    const [start] = replies;
    if (!start) throw new Error("Missing start.");
    expect(w.row(start)?.state).toBe("pending");
    const worker = w.services.runs.work();
    try {
      for (let i = 0; i < 15 && !w.row(start)?.run; i++) {
        w.clock.pass(500);
        await Bun.sleep(1);
      }
      expect(w.row(start)?.state).toBe("started");
      expect(w.store.read((tx) => tx.table("runs").find())).toHaveLength(1);
      const first = await accepted(await w.send(trigger.id, proof));
      const second = await accepted(await w.send(trigger.id, { ...proof, "idempotency-key": "" }));
      const third = await accepted(await w.send(trigger.id, { ...proof, "idempotency-key": "" }));
      expect(third).not.toBe(second);
      expect(first).not.toBe(second);
      for (let i = 0; i < 15 && !w.row(third)?.run; i++) {
        w.clock.pass(500);
        await Bun.sleep(1);
      }
      expect(w.store.read((tx) => tx.table("runs").find())).toHaveLength(4);
    } finally {
      await worker.stop();
    }
  }));

test("proof, disabled and missing triggers share one refusal; the hooks port has no app routes", () =>
  usingServer(async (w) => {
    const t = await w.save({});
    const proof = bearer(t.credential);
    const wrong = await w.send(t.id, { ...bearer(realClock.secret()), cookie: "ignored=1" });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.has("set-cookie")).toBe(false);
    const text = await wrong.text();
    expect(
      (await w.services.triggers["trigger.switch"](w.who, { id: t.id, on: false }, req("off"))).ok,
    ).toBe(true);
    for (const target of [t.id, w.clock.newId(), "unknown"]) {
      const reply = await w.send(target, proof);
      expect(reply.status).toBe(401);
      expect(await reply.text()).toBe(text);
    }
    for (const path of ["/", "/api/person.me", "/answer/anything", "/hooks", `/hooks/${t.id}`]) {
      const reply = await fetch(`http://${host}:${w.server.port}${path}`, {
        headers: { ...proof, cookie: "ignored=1" },
      });
      expect(reply.status).toBe(404);
      expect(reply.headers.has("set-cookie")).toBe(false);
      expect(await reply.text()).toBe("Not found.");
    }
  }));

test("raw HMAC proof, rotation, one-time credential and masking in the SQLite database and WAL", () =>
  usingServer(async (w) => {
    const settings = { name: "Signed build", proof: "hmac", paths: { title: "issue.title" } };
    const operation = { pipeline: w.pipeline, kind: "http" as const, on: true, settings };
    const make = () => w.services.door.handle(w.visitor, "trigger.save", operation, req("once"));
    const [initial, repeat] = await Promise.all([make(), make()]);
    const first = value(initial);
    const secret = first.credential;
    if (!secret) throw new Error("Missing signing secret.");
    expect(repeat.ok).toBe(false);
    expect((await make()).ok).toBe(false);
    const confidential = w.clock.secret();
    value(
      await w.services.connections["secret.save"](
        w.who,
        { project: w.project, name: "CONFIDENTIAL", value: confidential },
        req("secret"),
      ),
    );
    const body = ` { "issue" : { "title" : "${confidential}" }, "other": "${secret}" }\n`;
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const proof = { "x-runvo-signature": `sha256=${signature}` };
    expect((await w.send(first.id, proof, body.trim())).status).toBe(401);
    const start = await accepted(await w.send(first.id, { ...proof, ...bearer(secret) }, body));
    w.services.triggers.dispatchHttp(start);
    expect(w.row(start)).toMatchObject({
      state: "refused",
      problem: 'Input "title" contains a credential and cannot be saved.',
    });
    expect(w.row(start)?.inputs).toEqual({});
    const next = value(
      await w.services.door.handle(
        w.visitor,
        "trigger.save",
        { ...operation, id: first.id, settings: { ...settings, rotate: true } },
        req("rotate"),
      ),
    );
    const rotated = next.credential;
    if (!rotated) throw new Error("Missing replacement secret.");
    expect(rotated === secret).toBe(false);
    expect((await w.send(first.id, proof, body)).status).toBe(401);
    const list = JSON.stringify(await w.calls());
    for (const sensitive of [
      secret,
      rotated,
      confidential,
      signature,
      bearer(secret).authorization,
    ]) {
      expect(list.includes(sensitive)).toBe(false);
      for (const file of [w.db, `${w.db}-wal`])
        if (existsSync(file)) expect(readFileSync(file).includes(sensitive)).toBe(false);
    }
    expect(list.includes('"credential":')).toBe(false);
    expect(w.store.read((tx) => tx.table("trigger_events").get(start)?.payload)).toBeDefined();
    w.clock.pass(14 * 24 * 60 * 60_000);
    w.services.triggers.expireHttp(start);
    expect(w.store.read((tx) => tx.table("trigger_events").get(start))).toBeUndefined();
  }));

test("maps only own JSON fields, keeps text literal, and refuses missing or wrong inputs", () =>
  usingServer(async (w) => {
    const t = await w.save({ paths: { title: "issue.title" } });
    const proof = bearer(t.credential);
    const literal = `\${{ inputs.count }} ' ; echo changed`;
    const start = await accepted(
      await w.send(
        t.id,
        proof,
        JSON.stringify({
          issue: { title: literal },
          starter: "owner",
          trust: "trusted",
          ref: "fork",
        }),
      ),
    );
    w.services.triggers.dispatchHttp(start);
    expect(w.row(start)).toMatchObject({
      state: "held",
      reason: "The text includes content from a stranger.",
      inputs: { title: literal, count: 3 },
    });
    expect(
      (
        await w.services.starts["start.release"](
          w.who,
          { ids: [start], start: true },
          req("release"),
        )
      ).ok,
    ).toBe(false);
    expect(w.store.read((tx) => tx.table("runs").find())).toHaveLength(0);
    expect(
      (
        await w.services.starts["start.release"](
          w.who,
          { ids: [start], start: false },
          req("discard"),
        )
      ).ok,
    ).toBe(true);
    expect(w.row(start)).toMatchObject({ state: "refused", problem: "Discarded." });
    value(
      await w.services.system["system.pause"](
        w.who,
        { on: true, project: w.project },
        req("pause-invalid"),
      ),
    );
    for (const [body, text] of [
      ["[1]", "JSON object"],
      ['{"issue":{}}', "title"],
      ['{"issue":{"title":4}}', "needs a string"],
      ['{"issue":{"title":"right"},"count":"4"}', "needs a number"],
    ]) {
      const refused = await accepted(await w.send(t.id, proof, body));
      w.services.triggers.dispatchHttp(refused);
      expect(w.row(refused)?.state).toBe("refused");
      expect(w.row(refused)?.problem).toContain(text);
    }
    w.clock.pass(15 * 24 * 60 * 60_000);
    w.services.triggers.expireHttp(start);
    expect(w.row(start)).toMatchObject({ state: "refused", problem: "Discarded." });
    expect(w.row(start)?.inputs).toEqual({});
  }));

test("checks repository trust on the server and takes no ref or repository choice from the body", () =>
  usingServer(async (w) => {
    const pipeline = value(
      await w.services.pipelines["pipeline.save"](
        w.who,
        {
          project: w.project,
          yaml: `${yaml}workspace: { connection: public, repo: "https://git.example.com/owner/site", ref: main }\n`,
        },
        req("repo"),
      ),
    ).id;
    const t = await w.save({ outside: false }, pipeline);
    const start = await accepted(
      await w.send(
        t.id,
        bearer(t.credential),
        '{"title":"Hello","repo":"https://example.com","ref":"forged","trust":"trusted","onBranch":true}',
      ),
    );
    w.services.triggers.dispatchHttp(start);
    expect(w.row(start)).toMatchObject({
      state: "checking",
      origin: { starter: "authenticated" },
      repo: "https://git.example.com/owner/site",
      ref: "main",
    });
    await w.services.starts.check(start);
    expect(w.row(start)).toMatchObject({
      state: "held",
      reason: "The repository isn't on the project's trusted list.",
    });
    value(
      await w.services.projects["project.trusted_repos.set"](
        w.who,
        { project: w.project, repos: ["https://git.example.com/owner/site"] },
        req("trusted"),
      ),
    );
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const launch = w.ports.backend.launch;
    let onBranch = false;
    w.ports.backend.launch = async (spec) => {
      const admitted = await launch(spec);
      if (spec.kind === "source_check")
        w.ports.backend.say(spec.execution, JSON.stringify({ commit, onBranch }));
      w.ports.backend.end(spec.execution, { success: true, output: "" });
      return admitted;
    };
    const fork = await accepted(await w.send(t.id, bearer(t.credential)));
    w.services.triggers.dispatchHttp(fork);
    await w.services.starts.check(fork);
    await w.services.starts.check(fork);
    expect(w.row(fork)).toMatchObject({
      state: "held",
      commit,
      reason: "The commit isn't on any branch of the repository.",
    });

    onBranch = true;
    const trusted = await accepted(await w.send(t.id, bearer(t.credential)));
    w.services.triggers.dispatchHttp(trusted);
    for (let i = 0; i < 4; i++) await w.services.starts.check(trusted);
    expect(w.row(trusted)).toMatchObject({
      state: "started",
      commit,
      origin: { code: { onBranch: true } },
    });
    expect(w.store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  }));

test("a pause at receipt is remembered; Stop everything cancels pending and held calls", () =>
  usingServer(async (w) => {
    const t = await w.save({ outside: false });
    const proof = bearer(t.credential);
    const pause = (on: boolean) =>
      w.services.system["system.pause"](w.who, { on, project: w.project }, req(w.clock.newId()));
    expect((await pause(true)).ok).toBe(true);
    const queued = await accepted(await w.send(t.id, proof, '{"title":"Wait for me"}'));
    w.clock.pass(10);
    expect((await pause(false)).ok).toBe(true);
    w.services.triggers.dispatchHttp(queued);
    expect(w.row(queued)).toMatchObject({
      state: "held",
      reason: "Runvo was paused.",
      inputs: { title: "Wait for me" },
    });
    expect(
      (await w.services.starts["start.release"](w.who, { ids: [queued], start: true }, req("tap")))
        .ok,
    ).toBe(true);
    expect(w.row(queued)?.state).toBe("started");
    const pending = await accepted(await w.send(t.id, proof));
    expect((await pause(true)).ok).toBe(true);
    const held = await accepted(await w.send(t.id, proof));
    w.services.triggers.dispatchHttp(held);
    expect((await w.services.system["system.stop_everything"](w.who, {}, req("stop"))).ok).toBe(
      true,
    );
    w.services.triggers.dispatchHttp(pending);
    for (const start of [pending, held])
      expect(w.row(start)).toMatchObject({ state: "refused", problem: "Stopped." });
    expect(w.store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  }));

test("restored HTTP triggers keep their configuration and refuse the original proof", () =>
  usingServer(async (w) => {
    const t = await w.save({});
    const start = await accepted(await w.send(t.id, bearer(t.credential)));
    const files = join(w.root, "files");
    const logs = join(w.root, "logs");
    mkdirSync(files);
    mkdirSync(logs);
    const backup = join(w.root, "backup.rvb");
    await createBackup({
      to: backup,
      snapshot: (to) => w.store.snapshot(to),
      filesDir: files,
      logsDir: logs,
    });
    const copy = join(w.root, "copy");
    const { manifest } = value(verifyBackup(backup, { allowUnsealed: true, extractTo: copy }));
    const database = join(copy, "app", "app.db");
    const keysDir = join(w.root, "new-keys");
    value(
      prepareRestoredStore({
        database,
        installation: "restored",
        keysDir,
        manifest,
        now: w.clock.now(),
      }),
    );
    const store = openStore(database, "restored", 0);
    const services = makeServices({ ...w.ports, store, vault: value(openVault(store, keysDir)) });
    const server = await serveHooks(services.triggers, w.clock, { hostname: host, port: 0 });
    try {
      const list = value(
        await services.triggers["trigger.list"](
          w.who,
          { pipeline: w.pipeline, kind: "http" },
          req("restore"),
        ),
      );
      expect(list.items[0]).toMatchObject({
        id: t.id,
        on: false,
        settings: t.settings,
        calls: [{ id: start, state: "refused" }],
      });
      expect((await w.send(t.id, bearer(t.credential), undefined, server.port)).status).toBe(401);
      expect(
        (await services.triggers["trigger.switch"](w.who, { id: t.id, on: true }, req("switch")))
          .ok,
      ).toBe(false);
    } finally {
      server.stop();
      store.close();
    }
  }));

test("a chunked body is cut off at 5 MB before the last chunk and before verification", async () => {
  let verified = 0;
  const server = await serveHooks(
    {
      hasHttp: () => false,
      http: () => {
        verified++;
        return undefined;
      },
    },
    realClock,
    { hostname: host, port: 0 },
  );
  const socket = connect(server.port, host);
  try {
    const reply = new Promise<string>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("data", (data) => resolve(String(data)));
    });
    socket.write(
      "POST /hooks/any HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n",
    );
    const bytes = 5 * 1024 * 1024 + 1;
    socket.write(`${bytes.toString(16)}\r\n`);
    socket.write(Buffer.alloc(bytes, 65));
    socket.write("\r\n");
    expect(await reply).toStartWith("HTTP/1.1 413");
    expect(verified).toBe(0);
  } finally {
    socket.destroy();
    server.stop();
  }
});

const firstHookId = "01900000-0000-7000-8000-000000000001";
const secondHookId = "01900000-0000-7000-8000-000000000002";
const knownHook = (id: string) => id === firstHookId || id === secondHookId;

function status(port: number, target: string, peer: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      { port, host, localAddress: peer, path: `/hooks/${target}`, method: "POST", agent: false },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    req.once("error", reject);
    req.end("{}");
  });
}

test("request budgets apply separately to sender and trigger, before verification", async () => {
  const clock = fakeClock();
  let verified = 0;
  const server = await serveHooks(
    {
      hasHttp: knownHook,
      http: () => {
        verified++;
        return undefined;
      },
    },
    clock,
    { hostname: host, port: 0 },
  );
  try {
    clock.pass(59_000);
    expect(await status(server.port, secondHookId, "127.0.0.2")).toBe(401);
    clock.pass(1_000);
    for (const peer of ["127.0.0.2", "127.0.0.3"]) {
      for (let i = 0; i < 120; i++) expect(await status(server.port, firstHookId, peer)).toBe(401);
      expect(await status(server.port, secondHookId, peer)).toBe(429);
    }
    expect(await status(server.port, firstHookId, "127.0.0.4")).toBe(429);
    for (let i = 0; i < 120; i++)
      expect(await status(server.port, secondHookId, "127.0.0.4")).toBe(401);
    expect(verified).toBe(361);
    clock.pass(60_000);
    expect(await status(server.port, firstHookId, "127.0.0.2")).toBe(401);
  } finally {
    server.stop();
  }
});

test("open uploads hit each trigger's cap and leave other triggers available", async () => {
  const server = await serveHooks({ hasHttp: knownHook, http: () => undefined }, realClock, {
    hostname: host,
    port: 0,
  });
  const sockets = Array.from({ length: 48 }, (_, i) =>
    connect({ host, port: server.port, localAddress: `127.0.0.${2 + Math.floor(i / 16)}` }),
  );
  try {
    await Promise.all(
      sockets.map(
        (socket) =>
          new Promise<void>((resolve, reject) => {
            socket.once("error", reject);
            socket.once("connect", () =>
              socket.write(
                `POST /hooks/${firstHookId} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\nx`,
                () => resolve(),
              ),
            );
          }),
      ),
    );
    await Bun.sleep(50);
    expect(await status(server.port, firstHookId, "127.0.0.5")).toBe(429);
    expect(await status(server.port, secondHookId, "127.0.0.5")).toBe(401);
    const held = Array.from({ length: 24 }, () =>
      connect({ host, port: server.port, localAddress: "127.0.0.6" }),
    );
    sockets.push(...held);
    await Promise.all(
      held.map(
        (socket) =>
          new Promise<void>((resolve, reject) => {
            socket.once("connect", () =>
              socket.write(
                `POST /hooks/${secondHookId} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\nx`,
                () => resolve(),
              ),
            );
            socket.once("error", reject);
          }),
      ),
    );
    await Bun.sleep(50);
    expect(await status(server.port, secondHookId, "127.0.0.6").catch(() => 429)).toBe(429);
    expect(await status(server.port, secondHookId, "127.0.0.5")).toBe(401);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.stop();
  }
});

test.each(["server.http_saved", "server.start_saved"])(
  "a real process kill at %s leaves one start and one run",
  async (point) => {
    const root = mkdtempSync(join(tmpdir(), "runvo-hook-crash-"));
    try {
      const original = await fixture(root);
      const trigger = await original.save({ outside: false });
      original.server.stop();
      original.store.close();
      const hookModule = new URL("./hooks.ts", import.meta.url).pathname;
      const clockModule = new URL("./clock.ts", import.meta.url).pathname;
      const proc = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
      import { onPoint } from "@runvo/core";
      import { openStore, openVault } from "@runvo/db";
      import { fakeBackend, fakeFiles, fakeLogs } from "@runvo/fakes";
      import { makeServices } from "@runvo/services";
      import { serveHooks } from ${JSON.stringify(hookModule)};
      import { realClock } from ${JSON.stringify(clockModule)};
      const [database, keys, point, at] = process.argv.slice(1);
      const store = openStore(database, "http-original", 0);
      const vault = openVault(store, keys);
      if (!vault.ok) process.exit(2);
      const clock = { ...realClock, now: () => Number(at) };
      const services = makeServices({ store, vault: vault.value, clock, backend: fakeBackend(), files: fakeFiles(), logs: fakeLogs() });
      onPoint((seen) => { if (seen === point) process.kill(process.pid, "SIGKILL"); });
      const server = await serveHooks(services.triggers, clock, { port: 0, hostname: "127.0.0.1" });
      services.runs.work();
      console.log(server.port);
    `,
          original.db,
          original.keys,
          point,
          String(original.clock.now()),
        ],
        { stdout: "pipe", stderr: "inherit", cwd: import.meta.dir },
      );
      const reader = proc.stdout.getReader();
      const key = { ...bearer(trigger.credential), "idempotency-key": original.clock.newId() };
      let before: string | undefined;
      try {
        const first = await reader.read();
        const port = Number(new TextDecoder().decode(first.value).trim());
        expect(port).toBeGreaterThan(0);
        const response = await original
          .send(trigger.id, key, undefined, port)
          .catch(() => undefined);
        if (point === "server.start_saved") {
          if (!response) throw new Error("The saved call was not acknowledged.");
          before = await accepted(response);
        }
        await proc.exited;
        expect(proc.signalCode).toBe("SIGKILL");
      } finally {
        await reader.cancel();
        if (proc.exitCode === null && !proc.signalCode) proc.kill();
        await proc.exited;
      }

      const store = openStore(original.db, "http-original", 0);
      original.clock.pass(20_000);
      const services = makeServices({
        ...original.ports,
        store,
        vault: value(openVault(store, original.keys)),
      });
      const server = await serveHooks(services.triggers, original.clock, {
        port: 0,
        hostname: host,
      });
      const worker = services.runs.work();
      try {
        const saved = store.read((tx) =>
          tx.table("start_requests").find({ httpTrigger: trigger.id }),
        );
        expect(saved).toHaveLength(1);
        const start = saved[0]?.id;
        if (!start) throw new Error("The original call was not saved.");
        if (before) expect(start).toBe(before);
        for (let i = 0; i < 25; i++) {
          original.clock.pass(500);
          await Bun.sleep(1);
        }
        expect(
          store.read((tx) => tx.table("start_requests").find({ httpTrigger: trigger.id })),
        ).toMatchObject([{ id: start, state: "started" }]);
        expect(store.read((tx) => tx.table("runs").find())).toHaveLength(1);
        expect(await accepted(await original.send(trigger.id, key, undefined, server.port))).toBe(
          start,
        );
        expect(store.read((tx) => tx.table("runs").find())).toHaveLength(1);
      } finally {
        await worker.stop();
        server.stop();
        store.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  20_000,
);

test("a paused workspace call checks again under a fresh runner key when released", () =>
  usingServer(async (w) => {
    const repo = "https://git.example.com/owner/site";
    const pipeline = value(
      await w.services.pipelines["pipeline.save"](
        w.who,
        {
          project: w.project,
          yaml: yaml + `workspace: { connection: public, repo: "${repo}", ref: main }\n`,
        },
        req("workspace"),
      ),
    ).id;
    value(
      await w.services.projects["project.trusted_repos.set"](
        w.who,
        { project: w.project, repos: [repo] },
        req("trust-repo"),
      ),
    );
    const outside = await w.save({}, pipeline);
    const inside = await w.save({ outside: false }, pipeline);
    const launch = w.ports.backend.launch;
    let checks = 0;
    w.ports.backend.launch = async (spec) => {
      const result = await launch(spec);
      if (result.admitted && (!result.facts || result.facts.execution === spec.execution)) {
        if (spec.kind === "source_check") {
          checks++;
          w.ports.backend.say(
            spec.execution,
            JSON.stringify({ commit: "0123456789abcdef0123456789abcdef01234567", onBranch: true }),
          );
        }
        w.ports.backend.end(spec.execution, { success: true, output: "" });
      }
      return result;
    };
    const outsideStart = await accepted(await w.send(outside.id, bearer(outside.credential)));
    w.services.triggers.dispatchHttp(outsideStart);
    await w.services.starts.check(outsideStart);
    expect(w.row(outsideStart)).toMatchObject({
      state: "held",
      reason: "The text includes content from a stranger.",
    });
    expect(checks).toBe(0);

    const start = await accepted(await w.send(inside.id, bearer(inside.credential)));
    w.services.triggers.dispatchHttp(start);
    await w.services.starts.check(start);
    value(
      await w.services.system["system.pause"](
        w.who,
        { on: true, project: w.project },
        req("hold-check"),
      ),
    );
    for (let i = 0; i < 3; i++) await w.services.starts.check(start);
    expect(w.row(start)).toMatchObject({ state: "held", reason: "Runvo was paused." });
    value(
      await w.services.system["system.pause"](
        w.who,
        { on: false, project: w.project },
        req("unpause-check"),
      ),
    );
    value(
      await w.services.starts["start.release"](
        w.who,
        { ids: [start], start: true },
        req("release-check"),
      ),
    );
    for (let i = 0; i < 4; i++) await w.services.starts.check(start);
    expect(w.services.system.locked()).toBeUndefined();
    expect(w.row(start)?.state).toBe("started");
    expect(checks).toBe(2);
    expect(w.store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  }));

test("held calls respect the current outside-content setting and expire with their inputs", () =>
  usingServer(async (w) => {
    const trigger = await w.save({ outside: false });
    value(
      await w.services.system["system.pause"](
        w.who,
        { on: true, project: w.project },
        req("pause"),
      ),
    );
    const start = await accepted(await w.send(trigger.id, bearer(trigger.credential)));
    w.services.triggers.dispatchHttp(start);
    value(
      await w.services.triggers["trigger.save"](
        w.who,
        {
          id: trigger.id,
          pipeline: w.pipeline,
          kind: "http",
          on: true,
          settings: { ...trigger.settings, outside: true },
        },
        req("outside"),
      ),
    );
    expect((await w.calls()).items[0]?.calls).toMatchObject([{ canStart: false }]);
    expect(
      (
        await w.services.starts["start.release"](
          w.who,
          { ids: [start], start: true },
          req("release"),
        )
      ).ok,
    ).toBe(false);
    w.clock.pass(15 * 24 * 60 * 60_000);
    w.services.triggers.expireHttp(start);
    expect(w.row(start)?.state).toBe("refused");
    expect(w.row(start)?.inputs).toEqual({});
    expect(w.store.read((tx) => tx.table("trigger_events").get(start))).toBeUndefined();
  }));

test("mapping uses original keys and refuses values that contain another web call's credential", () =>
  usingServer(async (w) => {
    const key = w.clock.secret();
    value(
      await w.services.connections["secret.save"](
        w.who,
        { project: w.project, name: "FIELD", value: key },
        req("secret-field"),
      ),
    );
    const trigger = await w.save({ paths: { title: key } });
    const other = await w.save({ proof: "hmac" });
    const proof = bearer(trigger.credential);
    const valid = await accepted(
      await w.send(trigger.id, proof, JSON.stringify({ [key]: "Ordinary text" })),
    );
    w.services.triggers.dispatchHttp(valid);
    expect(w.row(valid)).toMatchObject({ state: "held", inputs: { title: "Ordinary text" } });
    const protectedInput = await accepted(
      await w.send(trigger.id, proof, JSON.stringify({ [key]: other.credential })),
    );
    w.services.triggers.dispatchHttp(protectedInput);
    expect(w.row(protectedInput)).toMatchObject({
      state: "refused",
      problem: 'Input "title" contains a credential and cannot be saved.',
    });
    const payloads = w.store.read((tx) =>
      tx
        .table("trigger_events")
        .find()
        .map((event) => event.payload),
    );
    expect(
      payloads.every(
        (payload) => payload && !payload.includes(key) && !payload.includes(other.credential ?? ""),
      ),
    ).toBe(true);
  }));

test("rotation works when a pipeline no longer has a mapped input", () =>
  usingServer(async (w) => {
    const trigger = await w.save({ paths: { count: "issue.count" } });
    value(
      await w.services.pipelines["pipeline.save"](
        w.who,
        {
          project: w.project,
          id: w.pipeline,
          basedOn: 1,
          yaml: yaml.replace("  count: { type: number, default: 3 }\n", ""),
        },
        req("remove-input"),
      ),
    );
    const rotated = value(
      await w.services.triggers["trigger.save"](
        w.who,
        {
          id: trigger.id,
          pipeline: w.pipeline,
          kind: "http",
          on: true,
          settings: { ...trigger.settings, rotate: true },
        },
        req("rotate-stale"),
      ),
    );
    expect((await w.send(trigger.id, bearer(trigger.credential))).status).toBe(401);
    expect((await w.send(trigger.id, bearer(rotated.credential))).status).toBe(202);
  }));
