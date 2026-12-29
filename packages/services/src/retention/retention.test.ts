import { expect, test } from "bun:test";
import type { Attempt, AttemptId, Caller, ExecutionId, FileId, PipelineId, ProjectId, RequestId, RunId, StepName, UserId } from "@runvo/core";
import { runRules } from "@runvo/core";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs, fakeStore } from "@runvo/fakes";
import { makeServices } from "..";
import { makeWork } from "../runs/work";
import { DAY_MS, LOG_RETENTION_REASON, syncPins, tidyUp } from "./index";

const PROJECT = "01890000-0000-7000-8000-000000000001" as ProjectId;
const PIPELINE = "01890000-0000-7000-8000-000000000002" as PipelineId;
const RUN = "01890000-0000-7000-8000-000000000003" as RunId;
const USER = "01890000-0000-7000-8000-000000000004" as UserId;
const FILE_1 = "01890000-0000-7000-8000-000000000011" as FileId;
const FILE_2 = "01890000-0000-7000-8000-000000000012" as FileId;
const FILE_3 = "01890000-0000-7000-8000-000000000014" as FileId;
const ARTIFACT = "01890000-0000-7000-8000-000000000013" as FileId;
const EXEC_1 = "01890000-0000-7000-8000-000000000021" as ExecutionId;
const EXEC_2 = "01890000-0000-7000-8000-000000000022" as ExecutionId;
const who: Caller = { actor: { user: USER }, entry: "app" };
const req = "r-ret" as RequestId;

function makePorts() {
  return { store: fakeStore(), backend: fakeBackend(), files: fakeFiles(), logs: fakeLogs(), clock: fakeClock() };
}

const script = (id: string) => ({ type: "script" as const, id: id as StepName, run: `echo ${id}`, image: "alpine", retry: 0, continue_on_error: false, replay_safe: false });

function twoStepRun(attempts: Attempt[], state: "running" | "succeeded" | "failed" | "stopped" = "running", id: RunId = RUN) {
  return {
    id,
    project: PROJECT,
    pipeline: PIPELINE,
    version: 1,
    startKey: `k-${id}`,
    by: { user: USER },
    trust: "trusted" as const,
    state,
    begin: fakeClock().now(),
    facts: {
      id,
      compiled: {
        pipeline: { version: 1 as const, name: "test", steps: [script("build"), script("test")] },
        steps: [
          { step: script("build"), after: [] },
          { step: script("test"), after: ["build"] },
        ],
      },
      inputs: {},
      state,
      wantStop: false,
      basis: 1,
      attempts,
    },
  };
}

test("item 12: pins attempt.files from run.facts even if clock went back", async () => {
  const ports = makePorts();
  const { store, backend, clock } = ports;
  const a1 = "01890000-0000-7000-8000-000000000101" as AttemptId;
  const a2 = "01890000-0000-7000-8000-000000000102" as AttemptId;
  const start = clock.now();

  store.change((tx) => {
    const run = twoStepRun(
      [
        { id: a1, step: "build" as StepName, epoch: 2, tries: 0, state: "succeeded", quiet: true, held: false, files: FILE_2 },
        { id: a2, step: "test" as StepName, epoch: 1, tries: 0, state: "succeeded", quiet: true, held: false },
      ],
      "succeeded",
    );
    tx.table("runs").add(run);
    // FILE_1 is older in run.facts but has a NEWER timestamp (clock went backwards).
    tx.table("generations").add({ id: FILE_1, run: RUN, step: "build" as StepName, execution: EXEC_1, state: "published", at: start + 999_000 });
    tx.table("generations").add({ id: FILE_2, run: RUN, step: "build" as StepName, execution: EXEC_2, state: "published", at: start });
    tx.table("generations").add({ id: FILE_3, run: RUN, step: "build" as StepName, execution: EXEC_1, state: "removing", at: start });
    syncPins(tx, run);
  });

  const result = await tidyUp(ports);
  expect(result.generationsRemoved).toBe(2);
  expect(store.read((tx) => tx.table("generations").get(FILE_2)?.state)).toBe("published");
  expect(store.read((tx) => tx.table("pins").find({ run: RUN, file: FILE_2 }).length)).toBe(1);
  expect(store.read((tx) => tx.table("generations").get(FILE_1)?.state)).toBe("removed");
  expect(store.read((tx) => tx.table("generations").get(FILE_3)?.state)).toBe("removed");
  expect(backend.asked.filter((a) => a.request === "delete_files")).toHaveLength(1);
});

test("item 2: still-to-delete marks on artifacts/logs retry after failure and one failing kind does not block others", async () => {
  const ports = makePorts();
  const { store, files, logs, backend, clock } = ports;
  const start = clock.now();
  await files.save(
    ARTIFACT,
    (async function* () {
      yield new TextEncoder().encode("report");
    })(),
  );
  await logs.create(EXEC_1);
  store.change((tx) => {
    tx.table("artifacts").add({ id: ARTIFACT, run: RUN, step: "build" as StepName, execution: EXEC_1, name: "report.txt", size: 6, at: start });
    tx.table("executions").add({
      id: EXEC_1,
      run: RUN,
      step: "build" as StepName,
      attempt: "01890000-0000-7000-8000-000000000301",
      epoch: 1,
      generation: 1,
      position: 10,
      logOver: true,
      disposition: "saved",
      cleaned: true,
      begin: start,
      end: start + 100,
    });
  });

  // Fail delete_files once; logs must still be removed.
  const origDelete = backend.delete_files.bind(backend);
  backend.delete_files = async () => {
    throw new Error("runner down");
  };
  clock.pass(31 * DAY_MS);
  await expect(tidyUp(ports)).rejects.toThrow("runner down");
  expect(store.read((tx) => tx.table("artifacts").get(ARTIFACT)?.removedAt)).toBeDefined();
  expect(store.read((tx) => tx.table("artifacts").get(ARTIFACT)?.deleted)).toBeUndefined();
  expect(store.read((tx) => tx.table("executions").get(EXEC_1)?.logDeleted)).toBe(true);

  // Runner returns: retry finishes artifact deletion.
  backend.delete_files = origDelete;
  await tidyUp(ports);
  expect(store.read((tx) => tx.table("artifacts").get(ARTIFACT)?.deleted)).toBe(true);
});

test("item 6 & 10: only executions with final disposition lose logs; run.log returns removed reason without reading deleted file", async () => {
  const ports = makePorts();
  const { store, logs, clock } = ports;
  const services = makeServices(ports);
  const start = clock.now();
  await logs.create(EXEC_1);
  await logs.create(EXEC_2);

  store.change((tx) => {
    tx.table("executions").add({
      id: EXEC_1,
      run: RUN,
      step: "build" as StepName,
      attempt: "01890000-0000-7000-8000-000000000301",
      epoch: 1,
      generation: 1,
      position: 12,
      logOver: true,
      disposition: "saved",
      cleaned: true,
      begin: start,
      end: start + 100,
    });
    // No disposition yet -> must NOT be removed.
    tx.table("executions").add({
      id: EXEC_2,
      run: RUN,
      step: "test" as StepName,
      attempt: "01890000-0000-7000-8000-000000000302",
      epoch: 1,
      generation: 1,
      position: 5,
      logOver: true,
      cleaned: false,
      begin: start,
      end: start + 100,
    });
  });

  clock.pass(31 * DAY_MS);
  await tidyUp(ports);
  expect(store.read((tx) => tx.table("executions").get(EXEC_1)?.logMissing)).toBe(LOG_RETENTION_REASON);
  expect(store.read((tx) => tx.table("executions").get(EXEC_2)?.logMissing)).toBeUndefined();

  const view = await services.runs["run.log"](who, { execution: EXEC_1, from: 0 }, req);
  expect(view).toEqual({ ok: true, value: { lines: [], next: 12, over: true, missing: LOG_RETENTION_REASON } });
});

test("item 14: tidy_up defers while app is locked", async () => {
  const ports = makePorts();
  const { store, clock } = ports;
  const services = makeServices(ports);
  await services.system.lock("old db");
  const start = clock.now();
  store.change((tx) => {
    tx.table("generations").add({ id: FILE_1, run: RUN, step: "build" as StepName, execution: EXEC_1, state: "published", at: start });
  });
  const work = makeWork(ports, () => services);
  const loop = work.work();
  await Bun.sleep(50);
  await loop.stop();
  expect(store.read((tx) => tx.table("generations").get(FILE_1)?.state)).toBe("published");
});

test("tidy_up job is added once at server start and rescheduled once a day after running", async () => {
  const ports = makePorts();
  const { store, clock } = ports;
  const services = makeServices(ports);
  const work = makeWork(ports, () => services);
  const start = clock.now();
  const loop = work.work();
  await Bun.sleep(50);
  await loop.stop();

  const jobs = store.everything().jobs.filter((j) => j.key === "tidy_up");
  expect(jobs).toHaveLength(1);
  expect(jobs[0]?.notBefore).toBeGreaterThanOrEqual(start + DAY_MS);
});

test("checkoutFile is pinned while run exists and deleted via still-to-delete when run is removed", async () => {
  const ports = makePorts();
  const { store, backend, clock } = ports;
  const a1 = "01890000-0000-7000-8000-000000000101" as AttemptId;
  const a2 = "01890000-0000-7000-8000-000000000102" as AttemptId;
  const checkoutFile = "01890000-0000-7000-8000-000000000099" as FileId;

  store.change((tx) => {
    const run = {
      ...twoStepRun(
        [
          { id: a1, step: "build" as StepName, epoch: 1, tries: 0, state: "pending", quiet: true, held: false },
          { id: a2, step: "test" as StepName, epoch: 1, tries: 0, state: "pending", quiet: true, held: false },
        ],
        "running",
      ),
      checkoutFile,
    };
    tx.table("runs").add(run);
    tx.table("generations").add({ id: checkoutFile, run: RUN, step: "checkout" as StepName, execution: EXEC_1, state: "published", at: clock.now() });
    syncPins(tx, run);
  });

  // While the run exists, checkoutFile stays pinned and published.
  expect((await tidyUp(ports)).generationsRemoved).toBe(0);
  expect(store.read((tx) => tx.table("generations").get(checkoutFile)?.state)).toBe("published");
  expect(store.read((tx) => tx.table("pins").find({ run: RUN, file: checkoutFile }).length)).toBe(1);

  // When the run is deleted, tidy_up removes checkoutFile via removing -> removed.
  store.change((tx) => tx.table("runs").remove(RUN));
  expect((await tidyUp(ports)).generationsRemoved).toBe(1);
  expect(store.read((tx) => tx.table("generations").get(checkoutFile)?.state)).toBe("removed");
  expect(backend.asked.filter((a) => a.request === "delete_files")).toHaveLength(1);
});

test("a failed run's checkout expires with Restart when no explanation is active", async () => {
  const ports = makePorts();
  const { clock, store } = ports;
  const checkoutFile = "01890000-0000-7000-8000-000000000099" as FileId;
  store.change((tx) => {
    const run = { ...twoStepRun([failedTry(1, clock.now())], "failed"), checkoutFile, trust: "trusted" as const };
    tx.table("runs").add(run);
    tx.table("generations").add({ id: checkoutFile, run: RUN, step: "checkout" as StepName, execution: EXEC_1, state: "published", at: clock.now() });
    syncPins(tx, run);
  });
  clock.pass(400 * DAY_MS);
  expect((await tidyUp(ports)).generationsRemoved).toBe(1);
  expect(store.read((tx) => tx.table("generations").get(checkoutFile)?.state)).toBe("removed");
});

const failedTry = (n: number, end: number): Attempt => ({
  id: `01890000-0000-7000-8000-0000000003${String(n).padStart(2, "0")}` as AttemptId,
  step: "test" as StepName,
  epoch: n,
  tries: 0,
  state: "failed",
  quiet: true,
  held: false,
  mayHaveRun: true,
  resumeUntil: end + 14 * DAY_MS + n,
});

test("a finished run offers Restart for 14 days, then its input goes too", async () => {
  const ports = makePorts();
  const { store, clock } = ports;
  const build: Attempt = { id: "01890000-0000-7000-8000-000000000101" as AttemptId, step: "build" as StepName, epoch: 1, tries: 0, state: "succeeded", quiet: true, held: false, files: FILE_1 };
  const done: Attempt = { ...build, id: "01890000-0000-7000-8000-000000000102" as AttemptId, step: "test" as StepName, files: undefined };
  store.change((tx) => {
    tx.table("runs").add({ ...twoStepRun([build, done], "succeeded"), end: clock.now() });
    tx.table("generations").add({ id: FILE_1, run: RUN, step: "build" as StepName, execution: EXEC_1, state: "published", at: clock.now() });
  });
  const restarts = () =>
    store.read((tx) => {
      const run = tx.table("runs").get(RUN);
      return run ? runRules.buttons(run.facts).filter((button) => button.name === "restart_step").length : 0;
    });
  clock.pass(13 * DAY_MS);
  expect((await tidyUp(ports)).generationsRemoved).toBe(0);
  expect(restarts()).toBe(2);
  clock.pass(DAY_MS);
  expect((await tidyUp(ports)).generationsRemoved).toBe(1);
  expect(restarts()).toBe(0);
});

test("after 14 days no button is left that needs the files, and Restart run stays possible", async () => {
  const ports = makePorts();
  const { store, clock } = ports;
  const build: Attempt = { id: "01890000-0000-7000-8000-000000000101" as AttemptId, step: "build" as StepName, epoch: 1, tries: 0, state: "succeeded", quiet: true, held: false, files: FILE_1 };
  const next: Attempt = { ...build, id: "01890000-0000-7000-8000-000000000102" as AttemptId, step: "test" as StepName, files: undefined };
  const buttons = () =>
    store.read((tx) =>
      tx
        .table("runs")
        .find({})
        .map((run) => runRules.buttons(run.facts).map((button) => button.name)),
    );
  store.change((tx) => {
    const failed = twoStepRun(
      [
        { ...build, state: "failed", files: undefined, mayHaveRun: true },
        { ...next, state: "pending" },
      ],
      "failed",
    );
    const stopped = twoStepRun([build, { ...next, state: "pending" }], "stopped");
    tx.table("runs").add({ ...failed, end: clock.now() });
    const other = "01890000-0000-7000-8000-000000000002" as typeof RUN;
    tx.table("runs").add({ ...stopped, id: other, startKey: "other", facts: { ...stopped.facts, id: other, wantStop: true }, end: clock.now() });
  });
  expect(buttons().flat()).toContain("continue_anyway");
  expect(buttons().flat()).toContain("resume_run");
  clock.pass(15 * DAY_MS);
  await tidyUp(ports);
  expect(buttons()).toEqual([[], []]);
});

test("only the latest 3 failed tries keep their files; an emergency takes the oldest one more", async () => {
  const ports = makePorts();
  const { store, clock } = ports;
  const kept = () =>
    store.read((tx) =>
      tx
        .table("runs")
        .get(RUN)
        ?.facts.attempts.filter((attempt) => !attempt.filesReleased && attempt.state === "failed")
        .map((attempt) => attempt.epoch),
    );
  store.change((tx) =>
    tx.table("runs").add({
      ...twoStepRun(
        [1, 2, 3, 4, 5].map((n) => failedTry(n, clock.now())),
        "failed",
      ),
      end: clock.now(),
    }),
  );
  await tidyUp(ports);
  expect(kept()).toEqual([3, 4, 5]);
  const usage = ports.backend.usage;
  await tidyUp({ ...ports, backend: { ...ports.backend, usage: async () => ({ ...(await usage()), disk: "low" as const }) } });
  expect(kept()).toEqual([3, 4, 5]);
  await tidyUp({ ...ports, backend: { ...ports.backend, usage: async () => ({ ...(await usage()), disk: "emergency" as const }) } });
  expect(kept()).toEqual([4, 5]);
});

test("reuse retention counts distinct runs of a newer layer and expires idle layers after fourteen days", async () => {
  const ports = makePorts();
  const { store, clock } = ports;
  const at = clock.now();
  store.change((tx) => {
    const add = (id: FileId, savedAt: number, usedBy: RunId[]) =>
      tx.table("generations").add({
        id,
        run: RUN,
        step: "build",
        execution: EXEC_1,
        state: "published",
        at: savedAt,
        reuse: { project: PROJECT, pipeline: PIPELINE, key: id, bytes: 30, lastUsed: at, savedAt, usedBy },
      });
    add(FILE_1, at - DAY_MS, [RUN]);
    add(FILE_2, at, [RUN, "01890000-0000-7000-8000-000000000005" as RunId]);
  });
  expect((await tidyUp(ports)).generationsRemoved).toBe(0);
  store.change((tx) => {
    const table = tx.table("generations");
    const row = table.get(FILE_2);
    if (!row?.reuse) throw new Error("The reusable layer is missing.");
    table.replace(row, { ...row, reuse: { ...row.reuse, usedBy: [...row.reuse.usedBy, "01890000-0000-7000-8000-000000000006" as RunId] } });
  });
  expect((await tidyUp(ports)).generationsRemoved).toBe(1);
  expect(store.read((tx) => tx.table("generations").get(FILE_1)?.state)).toBe("removed");
  clock.pass(14 * DAY_MS - 1);
  expect((await tidyUp(ports)).generationsRemoved).toBe(0);
  clock.pass(1);
  expect((await tidyUp(ports)).generationsRemoved).toBe(1);
  expect(store.read((tx) => tx.table("generations").get(FILE_2)?.state)).toBe("removed");
});

test.each(["low", "emergency"] as const)("reuse frees unpinned layers at %s and keeps an expired layer pinned by another run", async (disk) => {
  const ports = makePorts();
  const { store, clock, backend } = ports;
  const at = clock.now();
  const reader = "01890000-0000-7000-8000-000000000005" as RunId;
  const attempt = "01890000-0000-7000-8000-000000000101" as AttemptId;
  store.change((tx) => {
    const run = twoStepRun([{ id: attempt, step: "build" as StepName, epoch: 1, tries: 0, state: "succeeded", quiet: true, held: false, files: FILE_3 }], "running", reader);
    tx.table("runs").add(run);
    tx.table("generations").add({ id: FILE_3, run: reader, layer: FILE_1, step: "build", execution: EXEC_2, state: "published", at });
    for (const [file, lastUsed] of [
      [FILE_1, at - 14 * DAY_MS],
      [FILE_2, at],
    ] as const) {
      tx.table("generations").add({
        id: file,
        run: RUN,
        step: "build",
        execution: EXEC_1,
        state: "published",
        at: lastUsed,
        reuse: { project: PROJECT, pipeline: PIPELINE, key: file, bytes: 30, lastUsed, savedAt: lastUsed, usedBy: [RUN] },
      });
    }
  });
  const tidy = () => tidyUp({ ...ports, backend: { ...backend, delete_files: backend.delete_files, usage: async () => ({ ...(await backend.usage()), disk }) } });
  const row = (file: FileId) => store.read((tx) => tx.table("generations").get(file));
  expect((await tidy()).generationsRemoved).toBe(1);
  expect(row(FILE_2)?.state).toBe("removed");
  expect(row(FILE_1)).toMatchObject({ state: "published", reuse: { retired: true } });
  expect((await tidy()).generationsRemoved).toBe(0);
  store.change((tx) => tx.table("runs").remove(reader));
  expect((await tidy()).generationsRemoved).toBe(2);
  expect(row(FILE_1)?.state).toBe("removed");
});
