import { expect, test } from "bun:test";
import type { Caller, RequestId, UserId } from "@runvo/core";
import { fakeBackend, fakeClock, fakeStore } from "@runvo/fakes";
import type { Ports } from "@runvo/ports";
import { jobsOfServices, makeServices } from "..";
import type { Runs } from "../interfaces";

const who: Caller = { actor: { user: "01890000-0000-7000-8000-000000000009" as UserId }, entry: "app" };
const stranger: Caller = { actor: { service: "app", id: "visitor" }, entry: "app" };
const request = "r" as RequestId;

function start() {
  const ports = { store: fakeStore(), clock: fakeClock(), backend: fakeBackend() };
  const make = () => makeServices(ports as Partial<Ports> as Ports);
  const services = make();
  let stopped = 0;
  let failing = false;
  services.runs = {
    stopAll(tx) {
      stopped++;
      tx.table("settings").add({ id: "stopped", value: true });
      // The save of this very transaction fails.
      if (failing) ports.store.failNext();
    },
  } as Partial<Runs> as Runs;
  const failStop = () => {
    failing = true;
  };
  return { ...ports, services, make, failStop, stops: () => stopped };
}

test("a pause holds until its end, for the app or one project", async () => {
  const { services, clock } = start();
  const project = await services.projects["project.save"](who, { name: "site" }, request);
  if (!project.ok) throw new Error("no project");
  const id = project.value.id;
  await services.system["system.pause"](who, { project: id, on: true }, request);
  expect([services.system.pausedAt(id, clock.now()), services.system.pausedAt("other" as never, clock.now())]).toEqual([true, false]);
  await services.system["system.pause"](who, { project: id, on: false }, request);

  const until = clock.now() + 1000;
  await services.system["system.pause"](who, { on: true, until, note: "holiday" }, request);
  expect(await services.system["system.status"](who, {}, request)).toMatchObject({ ok: true, value: { paused: { until, note: "holiday" } } });
  expect(services.system.pausedAt(id, until - 1)).toBe(true);
  expect(services.system.pausedAt(id, until)).toBe(false);
});

test("stop everything pauses and stops the runs", async () => {
  const { services, clock, stops } = start();
  await services.system["system.stop_everything"](who, {}, request);
  expect(services.system.pausedAt("any" as never, clock.now())).toBe(true);
  expect(stops()).toBe(1);
});

test("a stop that can't be saved leaves neither the pause nor the stop", async () => {
  const { services, store, clock, make, failStop } = start();
  failStop();
  await expect(services.system["system.stop_everything"](who, {}, request)).rejects.toThrow("crash before saving");
  expect(services.system.pausedAt("any" as never, clock.now())).toBe(false);
  expect(make().system.pausedAt("any" as never, clock.now())).toBe(false);
  expect(store.everything().tables.settings?.stopped).toBeUndefined();
});

test("the runner hears of the lock also after a broken connection and a restart", async () => {
  const { services, store, clock, backend } = start();
  backend.lose("lock", "before");
  await services.system.lock("The database is old.");
  const [job] = store.everything().jobs;
  expect(job?.job).toEqual({ do: "lock_runner" });
  const work = jobsOfServices({ store, clock, backend });
  backend.lose("lock", "before");
  await expect(work({ do: "lock_runner" })).rejects.toThrow();
  await work({ do: "lock_runner" });
  expect(backend.asked.at(-1)).toEqual({ request: "lock", what: ["The database is old."] });
  expect(work({ do: "tidy_up" })).toBeUndefined();
});

test("the lock and its job are saved together", async () => {
  const { services, store } = start();
  store.failNext();
  await expect(services.system.lock("x")).rejects.toThrow();
  expect([services.system.locked(), store.everything().jobs.length]).toEqual([undefined, 0]);
});

test("the lock is kept, tells the runner, and says nothing to strangers", async () => {
  const { services, backend, make } = start();
  await services.system.lock("The database is old.");
  await services.system.lock("Another reason.");
  expect(backend.asked.map((a) => a.request)).toEqual(["lock", "lock"]);
  expect(make().system.locked()).toBe("The database is old.");
  expect(await services.system["system.status"](who, {}, request)).toMatchObject({ ok: true, value: { locked: "The database is old." } });
  const outside = await services.system["system.status"](stranger, {}, request);
  expect(outside).toMatchObject({ ok: true, value: { signedIn: false, needsSetUp: true } });
  expect(outside.ok && outside.value.locked).toBeUndefined();
});

test("saved settings come back and can't reach the server's own rows", async () => {
  const { services } = start();
  await services.system["system.save_settings"](who, { theme: "dark" }, request);
  await services.system["system.save_settings"](who, { locked: "no", days: 3 }, request);
  expect(await services.system["system.settings"](who, {}, request)).toEqual({ ok: true, value: { theme: "dark", locked: "no", days: 3 } });
  expect(services.system.locked()).toBeUndefined();
});
