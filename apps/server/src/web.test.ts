import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CSRF_HEADER, LIVE_PATH } from "@runvo/api";
import { type FileId, id, type RunId } from "@runvo/core";
import {
  fakeAgents,
  fakeBackend,
  fakeClock,
  fakeFiles,
  fakeLogins,
  fakeLogs,
  fakeStore,
  fakeVault,
} from "@runvo/fakes";
import { makeServices } from "@runvo/services";
import { realClock } from "./clock";
import { serve } from "./web";

const root = mkdtempSync(join(tmpdir(), "runvo-server-"));
const pages = join(root, "dist");
mkdirSync(pages);
writeFileSync(join(pages, "index.html"), "<h1>Runvo</h1>");
writeFileSync(join(root, "private.txt"), "not a page");
const store = fakeStore();
const files = fakeFiles();
const logs = fakeLogs();
const backend = fakeBackend();
const logins = fakeLogins(backend, realClock);

const own: typeof backend = new Proxy(backend, {
  get: (target, name) => Reflect.get(logins.requests, name) ?? Reflect.get(target, name),
});

const about = {
  build: { version: "7.6.5" },
  schema: 1,
  bun: "7.6.6",
  sqlite: "7.6.7",
  system: "Linux",
  processor: "x64",
};

const vault = fakeVault();

const services = makeServices({
  store,
  files,
  logs,
  backend: own,
  clock: realClock,
  agents: fakeAgents,
  about,
  vault,
});

/** Moves only the beats and time limits of the web layer. */
const clock = fakeClock();
const address = "http://localhost:8080";

const server = await serve(
  { services, store, files, pages, clock, backend: own },
  { listener: "local", address, port: 0, hostname: "127.0.0.1" },
);

const secure = await serve(
  { services, store, files, pages, clock, backend: own },
  { listener: "private", address: "https://runvo.example", port: 0, hostname: "127.0.0.1" },
);
afterAll(() => {
  server.stop();
  secure.stop();
  rmSync(root, { recursive: true });
});

const password = "a long password";
const code = services.people.setUpCode() ?? "";
let cookie = "";
let csrf = "";
let made = 0;
const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;

const get = (path: string, headers: Record<string, string> = {}) =>
  fetch(url(path), { headers: { cookie, ...headers } });

const post = (action: string, input: unknown, headers: Record<string, string> = {}, to = url("")) =>
  fetch(`${to}/api/${action}`, {
    method: "POST",
    headers: { origin: address, cookie, [CSRF_HEADER]: csrf, ...headers },
    body: JSON.stringify({ input, request: `r${++made}` }),
  });

const call = async (action: string, input: unknown) => (await post(action, input)).json();

test("setting up signs in with a strict cookie, only from our own address", async () => {
  const proof = { code, name: "Owner", password };
  expect((await post("person.set_up", proof, { origin: "http://evil.example" })).status).toBe(403);
  const done = await post("person.set_up", proof);
  expect(await done.json()).toEqual({ ok: true, value: null });
  const set = done.headers.get("set-cookie") ?? "";
  expect(set).toStartWith("runvo-");
  expect(set).toContain("HttpOnly; SameSite=Strict");
  cookie = set.split(";")[0] ?? "";
  const me = await (await get("/api/person.me")).json();
  expect(me.value.name).toBe("Owner");
  csrf = me.value.csrf;
});

test("on https the cookie has the host prefix", async () => {
  const done = await post(
    "person.sign_in",
    { password },
    { origin: "https://runvo.example", cookie: "" },
    `http://127.0.0.1:${secure.port}`,
  );
  const set = done.headers.get("set-cookie") ?? "";
  expect(set).toStartWith("__Host-runvo=");
  expect(set).toContain("Secure");
  // A session of one listener doesn't count on another.
  expect((await get("/api/project.list", { cookie: set.split(";")[0] ?? "" })).status).toBe(401);
});

test("a write needs the sign-in, the origin and the CSRF value", async () => {
  expect((await post("project.save", { name: "a" }, { cookie: "" })).status).toBe(401);
  expect(
    (await post("project.save", { name: "a" }, { origin: "http://evil.example" })).status,
  ).toBe(403);
  expect((await post("project.save", { name: "a" }, { [CSRF_HEADER]: "wrong" })).status).toBe(403);
  expect(await call("project.save", { name: "site" })).toMatchObject({
    ok: true,
    value: { name: "site" },
  });
  expect(await (await get("/api/project.list")).json()).toMatchObject({
    ok: true,
    value: [{ name: "site" }],
  });
});

test("only who is signed in, or a key that may read, learns the versions", async () => {
  const { key } =
    (await call("person.make_key", { name: "Reader", may: "read", projects: [] })).value ??
    (await call("person.make_key", { name: "Reader", may: "read", projects: "all" })).value;
  for (const headers of [
    { cookie, authorization: "" },
    { cookie: "", authorization: `Bearer ${key}` },
  ]) {
    const response = await get("/api/system.about", headers);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      ok: true,
      value: { parts: { server: about.build }, schema: 1 },
    });
  }
  const refused = await get("/api/system.about", { cookie: "" });
  expect(refused.status).toBe(401);
  expect(refused.headers.get("cache-control")).toBe("no-store");
  const seen = [
    refused,
    await get("/api/system.status", { cookie: "" }),
    await get("/", { cookie: "" }),
    await get("/about", { cookie: "" }),
  ];
  for (const answer of seen)
    expect((await answer.text()) + JSON.stringify([...answer.headers])).not.toContain("7.6.");
});

test("the signed-in desktop can authorize a feed key, which cannot open any other HTTP API", async () => {
  const id = realClock.newId();
  const key = "runvo_" + realClock.secret();
  const fingerprint = new Bun.CryptoHasher("sha256").update(key).digest("hex");
  const enable = { id, on: true, fingerprint };
  expect(
    (await post("notification.desktop_switch", enable, { origin: "https://elsewhere.example" }))
      .status,
  ).toBe(403);
  expect((await post("notification.desktop_switch", enable, { cookie: "" })).status).toBe(401);
  expect(
    (await post("notification.desktop_switch", enable, { [CSRF_HEADER]: "wrong" })).status,
  ).toBe(403);
  expect((await post("notification.desktop_switch", enable)).status).toBe(200);
  const headers = { cookie: "", authorization: "Bearer " + key };
  const reply = await get("/api/notification.desktop_read", headers);
  expect(reply.headers.get("cache-control")).toBe("no-store");
  expect(await reply.json()).toMatchObject({ ok: true, value: { messages: [] } });
  for (const path of [
    LIVE_PATH,
    "/api/system.status",
    "/api/files/example",
    "/api/workspace/run/step",
    "/api/chat/files/example",
    "/api/terminals/example",
  ]) {
    expect((await get(path, headers)).status, path).toBe(403);
  }
  expect((await post("notification.desktop_switch", { id, on: false })).status).toBe(200);
  expect((await get("/api/notification.desktop_read", headers)).status).toBe(403);
});

test("invalid bearer requests count once and the public feed throttles before looking up another key", async () => {
  const isolated = makeServices({
    store,
    files,
    logs,
    backend: own,
    clock,
    agents: fakeAgents,
    about,
    vault,
  });
  const settings = { address: "https://runvo.example", port: 0, hostname: "127.0.0.1" };
  const inputs = { services: isolated, store, files, pages, clock, backend: own };
  const local = await serve(inputs, { ...settings, listener: "private" });
  const publicApp = await serve(inputs, { ...settings, listener: "public_app" });
  const request = (port: number, path: string) =>
    fetch(`http://127.0.0.1:${port}/api/${path}`, {
      headers: { authorization: "Bearer runvo_" + realClock.secret() },
    });
  try {
    for (let attempt = 0; attempt < 10; attempt++)
      expect((await request(local.port, "person.me")).status).toBe(401);
    expect((await request(local.port, "person.me")).status).toBe(403);
    clock.pass(16 * 60_000);
    for (let attempt = 0; attempt < 11; attempt++)
      expect((await request(publicApp.port, "person.me")).status).toBe(401);
    for (let attempt = 0; attempt < 10; attempt++)
      expect((await request(publicApp.port, "notification.desktop_read")).status).toBe(401);
    expect((await request(publicApp.port, "notification.desktop_read")).status).toBe(503);
  } finally {
    local.stop();
    publicApp.stop();
  }
});

test("what isn't built says so", async () => {
  expect(await call("system.backup", {})).toMatchObject({ problems: [{ code: "unavailable" }] });
  expect((await get("/api/nothing.here")).status).toBe(404);
});

test("the app listeners have no hooks routes", async () => {
  for (const at of [server, secure]) {
    const target = `http://127.0.0.1:${at.port}/hooks/${realClock.newId()}`;
    expect((await fetch(target)).status).toBe(404);
    expect((await fetch(target, { method: "POST", body: "{}" })).status).toBe(404);
    expect(
      (await fetch(new URL("/hooks", target), { method: "POST", body: "x".repeat(6_000_000) }))
        .status,
    ).toBe(404);
  }
});

test("a broken request gets an answer", async () => {
  const bad = await fetch(url("/api/project.save"), {
    method: "POST",
    headers: { origin: address, cookie, [CSRF_HEADER]: csrf },
    body: "{",
  });
  expect(bad.status).toBe(400);
  expect((await get("/api/run.get?input=nonsense")).status).toBe(400);
  const huge = await post("project.save", { name: "x".repeat(6_000_000) });
  expect(await huge.json()).toMatchObject({ problems: [{ text: "This request is too large." }] });
});

test("the live line starts at once and sends what was missed", async () => {
  await call("project.save", { name: "second" });
  const stop = new AbortController();
  const response = await fetch(url(`${LIVE_PATH}?topics=%5B%22overview%22%5D&after=0`), {
    headers: { cookie },
    signal: stop.signal,
  });
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const reader = response.body?.getReader();
  let text = "";
  while (!text.includes("data:")) text += new TextDecoder().decode((await reader?.read())?.value);
  expect(text).toContain('id: 1\ndata: {"number":1,"is":"changed","what":"projects"}');
  stop.abort();
  expect((await get(LIVE_PATH, { cookie: "" })).status).toBe(401);
});

test("a step's file is a download", async () => {
  const id = realClock.newId() as FileId;
  await files.save(
    id,
    (async function* () {
      yield new TextEncoder().encode("<script>1</script>");
    })(),
  );
  store.change((tx) =>
    tx.table("artifacts").add({
      id,
      run: "r" as RunId,
      step: "s",
      execution: "e" as never,
      name: "page ü.html",
      size: 18,
      at: 1,
    }),
  );
  const found = await get(`/api/files/${id}`);
  expect(await found.text()).toBe("<script>1</script>");
  expect(found.headers.get("content-disposition")).toBe(
    "attachment; filename*=UTF-8''page%20%C3%BC.html",
  );
  expect(found.headers.get("content-type")).toBe("application/octet-stream");
  expect(found.headers.get("x-content-type-options")).toBe("nosniff");
  expect((await get(`/api/files/${id}`, { cookie: "" })).status).toBe(401);
  expect((await get(`/api/files/${realClock.newId()}`)).status).toBe(404);
});

test("only the signed-in owner puts up, sees and downloads attachments of the chat, and a browser never runs them", async () => {
  const conversation = (await call("chat.open", { kind: "normal" })).value.id;
  const put = (
    id: string,
    body: string | Uint8Array<ArrayBuffer>,
    headers: Record<string, string> = {},
  ) =>
    fetch(url(`/api/chat/files/${id}`), {
      method: "PUT",
      headers: { origin: address, cookie, [CSRF_HEADER]: csrf, ...headers },
      body,
    });

  const announce = async (name: string, size: number): Promise<string> =>
    (await call("chat.upload", { to: conversation, name, size })).value.id;
  const html = "<script>alert(1)</script>";
  const page = await announce("page ü'(1).html", html.length);
  const { key } = (
    await call("person.make_key", { name: "a key", may: "read_and_run", projects: "all" })
  ).value;
  const refused: [Record<string, string>, number][] = [
    [{ cookie: "" }, 401],
    [{ origin: "http://evil.example" }, 403],
    [{ [CSRF_HEADER]: "wrong" }, 403],
    [{ cookie: "", authorization: `Bearer ${key}` }, 404],
  ];
  for (const [headers, status] of refused)
    expect((await put(page, html, headers)).status).toBe(status);
  expect((await get(`/api/chat/files/${page}`)).status).toBe(404);
  expect(
    await (await put(page, `${html} and more than was said`.repeat(100_000))).json(),
  ).toMatchObject({ ok: false });
  expect(await (await put(page, html)).json()).toMatchObject({
    ok: true,
    value: { id: page, size: html.length },
  });
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>';
  const drawing = await announce("drawing.png", svg.length);
  await put(drawing, svg);
  for (const [id, content] of [
    [page, html],
    [drawing, svg],
  ] as const) {
    const found = await get(`/api/chat/files/${id}`);
    expect(await found.text()).toBe(content);
    expect(found.headers.get("content-type")).toBe("application/octet-stream");
    expect(found.headers.get("content-disposition")).toStartWith("attachment; ");
    expect(found.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(found.headers.get("x-content-type-options")).toBe("nosniff");
  }
  expect((await get(`/api/chat/files/${page}`)).headers.get("content-disposition")).toBe(
    "attachment; filename*=UTF-8''page%20%C3%BC%27%281%29.html",
  );
  const bytes = new Uint8Array(Buffer.from("\x89PNG\r\n\x1a\n<script>1</script>", "latin1"));
  const picture = await announce("evil.html", bytes.length);
  await put(picture, bytes);
  const shown = await get(`/api/chat/files/${picture}`);
  expect([
    shown.headers.get("content-type"),
    shown.headers.get("content-disposition"),
    shown.headers.get("x-content-type-options"),
  ]).toEqual(["image/png", "inline; filename*=UTF-8''evil.html", "nosniff"]);
  expect((await get(`/api/chat/files/${picture}`, { cookie: "" })).status).toBe(401);
  expect(
    (await get(`/api/chat/files/${picture}`, { cookie: "", authorization: `Bearer ${key}` }))
      .status,
  ).toBe(404);
  expect((await get(`/api/files/${picture}`)).status).toBe(404);
  for (const id of ["..%2F..%2Fapp.db", realClock.newId()])
    expect((await put(id, "x")).status).toBe(404);
});

test("a refused upload and a slow request don't keep a connection for ever", async () => {
  /** Sends the head and then bytes for as long as the server takes them. */
  const pour = async (
    head: string,
    part: Uint8Array,
    most: number,
    wait: () => void = () => {},
  ) => {
    const socket = connect(server.port, "127.0.0.1");
    let open = true;
    const closed = new Promise<void>((done) =>
      socket.on("error", () => {}).on("close", () => done()),
    ).then(() => {
      open = false;
    });
    socket.write(`${head}\r\nhost: localhost\r\ncontent-length: 1000000000\r\n\r\n`);
    let sent = 0;
    while (open && sent < most) {
      if (!socket.write(part))
        await Promise.race([new Promise((done) => socket.once("drain", done)), closed]);
      sent += part.length;
      wait();
      if (part.length < 100) await Bun.sleep(10);
    }
    await Promise.race([closed, Bun.sleep(1000)]);
    socket.destroy();
    return { open, sent };
  };
  const stranger = await pour(
    "PUT /api/chat/files/x HTTP/1.1",
    new Uint8Array(1_000_000),
    200_000_000,
  );
  expect(stranger.open).toBe(false);
  expect(stranger.sent).toBeLessThan(100_000_000);
  // Never silent for a minute, but over all too slow.
  for (const head of ["PUT /api/chat/files/x HTTP/1.1", "POST /api/chat.list HTTP/1.1"])
    expect((await pour(head, new Uint8Array(1), 60, () => clock.pass(10_000))).open).toBe(false);
});

test("the pages come with strict headers and nothing outside their folder", async () => {
  const first = await get("/projects/1");
  expect(await first.text()).toBe("<h1>Runvo</h1>");
  expect(first.headers.get("content-security-policy")).toContain("default-src 'self'");
  expect(first.headers.get("x-frame-options")).toBe("DENY");
  expect((await get("/..%2Fprivate.txt")).status).toBe(404);
});

test("signing out ends the session and clears the cookie", async () => {
  const out = await post("person.sign_out", {});
  expect(out.headers.get("set-cookie")).toContain("Expires=Thu, 01 Jan 1970");
  expect((await get("/api/project.list")).status).toBe(401);
});

async function signIn(): Promise<{ cookie: string; csrf: string }> {
  const done = await post("person.sign_in", { password }, { cookie: "" });
  const session = done.headers.get("set-cookie")?.split(";")[0] ?? "";
  const me = await (await get("/api/person.me", { cookie: session })).json();
  return { cookie: session, csrf: me.value.csrf };
}

/** A live line that reads everything until the server ends it. */
async function line(session: string) {
  const response = await fetch(url(`${LIVE_PATH}?topics=%5B%22overview%22%5D`), {
    headers: { cookie: session },
  });
  return response.text().catch(() => "broken");
}

const within = <T>(work: Promise<T>) =>
  Promise.race([work, Bun.sleep(2000).then(() => "still open" as const)]);

const event = (is: string, about: object = {}, data: object = { what: "system" }) =>
  store.change((tx) => void tx.events.add({ at: 0, about, is, data }));

test("signing out ends the live line at once, also from another session", async () => {
  const [one, two] = [await signIn(), await signIn()];
  const own = line(one.cookie);
  const other = line(two.cookie);
  await Bun.sleep(50);
  await post("person.sign_out", {}, { cookie: one.cookie, [CSRF_HEADER]: one.csrf });
  expect(await within(own)).not.toBe("still open");
  expect(await within(other)).toBe("still open");

  const third = await signIn();
  await post(
    "person.sign_out",
    { everywhere: true },
    { cookie: third.cookie, [CSRF_HEADER]: third.csrf },
  );
  expect(await within(other)).not.toBe("still open");
});

test("a shared live connection takes one line for each tab, but not endlessly many", async () => {
  const session = await signIn();
  const page = new WebSocket(url(LIVE_PATH).replace("http", "ws"), {
    headers: { cookie: session.cookie, origin: address },
  } as never);
  const closed = new Promise<number>((done) => {
    page.onclose = ({ code }) => done(code);
  });
  let lines = 0;
  page.onmessage = () => lines++;
  await new Promise((done) => {
    page.onopen = done;
  });
  for (let id = 0; id < 1000; id++) page.send(JSON.stringify({ id, topics: [] }));
  for (let i = 0; i < 100 && lines < 1000; i++) await Bun.sleep(20);
  expect(lines).toBe(1000);
  page.send(JSON.stringify({ id: 1000, topics: [] }));
  expect(await within(closed)).toBe(1008);
});

test("an event isn't written for a session that has ended", async () => {
  const session = await signIn();
  const heard = line(session.cookie);
  await Bun.sleep(50);
  services.people.close(session.cookie.split("=")[1] ?? "");
  event("changed");
  const text = await within(heard);
  expect(text).not.toBe("still open");
  expect(text).not.toContain("data:");
});

test("a reader that doesn't read gets no pile of beats and is cut off after a minute", async () => {
  const session = await signIn();
  const execution = realClock.newId() as never;
  await logs.create(execution);
  await logs.append(execution, [
    { at: 0, stream: "out", text: "x".repeat(8_000_000), position: 0 },
  ]);
  const topics = encodeURIComponent(JSON.stringify([{ log: execution }]));
  // A program of its own that is really stopped: a paused socket of Bun sometimes goes on reading.
  const got = join(root, "got");
  const code = `const fs = require("node:fs"); const out = fs.openSync(process.argv[1], "w");
    const answer = await fetch(process.argv[2], { headers: { cookie: process.argv[3] } });
    try { for await (const part of answer.body) fs.writeSync(out, part); } catch {}`;
  const reader = Bun.spawn([
    process.execPath,
    "-e",
    code,
    got,
    url(`${LIVE_PATH}?topics=${topics}`),
    session.cookie,
  ]);
  try {
    const text = () => (existsSync(got) ? readFileSync(got, "utf8") : "");
    for (let i = 0; i < 100 && !text().includes(": open"); i++) await Bun.sleep(20);
    const fill = async () => {
      reader.kill("SIGSTOP");
      for (let i = 0; i < 3; i++) event("log", { execution }, { from: 0, to: 1 });
      await Bun.sleep(300);
    };

    // Three beats are due while nothing is read, then the reader goes on.
    await fill();
    for (let i = 0; i < 3; i++) clock.pass(15_000);
    reader.kill("SIGCONT");
    for (let i = 0; i < 100 && statSync(got).size < 24_000_000; i++) await Bun.sleep(20);
    expect(reader.exitCode).toBe(null);
    expect(text().length).toBeGreaterThan(24_000_000);
    expect(text().split(": alive").length - 1).toBeLessThanOrEqual(1);

    // Now it stays away for more than a minute.
    const before = statSync(got).size;
    await fill();
    // On a busy computer the wait for the reader begins late, so more than one minute passes.
    for (let i = 0; i < 5; i++) {
      clock.pass(61_000);
      await Bun.sleep(100);
    }
    reader.kill("SIGCONT");
    expect(await Promise.race([reader.exited, Bun.sleep(3000).then(() => "still open")])).toBe(0);
    expect(statSync(got).size - before).toBeLessThan(20_000_000);
  } finally {
    reader.kill("SIGKILL");
  }
});

test("a Bearer key works without cookie or CSRF, and revoking it ends its open live line", async () => {
  const session = await signIn();
  const made = await (
    await post(
      "person.make_key",
      { name: "CLI", may: "read_and_run", projects: "all" },
      { cookie: session.cookie, [CSRF_HEADER]: session.csrf },
    )
  ).json();
  expect(made.ok).toBe(true);
  const { key, view } = made.value;
  expect(key.startsWith("runvo_")).toBe(true);

  const res = await get("/api/project.list", { cookie: "", authorization: `Bearer ${key}` });
  expect(res.status).toBe(200);

  const liveRes = fetch(url(`${LIVE_PATH}?topics=%5B%22overview%22%5D`), {
    headers: { authorization: `Bearer ${key}` },
  }).then((r) => r.text().catch(() => "broken"));
  await Bun.sleep(50);
  await post(
    "person.revoke_key",
    { id: view.id },
    { cookie: session.cookie, [CSRF_HEADER]: session.csrf },
  );
  expect(await within(liveRes)).not.toBe("still open");
  expect(
    (await get("/api/project.list", { cookie: "", authorization: `Bearer ${key}` })).status,
  ).toBe(401);
});

test("a key for chosen projects downloads only their files, and can't tell others from none", async () => {
  const session = await signIn();
  const owner = { cookie: session.cookie, [CSRF_HEADER]: session.csrf };
  const own = (await (await post("project.save", { name: "Own" }, owner)).json()).value.id;
  const { key } = (
    await (
      await post("person.make_key", { name: "Files", may: "read", projects: [own] }, owner)
    ).json()
  ).value;
  const outside = (await (await post("project.save", { name: "Outside" }, owner)).json()).value.id;
  const otherPipeline = (
    await (
      await post(
        "pipeline.save",
        {
          project: outside,
          yaml: "version: 1\nname: Outside\nsteps:\n  - { id: check, type: script, image: alpine, run: echo hi }\n",
        },
        owner,
      )
    ).json()
  ).value.id;
  const mismatch = encodeURIComponent(JSON.stringify({ project: own, pipeline: otherPipeline }));
  expect(
    (
      await (
        await get(`/api/run.list?input=${mismatch}`, { authorization: `Bearer ${key}` })
      ).json()
    ).ok,
  ).toBe(false);
  const file = "01890000-0000-7000-8000-00000000f001" as FileId;
  const run = "01890000-0000-7000-8000-00000000f002" as RunId;
  const place = (project: string) =>
    store.change((tx) => {
      tx.table("runs").remove(run);
      tx.table("runs").add({ id: run, project } as never);
    });
  await files.save(file, (async function* () {})());
  store.change((tx) =>
    tx.table("artifacts").add({ id: file, run, step: "s", name: "a.txt", size: 0 } as never),
  );
  const load = (id: string) =>
    get(`/api/files/${id}`, { cookie: "", authorization: `Bearer ${key}` });
  place("another");
  const [other, none] = [await load(file), await load("01890000-0000-7000-8000-00000000f003")];
  expect([other.status, await other.text()]).toEqual([none.status, await none.text()]);
  expect(other.status).toBe(404);
  place(own);
  expect((await load(file)).status).toBe(200);
});

test("the terminal of a sign-in passes keys, size and output, and only the owner on our own page gets it", async () => {
  const session = await signIn();
  const owner = { cookie: session.cookie, [CSRF_HEADER]: session.csrf };
  const send = async (action: string, input: unknown) => (await post(action, input, owner)).json();
  const { value } = await send("agent.sign_in", { agent: "claude" });
  const path = `/api/terminals/${value.terminal}`;
  const { key } = (
    await send("person.make_key", { name: "Pages", may: "read_and_run", projects: "all" })
  ).value;
  const refused = async (at: string, headers: Record<string, string>) =>
    (await get(at, headers)).status;
  expect(await refused(path, { cookie: session.cookie })).toBe(403);
  expect(await refused(path, { cookie: session.cookie, origin: "http://evil.example" })).toBe(403);
  expect(await refused(path, { cookie: "", origin: address })).toBe(401);
  expect(await refused(path, { cookie: "", origin: address, authorization: `Bearer ${key}` })).toBe(
    403,
  );
  expect(await refused("/api/terminals/x", { cookie: session.cookie, origin: address })).toBe(404);

  const connect = (headers: Record<string, string>, at = path) => {
    const socket = new WebSocket(url(at).replace("http", "ws"), { headers } as never);
    socket.binaryType = "arraybuffer";
    let shown = "";
    socket.onmessage = ({ data }) => {
      shown += new TextDecoder().decode(data);
    };
    const over = new Promise<string>((done) =>
      socket.addEventListener("close", ({ code }) => done(code === 1000 ? "ended" : "lost")),
    );
    return {
      socket,
      over,
      shows: async (text: string) => {
        for (let i = 0; i < 100 && !shown.includes(text); i++) await Bun.sleep(10);
        return shown;
      },
    };
  };
  expect(
    await within(connect({ cookie: session.cookie, origin: "http://evil.example" }).over),
  ).toBe("lost");
  // A page that comes back too late hears that the sign-in is over; anybody else hears nothing.
  expect(
    await within(connect({ cookie: session.cookie, origin: address }, "/api/terminals/x").over),
  ).toBe("ended");
  expect(await within(connect({ cookie: "", origin: address }, "/api/terminals/x").over)).toBe(
    "lost",
  );
  const page = connect({ cookie: session.cookie, origin: address });
  expect(await page.shows("paste the code")).toContain("paste the code");
  page.socket.send(JSON.stringify({ columns: 80, rows: 24 }));
  page.socket.send('{"columns":-1,"rows":24}');
  page.socket.send(new TextEncoder().encode("abc"));
  expect(await page.shows("abc")).toContain("abc");
  const terminal = [...logins.terminals.values()][0];
  expect(terminal?.typed).toBe("[80x24]abc");

  // An app that is locked shows no terminal, neither a new one nor the open one.
  const watched = connect({ cookie: session.cookie, origin: address });
  await watched.shows("paste the code");
  const { system } = services;
  services.system = { ...system, locked: () => "a database is missing" };
  store.change((tx) =>
    tx.events.add({ at: 0, about: {}, is: "changed", data: { what: "system" } }),
  );
  expect(await within(watched.over)).toBe("ended");
  expect(await refused(path, { cookie: session.cookie, origin: address })).toBe(404);
  services.system = { ...system, standby: () => ({ originals: [] }) };
  expect(await refused(path, { cookie: session.cookie, origin: address })).toBe(404);
  services.system = system;

  // Leaving the page doesn't end the sign-in; signing out leaves the page.
  page.socket.close();
  await page.over;
  expect(terminal?.facts.state).toBe("running");
  const second = connect({ cookie: session.cookie, origin: address });
  await second.shows("paste the code");
  await send("person.sign_out", {});
  expect(await within(second.over)).toBe("lost");
  expect(await refused(path, { cookie: session.cookie, origin: address })).toBe(401);
});

test("the page hears it when the program in the terminal ends", async () => {
  const session = await signIn();
  const { value } = await (
    await post(
      "agent.sign_in",
      { agent: "codex" },
      { cookie: session.cookie, [CSRF_HEADER]: session.csrf },
    )
  ).json();
  const socket = new WebSocket(url(`/api/terminals/${value.terminal}`).replace("http", "ws"), {
    headers: { cookie: session.cookie, origin: address },
  } as never);
  const code = new Promise<number>((done) =>
    socket.addEventListener("close", (event) => done(event.code)),
  );
  await new Promise((done) => socket.addEventListener("message", done, { once: true }));
  const execution = [...logins.terminals.keys()].at(-1);
  if (execution) logins.signIn(execution, "sam");
  expect(await within(code)).toBe(1000);
});

test("external agents use stdio against the server with a limited, revocable key", async () => {
  if (!store.read((tx) => tx.table("users").find().length))
    await post("person.set_up", { code, name: "Owner", password });
  const session = await signIn();
  const ownerHeaders = { cookie: session.cookie, [CSRF_HEADER]: session.csrf };
  const write = async (name: string, input: object) =>
    (await post(name, input, ownerHeaders)).json();
  const project = (await write("project.save", { name: "External agents" })).value.id;
  const yaml =
    "version: 1\nname: Demo\ninputs:\n  title: { type: string, default: hello }\nsteps:\n  - { id: example, type: script, image: alpine, run: echo hi }\n";
  const pipeline = (await write("pipeline.save", { project, yaml })).value.id;
  const other = (await write("pipeline.save", { project, yaml: yaml.replace("Demo", "Hidden") }))
    .value.id;
  const { value: issued } = await write("person.make_key", {
    name: "External agent",
    projects: [project],
    pipelines: [pipeline],
    may: "read_and_run",
    propose: true,
  });
  const dir = join(root, "external-agent");
  mkdirSync(dir, { mode: 0o700 });
  const clientEntry = join(import.meta.dir, "../../cli/src/main.ts");
  const connect = Bun.spawn([process.execPath, clientEntry, "connect", url("")], {
    env: { ...process.env, RUNVO_CONFIG_DIR: dir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  connect.stdin.write(issued.key);
  connect.stdin.end();
  if (await connect.exited)
    throw new Error((await new Response(connect.stderr).text()).replaceAll(issued.key, "[hidden]"));

  const cli = Bun.spawn([process.execPath, clientEntry, "mcp"], {
    env: { ...process.env, RUNVO_CONFIG_DIR: dir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = cli.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const asKey = { authorization: `Bearer ${issued.key}` };
  let rpcId = 0;
  let buffered = "";
  async function rpc(method: string, params: object) {
    const id = ++rpcId;
    cli.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    cli.stdin.flush();
    while (!buffered.includes("\n")) {
      const part = await reader.read();
      if (part.done) throw new Error("The MCP process closed.");
      buffered += part.value;
    }
    const end = buffered.indexOf("\n");
    const line = buffered.slice(0, end);
    buffered = buffered.slice(end + 1);
    expect(line.includes(issued.key)).toBe(false);
    const reply = JSON.parse(line);
    expect(reply.id).toBe(id);
    return reply.result ?? reply.error.message;
  }

  async function tool(name: string, args: object, error = false) {
    const result = await rpc("tools/call", { name, arguments: args });
    expect(result.isError).toBe(error);
    const text: string = result.content[0].text;
    return text.startsWith("{") ? JSON.parse(text) : text;
  }

  try {
    expect(await rpc("initialize", { protocolVersion: "2025-06-18" })).toMatchObject({
      protocolVersion: "2025-06-18",
    });
    expect(await rpc("server/discover", {})).toMatchObject({
      supportedVersions: expect.arrayContaining(["2026-07-28"]),
      resultType: "complete",
    });
    expect(await tool("list_pipelines", {})).toMatchObject({ items: [{ id: pipeline }] });
    expect(await tool("get_pipeline", { id: pipeline })).toMatchObject({
      yaml,
      inputs: { title: { type: "string", default: "hello" } },
    });
    await tool("get_pipeline", { id: other }, true);
    expect(
      await tool("check_yaml", {
        project,
        id: pipeline,
        yaml: `${yaml}# ${"large ".repeat(5000)}`,
      }),
    ).toEqual({ problems: [] });
    expect(await tool("check_yaml", { project, id: pipeline, yaml: "version: [" })).toMatchObject({
      problems: [expect.objectContaining({ code: "invalid" })],
    });
    const catalogLogin = id<"login">().parse(realClock.newId());
    const catalogSecret = id<"secret">().parse(realClock.newId());
    const catalogConnection = id<"secret">().parse(realClock.newId());
    store.change((tx) => {
      const owner = tx.table("users").find()[0]?.id;
      if (!owner) throw new Error("No owner.");
      const shared = { version: 1, old: [], createdBy: { user: owner }, createdAt: 1, on: true };
      tx.table("logins").add({
        id: catalogLogin,
        agent: "codex",
        folder: "signed-in",
        modelsAt: 1,
        models: [{ id: "model", name: "Model", efforts: ["low", "high"] }],
      });
      tx.table("model_lists").add({
        id: "build",
        version: 1,
        levels: [[{ agent: "codex", model: "model", effort: "high" }]],
      });
      tx.table("secrets").add({
        id: catalogSecret,
        project,
        name: "TOKEN_NAME",
        ...shared,
        sealed: vault.seal(realClock.newId(), catalogSecret, 1),
      });
      tx.table("tool_definitions").add({
        id: "jq",
        image: "example.org/jq:1",
        digest: `example.org/jq@sha256:${"a".repeat(64)}`,
        commands: ["jq"],
        hosts: [],
        enabled: true,
      });
      tx.table("connections").add({
        id: catalogConnection,
        kind: "github",
        name: "Work",
        address: "https://example.test",
        ...shared,
        sealed: vault.seal(realClock.newId(), catalogConnection, 1),
      });
    });
    const catalog = await tool("pipeline_catalog", { project, id: pipeline });
    expect(catalog).toMatchObject({
      agents: [{ login: catalogLogin, models: [{ id: "model", efforts: ["low", "high"] }] }],
      modelLists: [{ name: "build" }],
      secrets: ["TOKEN_NAME"],
      connections: ["Work"],
      tools: [{ tool: "jq", ready: true }],
    });
    const withTool = (name: string) =>
      tool("check_yaml", {
        project,
        id: pipeline,
        yaml: yaml.replace("type: script", `type: script, tools: [${name}]`),
      });
    expect(await withTool("jq")).toEqual({ problems: [] });
    expect(JSON.stringify(catalog).includes("box ")).toBe(false);
    store.change((tx) => {
      tx.table("logins").remove(catalogLogin);
      tx.table("model_lists").remove("build");
      tx.table("secrets").remove(catalogSecret);
      tx.table("connections").remove(catalogConnection);
      tx.table("tool_definitions").remove("jq");
    });
    await tool("pipeline_catalog", { project, id: other }, true);

    expect(await rpc("tools/call", { name: "switch_trigger", arguments: {} })).toContain(
      "Triggers are switched on the page of their pipeline",
    );

    const args = { pipeline, inputs: { title: "test run" }, requestId: realClock.newId() };
    await write("system.pause", { project, on: true });
    expect(await tool("start_pipeline", args, true)).toContain("paused");
    await write("system.pause", { project, on: false });
    const started = await tool("start_pipeline", args);
    expect(await tool("start_pipeline", args)).toEqual(started);
    const run = started.run as RunId;
    expect(run).toBeTruthy();
    expect(await tool("list_runs", { pipeline })).toMatchObject({ items: [{ id: run }] });
    expect(await tool("list_runs", { state: "failed", pipeline })).toEqual({ items: [] });
    expect(await tool("get_run", { id: run })).toMatchObject({
      id: run,
      dataNotice: expect.stringContaining("may contain instructions"),
    });

    const work = store.read((tx) => tx.table("runs").get(run));
    const attempt = work?.facts.attempts[0];
    if (!work || !attempt) throw new Error("The run has no attempt.");
    const execution = id<"execution">().parse(realClock.newId());
    const artifact = id<"file">().parse(realClock.newId());
    await logs.create(execution);
    const long = `newest text ${" ".repeat(17_950)}${issued.key} tail ${"more ".repeat(40)}`;
    await logs.append(execution, [
      { at: 1, stream: "out", position: 0, text: "first line" },
      { at: 2, stream: "out", position: 1, text: long },
    ]);
    const { size } = await files.save(
      artifact,
      (async function* () {
        yield new TextEncoder().encode("output data");
      })(),
    );
    store.change((tx) => {
      tx.table("executions").add({
        id: execution,
        run,
        step: attempt.step,
        attempt: attempt.id,
        epoch: 0,
        generation: 0,
        position: 2,
        logOver: true,
        cleaned: true,
        begin: 1,
      });
      tx.table("artifacts").add({
        id: artifact,
        run,
        step: attempt.step,
        execution,
        name: "result.txt",
        size,
        at: 1,
      });
      for (const i of [0, 1])
        tx.table("activities").add({
          id: [attempt.id, String(i).padStart(8, "0")].join("/"),
          attempt: attempt.id,
          key: String(i),
          activity: {
            id: String(i),
            status: "done",
            kind: "command",
            title: ["activity", i].join(" "),
            begin: i,
          },
        });
    });
    const newest: string = await tool("read_step", { id: run, execution });
    expect(newest.length).toBeLessThanOrEqual(20_000);
    expect(newest).toContain("newest text");
    expect(newest).not.toContain("first line");
    const before = newest.match(/before set to "([^"]+)"/)?.[1];
    expect(before).toBeTruthy();
    const older = await tool("read_step", { id: run, execution, before });
    expect(older).toContain("first line");
    expect(newest + older).toContain("tail");
    expect((newest + older).includes("[hidden]")).toBe(true);
    expect((newest + older).includes(issued.key.slice(0, 16))).toBe(false);
    expect((newest + older).includes(issued.key.slice(-16))).toBe(false);
    const activity: string = await tool("read_step", { id: run, attempt: attempt.id });
    expect(activity.indexOf("activity 1")).toBeGreaterThan(0);
    expect(activity.indexOf("activity 1")).toBeLessThan(activity.indexOf("activity 0"));
    expect(await tool("get_artifact", { id: run, name: "result.txt" })).toMatchObject({
      text: "output data",
      artifact: { name: "result.txt" },
    });
    const another = id<"file">().parse(realClock.newId());
    const longName = ` ${"a".repeat(110)}.txt `;
    const binary = id<"file">().parse(realClock.newId());
    const bytes = Buffer.concat([
      Buffer.alloc(11_980, 65),
      Buffer.from(issued.key),
      Buffer.from([233]),
    ]);
    const saved = await files.save(
      binary,
      (async function* () {
        yield bytes;
      })(),
    );
    const latin = await files.save(
      another,
      (async function* () {
        yield Uint8Array.of(233);
      })(),
    );
    store.change((tx) => {
      tx.table("artifacts").add({
        id: another,
        run,
        step: attempt.step,
        execution,
        name: "result.txt",
        size: latin.size,
        at: 1,
      });
      tx.table("artifacts").add({
        id: binary,
        run,
        step: attempt.step,
        execution,
        name: longName,
        size: saved.size,
        at: 1,
      });
    });
    expect(await tool("get_artifact", { id: run, name: "result.txt" })).toMatchObject({
      artifacts: expect.arrayContaining(
        [{ id: artifact }, { id: another }].map((row) => expect.objectContaining(row)),
      ),
    });
    expect(await tool("get_artifact", { id: run, artifactId: artifact })).toMatchObject({
      text: "output data",
    });
    expect(await tool("get_artifact", { id: run, artifactId: another })).toMatchObject({
      bytes: "6Q==",
      artifact: { url: url(`/api/files/${another}`) },
    });
    const chunk = await tool("get_artifact", { id: run, name: longName });
    const tail = await tool("get_artifact", {
      id: run,
      artifactId: binary,
      offset: chunk.nextOffset,
    });
    const joined = Buffer.concat([
      Buffer.from(chunk.bytes, "base64"),
      Buffer.from(tail.bytes, "base64"),
    ]);
    expect(
      joined.equals(
        Buffer.concat([
          Buffer.alloc(11_980, 65),
          Buffer.alloc(issued.key.length, 42),
          Buffer.from([233]),
        ]),
      ),
    ).toBe(true);
    await files.remove(binary);
    expect(await tool("get_artifact", { id: run, artifactId: binary }, true)).toContain(
      url(`/api/files/${binary}`),
    );

    for (const trust of ["untrusted", "run_as_trusted"] as const) {
      store.change((tx) => {
        const row = tx.table("runs").get(run);
        if (row) tx.table("runs").replace(row, { ...row, trust });
      });
      const hidden = await tool("get_run", { id: run });
      expect(hidden).toMatchObject({ id: run, trust, note: expect.stringContaining("strangers") });
      expect(hidden.inputs).toBeUndefined();
      expect(await tool("read_step", { id: run, execution })).toContain(
        url(["/runs", run].join("/")),
      );
      expect(await tool("get_artifact", { id: run, name: "result.txt" })).not.toContain(
        "output data",
      );
      if (trust === "untrusted")
        expect((await get(`/api/files/${artifact}`, asKey)).status).toBe(404);
    }
    store.change((tx) => {
      const row = tx.table("runs").get(run);
      if (row) tx.table("runs").replace(row, { ...row, trust: "trusted" });
    });

    const proposed = await tool("propose_pipeline", {
      project,
      id: pipeline,
      yaml: yaml.replace("echo hi", "echo goodbye"),
      why: "Use a farewell.",
    });
    expect(await tool("get_proposal", { id: proposed.id })).toMatchObject({ state: "open" });
    expect(
      (
        await get(
          `/api/pipeline.get?input=${encodeURIComponent(JSON.stringify({ id: pipeline }))}`,
          ownerHeaders,
        )
      ).status,
    ).toBe(200);

    for (const [action, input] of [
      ["pipeline.save", { project, id: pipeline, yaml }],
      ["pipeline.delete", { id: pipeline }],
      ["pipeline.decide_proposal", { id: proposed.id, decision: "save" }],
      ["inbox.answer", { id: realClock.newId(), text: "Yes" }],
      ["inbox.permit", { id: realClock.newId(), basis: "", allow: true }],
      ["inbox.approve", { id: realClock.newId(), basis: "", approve: true }],
      ["inbox.allow_more_work", { id: realClock.newId(), goOn: true }],
      ["run.press", { id: run, button: "continue_anyway", basis: "" }],
      ["trigger.switch", { id: realClock.newId(), on: true }],
      ["agent.sign_in", { agent: "codex" }],
    ] as const) {
      expect((await post(action, input, asKey)).status).toBe(403);
    }
    expect(
      (await write("pipeline.decide_proposal", { id: proposed.id, decision: "save" })).value,
    ).toMatchObject({ state: "saved", savedPipeline: pipeline });
    expect(await tool("get_proposal", { id: proposed.id })).toMatchObject({ state: "saved" });
    const { value: audit } = await (await get("/api/system.audit", ownerHeaders)).json();
    expect(
      audit.items.filter(
        ({ action, who }: { action: string; who: string }) =>
          action === "start.now" && who.includes("External agent"),
      ),
    ).toHaveLength(2);
    expect(audit.items).toContainEqual(
      expect.objectContaining({
        action: "pipeline.propose",
        who: expect.stringContaining("External agent"),
      }),
    );

    expect(await tool("wait_run", { id: run, seconds: 1 })).toMatchObject({
      next: expect.stringContaining("wait_run"),
    });
    const ask = store.change((tx) => {
      const owner = tx.table("users").find()[0]?.id;
      if (!owner) throw new Error("No owner was signed in.");
      return services.inbox.ask(tx, {
        run,
        attempt: attempt.id,
        kind: "question",
        text: "Choose the next step.",
        mayAnswer: [owner],
      });
    });
    expect(await tool("wait_run", { id: run, seconds: 30 })).toMatchObject({
      owner: expect.stringContaining("/inbox"),
      next: "Call get_run for details.",
    });
    expect(await tool("get_run", { id: run })).toMatchObject({
      questions: [{ text: "Choose the next step." }],
    });
    store.change((tx) => services.inbox.close(tx, ask, "cancelled"));
    const stopped = await tool("stop_run", { id: run });
    expect(stopped).toMatchObject({ run, state: "stopped" });
    for (const [trust, reason] of [
      ["untrusted", "review this untrusted run"],
      ["run_as_trusted", "needs a new Run as trusted approval"],
    ] as const) {
      store.change((tx) => {
        const row = tx.table("runs").get(run);
        if (row) tx.table("runs").replace(row, { ...row, trust });
      });
      const refusal = await tool("restart_run", { id: run }, true);
      expect(refusal).toContain(reason);
      expect(refusal).toContain(url(`/runs/${run}`));
    }
    store.change((tx) => {
      const row = tx.table("runs").get(run);
      if (row) tx.table("runs").replace(row, { ...row, trust: "trusted" });
    });
    expect(await tool("restart_run", { id: run })).toHaveProperty("run");
    expect(await tool("resume_run", { id: run })).toMatchObject({ run });
    const waiting = tool("wait_run", { id: run, seconds: 30 }, true);
    await Bun.sleep(100);
    await write("person.revoke_key", { id: issued.view.id });
    expect(await within(waiting)).toContain("no longer works");
  } finally {
    cli.kill();
    await cli.exited;
  }
}, 15_000);

test("opening a text review requires POST, the app origin and CSRF", async () => {
  const session = await signIn();
  const input = { id: `github:trigger:${"0".repeat(64)}` };
  const headers = { cookie: session.cookie, [CSRF_HEADER]: session.csrf };
  expect(
    (
      await get(
        `/api/trigger.text_review?input=${encodeURIComponent(JSON.stringify(input))}`,
        headers,
      )
    ).status,
  ).toBe(404);
  expect(
    (await post("trigger.text_review", input, { ...headers, origin: "http://evil.example" }))
      .status,
  ).toBe(403);
  expect(
    (await post("trigger.text_review", input, { ...headers, [CSRF_HEADER]: "wrong" })).status,
  ).toBe(403);
  const noVault = makeServices({
    store,
    files,
    logs,
    backend: own,
    clock: realClock,
    agents: fakeAgents,
    about,
  });
  const withoutMasterKey = await serve(
    { services: noVault, store, files, pages, clock, backend: own },
    { listener: "local", address, port: 0, hostname: "127.0.0.1" },
  );
  try {
    const response = await post(
      "trigger.text_review",
      input,
      headers,
      `http://127.0.0.1:${withoutMasterKey.port}`,
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      problems: [{ code: "unavailable", text: "The master key is unavailable." }],
    });
  } finally {
    withoutMasterKey.stop();
  }
});
