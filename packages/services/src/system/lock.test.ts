import { expect, test } from "bun:test";
import type {
  AttemptId,
  Caller,
  ExecutionId,
  PipelineId,
  ProjectId,
  RequestId,
  RunId,
  StepName,
  UserId,
} from "@runvo/core";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs, fakeStore } from "@runvo/fakes";
import { makeServices } from "..";
import { makeWork } from "../runs/work";

const who: Caller = {
  actor: { user: "01890000-0000-7000-8000-000000000009" as UserId },
  entry: "app",
};

const request = "r-lock" as RequestId;
const RUN = "01890000-0000-7000-8000-000000000050" as RunId;
const PROJECT = "01890000-0000-7000-8000-000000000051" as ProjectId;
const PIPELINE = "01890000-0000-7000-8000-000000000052" as PipelineId;
const ATTEMPT = "01890000-0000-7000-8000-000000000053" as AttemptId;
const EXEC = "01890000-0000-7000-8000-000000000054" as ExecutionId;

function setup() {
  const ports = {
    store: fakeStore(),
    logs: fakeLogs(),
    files: fakeFiles(),
    backend: fakeBackend(),
    clock: fakeClock(),
  };
  const services = makeServices(ports);
  const work = makeWork(ports, () => services);
  return { ...ports, services, work };
}

test("row 61: older app.db behind the number beside the log locks and cuts nothing off", async () => {
  const { store, logs, services, work } = setup();
  await logs.create(EXEC);
  await logs.append(EXEC, [
    { position: 0, stream: "out", text: "line 0", at: 1 },
    { position: 1, stream: "out", text: "line 1", at: 2 },
  ]);
  await logs.confirm(EXEC, 2);

  // Older app.db only knows position 1.
  store.change((tx) => {
    tx.table("executions").add({
      id: EXEC,
      run: RUN,
      step: "build" as StepName,
      attempt: ATTEMPT,
      epoch: 1,
      generation: 1,
      position: 1,
      logOver: false,
      cleaned: false,
      begin: 0,
    });
  });

  await work.reconcile();
  expect(services.system.locked()).toBe("The database is older than the log.");
  // Nothing was cut off from the log.
  const lines = await logs.read(EXEC, 0, 10);
  expect(lines).toHaveLength(2);
});

test("row 19: runner refuses launch with old_epoch -> app locks and does not start again", async () => {
  const { store, services, backend, work, clock } = setup();
  store.change((tx) => {
    tx.table("runs").add({
      id: RUN,
      project: PROJECT,
      pipeline: PIPELINE,
      version: 1,
      startKey: "k-19",
      by: who.actor,
      trust: "trusted",
      state: "running",
      begin: clock.now(),
      facts: {
        id: RUN,
        compiled: {
          pipeline: { version: 1, name: "test", steps: [] },
          steps: [
            {
              step: {
                type: "script",
                id: "build" as StepName,
                run: "echo hi",
                image: "alpine",
                retry: 0,
                continue_on_error: false,
                replay_safe: false,
              },
              after: [],
            },
          ],
        },
        inputs: {},
        state: "running",
        wantStop: false,
        basis: 1,
        attempts: [
          {
            id: ATTEMPT,
            step: "build" as StepName,
            epoch: 1,
            tries: 0,
            state: "starting",
            quiet: false,
            held: false,
            launchVersion: 1,
            mayHaveRun: true,
          },
        ],
      },
    });
    tx.table("pipeline_versions").add({
      id: `${PIPELINE}/1`,
      pipeline: PIPELINE,
      version: 1,
      yaml: "",
      compiled: {
        pipeline: { version: 1, name: "test", steps: [] },
        steps: [
          {
            step: {
              type: "script",
              id: "build" as StepName,
              run: "echo hi",
              image: "alpine",
              retry: 0,
              continue_on_error: false,
              replay_safe: false,
            },
            after: [],
          },
        ],
      },
      images: { alpine: { digest: `alpine@sha256:${"a".repeat(64)}` } },
      by: who.actor,
      at: clock.now(),
    });
    tx.table("executions").add({
      id: EXEC,
      run: RUN,
      step: "build" as StepName,
      attempt: ATTEMPT,
      epoch: 1,
      generation: 1,
      position: 0,
      logOver: false,
      cleaned: false,
      begin: clock.now(),
    });
    tx.jobs.add({
      key: `launch:${ATTEMPT}:1`,
      run: RUN,
      job: { do: "launch", attempt: ATTEMPT, launchVersion: 1 },
    });
  });

  // Simulate runner knowing a newer epoch (older app.db restored).
  await backend.raise_epoch({ owner: `${RUN}/build`, epoch: 2 });
  await work.reconcile();
  const loop = work.work();
  await Bun.sleep(50);
  await loop.stop();

  expect(services.system.locked()).toBe(
    "The runner knows a newer round of a step than the database.",
  );
  expect((await services.system["system.status"](who, {}, request)).ok).toBe(true);
});

test("row 56: vanished container with unread log records gap and still finishes cleanup", async () => {
  const { store, logs, backend, work, clock } = setup();
  await logs.create(EXEC);
  // Simulate the runner having forgotten the vanished container (`inspect` returns null).
  backend.inspect = async () => null;

  store.change((tx) => {
    tx.table("runs").add({
      id: RUN,
      project: PROJECT,
      pipeline: PIPELINE,
      version: 1,
      startKey: "k-56",
      by: who.actor,
      trust: "trusted",
      state: "running",
      begin: clock.now(),
      facts: {
        id: RUN,
        compiled: {
          pipeline: { version: 1, name: "test", steps: [] },
          steps: [
            {
              step: {
                type: "script",
                id: "build" as StepName,
                run: "echo hi",
                image: "alpine",
                retry: 0,
                continue_on_error: false,
                replay_safe: false,
              },
              after: [],
            },
          ],
        },
        inputs: {},
        state: "running",
        wantStop: false,
        basis: 1,
        attempts: [
          {
            id: ATTEMPT,
            step: "build" as StepName,
            epoch: 1,
            tries: 0,
            state: "running",
            quiet: false,
            held: false,
            mayHaveRun: true,
          },
        ],
      },
    });
    tx.table("executions").add({
      id: EXEC,
      run: RUN,
      step: "build" as StepName,
      attempt: ATTEMPT,
      epoch: 1,
      generation: 1,
      facts: { execution: EXEC, state: "running", log: 0, result: "none", spool: 0 },
      position: 0,
      logOver: false,
      cleaned: false,
      begin: clock.now(),
    });
  });

  await work.reconcile();
  const loop = work.work();
  await Bun.sleep(100);
  await loop.stop();

  const row = store.read((tx) => tx.table("executions").get(EXEC));
  expect(row?.logOver).toBe(true);
  expect(row?.logMissing).toBeDefined();
});
