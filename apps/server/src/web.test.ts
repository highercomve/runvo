import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CSRF_HEADER, LIVE_PATH } from "@runvo/api";
import type { FileId, RunId } from "@runvo/core";
import { fakeAgents, fakeBackend, fakeClock, fakeFiles, fakeLogins, fakeLogs, fakeStore } from "@runvo/fakes";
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
const own: typeof backend = new Proxy(backend, { get: (target, name) => Reflect.get(logins.requests, name) ?? Reflect.get(target, name) });
const services = makeServices({ store, files, logs, backend: own, clock: realClock, agents: fakeAgents });
/** Moves only the beats and time limits of the web layer. */
const clock = fakeClock();
const address = "http://localhost:8080";
const server = await serve({ services, store, files, pages, clock, backend: own }, { listener: "local", address, port: 0, hostname: "127.0.0.1" });
const secure = await serve({ services, store, files, pages, clock, backend: own }, { listener: "private", address: "https://runvo.example", port: 0, hostname: "127.0.0.1" });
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
const get = (path: string, headers: Record<string, string> = {}) => fetch(url(path), { headers: { cookie, ...headers } });
const post = (action: string, input: unknown, headers: Record<string, string> = {}, to = url("")) =>
  fetch(`${to}/api/${action}`, { method: "POST", headers: { origin: address, cookie, [CSRF_HEADER]: csrf, ...headers }, body: JSON.stringify({ input, request: `r${++made}` }) });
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
  const done = await post("person.sign_in", { password }, { origin: "https://runvo.example", cookie: "" }, `http://127.0.0.1:${secure.port}`);
  const set = done.headers.get("set-cookie") ?? "";
  expect(set).toStartWith("__Host-runvo=");
  expect(set).toContain("Secure");
  // A session of one listener doesn't count on another.
  expect((await get("/api/project.list", { cookie: set.split(";")[0] ?? "" })).status).toBe(401);
});

test("a write needs the sign-in, the origin and the CSRF value", async () => {
  expect((await post("project.save", { name: "a" }, { cookie: "" })).status).toBe(401);
  expect((await post("project.save", { name: "a" }, { origin: "http://evil.example" })).status).toBe(403);
  expect((await post("project.save", { name: "a" }, { [CSRF_HEADER]: "wrong" })).status).toBe(403);
  expect(await call("project.save", { name: "site" })).toMatchObject({ ok: true, value: { name: "site" } });
  expect(await (await get("/api/project.list")).json()).toMatchObject({ ok: true, value: [{ name: "site" }] });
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
    expect((await fetch(new URL("/hooks", target), { method: "POST", body: "x".repeat(6_000_000) })).status).toBe(404);
  }
});

test("a broken request gets an answer", async () => {
  const bad = await fetch(url("/api/project.save"), { method: "POST", headers: { origin: address, cookie, [CSRF_HEADER]: csrf }, body: "{" });
  expect(bad.status).toBe(400);
  expect((await get("/api/run.get?input=nonsense")).status).toBe(400);
  const huge = await post("project.save", { name: "x".repeat(6_000_000) });
  expect(await huge.json()).toMatchObject({ problems: [{ text: "This request is too large." }] });
});

test("the live line starts at once and sends what was missed", async () => {
  await call("project.save", { name: "second" });
  const stop = new AbortController();
  const response = await fetch(url(`${LIVE_PATH}?topics=%5B%22overview%22%5D&after=0`), { headers: { cookie }, signal: stop.signal });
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
  store.change((tx) => tx.table("artifacts").add({ id, run: "r" as RunId, step: "s", execution: "e" as never, name: "page ü.html", size: 18, at: 1 }));
  const found = await get(`/api/files/${id}`);
  expect(await found.text()).toBe("<script>1</script>");
  expect(found.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''page%20%C3%BC.html");
  expect(found.headers.get("content-type")).toBe("application/octet-stream");
  expect(found.headers.get("x-content-type-options")).toBe("nosniff");
  expect((await get(`/api/files/${id}`, { cookie: "" })).status).toBe(401);
  expect((await get(`/api/files/${realClock.newId()}`)).status).toBe(404);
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
  const response = await fetch(url(`${LIVE_PATH}?topics=%5B%22overview%22%5D`), { headers: { cookie: session } });
  return response.text().catch(() => "broken");
}
const within = <T>(work: Promise<T>) => Promise.race([work, Bun.sleep(2000).then(() => "still open" as const)]);
const event = (is: string, about: object = {}, data: object = { what: "system" }) => store.change((tx) => void tx.events.add({ at: 0, about, is, data }));

test("signing out ends the live line at once, also from another session", async () => {
  const [one, two] = [await signIn(), await signIn()];
  const own = line(one.cookie);
  const other = line(two.cookie);
  await Bun.sleep(50);
  await post("person.sign_out", {}, { cookie: one.cookie, [CSRF_HEADER]: one.csrf });
  expect(await within(own)).not.toBe("still open");
  expect(await within(other)).toBe("still open");

  const third = await signIn();
  await post("person.sign_out", { everywhere: true }, { cookie: third.cookie, [CSRF_HEADER]: third.csrf });
  expect(await within(other)).not.toBe("still open");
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
  await logs.append(execution, [{ at: 0, stream: "out", text: "x".repeat(8_000_000), position: 0 }]);
  const topics = encodeURIComponent(JSON.stringify([{ log: execution }]));
  // A program of its own that is really stopped: a paused socket of Bun sometimes goes on reading.
  const got = join(root, "got");
  const code = `const fs = require("node:fs"); const out = fs.openSync(process.argv[1], "w");
    const answer = await fetch(process.argv[2], { headers: { cookie: process.argv[3] } });
    try { for await (const part of answer.body) fs.writeSync(out, part); } catch {}`;
  const reader = Bun.spawn([process.execPath, "-e", code, got, url(`${LIVE_PATH}?topics=${topics}`), session.cookie]);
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
  const made = await (await post("person.make_key", { name: "CLI", may: "read_and_run", projects: "all" }, { cookie: session.cookie, [CSRF_HEADER]: session.csrf })).json();
  expect(made.ok).toBe(true);
  const { key, view } = made.value;
  expect(key.startsWith("runvo_")).toBe(true);

  const res = await get("/api/project.list", { cookie: "", authorization: `Bearer ${key}` });
  expect(res.status).toBe(200);

  const liveRes = fetch(url(`${LIVE_PATH}?topics=%5B%22overview%22%5D`), { headers: { authorization: `Bearer ${key}` } }).then((r) => r.text().catch(() => "broken"));
  await Bun.sleep(50);
  await post("person.revoke_key", { id: view.id }, { cookie: session.cookie, [CSRF_HEADER]: session.csrf });
  expect(await within(liveRes)).not.toBe("still open");
  expect((await get("/api/project.list", { cookie: "", authorization: `Bearer ${key}` })).status).toBe(401);
});

test("a key for chosen projects downloads only their files, and can't tell others from none", async () => {
  const session = await signIn();
  const owner = { cookie: session.cookie, [CSRF_HEADER]: session.csrf };
  const own = (await (await post("project.save", { name: "Own" }, owner)).json()).value.id;
  const { key } = (await (await post("person.make_key", { name: "Files", may: "read", projects: [own] }, owner)).json()).value;
  const file = "01890000-0000-7000-8000-00000000f001" as FileId;
  const run = "01890000-0000-7000-8000-00000000f002" as RunId;
  const place = (project: string) =>
    store.change((tx) => {
      tx.table("runs").remove(run);
      tx.table("runs").add({ id: run, project } as never);
    });
  await files.save(file, (async function* () {})());
  store.change((tx) => tx.table("artifacts").add({ id: file, run, step: "s", name: "a.txt", size: 0 } as never));
  const load = (id: string) => get(`/api/files/${id}`, { cookie: "", authorization: `Bearer ${key}` });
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
  const { key } = (await send("person.make_key", { name: "Pages", may: "read_and_run", projects: "all" })).value;
  const refused = async (at: string, headers: Record<string, string>) => (await get(at, headers)).status;
  expect(await refused(path, { cookie: session.cookie })).toBe(403);
  expect(await refused(path, { cookie: session.cookie, origin: "http://evil.example" })).toBe(403);
  expect(await refused(path, { cookie: "", origin: address })).toBe(401);
  expect(await refused(path, { cookie: "", origin: address, authorization: `Bearer ${key}` })).toBe(403);
  expect(await refused("/api/terminals/x", { cookie: session.cookie, origin: address })).toBe(404);

  const connect = (headers: Record<string, string>, at = path) => {
    const socket = new WebSocket(url(at).replace("http", "ws"), { headers } as never);
    socket.binaryType = "arraybuffer";
    let shown = "";
    socket.onmessage = ({ data }) => {
      shown += new TextDecoder().decode(data);
    };
    const over = new Promise<string>((done) => socket.addEventListener("close", ({ code }) => done(code === 1000 ? "ended" : "lost")));
    return {
      socket,
      over,
      shows: async (text: string) => {
        for (let i = 0; i < 100 && !shown.includes(text); i++) await Bun.sleep(10);
        return shown;
      },
    };
  };
  expect(await within(connect({ cookie: session.cookie, origin: "http://evil.example" }).over)).toBe("lost");
  // A page that comes back too late hears that the sign-in is over; anybody else hears nothing.
  expect(await within(connect({ cookie: session.cookie, origin: address }, "/api/terminals/x").over)).toBe("ended");
  expect(await within(connect({ cookie: "", origin: address }, "/api/terminals/x").over)).toBe("lost");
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
  store.change((tx) => tx.events.add({ at: 0, about: {}, is: "changed", data: { what: "system" } }));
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
  const { value } = await (await post("agent.sign_in", { agent: "codex" }, { cookie: session.cookie, [CSRF_HEADER]: session.csrf })).json();
  const socket = new WebSocket(url(`/api/terminals/${value.terminal}`).replace("http", "ws"), { headers: { cookie: session.cookie, origin: address } } as never);
  const code = new Promise<number>((done) => socket.addEventListener("close", (event) => done(event.code)));
  await new Promise((done) => socket.addEventListener("message", done, { once: true }));
  const execution = [...logins.terminals.keys()].at(-1);
  if (execution) logins.signIn(execution, "sam");
  expect(await within(code)).toBe(1000);
});
