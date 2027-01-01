import { expect, test } from "bun:test";
import type { Caller, RequestId, UserId } from "@runvo/core";
import { fakeBackend, fakeClock, fakeStore } from "@runvo/fakes";
import type { Ports } from "@runvo/ports";
import { jobsOfServices, makeServices } from "..";
import type { Runs } from "../interfaces";

const who: Caller = {
  actor: { user: "01890000-0000-7000-8000-000000000009" as UserId },
  entry: "app",
};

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
  expect([
    services.system.pausedAt(id, clock.now()),
    services.system.pausedAt("other" as never, clock.now()),
  ]).toEqual([true, false]);
  await services.system["system.pause"](who, { project: id, on: false }, request);

  const until = clock.now() + 1000;
  await services.system["system.pause"](who, { on: true, until, note: "holiday" }, request);
  expect(await services.system["system.status"](who, {}, request)).toMatchObject({
    ok: true,
    value: { paused: { until, note: "holiday" } },
  });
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
  await expect(services.system["system.stop_everything"](who, {}, request)).rejects.toThrow(
    "crash before saving",
  );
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
  expect(await services.system["system.status"](who, {}, request)).toMatchObject({
    ok: true,
    value: { locked: "The database is old." },
  });
  const outside = await services.system["system.status"](stranger, {}, request);
  expect(outside).toMatchObject({ ok: true, value: { signedIn: false, needsSetUp: true } });
  expect(outside.ok && outside.value.locked).toBeUndefined();
});

test("saved settings come back and can't reach the server's own rows", async () => {
  const { services } = start();
  await services.system["system.save_settings"](who, { theme: "dark" }, request);
  await services.system["system.save_settings"](who, { locked: "no", days: 3 }, request);
  expect(await services.system["system.settings"](who, {}, request)).toEqual({
    ok: true,
    value: { theme: "dark", locked: "no", days: 3 },
  });
  expect(services.system.locked()).toBeUndefined();
});

test("onboardingHidden persists across restart through system.save_settings", async () => {
  const { services, make } = start();
  await services.system["system.save_settings"](who, { onboardingHidden: true }, request);
  const restarted = make();
  expect(await restarted.system["system.settings"](who, {}, request)).toEqual({
    ok: true,
    value: { onboardingHidden: true },
  });
  await restarted.system["system.save_settings"](who, { onboardingHidden: false }, request);
  expect(await make().system["system.settings"](who, {}, request)).toEqual({
    ok: true,
    value: { onboardingHidden: false },
  });
});

test("pausedAt answers past and future times accurately, and global and project pauses hold together", async () => {
  const { services, clock } = start();
  const project = await services.projects["project.save"](who, { name: "site" }, request);
  if (!project.ok) throw new Error("no project");
  const id = project.value.id;

  const t0 = clock.now();
  // Reject end time in the past or now.
  expect(
    await services.system["system.pause"](who, { on: true, until: t0 }, request),
  ).toMatchObject({ ok: false });

  // Pause globally from t0 to t0 + 1000.
  await services.system["system.pause"](
    who,
    { on: true, until: t0 + 1000, note: "window" },
    request,
  );
  expect(services.system.pausedAt(id, t0 - 1)).toBe(false);
  expect(services.system.pausedAt(id, t0)).toBe(true);
  expect(services.system.pausedAt(id, t0 + 999)).toBe(true);
  expect(services.system.pausedAt(id, t0 + 1000)).toBe(false);
  expect(await services.system["system.status"](who, {}, request)).toMatchObject({
    ok: true,
    value: { paused: { since: t0, until: t0 + 1000, note: "window" } },
  });

  // Unpause manually at t0 + 500: past time t0 + 200 stays paused, t0 + 500 is not.
  clock.pass(500);
  await services.system["system.pause"](who, { on: false }, request);
  expect(services.system.pausedAt(id, t0 + 200)).toBe(true);
  expect(services.system.pausedAt(id, t0 + 500)).toBe(false);
  expect(services.system.pausedAt(id, t0 + 700)).toBe(false);

  // Both global and project pauses can hold at once; clearing one keeps the other.
  await services.system["system.pause"](who, { on: true, note: "all" }, request);
  await services.system["system.pause"](who, { project: id, on: true, note: "only site" }, request);
  expect(await services.projects["project.list"](who, {}, request)).toMatchObject({
    ok: true,
    value: [{ id, paused: true, pause: { note: "only site" } }],
  });
  await services.system["system.pause"](who, { on: false }, request);
  expect(services.system.pausedAt(id, clock.now())).toBe(true);
  expect(services.system.pausedAt("other" as never, clock.now())).toBe(false);
  await services.system["system.pause"](who, { project: id, on: false }, request);
  expect(services.system.pausedAt(id, clock.now())).toBe(false);
});

test("stop everything reports stopping count and stopped across server restarts", async () => {
  const { services, store, make } = start();
  store.change((tx) => {
    tx.table("runs").add({
      id: "run-1" as never,
      project: "p1" as never,
      pipeline: "pipe-1" as never,
      version: 1,
      startKey: "k1",
      by: who.actor,
      trust: "trusted",
      state: "running",
      begin: 1,
      facts: {
        attempts: [{ id: "a1", step: "s1", state: "running", stopRequested: true, quiet: false }],
      },
    } as never);
    tx.table("start_requests").add({
      id: "chk-1",
      pipeline: "pipe-1" as never,
      version: 1,
      inputs: {},
      by: who.actor,
      startKey: "k2",
      origin: { starter: "owner", code: { none: true }, text: [] },
      state: "checking",
      checkExecution: "exec-chk-1" as never,
      at: 1,
    } as never);
  });

  await services.system["system.stop_everything"](who, {}, request);

  // Simulate server restart by creating fresh services over the same store.
  const restarted = make();
  expect(await restarted.system["system.status"](who, {}, request)).toMatchObject({
    ok: true,
    value: { stopping: { left: 2, done: false } },
  });

  // Process the check's stop after the restart.
  await restarted.starts.check("chk-1");
  expect(await restarted.starts["start.get"](who, { id: "chk-1" }, request)).toMatchObject({
    ok: true,
    value: { state: "refused", problem: "Stopped.", stoppedBy: expect.any(String) },
  });
  expect(await restarted.system["system.status"](who, {}, request)).toMatchObject({
    ok: true,
    value: { stopping: { left: 1, done: false } },
  });

  // Confirm everything quiet -> status reports stopped (left: 0, done: true).
  store.change((tx) => {
    const run = tx.table("runs").get("run-1" as never);
    if (run) {
      tx.table("runs").replace(run, {
        ...run,
        state: "stopped",
        facts: {
          ...run.facts,
          attempts: [{ ...run.facts.attempts[0], state: "stopped", quiet: true }],
        } as never,
      });
    }
  });
  expect(await restarted.system["system.status"](who, {}, request)).toMatchObject({
    ok: true,
    value: { stopping: { left: 0, done: true } },
  });

  // Unpausing clears the stopped state.
  await restarted.system["system.pause"](who, { on: false }, request);
  const after = await restarted.system["system.status"](who, {}, request);
  expect(after.ok && after.value.stopping).toBeUndefined();
});

test("stop everything ignores runs started by tap afterwards and resumed attempts, and explains unclear steps", async () => {
  const { services, store, make } = start();
  store.change((tx) => {
    tx.table("runs").add({
      id: "run-old" as never,
      project: "p1" as never,
      pipeline: "pipe-1" as never,
      version: 1,
      startKey: "k-old",
      by: who.actor,
      trust: "trusted",
      state: "running",
      begin: 1,
      facts: {
        attempts: [
          { id: "a-old", step: "s1", state: "running", stopRequested: true, quiet: false },
        ],
      },
    } as never);
  });

  await services.system["system.stop_everything"](who, {}, request);

  // Start a new healthy run and add a new resumed attempt on run-old.
  store.change((tx) => {
    const old = tx.table("runs").get("run-old" as never);
    if (old) {
      tx.table("runs").replace(old, {
        ...old,
        state: "running",
        facts: {
          ...old.facts,
          attempts: [
            { id: "a-old", step: "s1", state: "stopped", stopRequested: true, quiet: true },
            { id: "a-resumed", step: "s1", state: "running", stopRequested: false, quiet: false },
          ],
        } as never,
      });
    }
    tx.table("runs").add({
      id: "run-new" as never,
      project: "p1" as never,
      pipeline: "pipe-1" as never,
      version: 1,
      startKey: "k-new",
      by: who.actor,
      trust: "trusted",
      state: "running",
      begin: 2,
      facts: {
        attempts: [
          { id: "a-new", step: "s1", state: "running", stopRequested: false, quiet: false },
        ],
      },
    } as never);
  });

  const restarted = make();
  expect(await restarted.system["system.status"](who, {}, request)).toMatchObject({
    ok: true,
    value: { stopping: { left: 0, done: true, unclear: 0 } },
  });

  // If the tracked attempt ends unclear (lost), status reports unclear count.
  store.change((tx) => {
    const old = tx.table("runs").get("run-old" as never);
    if (old) {
      tx.table("runs").replace(old, {
        ...old,
        facts: {
          ...old.facts,
          attempts: [
            { id: "a-old", step: "s1", state: "lost", stopRequested: true, quiet: false },
            { id: "a-resumed", step: "s1", state: "running", stopRequested: false, quiet: false },
          ],
        } as never,
      });
    }
  });
  expect(await restarted.system["system.status"](who, {}, request)).toMatchObject({
    ok: true,
    value: { stopping: { left: 1, done: false, unclear: 1 } },
  });
});

test("pause history counts naturally expired entries as closed under the 200 cap", async () => {
  const { services, clock, store } = start();
  const base = clock.now();
  // Create 205 short pauses that expire naturally by their until time.
  for (let i = 0; i < 205; i++) {
    await services.system["system.pause"](who, { on: true, until: clock.now() + 10 }, request);
    clock.pass(20);
  }
  const history = store.read(
    (tx) => tx.table("settings").get("pause_history")?.value as unknown[] | undefined,
  );
  expect(history?.length).toBeLessThanOrEqual(200);
  expect(services.system.pausedAt("any" as never, base)).toBe(false);
});

test("the model pick limit accepts only percentages above zero through 100", async () => {
  const { services } = start();
  const save = (modelPickUsageLimit: unknown) =>
    services.system["system.save_settings"](who, { modelPickUsageLimit }, request);
  expect(await save(100)).toEqual({ ok: true, value: null });
  for (const invalid of [0, -1, 101, Infinity, NaN, "90"]) {
    expect(await save(invalid)).toMatchObject({ ok: false, problems: [{ code: "invalid" }] });
  }
  expect(await services.system["system.settings"](who, {}, request)).toEqual({
    ok: true,
    value: { modelPickUsageLimit: 100 },
  });
});
