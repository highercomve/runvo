import { expect, test } from "bun:test";
import { fakeClock, fakeStore } from "@runvo/fakes";
import type { Ports } from "@runvo/ports";
import { makeServices } from "..";
import { originAllowed } from ".";

const password = "a long password";
function start() {
  const clock = fakeClock();
  const store = fakeStore();
  const { people } = makeServices({ store, clock } as Partial<Ports> as Ports);
  const code = people.setUpCode() ?? "";
  const setUp = (given = code, listener: "local" | "private" | "public_app" = "local") => people.open({ code: given, name: "Owner", password }, listener, "1.1.1.1");
  return { clock, store, people, code, setUp };
}
const text = (result: { ok: boolean; problems?: { text: string }[] }) => result.problems?.[0]?.text ?? "ok";

test("the setup code works once, from a local or private listener", async () => {
  const { people, setUp, code } = start();
  expect(text(await setUp(code, "public_app"))).toContain("private address");
  expect((await setUp(code, "private")).ok).toBe(true);
  expect(text(await setUp())).toContain("already set up");
  expect(people.setUpCode()).toBeUndefined();
});

test("the setup code expires", async () => {
  const { clock, setUp } = start();
  clock.pass(15 * 60_000);
  expect(text(await setUp())).toContain("expired");
});

test("the setup code has limited attempts", async () => {
  const { setUp } = start();
  for (let i = 0; i < 5; i++) expect(text(await setUp("wrong"))).toContain("wrong");
  expect(text(await setUp())).toContain("Too many");
});

test("setup doesn't reopen when the users are gone", async () => {
  const { people, store, setUp } = start();
  await setUp();
  store.change((tx) => {
    for (const user of tx.table("users").find()) tx.table("users").remove(user.id);
  });
  expect(people.setUpCode()).toBeUndefined();
});

test("a session counts on its listener, needs the CSRF value to write, and ends", async () => {
  const { clock, store, people, setUp } = start();
  const opened = await setUp();
  if (!opened.ok) throw new Error("no session");
  const { cookie } = opened.value;
  const csrf = store.read((tx) => tx.table("sessions").find()[0]?.csrf) ?? "";
  expect(people.callerOf({ cookie, write: false }, "local").ok).toBe(true);
  expect(people.callerOf({ cookie, write: false }, "public_app").ok).toBe(false);
  expect(people.callerOf({ cookie, write: true }, "local").ok).toBe(false);
  expect(people.callerOf({ cookie, csrf: "other", write: true }, "local").ok).toBe(false);
  expect(people.callerOf({ cookie, csrf, write: true }, "local").ok).toBe(true);
  expect(JSON.stringify(store.everything())).not.toContain(cookie);
  clock.pass(30 * 24 * 60 * 60_000);
  expect(people.callerOf({ cookie, write: false }, "local").ok).toBe(false);
});

test("password sign-in, sign-out, and limited attempts", async () => {
  const { people, setUp } = start();
  await setUp();
  const signIn = (given: string) => people.open({ password: given }, "private", "2.2.2.2");
  const right = await signIn(password);
  if (!right.ok) throw new Error("not signed in");
  people.close(right.value.cookie);
  expect(people.callerOf({ cookie: right.value.cookie, write: false }, "private").ok).toBe(false);
  for (let i = 0; i < 10; i++) expect(text(await signIn("wrong password"))).toContain("Wrong password");
  expect(text(await signIn(password))).toContain("Too many");
});

test("recovery password attempts have their own limit without blocking sign-in", async () => {
  const { people, setUp } = start();
  await setUp();
  for (let i = 0; i < 10; i++) expect(text(await people.verifyPassword("wrong password"))).toContain("Wrong password");
  expect(text(await people.verifyPassword(password))).toContain("Too many attempts");
  expect((await people.open({ password }, "private", "2.2.2.2")).ok).toBe(true);
  for (let i = 0; i < 10; i++) expect(text(await people.open({ password: "wrong password" }, "private", "3.3.3.3"))).toContain("Wrong password");
  expect((await people.open({ password }, "private", "4.4.4.4")).ok).toBe(true);
});

test("the origin must be exactly the listener's", () => {
  expect(originAllowed("https://runvo.example.ts.net", "https://runvo.example.ts.net/")).toBe(true);
  expect(originAllowed("https://runvo-web.example.ts.net", "https://runvo.example.ts.net")).toBe(false);
  expect(originAllowed(undefined, "https://runvo.example.ts.net")).toBe(false);
});

test("a right password doesn't free the wrong ones that are still being checked", async () => {
  const { people, setUp } = start();
  await setUp();
  const wrong = Array.from({ length: 9 }, () => people.open({ password: "wrong" }, "private", "9.9.9.9"));
  const right = people.open({ password: "a long password" }, "private", "9.9.9.9");
  expect((await right).ok).toBe(true);
  await Promise.all(wrong);
  await people.open({ password: "wrong" }, "private", "9.9.9.9");
  expect(await people.open({ password: "a long password" }, "private", "9.9.9.9")).toMatchObject({ ok: false, problems: [{ text: expect.stringContaining("Too many") }] });
});
