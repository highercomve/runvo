import { expect, test } from "bun:test";
import type { RequestId, UserId } from "@runvo/core";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs, fakeStore } from "@runvo/fakes";
import { makeServices } from "../index";

const hour = 3_600_000;
const day = 24 * hour;
const start = Date.UTC(2027, 0, 3, 8, 59); // 03:59 in New York
const owner = { actor: { user: "owner" as UserId }, entry: "app" as const };
const request = "backup-test" as RequestId;

function world() {
  const store = fakeStore();
  const clock = fakeClock(start);
  const calls: { automatic: boolean; at: number }[] = [];
  const state: {
    lastGood?: number;
    error?: string;
    unchanged?: boolean;
    published?: { at: number; slot: number }[];
    blocked?: string;
    inspectionError?: string;
  } = {};
  function open() {
    const { system } = makeServices({
      store,
      clock,
      backend: fakeBackend(),
      files: fakeFiles(),
      logs: fakeLogs(),
    });
    system.configureBackup({
      backupsDir: "/test",
      createBackup: async ({ to }) => ({ path: to, size: 1, sealed: true }),
      scheduled: {
        timeZone: "America/New_York",
        inspect: async () => {
          if (state.inspectionError) throw new Error(state.inspectionError);
          return {
            files: [],
            automaticBytes: 0,
            totalBytes: 0,
            freeBytes: 10000,
            lastGood:
              state.lastGood === undefined ? undefined : { name: "local.rvb", at: state.lastGood },
            published: state.published,
            blocked: state.blocked,
          };
        },
        make: async ({ at, automatic }) => {
          calls.push({ at, automatic });
          if (state.error) throw new Error(state.error);
          if (state.unchanged) return undefined;
          state.lastGood = at;
          return {
            name: "local.rvb",
            source: automatic ? "automatic" : "manual",
            sealed: true,
            size: 1,
            at,
          };
        },
      },
    });
    return system;
  }
  store.change((tx) =>
    tx.table("users").add({ id: owner.actor.user, name: "Owner", secret: "", createdAt: start }),
  );
  const confirm = () =>
    store.change((tx) =>
      tx.table("settings").add({ id: "recovery", value: { confirmedAt: clock.now() } }),
    );
  return { store, clock, calls, state, open, confirm };
}

test("waits for the owner's 04:00 and catches up once on restart", async () => {
  const w = world();
  const first = w.open();
  w.confirm();
  await first.tickBackups();
  expect(w.calls).toEqual([]);
  w.clock.pass(60_000);
  await first.tickBackups();
  expect(w.calls).toEqual([{ at: start + 60_000, automatic: true }]);
  w.clock.pass(4 * day + hour);
  const restarted = w.open();
  await Promise.all([restarted.tickBackups(), restarted.tickBackups()]);
  await restarted.tickBackups();
  expect(w.calls).toHaveLength(2);
  expect(await restarted["system.backups"](owner, {}, request)).toMatchObject({
    value: {
      last: { text: "Backup saved." },
      settings: { hour: 4, frequency: "daily", limitBytes: 2_000_000_000 },
    },
  });
});

test("a confirmed key and a live installation permit scheduling; off and weekly use saved settings", async () => {
  const w = world();
  let system = w.open();
  w.clock.pass(hour);
  await system.tickBackups();
  expect(await system["system.backups"](owner, {}, request)).toMatchObject({
    value: { recoveryRequired: true },
  });
  expect(w.calls).toHaveLength(0);
  w.confirm();
  w.store.change((tx) => tx.table("settings").add({ id: "standby", value: {} }));
  system = w.open();
  w.clock.pass(day);
  await system.tickBackups();
  expect(w.calls).toHaveLength(0);
  const weekly = {
    frequency: "weekly" as const,
    hour: 6,
    timeZone: "America/New_York",
    limitBytes: 500,
  };
  expect(await system["system.backup_settings"](owner, weekly, request)).toMatchObject({
    ok: false,
  });
  w.store.change((tx) => tx.table("settings").remove("standby"));
  expect(await system["system.backup_settings"](owner, weekly, request)).toMatchObject({
    ok: true,
  });
  await system.tickBackups();
  expect(w.calls).toHaveLength(0);
  w.clock.pass(hour + 60_000);
  await system.tickBackups();
  expect(w.calls).toHaveLength(1);
  w.clock.pass(8 * day);
  await system["system.backup_settings"](owner, { ...weekly, frequency: "off" }, request);
  await system.tickBackups();
  expect(w.calls).toHaveLength(1);
  await system["system.backup_now"](owner, {}, request);
  expect(w.calls.at(-1)?.automatic).toBe(false);
  expect(await system["system.backup"](owner, {}, request)).toMatchObject({
    value: { path: "local.rvb" },
  });
});

test("unchanged checks keep a verified backup current while it exists", async () => {
  const w = world();
  w.confirm();
  const system = w.open();
  w.state.lastGood = start;
  w.state.unchanged = true;
  w.clock.pass(4 * day);
  await system.tickBackups();
  expect(await system["system.status"](owner, {}, request)).not.toHaveProperty(
    "value.backupProblem",
  );
  expect(await system["system.backups"](owner, {}, request)).toMatchObject({
    value: { last: { text: "Nothing changed since the last backup." } },
  });
  w.state.lastGood = undefined;
  await system.tickBackups();
  expect(await system["system.status"](owner, {}, request)).toMatchObject({
    value: { backupProblem: "The last good backup is overdue." },
  });
});

test("one alert is queued when a device becomes available and remains deduplicated during a size block", async () => {
  const w = world();
  w.confirm();
  const system = w.open();
  w.state.blocked = "The newest automatic backup exceeds the backup limit.";
  w.clock.pass(hour);
  await system.tickBackups();
  const batches = () => w.store.read((tx) => tx.table("push_batches").find());
  const desktop = () => w.store.read((tx) => tx.table("desktop_notifications").find());
  expect(batches()).toHaveLength(0);
  w.store.change((tx) =>
    tx.table("api_keys").add({
      id: w.clock.newId(),
      user: owner.actor.user,
      name: "Desktop",
      may: "desktop_notifications",
      hash: "",
      projects: "all",
      createdAt: w.clock.now(),
    }),
  );
  await system.tickBackups();
  expect(desktop()).toHaveLength(1);
  expect(batches()).toHaveLength(0);
  w.store.change((tx) =>
    tx.table("push_subscriptions").add({
      id: "device",
      user: owner.actor.user,
      device: "browser",
      session: "session",
      endpoint: "https://example.test/push",
      p256dh: "",
      auth: "",
    }),
  );
  await system.tickBackups();
  expect(batches()[0]?.pending).toEqual([{ backup: w.state.blocked }]);
  const batchId = batches()[0]?.id ?? "";
  w.store.change((tx) => tx.table("push_batches").remove(batchId));
  await system["system.backup_now"](owner, {}, request);
  await system.tickBackups();
  expect(batches()).toHaveLength(0);
  expect(desktop()).toHaveLength(1);
});

test("scheduled failures are audited; disabling backups or recovering the folder clears the overview", async () => {
  const w = world();
  w.confirm();
  const system = w.open();
  w.state.inspectionError = "Could not read the backup folder.";
  w.clock.pass(hour);
  await system.tickBackups();
  expect(await system["system.status"](owner, {}, request)).toMatchObject({
    value: { backupProblem: w.state.inspectionError },
  });
  w.state.inspectionError = undefined;
  w.state.error = "The disk is full.";
  await system.tickBackups();
  expect(w.store.read((tx) => tx.table("audit").find())).toContainEqual(
    expect.objectContaining({
      action: "system.backup_scheduled",
      allowed: false,
      about: w.state.error,
    }),
  );
  const settings = { frequency: "off" as const, hour: 4, timeZone: "UTC", limitBytes: 1000 };
  await system["system.backup_settings"](owner, settings, request);
  expect(await system["system.status"](owner, {}, request)).not.toHaveProperty(
    "value.backupProblem",
  );
  await system["system.backup_now"](owner, {}, request);
  expect(await system["system.status"](owner, {}, request)).toMatchObject({
    value: { backupProblem: "The disk is full." },
  });
});

test("a restart counts only the archive for the same appointment", async () => {
  const w = world();
  w.confirm();
  w.clock.pass(hour);
  w.state.lastGood = w.clock.now(); // A recent manual or update backup does not count.
  const restarted = w.open();
  await restarted.tickBackups();
  expect(w.calls).toHaveLength(1);
  w.clock.pass(day);
  const at = w.clock.now();
  w.state.published = [{ slot: start + day + 60_000, at }];
  await w.open().tickBackups();
  expect(w.calls).toHaveLength(1);
  expect(await restarted["system.backups"](owner, {}, request)).toMatchObject({
    value: { last: { at, text: "Backup saved." } },
  });
});

test("an existing owner adopts the browser zone once and explicit settings take precedence", async () => {
  const w = world();
  const system = w.open();
  expect(await system["system.status"](owner, {}, request)).toMatchObject({
    value: { backupTimeZoneNeeded: true },
  });
  await system["system.backup_settings"](owner, { browserTimeZone: "Asia/Tokyo" }, request);
  await system["system.backup_settings"](owner, { browserTimeZone: "UTC" }, request);
  expect(await system["system.backups"](owner, {}, request)).toMatchObject({
    value: { settings: { timeZone: "Asia/Tokyo" } },
  });
  await system["system.backup_settings"](
    owner,
    { frequency: "daily", hour: 4, timeZone: "UTC", limitBytes: 500 },
    request,
  );
  expect(await system["system.backups"](owner, {}, request)).toMatchObject({
    value: { settings: { timeZone: "UTC" } },
  });
});
