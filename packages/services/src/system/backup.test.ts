import { describe, expect, test } from "bun:test";
import {
  type ExecutionId,
  type FileId,
  ok,
  type PipelineId,
  type ProjectId,
  type RequestId,
  type RunId,
  type SecretId,
  type TriggerId,
  type UserId,
} from "@runvo/core";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs, fakeStore } from "@runvo/fakes";
import { makeServices } from "../index";
import { tidyUp } from "../retention";
import { beginBackupHold, STANDBY_REFUSAL } from "./backup";

function makeWorld(installation = "orig-inst-1") {
  const store = fakeStore();
  const files = fakeFiles();
  const logs = fakeLogs();
  const backend = fakeBackend();
  const clock = fakeClock(1_700_000_000_000);
  const services = makeServices({ store, files, logs, backend, clock });
  const written: { to: string; now: number }[] = [];
  services.system.configureBackup({
    backupsDir: "/backups",
    installation,
    createBackup: async ({ to, now }) => {
      written.push({ to, now });
      return { path: to, size: 1234, sealed: true };
    },
  });

  const owner = { actor: { user: "owner-1" as UserId }, entry: "app" as const };
  store.change((tx) => {
    tx.table("users").add({
      id: "owner-1" as UserId,
      name: "Owner",
      secret: "hash",
      createdAt: clock.now(),
    });
    tx.table("projects").add({
      id: "proj-1" as ProjectId,
      name: "Demo",
      createdBy: owner.actor,
      createdAt: clock.now(),
    });
    tx.table("pipelines").add({
      id: "pipe-1" as PipelineId,
      project: "proj-1" as ProjectId,
      name: "Deploy",
      on: true,
      version: 1,
    });
    tx.table("pipeline_versions").add({
      id: "pipe-1/1",
      pipeline: "pipe-1" as PipelineId,
      version: 1,
      yaml: "name: Deploy\nsteps:\n  - id: a\n    image: alpine:3.20\n    run: echo hi\n",
      compiled: {
        pipeline: {
          name: "Deploy",
          steps: [{ type: "script", id: "a", image: "alpine:3.20", run: "echo hi" }],
        },
        steps: [
          { step: { type: "script", id: "a", image: "alpine:3.20", run: "echo hi" }, after: [] },
        ],
      } as never,
      images: { "alpine:3.20": { digest: `alpine@sha256:${"0".repeat(64)}` } },
      by: owner.actor,
      at: clock.now(),
    });
  });

  return { store, files, logs, backend, clock, services, owner, written };
}

describe("system backup, standby and go live", () => {
  test("a lost live claim blocks readiness without permanently locking the installation", async () => {
    const w = makeWorld("copy-id");
    w.store.change((tx) => tx.table("settings").add({ id: "originals", value: ["first-id"] }));
    w.backend.liveClaims.set("first-id", "someone-else");
    expect(await w.services.system.ensureLiveClaim()).toBe(false);
    expect(w.services.system.locked()).toBeUndefined();
    w.backend.liveClaims.clear();
    expect(await w.services.system.ensureLiveClaim()).toBe(true);
    expect(w.backend.liveClaims.has("first-id")).toBe(true);
    w.store.close();
  });
  test("system.backup works even when the app is locked and passes backup details back", async () => {
    const w = makeWorld();
    await w.services.system.lock("mismatch");
    const res = await w.services.door.handle(
      { caller: w.owner, listener: "local", address: "127.0.0.1", session: "owner-session" },
      "system.backup",
      {},
      "req-backup-1" as RequestId,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.sealed).toBe(true);
    expect(res.value.size).toBe(1234);
    expect(w.written.length).toBe(1);
    w.store.close();
  });

  test("a second backup is refused while the first is still writing", async () => {
    const w = makeWorld();
    let finish = () => {};
    const waiting = new Promise<void>((done) => {
      finish = done;
    });
    let calls = 0;
    w.services.system.configureBackup({
      backupsDir: "/backups",
      createBackup: async ({ to }) => {
        calls++;
        await waiting;
        return { path: to, size: 1, sealed: false };
      },
    });
    const first = w.services.system["system.backup"](w.owner, {}, "first-backup" as RequestId);
    await Bun.sleep(0);
    const second = w.services.system["system.backup"](w.owner, {}, "second-backup" as RequestId);
    const answer = await Promise.race([second, Bun.sleep(20).then(() => "still waiting")]);
    finish();
    await first;
    expect(answer).toMatchObject({ ok: false });
    expect(calls).toBe(1);
    w.store.close();
  });

  test("retention waits while a backup hold is active", async () => {
    const w = makeWorld();
    const artId = "art-old" as FileId;
    await w.files.save(
      artId,
      (async function* () {
        yield Buffer.from("old");
      })(),
    );
    w.store.change((tx) => {
      tx.table("artifacts").add({
        id: artId,
        run: "r-old" as RunId,
        step: "a" as never,
        execution: "e-old" as ExecutionId,
        name: "old.txt",
        size: 3,
        at: w.clock.now() - 90 * 24 * 60 * 60 * 1000,
      });
    });

    const release = beginBackupHold();
    const skipped = await tidyUp({
      store: w.store,
      backend: w.backend,
      files: w.files,
      logs: w.logs,
      clock: w.clock,
    });
    expect(skipped).toEqual({ generationsRemoved: 0, artifactsRemoved: 0, logsRemoved: 0 });
    expect(w.store.read((tx) => tx.table("artifacts").get(artId)?.removedAt)).toBeUndefined();
    release();

    const after = await tidyUp({
      store: w.store,
      backend: w.backend,
      files: w.files,
      logs: w.logs,
      clock: w.clock,
    });
    expect(after.artifactsRemoved).toBe(1);
    w.store.close();
  });

  test("backup waits for retention already past its first check", async () => {
    const w = makeWorld();
    const artId = "racing-artifact" as FileId;
    await w.files.save(
      artId,
      (async function* () {
        yield Buffer.from("old");
      })(),
    );
    w.store.change((tx) =>
      tx.table("artifacts").add({
        id: artId,
        run: "r-old" as RunId,
        step: "a" as never,
        execution: "e-old" as ExecutionId,
        name: "old.txt",
        size: 3,
        at: w.clock.now() - 90 * 24 * 60 * 60 * 1000,
      }),
    );
    const originalUsage = w.backend.usage;
    let continueUsage = () => {};
    const waiting = new Promise<void>((done) => {
      continueUsage = done;
    });
    w.backend.usage = async () => {
      await waiting;
      return originalUsage();
    };
    const retention = tidyUp({
      store: w.store,
      backend: w.backend,
      files: w.files,
      logs: w.logs,
      clock: w.clock,
    });
    const backup = w.services.system["system.backup"](w.owner, {}, "race-backup" as RequestId);
    await Bun.sleep(10);
    expect(w.written.length).toBe(0);
    continueUsage();
    await retention;
    expect((await backup).ok).toBe(true);
    expect(w.written.length).toBe(1);
    w.store.close();
  });

  test("standby refuses starts, schedules and restart; go_live claims live container and advances schedules from now", async () => {
    const w = makeWorld("restored-id");
    const past = w.clock.now() - 3600_000;
    const trigId = "trig-1" as TriggerId;
    w.store.change((tx) => {
      tx.table("settings").add({ id: "originals", value: ["orig-first"] });
      tx.table("settings").add({
        id: "standby",
        value: { backupAt: past - 600_000, originals: ["orig-first"] },
      });
      tx.table("triggers").add({
        id: trigId,
        project: "proj-1" as ProjectId,
        pipeline: "pipe-1" as PipelineId,
        kind: "schedule",
        on: true,
        settings: { cron: "0 * * * *", timeZone: "UTC", name: "Hourly" },
        by: w.owner.actor,
        nextAt: past,
      });
      tx.table("runs").add({
        id: "run-1" as RunId,
        project: "proj-1" as ProjectId,
        pipeline: "pipe-1" as PipelineId,
        version: 1,
        startKey: "sk-1",
        by: w.owner.actor,
        trust: "trusted",
        state: "interrupted",
        begin: past,
        end: past + 1000,
        facts: {
          id: "run-1" as RunId,
          compiled: { pipeline: { name: "Deploy", steps: [] }, steps: [] } as never,
          inputs: {},
          state: "interrupted",
          wantStop: false,
          basis: 1,
          restartsExpired: true,
          attempts: [],
        },
      });
    });

    const services = makeServices({
      store: w.store,
      files: w.files,
      logs: w.logs,
      backend: w.backend,
      clock: w.clock,
    });

    // system.status reports standby
    const status = await services.system["system.status"](w.owner, {}, "req-s" as RequestId);
    expect(status.ok).toBe(true);
    if (status.ok) expect(status.value.standby?.originals).toEqual(["orig-first"]);

    // Start refused
    const start = await services.starts["start.now"](
      w.owner,
      { pipeline: "pipe-1" as PipelineId, inputs: {} },
      "req-st" as RequestId,
    );
    expect(start.ok).toBe(false);
    if (!start.ok) expect(start.problems[0]?.text).toBe(STANDBY_REFUSAL);

    // Restart refused
    const press = await services.runs["run.press"](
      w.owner,
      { id: "run-1" as RunId, button: "restart_run", basis: "1" },
      "req-pr" as RequestId,
    );
    expect(press.ok).toBe(false);
    if (!press.ok) expect(press.problems[0]?.text).toBe(STANDBY_REFUSAL);

    // Schedules do nothing in standby
    services.triggers.due(w.clock.now(), trigId);
    expect(w.store.read((tx) => tx.table("runs").find().length)).toBe(1);
    const switchOn = await services.triggers["trigger.switch"](
      w.owner,
      { id: trigId, on: true },
      "req-switch" as RequestId,
    );
    expect(switchOn.ok).toBe(false);
    const saveOn = await services.triggers["trigger.save"](
      w.owner,
      {
        id: trigId,
        pipeline: "pipe-1" as PipelineId,
        kind: "schedule",
        on: true,
        settings: { cron: "0 * * * *", timeZone: "UTC" },
      },
      "req-save" as RequestId,
    );
    expect(saveOn.ok).toBe(false);

    // system.standby lists the secrets and accounts that are off, without deleted ones
    w.store.change((tx) => {
      const row = {
        version: 1,
        sealed: "",
        old: [],
        createdAt: w.clock.now(),
        createdBy: w.owner.actor,
      };
      tx.table("secrets").add({
        ...row,
        id: "s-off" as SecretId,
        name: "TOKEN",
        on: false,
        problem: "Enter it again.",
      });
      tx.table("secrets").add({ ...row, id: "s-on" as SecretId, name: "FINE", on: true });
      tx.table("secrets").add({
        ...row,
        id: "s-gone" as SecretId,
        name: "GONE",
        on: false,
        removedAt: w.clock.now(),
      });
      tx.table("connections").add({
        ...row,
        id: "c-off" as SecretId,
        kind: "github",
        address: "github.com",
        name: "Work",
        on: false,
      });
    });

    // system.standby lists missed schedules
    const sbView = await services.system["system.standby"](w.owner, {}, "req-sb" as RequestId);
    expect(sbView.ok).toBe(true);
    if (sbView.ok) {
      expect(sbView.value.standby).toBe(true);
      expect(sbView.value.missedSchedules.length).toBe(1);
      expect(sbView.value.missedSchedules[0]?.name).toBe("Hourly");
      expect(sbView.value.offSecrets).toEqual([
        { id: "s-off", name: "TOKEN", problem: "Enter it again." },
      ]);
      expect(sbView.value.offConnections).toEqual([{ id: "c-off", name: "Work" }]);
    }

    // go_live refuses without confirmation
    const noConfirm = await services.system["system.go_live"](
      w.owner,
      { confirmOriginalOff: false },
      "req-gl0" as RequestId,
    );
    expect(noConfirm.ok).toBe(false);

    // go_live refuses if original is still running here
    w.backend.runningOriginals.add("orig-first");
    const origRunning = await services.system["system.go_live"](
      w.owner,
      { confirmOriginalOff: true },
      "req-gl1" as RequestId,
    );
    expect(origRunning.ok).toBe(false);
    w.backend.runningOriginals.clear();

    // go_live refuses if another copy holds the live claim
    w.backend.liveClaims.set("orig-first", "other-installation");
    const otherLive = await services.system["system.go_live"](
      w.owner,
      { confirmOriginalOff: true },
      "req-gl2" as RequestId,
    );
    expect(otherLive.ok).toBe(false);
    w.backend.liveClaims.clear();

    // go_live succeeds: claims live container, clears standby, advances schedule from now
    const live = await services.system["system.go_live"](
      w.owner,
      { confirmOriginalOff: true },
      "req-gl3" as RequestId,
    );
    expect(live).toEqual(ok({ originals: ["orig-first"], claimed: "runvo-live-orig-first" }));
    expect(services.system.standby()).toBeUndefined();
    const updatedTrig = w.store.read((tx) => tx.table("triggers").get(trigId));
    expect((updatedTrig?.nextAt ?? 0) > w.clock.now()).toBe(true);
    expect(
      w.store
        .everything()
        .jobs.some((job) => job.job.do === "schedule_due" && job.job.at === updatedTrig?.nextAt),
    ).toBe(true);
    w.store.close();
  });
});
