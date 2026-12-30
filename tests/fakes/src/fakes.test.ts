import { expect, test } from "bun:test";
import type { ExecutionId } from "@runvo/core";
import { fakeBackend, fakeClient, fakeClock, fakeLogs, fakeStore, sampleId, sampleRun } from ".";
import { logsContract, storeContract } from "./store.contract";

storeContract("fake", fakeStore);
logsContract("fake logs", fakeLogs);

const spec = (n: number, epoch = 1) => ({
  owner: "run/build",
  epoch,
  execution: sampleId<"execution">(n) as ExecutionId,
  startKey: "k",
  attempt: sampleId<"attempt">(1),
  generation: n,
  kind: "script" as const,
  image: `a@sha256:${"a".repeat(64)}`,
  env: {},
  secrets: [],
  tools: [],
  files: { from: "empty" as const, siblings: {} },
  hosts: "any_public" as const,
  limits: { seconds: 1, cpu: 1, memoryMb: 1, diskMb: 1, logMb: 1 },
});

test("fake backend: a lost answer still started it, once", async () => {
  const backend = fakeBackend();
  backend.lose("launch", "after");
  expect(backend.launch(spec(1))).rejects.toThrow("broke");
  await Bun.sleep(0);
  expect((await backend.launch(spec(1))).admitted).toBe(true);
  expect(backend.executions.size).toBe(1);
});

test("fake backend: an old epoch is refused, a stop is final", async () => {
  const backend = fakeBackend();
  await backend.launch(spec(1));
  await backend.raise_epoch({ owner: "run/build", epoch: 2 });
  expect(await backend.launch(spec(2))).toMatchObject({ admitted: false, why: "old_epoch" });
  await backend.stop(spec(1).execution, "stopped");
  expect((await backend.inspect(spec(1).execution))?.ending).toMatchObject({
    known: true,
    success: false,
  });
});

test("fake backend: a published copy cannot be resumed by execution id", async () => {
  const backend = fakeBackend();
  await backend.launch(spec(1));
  backend.end(spec(1).execution, { success: false });
  const file = sampleId<"file">(1);
  expect(
    (await backend.publish(spec(1).execution, file, { owner: spec(1).owner, epoch: 1 })).ok,
  ).toBe(true);
  const next = spec(2, 2);
  const answer = await backend.launch({
    ...next,
    files: { from: "empty", siblings: {}, goOnWith: spec(1).execution },
  });
  expect(answer).toMatchObject({
    admitted: true,
    facts: { state: "never_started", why: "The step's input files are missing." },
  });
});

test("fake clock runs timers in order", () => {
  const clock = fakeClock(0);
  const seen: number[] = [];
  clock.after(20, () => seen.push(clock.now()));
  clock.after(10, () => clock.after(5, () => seen.push(clock.now())));
  clock.pass(100);
  expect(seen).toEqual([15, 20]);
  expect(clock.now()).toBe(100);
});

test("fake client shows a view and asks again after news", async () => {
  let state = sampleRun();
  const client = fakeClient({ "run.get": () => ({ ok: true, value: state }) });
  const view = client.watch("run.get", { id: state.id });
  expect(view.now().is).toBe("loading");
  await Bun.sleep(0);
  state = sampleRun({ state: "succeeded" });
  client.tell({ number: 1, is: "run", run: state });
  const now = view.now();
  expect(now.is === "ready" && now.value.state).toBe("succeeded");
});
