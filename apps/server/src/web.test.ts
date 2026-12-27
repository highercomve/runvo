import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CSRF_HEADER, LIVE_PATH } from "@runvo/api";
import type { FileId, RunId } from "@runvo/core";
import { fakeBackend, fakeFiles, fakeLogs, fakeStore } from "@runvo/fakes";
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
const services = makeServices({ store, files, logs: fakeLogs(), backend: fakeBackend(), clock: realClock });
const address = "http://localhost:8080";
const server = serve({ services, store, files, pages }, { listener: "local", address, port: 0, hostname: "127.0.0.1" });
const secure = serve({ services, store, files, pages }, { listener: "private", address: "https://runvo.example", port: 0, hostname: "127.0.0.1" });
afterAll(() => {
  server.stop(true);
  secure.stop(true);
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
  expect(await call("system.backup", {})).toMatchObject({ problems: [{ code: "unavailable", text: "This isn't available yet." }] });
  expect(await (await get("/api/trigger.list?input=%7B%7D")).json()).toMatchObject({ problems: [{ code: "unavailable", text: "This isn't available yet." }] });
  expect((await get("/api/nothing.here")).status).toBe(404);
  expect((await get("/api/terminals/x", { origin: address })).status).toBe(503);
  expect((await get("/api/terminals/x")).status).toBe(403);
});

test("a broken request gets an answer", async () => {
  const bad = await fetch(url("/api/project.save"), { method: "POST", headers: { origin: address, cookie, [CSRF_HEADER]: csrf }, body: "{" });
  expect(bad.status).toBe(400);
  expect((await get("/api/run.get?input=nonsense")).status).toBe(400);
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
