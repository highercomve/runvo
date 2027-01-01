import { afterEach, expect, test } from "bun:test";
import {
  createDecipheriv,
  createECDH,
  createHmac,
  createPublicKey,
  randomBytes,
  verify,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Operations } from "@runvo/api";
import {
  type Action,
  type AskKind,
  id,
  type PushMessage,
  pipelineText,
  type Result,
} from "@runvo/core";
import { createStore, openStore, openVault } from "@runvo/db";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs } from "@runvo/fakes";
import { makeServices } from "@runvo/services";
import { browserPush, encryptPush } from "./push";

const b64 = (value: string) => Buffer.from(value, "base64url");
const CURVE = "prime256v1";
const ORIGIN = "https://fcm.googleapis.com";
const MINUTE = 60_000;

const takeValue = <T>(reply: Result<T>): T => {
  if (!reply.ok) throw new Error(reply.problems.map(({ text }) => text).join(" "));
  return reply.value;
};

test("RFC 8291 section 5 reproduces the published encrypted bytes", () => {
  const sender = createECDH(CURVE);
  sender.setPrivateKey(b64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"));
  const receiver = {
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
    p256dh:
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  };
  const encrypted = encryptPush(
    receiver,
    Buffer.from("When I grow up, I want to be a watermelon"),
    b64("DGv6ra1nlYgDCS1FRnbzlw"),
    sender,
  );
  expect(encrypted.toString("base64url")).toBe(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

function receive(body: Buffer, receiver: ReturnType<typeof createECDH>, auth: Buffer) {
  expect(body.readUInt32BE(16)).toBe(4096);
  expect(body[20]).toBe(65);
  const sender = body.subarray(21, 86);
  const mac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();
  const combined = mac(
    mac(auth, receiver.computeSecret(sender)),
    Buffer.concat([Buffer.from("WebPush: info\0"), receiver.getPublicKey(), sender, Buffer.of(1)]),
  );
  const content = mac(body.subarray(0, 16), combined);
  const key = mac(content, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = mac(content, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(body.subarray(-16));
  const clear = Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()]);
  expect(clear.at(-1)).toBe(2);
  return JSON.parse(clear.subarray(0, -1).toString("utf8"));
}

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function pushServer(clock: ReturnType<typeof fakeClock>) {
  const seen: { device: string; message: PushMessage; body: Buffer }[] = [];
  const errors: unknown[] = [];
  const receivers = new Map<string, { receiver: ReturnType<typeof createECDH>; auth: Buffer }>();
  let status = (_device: string, _count: number): number | Promise<number> => 201;
  let publicKey = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      try {
        const device = new URL(request.url).pathname.slice(1);
        const found = receivers.get(device);
        if (!found) throw new Error("Unexpected push address.");
        expect(request.method).toBe("POST");
        expect(request.headers.get("ttl")).toBe("604800");
        expect(request.headers.get("urgency")).toBe("high");
        expect(request.headers.get("content-type")).toBe("application/octet-stream");
        expect(request.headers.get("content-encoding")).toBe("aes128gcm");
        const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(
          request.headers.get("authorization") ?? "",
        );
        const [, header, claims, signature, key] = match ?? [];
        if (!header || !claims || !signature || !key || key !== publicKey)
          throw new Error("Missing or unexpected VAPID authorization.");
        expect(JSON.parse(b64(header).toString())).toEqual({ typ: "JWT", alg: "ES256" });
        const jwtClaims = JSON.parse(b64(claims).toString());
        expect(jwtClaims.aud).toBe(ORIGIN);
        expect(jwtClaims.sub).toBe("mailto:push@example.com");
        const now = Math.floor(clock.now() / 1000);
        expect(jwtClaims.exp).toBeGreaterThan(now + 43_180);
        expect(jwtClaims.exp).toBeLessThanOrEqual(now + 43_200);
        const point = b64(key);
        const verifier = createPublicKey({
          format: "jwk",
          key: {
            kty: "EC",
            crv: "P-256",
            x: point.subarray(1, 33).toString("base64url"),
            y: point.subarray(33).toString("base64url"),
          },
        });
        expect(
          verify(
            "sha256",
            Buffer.from(`${header}.${claims}`),
            { key: verifier, dsaEncoding: "ieee-p1363" },
            b64(signature),
          ),
        ).toBe(true);
        const body = Buffer.from(await request.arrayBuffer());
        const message = receive(body, found.receiver, found.auth);
        seen.push({ device, message, body });
        return new Response(null, {
          status: await status(device, seen.length),
          headers: { location: "/unexpected" },
        });
      } catch (error) {
        errors.push(error);
        return new Response(null, { status: 400 });
      }
    },
  });
  cleanups.push(() => {
    server.stop(true);
    expect(errors).toEqual([]);
  });
  const push = browserPush((url, init) => {
    expect(url.origin).toBe(ORIGIN);
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    return fetch(new URL(url.pathname, server.url), init);
  });
  return {
    push,
    seen,
    key: (key: string) => {
      publicKey = key;
    },
    reply: (work: typeof status) => {
      status = work;
    },
    subscription(device: string) {
      const receiver = createECDH(CURVE);
      const p256dh = receiver.generateKeys().toString("base64url");
      const auth = randomBytes(16);
      receivers.set(device, { receiver, auth });
      return { device, endpoint: `${ORIGIN}/${device}`, p256dh, auth: auth.toString("base64url") };
    },
  };
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runvo-push-"));
  const file = join(root, "app.db");
  const clock = fakeClock();
  const remote = pushServer(clock);
  const ports = {
    clock,
    push: remote.push,
    files: fakeFiles(),
    logs: fakeLogs(),
    backend: fakeBackend(),
  };
  createStore(file, undefined, 1024 * 1024);
  let store = openStore(file, undefined, 1024 * 1024);
  let services = makeServices({ ...ports, store, vault: takeValue(openVault(store, root)) });
  let worker: ReturnType<typeof services.runs.work> | undefined;
  cleanups.push(async () => {
    await worker?.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const password = "a generated test password";
  const first = takeValue(
    await services.people.open(
      { code: services.people.setUpCode() ?? "", password, name: "Sam" },
      "local",
      "127.0.0.1",
    ),
  );
  const other = async () =>
    takeValue(await services.people.open({ password }, "local", "127.0.0.1")).cookie;
  const caller = takeValue(
    services.people.callerOf({ cookie: first.cookie, write: false }, "local"),
  );
  if (!("user" in caller.actor)) throw new Error("No owner.");
  const user = caller.actor.user;
  const call = <A extends Action>(action: A, input: Operations[A]["in"], session = first.cookie) =>
    services.door.handle(
      { caller, session, listener: "local", address: "127.0.0.1" },
      action,
      input,
      id<"request">().parse(clock.newId()),
    );
  remote.key(takeValue(await call("notification.prepare", {})).publicKey);
  const device = clock.newId();
  takeValue(await call("notification.enable", remote.subscription(device)));

  function launch(step: string) {
    const compiled = takeValue(
      pipelineText.compile(
        takeValue(
          pipelineText.read(
            `version: 1\nname: Build a feature\nsteps:\n  - { id: build, ${step} }\n`,
          ),
        ),
      ),
    );
    const pipeline = id<"pipeline">().parse(clock.newId());
    const project = id<"project">().parse(clock.newId());
    const startKey = clock.newId();
    const run = store.change((tx) => {
      tx.table("pipelines").add({
        id: pipeline,
        project,
        name: compiled.pipeline.name,
        on: true,
        version: 1,
      });
      tx.table("start_requests").add({
        id: startKey,
        pipeline,
        version: 1,
        inputs: {},
        by: caller.actor,
        startKey,
        origin: { starter: "owner", code: { none: true }, text: [] },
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
          origin: { starter: "owner", code: { none: true }, text: [] },
          tapped: true,
        },
        compiled,
        "trusted",
      );
      takeValue(services.runs.apply(tx, run, { is: "time" }));
      return run;
    });
    const attempt = store.read((tx) => tx.table("runs").get(run)?.facts.attempts[0]?.id);
    if (!attempt) throw new Error("No first step.");
    return { run, attempt };
  }

  return {
    remote,
    clock,
    user,
    device,
    other,
    call,
    launch,
    file,
    get store() {
      return store;
    },
    get services() {
      return services;
    },
    ask(kind: AskKind, about?: ReturnType<typeof launch>) {
      return store.change((tx) =>
        services.inbox.ask(tx, {
          ...about,
          kind,
          text: "Only visible in the app",
          mayAnswer: [user],
        }),
      );
    },
    work() {
      worker = services.runs.work();
    },
    async restart(between?: () => Promise<void>, keys?: "missing" | "unreadable") {
      await worker?.stop();
      worker = undefined;
      store.close();
      try {
        await between?.();
      } finally {
        store = openStore(file, undefined, 1024 * 1024);
        const vault = takeValue(openVault(store, root));
        if (keys === "unreadable")
          vault.open = () => {
            throw new Error("Keys are unreadable.");
          };
        services = makeServices({ ...ports, store, ...(keys !== "missing" && { vault }) });
      }
    },
    async saw(count: number) {
      for (let i = 0; i < 100 && remote.seen.length < count; i++) {
        await Bun.sleep(10);
        clock.pass(20);
      }
      expect(remote.seen).toHaveLength(count);
      await Bun.sleep(10);
    },
  };
}

test("approval is delivered through the push service with the Inbox link and only lock-screen text", async () => {
  const f = await fixture();
  const { run } = f.launch('type: approval, message: "Please review private output"');
  const ask = f.store.read((tx) => tx.table("asks").find({ run })[0]?.id);
  expect(ask).toBeDefined();
  f.work();
  await f.saw(1);
  expect(f.remote.seen[0]?.message).toEqual({
    title: "Build a feature",
    body: "build needs approval",
    path: `/inbox?ask=${ask}`,
    tag: expect.any(String),
  });
});

test("an approval decided before delivery is skipped and succeeding or stopping a run sends nothing", async () => {
  const f = await fixture();
  const first = f.launch("type: approval, message: Review");
  const second = f.launch("type: approval, message: Review");
  const open = takeValue(await f.call("inbox.list", {})).items;
  const ask = open.find(({ run }) => run === first.run);
  if (!ask) throw new Error("Missing ask.");
  takeValue(await f.call("inbox.approve", { id: ask.id, basis: ask.basis, approve: true }));
  const stopped = takeValue(await f.call("run.get", { id: second.run }));
  takeValue(
    await f.call("run.press", { id: second.run, button: "stop_run", basis: stopped.basis }),
  );
  expect(takeValue(await f.call("run.get", { id: first.run })).state).toBe("succeeded");
  expect(takeValue(await f.call("run.get", { id: second.run })).state).toBe("stopped");
  f.work();
  f.clock.pass(MINUTE);
  await Bun.sleep(30);
  expect(f.remote.seen).toHaveLength(0);
});

test("an unclear script opens an Inbox item and sends its link", async () => {
  const f = await fixture();
  const { run, attempt } = f.launch("type: script, image: alpine:3, run: echo hello");
  f.store.change((tx) => {
    takeValue(f.services.runs.apply(tx, run, { is: "admitted", attempt }));
    takeValue(f.services.runs.apply(tx, run, { is: "ended", attempt, ending: { known: false } }));
  });
  const item = takeValue(await f.call("inbox.list", {})).items.find(
    ({ kind }) => kind === "unclear",
  );
  expect(item).toMatchObject({ run, step: "build" });
  f.work();
  await f.saw(2);
  expect(f.remote.seen.map(({ message }) => message)).toContainEqual({
    title: "Build a feature",
    body: "build is unclear",
    path: `/inbox?ask=${item?.id}`,
    tag: expect.any(String),
  });
  const facts = takeValue(await f.call("run.get", { id: run }));
  takeValue(
    await f.call("run.press", {
      id: run,
      step: "build",
      button: "continue_anyway",
      basis: facts.basis,
    }),
  );
  expect(takeValue(await f.call("inbox.list", {})).items).toEqual([]);
});

test("a failed run links to the run without an error, output or log line", async () => {
  const f = await fixture();
  const { run, attempt } = f.launch("type: script, image: alpine:3, run: echo hello");
  f.store.change((tx) =>
    takeValue(
      f.services.runs.apply(tx, run, {
        is: "refused",
        attempt,
        reason: "Private error",
        again: false,
      }),
    ),
  );
  expect(takeValue(await f.call("run.get", { id: run })).state).toBe("failed");
  f.work();
  await f.saw(1);
  expect(f.remote.seen[0]?.message).toEqual({
    title: "Build a feature",
    body: "Run failed",
    path: `/runs/${run}`,
    tag: expect.any(String),
  });
});

test("a failed script's last words are in the notification, but not those of a run from outside", async () => {
  const f = await fixture();
  const fail = (words: string, trust: "trusted" | "untrusted" = "trusted") => {
    const { run, attempt } = f.launch("type: script, image: alpine:3, run: echo hello");
    f.store.change((tx) => {
      const row = tx.table("runs").get(run);
      if (row) tx.table("runs").replace(row, { ...row, trust });
      takeValue(f.services.runs.apply(tx, run, { is: "admitted", attempt }));
      takeValue(
        f.services.runs.apply(tx, run, {
          is: "ended",
          attempt,
          ending: { known: true, success: false, endedBeforeSignal: true, reason: "exit code 1" },
          words,
        }),
      );
    });
  };
  f.work();
  fail("main moved.\u202e");
  await f.saw(1);
  expect(f.remote.seen[0]?.message).toMatchObject({
    title: "Build a feature",
    body: "Run failed\nbuild: “main moved.[U+202E]”",
  });
  f.clock.pass(MINUTE);
  fail("words of a stranger", "untrusted");
  await f.saw(2);
  expect(f.remote.seen[1]?.message).toMatchObject({ body: "Run failed" });
});

test("requests in the next minute are grouped without losing their kinds while paused", async () => {
  const f = await fixture();
  const about = f.launch("type: script, image: alpine:3, run: echo hello");
  const first = f.ask("question", about);
  // Notifications about waiting items also work during an operator pause.
  takeValue(await f.call("system.pause", { on: true }));
  f.work();
  await f.saw(1);
  expect(f.remote.seen[0]?.message.path).toBe(`/inbox?ask=${first}`);
  f.store.change((tx) => f.services.inbox.close(tx, first, "answered"));
  const next = f.ask("permission", about);
  const remaining = f.ask("work_limit", about);
  const closed = f.ask("finish", about);
  f.store.change((tx) => f.services.inbox.close(tx, closed, "answered"));
  f.clock.pass(MINUTE - 1000);
  await Bun.sleep(20);
  expect(f.remote.seen).toHaveLength(1);
  f.clock.pass(1000);
  await f.saw(2);
  expect(f.remote.seen[1]?.message).toMatchObject({
    body: "build · 1 permission request, 1 work limit",
    path: `/inbox?group=${next}`,
  });
  f.store.change((tx) => f.services.inbox.close(tx, next, "answered"));
  // Fill the first page with newer requests, without scheduling any more pushes.
  const newer = Array.from({ length: 51 }, () =>
    f.store.change((tx) => {
      const id = f.services.inbox.ask(tx, {
        kind: "question",
        text: "Another request",
        mayAnswer: [],
      });
      const row = tx.table("asks").get(id);
      if (!row) throw new Error("No request.");
      tx.table("asks").replace(row, { ...row, mayAnswer: [f.user] });
      return id;
    }),
  );
  expect(takeValue(await f.call("inbox.list", {})).items.map(({ id }) => id)).not.toContain(
    remaining,
  );
  const grouped = takeValue(await f.call("inbox.list", { group: next })).items;
  expect(grouped[0]?.id).toBe(remaining);
  expect(grouped.some(({ id }) => newer.includes(id))).toBe(true);
  expect(f.remote.seen[1]?.message.tag).not.toBe(f.remote.seen[0]?.message.tag);
});

test("a 410 removes that device and a transient error retries with the same notification tag", async () => {
  const f = await fixture();
  const second = f.clock.newId();
  takeValue(await f.call("notification.enable", f.remote.subscription(second), await f.other()));
  f.remote.reply((device, count) => (device === second ? 410 : count < 3 ? 503 : 201));
  f.ask("unclear");
  f.work();
  await f.saw(2);
  expect(takeValue(await f.call("notification.status", { device: second })).enabled).toBe(false);
  f.clock.pass(2000);
  await f.saw(3);
  const forFirst = f.remote.seen.filter(({ device }) => device === f.device);
  expect(forFirst).toHaveLength(2);
  expect(forFirst[0]?.message).toEqual(forFirst[1]?.message);
  expect(forFirst[0]?.body.equals(forFirst[1]?.body ?? Buffer.alloc(0))).toBe(false);
});

test("standby sends nothing and refuses enable or test until live", async () => {
  const f = await fixture();
  f.ask("sign_in");
  f.store.change((tx) =>
    tx.table("settings").add({ id: "standby", value: { originals: ["original"] } }),
  );
  f.work();
  expect((await f.call("notification.prepare", {})).ok).toBe(false);
  expect((await f.call("notification.test", { device: f.device })).ok).toBe(false);
  f.clock.pass(5000);
  await Bun.sleep(20);
  expect(f.remote.seen).toHaveLength(0);
  f.store.change((tx) => tx.table("settings").remove("standby"));
  f.clock.pass(MINUTE);
  await f.saw(1);
});

test.each(["missing", "unreadable"] as const)(
  "a saved push waits while keys are %s",
  async (keys) => {
    const f = await fixture();
    const ask = f.ask("question");
    await f.restart(undefined, keys);
    f.work();
    for (let i = 0; i < 5; i++) {
      await Bun.sleep(20);
      f.clock.pass(MINUTE);
    }
    expect(f.remote.seen).toHaveLength(0);
    await f.restart();
    f.clock.pass(MINUTE);
    f.work();
    await f.saw(1);
    expect(f.remote.seen[0]?.message.path).toBe(`/inbox?ask=${ask}`);
  },
);

test("signing out by device removes a subscription from an earlier session", async () => {
  const f = await fixture();
  const newSession = await f.other();
  expect(
    takeValue(await f.call("notification.status", { device: f.device }, newSession)).enabled,
  ).toBe(true);
  takeValue(await f.call("person.sign_out", { device: f.device }, newSession));
  expect(takeValue(await f.call("notification.status", { device: f.device })).enabled).toBe(false);
});

test("signing out removes that device, signing out everywhere removes the rest, and CLI keys have no access", async () => {
  const f = await fixture();
  const otherSession = await f.other();
  const second = f.clock.newId();
  takeValue(await f.call("notification.enable", f.remote.subscription(second), otherSession));
  const third = f.clock.newId();
  takeValue(await f.call("notification.enable", f.remote.subscription(third), await f.other()));
  const { key } = takeValue(
    await f.call("person.make_key", { name: "Terminal", may: "read_and_run", projects: "all" }),
  );
  const cli = takeValue(f.services.people.callerByKey(key, "local", "127.0.0.1"));
  const visitor = { caller: cli, listener: "local" as const, address: "127.0.0.1" };
  expect(
    (await f.services.door.handle(visitor, "notification.status", { device: f.device })).ok,
  ).toBe(false);
  expect(
    (
      await f.services.door.handle(
        visitor,
        "notification.enable",
        f.remote.subscription(f.clock.newId()),
        id<"request">().parse(f.clock.newId()),
      )
    ).ok,
  ).toBe(false);
  takeValue(await f.call("person.sign_out", {}));
  f.ask("knowledge");
  f.work();
  await f.saw(2);
  expect(f.remote.seen.map(({ device }) => device).sort()).toEqual([second, third].sort());
  takeValue(await f.call("person.sign_out", { everywhere: true }, otherSession));
  f.ask("start");
  f.clock.pass(MINUTE);
  await Bun.sleep(20);
  expect(f.remote.seen).toHaveLength(2);
  expect(f.store.read((tx) => tx.table("push_subscriptions").find())).toEqual([]);
});

test("refuses non-provider endpoints, malformed keys, and lookalike hosts and never follows a redirect", async () => {
  const f = await fixture();
  const subscription = f.remote.subscription(f.clock.newId());
  for (const endpoint of [
    "http://fcm.googleapis.com/send",
    "https://fcm.googleapis.com.example.org/send",
    "https://evil-push.apple.com/send",
    "https://fake..push.apple.com/send",
    "https://fcm.googleapis.com@localhost/send",
    "https://name@fcm.googleapis.com/send",
    "https://fcm.googleapis.com:8443/send",
    "https://127.0.0.1/send",
    "https://example.org/send",
  ]) {
    expect(await f.call("notification.enable", { ...subscription, endpoint })).toMatchObject({
      ok: false,
      problems: [{ code: "invalid" }],
    });
  }
  expect(
    (await f.call("notification.enable", { ...subscription, p256dh: "A".repeat(87) })).ok,
  ).toBe(false);
  for (const origin of [
    "https://fcm.googleapis.com",
    "https://updates.push.services.mozilla.com",
    "https://web.push.apple.com",
    "https://wns.notify.windows.com",
  ]) {
    expect(f.remote.push.valid({ ...subscription, endpoint: `${origin}/send` })).toBe(true);
  }
  f.remote.reply(() => 307);
  takeValue(await f.call("notification.test", { device: f.device }));
  f.work();
  await f.saw(1);
  for (const pause of [2000, 8000, 30_000]) {
    f.clock.pass(pause);
    await f.saw(f.remote.seen.length + 1);
  }
  f.clock.pass(2 * MINUTE);
  await Bun.sleep(20);
  expect(f.remote.seen).toHaveLength(4);
  expect(f.remote.seen[0]?.message.body).toBe("Test notification");
});

test("only eight devices can subscribe and test pushes go to the device that asked", async () => {
  const f = await fixture();
  for (let i = 0; i < 7; i++)
    takeValue(await f.call("notification.enable", f.remote.subscription(f.clock.newId())));
  expect(await f.call("notification.enable", f.remote.subscription(f.clock.newId()))).toMatchObject(
    { ok: false, problems: [{ code: "not_allowed" }] },
  );
  takeValue(await f.call("notification.test", { device: f.device }));
  f.work();
  await f.saw(1);
  takeValue(await f.call("notification.test", { device: f.device }));
  await f.saw(2);
  expect(f.remote.seen.map(({ device }) => device)).toEqual([f.device, f.device]);
});

test("a process killed immediately after the Inbox commit leaves the push job for the next process", async () => {
  const f = await fixture();
  await f.restart(async () => {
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
      const [file, user, now] = process.argv.slice(1);
      const clock = { ...realClock, now: () => Number(now) };
      const store = openStore(file, undefined, 1024 * 1024);
      const services = makeServices({ store, clock, files: fakeFiles(), logs: fakeLogs(), backend: fakeBackend() });
      onPoint((point) => { if (point === "server.event_saved") process.kill(process.pid, "SIGKILL"); });
      store.change((tx) => services.inbox.ask(tx, { kind: "question", text: "Only in the Inbox", mayAnswer: [user] }));
    `,
        f.file,
        f.user,
        String(f.clock.now()),
      ],
      { cwd: import.meta.dir, stdout: "ignore", stderr: "inherit" },
    );
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
  });
  const saved = takeValue(await f.call("inbox.list", {})).items[0];
  expect(saved?.kind).toBe("question");
  f.work();
  await f.saw(1);
  expect(f.remote.seen[0]?.message.path).toBe(`/inbox?ask=${saved?.id}`);
});

test("ignoring an existing unclear entry survives reopening SQLite and skips its pending notification", async () => {
  const f = await fixture();
  const { run, attempt } = f.launch('type: script, image: "alpine:3", run: echo hi');
  f.store.change((tx) => {
    takeValue(f.services.runs.apply(tx, run, { is: "started", attempt }));
    takeValue(f.services.runs.apply(tx, run, { is: "ended", attempt, ending: { known: false } }));
  });
  const id = takeValue(await f.call("inbox.list", {})).items[0]?.id;
  if (!id) throw new Error("Missing unclear entry.");
  await f.restart();
  expect(takeValue(await f.call("inbox.list", {})).items).toMatchObject([
    { id, kind: "unclear", canIgnore: true },
  ]);
  const second = await f.other();
  const ignored = takeValue(await f.call("inbox.ignore", { ids: [id] }, second));
  expect(ignored).toHaveLength(1);
  await f.restart();
  expect(takeValue(await f.call("inbox.list", {}))).toMatchObject({ items: [] });
  expect(takeValue(await f.call("inbox.list", { ignored: true })).items).toMatchObject([{ id }]);
  const approval = f.launch("type: approval, message: Review");
  f.work();
  await f.saw(2);
  expect(f.remote.seen.map(({ message }) => message.path)).toEqual(
    expect.arrayContaining([
      `/runs/${run}`,
      `/inbox?ask=${f.store.read((tx) => tx.table("asks").find({ run: approval.run })[0]?.id)}`,
    ]),
  );
  expect(f.remote.seen.some(({ message }) => message.path === `/inbox?ask=${id}`)).toBe(false);
});

test("restarting after delivery but before saving its reply sends the same tag", async () => {
  const f = await fixture();
  const firstKey = takeValue(await f.call("notification.prepare", {})).publicKey;
  const reply = Promise.withResolvers<number>();
  f.remote.reply((_device, count) => (count === 1 ? reply.promise : 201));
  f.ask("question");
  f.work();
  await f.saw(1);
  await f.restart();
  reply.resolve(201);
  expect(takeValue(await f.call("notification.prepare", {})).publicKey).toBe(firstKey);
  f.clock.pass(10_000);
  f.work();
  await f.saw(2);
  expect(f.remote.seen[1]?.message).toEqual(f.remote.seen[0]?.message);
});

test("desktop-only notifications survive a server restart, skip answered requests and use the push texts", async () => {
  const f = await fixture();
  takeValue(await f.call("notification.disable", { device: f.device }));
  f.ask("question");
  const desktop = f.clock.newId();
  const key = "runvo_" + f.clock.secret();
  const fingerprint = new Bun.CryptoHasher("sha256").update(key).digest("hex");
  takeValue(await f.call("notification.desktop_switch", { id: desktop, on: true, fingerprint }));
  expect(takeValue(await f.call("person.keys", {}))).toMatchObject([
    { id: desktop, name: "Runvo desktop notifications", may: "desktop_notifications" },
  ]);

  const read = async (after?: string) => {
    const caller = takeValue(f.services.people.callerByKey(key, "public_app", "127.0.0.1", true));
    return takeValue(
      await f.services.door.handle(
        { caller, listener: "public_app", address: "127.0.0.1" },
        "notification.desktop_read",
        { after },
      ),
    );
  };
  const baseline = await read();
  expect(baseline.messages).toEqual([]);

  const answered = f.ask("question");
  const permission = f.ask("permission");
  const approval = f.ask("approval");
  const { run, attempt } = f.launch("type: script, image: alpine:3, run: echo hello");
  f.store.change((tx) => {
    f.services.inbox.close(tx, answered, "answered");
    takeValue(
      f.services.runs.apply(tx, run, {
        is: "refused",
        attempt,
        reason: "Private error",
        again: false,
      }),
    );
  });

  await f.restart();
  const batch = await read(baseline.through);
  expect(batch.messages.map(({ title, body, path }) => ({ title, body, path }))).toEqual([
    { title: "Runvo", body: "permission request", path: `/inbox?ask=${permission}` },
    { title: "Runvo", body: "approval", path: `/inbox?ask=${approval}` },
    { title: "Build a feature", body: "Run failed", path: `/runs/${run}` },
  ]);
  expect((await read(batch.through)).messages).toEqual([]);
  takeValue(await f.call("person.revoke_key", { id: desktop }));
  expect(takeValue(await f.call("notification.desktop_status", { id: desktop })).enabled).toBe(
    false,
  );
  expect(f.services.people.callerByKey(key, "local", "127.0.0.1").ok).toBe(false);

  const second = f.clock.newId();
  expect(
    await f.call("notification.desktop_switch", { id: second, on: true, fingerprint }),
  ).toMatchObject({ ok: false, problems: [{ code: "changed_meanwhile" }] });
  const nextKey = "runvo_" + f.clock.secret();
  takeValue(
    await f.call("notification.desktop_switch", {
      id: second,
      on: true,
      fingerprint: new Bun.CryptoHasher("sha256").update(nextKey).digest("hex"),
    }),
  );
  takeValue(await f.call("notification.desktop_switch", { id: second, on: false }));
  expect(takeValue(await f.call("person.keys", {}))).toEqual([]);
  expect(f.services.people.callerByKey(nextKey, "local", "127.0.0.1").ok).toBe(false);
});

test("desktop groups step requests like web push and keeps other steps moving during the cooldown", async () => {
  const f = await fixture();
  const key = "runvo_" + f.clock.secret();
  const fingerprint = new Bun.CryptoHasher("sha256").update(key).digest("hex");
  takeValue(
    await f.call("notification.desktop_switch", { id: f.clock.newId(), on: true, fingerprint }),
  );
  const read = async (after?: string, seen?: string[], quiet?: string[]) => {
    const caller = takeValue(f.services.people.callerByKey(key, "public_app", "127.0.0.1", true));
    return takeValue(
      await f.services.door.handle(
        { caller, listener: "public_app", address: "127.0.0.1" },
        "notification.desktop_read",
        { after, seen, quiet },
      ),
    );
  };
  const baseline = await read();
  const about = f.launch("type: script, image: alpine:3, run: echo hello");
  const other = f.launch("type: script, image: alpine:3, run: echo hello");
  const first = f.ask("question", about);
  f.ask("permission", about);
  f.work();
  await f.saw(1);
  const initial = await read(baseline.through);
  expect(initial.messages.map(({ tag: _, ...content }) => content)).toEqual([
    {
      title: "Build a feature",
      body: "build · 1 question, 1 permission request",
      path: `/inbox?group=${first}`,
    },
  ]);
  const web = f.remote.seen[0]?.message;
  if (!web) throw new Error("No web push.");
  const { tag: _tag, ...pushed } = web;
  expect(initial.messages.map(({ tag: _, ...content }) => content)).toEqual([pushed]);

  const live = f.ask("work_limit", about);
  const middle = f.ask("question", other);
  const skipped = f.ask("question", about);
  const last = f.ask("permission", about);
  f.store.change((tx) => f.services.inbox.close(tx, skipped, "answered"));
  const quiet = initial.messages.map(({ tag }) => tag);
  const during = await read(initial.through, undefined, quiet);
  expect(during.messages.map(({ path }) => path)).toEqual([`/inbox?ask=${middle}`]);
  const seen = during.messages.map(({ tag }) => tag);

  f.store.change((tx) => {
    for (const tag of quiet) tx.table("desktop_notifications").remove(tag);
  });
  expect((await read(during.checkpoint ?? during.through, seen, quiet)).messages).toEqual([]);

  await f.restart();
  f.clock.pass(MINUTE);
  const later = await read(during.checkpoint ?? during.through, seen);
  expect(later.messages.map(({ body, path }) => ({ body, path }))).toEqual([
    { body: "build · 1 work limit, 1 permission request", path: `/inbox?group=${live}` },
  ]);
  expect(later.through > (seen[0] ?? "")).toBe(true);
  expect(
    takeValue(await f.call("inbox.list", { group: live })).items.map(({ id }) => id),
  ).toContain(last);
  expect((await read(later.through)).messages).toEqual([]);
});
