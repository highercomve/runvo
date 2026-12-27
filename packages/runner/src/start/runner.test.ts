// The rules of CONTRACTS 1 against a Docker that does exactly what a test says.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExecutionId, id } from "@runvo/core";
import { fakeNetworks, fakeStepFiles } from "@runvo/fakes";
import { type LaunchSpec, launchSpec } from "@runvo/protocol";
import type { ContainerFacts, Images } from "../interfaces";
import { nameOf, type RunnerContainers } from "./containers";
import { Refused } from "./docker";
import { makeGate } from "./gate";
import { createJournal, type Entry, makeJournal } from "./journal";
import { makeRunner } from "./runner";

setDefaultTimeout(60_000);
const folder = mkdtempSync(join(tmpdir(), "runvo-table-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const fileId = id<"file">().parse(Bun.randomUUIDv7());
const IMAGE = `debian@sha256:${"a".repeat(64)}`;

function specOf(change: object = {}): LaunchSpec {
  return launchSpec.parse({
    owner: "run/build",
    epoch: 1,
    execution: Bun.randomUUIDv7(),
    startKey: Bun.randomUUIDv7(),
    generation: 1,
    kind: "script",
    image: IMAGE,
    script: "true",
    env: {},
    secrets: [],
    tools: [],
    files: { from: "empty", siblings: {} },
    hosts: [],
    limits: { seconds: 60, cpu: 1, memoryMb: 64, diskMb: 10, logMb: 1 },
    ...change,
  });
}

function setUp() {
  const boxes = new Map<string, { state: ContainerFacts["state"]; exit?: number; execution?: ExecutionId }>();
  const asked: string[] = [];
  const docker = { witness: "boot 1", up: true, create: async () => {}, start: async (id: string) => void boxes.set(id, { ...boxes.get(id), state: "running" }), term: true };
  const reach = () => {
    if (!docker.up) throw new Error("connection refused");
  };
  const containers: RunnerContainers = {
    async create(spec) {
      asked.push("create");
      const id = nameOf(spec.execution);
      await docker.create();
      boxes.set(id, { state: "created", execution: spec.execution });
      return id;
    },
    async start(id) {
      asked.push("start");
      await docker.start(id);
    },
    async signal(id, how) {
      reach();
      asked.push(how);
      if (how === "kill" || docker.term) boxes.set(id, { ...boxes.get(id), state: "exited", exit: 137 });
    },
    async look(id) {
      reach();
      const box = boxes.get(id);
      return { id, state: box?.state ?? "missing", started: box?.state === "running" || box?.state === "exited", exit: box?.exit };
    },
    async remove(id) {
      reach();
      asked.push("remove");
      boxes.delete(id);
    },
    async *log() {},
    async list() {
      reach();
      return [...boxes].map(([id, { execution }]) => ({ id, execution }));
    },
    installations: async () => [],
    witness: async () => docker.witness,
  };
  let approved: string[] = [IMAGE];
  const images: Images = {
    look: async () => ({ user: "", volumes: [] }),
    fetch: async () => ({ digest: IMAGE }),
    allow: (digests) => {
      approved = digests;
    },
    allowed: (digest) => approved.includes(digest),
  };
  const database = join(folder, `${Bun.randomUUIDv7()}.db`);
  createJournal(database, 1);
  const journal = makeJournal({ database }, 1);
  journal.note("images", JSON.stringify([IMAGE]));
  const networks = fakeNetworks();
  const files = fakeStepFiles();
  /** Also what happens after a crash: the journal and Docker are all that is left. */
  async function boot() {
    const gate = makeGate({ journal });
    await gate.atBoot();
    const disk = { free: async () => ({ mb: 1, inodesPercent: 50 }), watch: () => () => {} };
    return makeRunner({ journal, gate, containers, images, networks, files, disk }, 0.3, 0.6);
  }
  /** An execution as an earlier runner left it. */
  function left(state: Entry["state"], box?: ContainerFacts["state"], more: Partial<Entry> = {}, exit?: number): ExecutionId {
    const { execution } = specOf();
    const containerId = state === "unknown" ? undefined : nameOf(execution);
    journal.write({ execution, key: execution, epoch: 1, owner: "run/build", state, containerId, witness: "boot 1", ...more });
    if (box) boxes.set(nameOf(execution), { state: box, exit, execution });
    return execution;
  }
  return { boxes, asked, docker, journal, networks, files, boot, left };
}
async function until(check: () => unknown): Promise<void> {
  for (const end = Date.now() + 30_000; !(await check()); await Bun.sleep(20)) if (Date.now() > end) throw new Error("it didn't happen");
}
const over = (runner: Awaited<ReturnType<ReturnType<typeof setUp>["boot"]>>, execution: ExecutionId) =>
  until(async () => ["over", "never_started"].includes((await runner.inspect(execution))?.state ?? "")).then(() => runner.inspect(execution));

// The table "Journal, Docker, Action", line by line.
test.concurrent("fenced, no start sent: quiet, and removed also when it appears later", async () => {
  const t = setUp();
  const runner = await t.boot();
  const { execution } = specOf();
  await runner.stop(execution, "stopped");
  expect(await runner.inspect(execution)).toMatchObject({ state: "never_started", why: "stopped" });
  expect(await runner.launch(specOf({ execution }))).toMatchObject({ admitted: true, facts: { state: "never_started" } });
  await until(() => t.journal.row(execution)?.cleaned);
  t.boxes.set(nameOf(execution), { state: "created", execution });
  await until(() => t.boxes.size === 0);
  expect(t.asked).not.toContain("start");
});
test.concurrent("fenced, start sent, running: asked to end, then killed", async () => {
  const t = setUp();
  t.docker.term = false;
  const execution = t.left("fenced_started", "running", { reason: "stopped" });
  const facts = await over(await t.boot(), execution);
  expect(t.asked.slice(0, 2)).toEqual(["term", "kill"]);
  expect(facts).toMatchObject({ state: "over", ending: { known: true, success: false, endedBeforeSignal: false, reason: "stopped" } });
});
test.concurrent("fenced, start sent, still created: removed, ends as recorded, may have run", async () => {
  const t = setUp();
  const execution = t.left("fenced_started", "created", { reason: "stopped" });
  const facts = await over(await t.boot(), execution);
  expect(t.boxes.size).toBe(0);
  expect(facts).toMatchObject({ state: "over", why: "It may have run for a moment.", ending: { known: true, success: false, reason: "stopped" } });
});
test.concurrent("create sent, no reply: fenced, never started, and the next generation may start", async () => {
  const t = setUp();
  const execution = t.left("unknown", "created");
  const runner = await t.boot();
  expect(await runner.inspect(execution)).toMatchObject({ state: "never_started" });
  await until(() => t.boxes.size === 0);
  const next = specOf({ generation: 2 });
  expect(await runner.launch(next)).toEqual({ admitted: true });
  await until(async () => (await runner.inspect(next.execution))?.state === "running");
  expect(t.asked.filter((what) => what === "start")).toHaveLength(1);
});
test.concurrent("create sent and noted, start never sent: also fenced at boot", async () => {
  const t = setUp();
  const execution = t.left("created", "created");
  const runner = await t.boot();
  expect(await runner.inspect(execution)).toMatchObject({ state: "never_started" });
  await until(() => t.boxes.size === 0);
  expect(t.asked).not.toContain("start");
});
test.concurrent("start sent, no reply, has started: followed to its result, never started again", async () => {
  const t = setUp();
  t.docker.start = async (id) => {
    t.boxes.set(id, { ...t.boxes.get(id), state: "running" });
    throw new Error("the reply was lost");
  };
  const runner = await t.boot();
  const spec = specOf();
  await runner.launch(spec);
  await until(async () => (await runner.inspect(spec.execution))?.state === "running");
  t.boxes.set(nameOf(spec.execution), { state: "exited", exit: 0 });
  expect(await over(runner, spec.execution)).toMatchObject({ state: "over", ending: { known: true, success: true }, result: "complete" });
  expect(await runner.launch(spec)).toMatchObject({ admitted: true, facts: { state: "over" } });
  expect(t.asked.filter((what) => what === "start")).toHaveLength(1);
});
test.concurrent("start sent, no reply, stays created: fenced, removed, unclear, never “not started”", async () => {
  const t = setUp();
  const execution = t.left("start_sent", "created");
  const runner = await t.boot();
  expect(await over(runner, execution)).toMatchObject({ state: "over", ending: { known: false } });
  expect(t.boxes.size).toBe(0);
});
test.concurrent("start sent, Docker refused: removed, failed with Docker's message", async () => {
  const t = setUp();
  t.docker.start = async () => {
    throw new Refused(500, "no space left on device");
  };
  const runner = await t.boot();
  const spec = specOf();
  await runner.launch(spec);
  expect(await over(runner, spec.execution)).toMatchObject({ state: "over", why: "no space left on device", ending: { known: true, success: false, reason: "no space left on device" } });
  expect(t.boxes.size).toBe(0);
});
test.concurrent("start sent, id unknown: unclear, and quiet", async () => {
  const t = setUp();
  const execution = t.left("start_sent");
  expect(await over(await t.boot(), execution)).toMatchObject({ state: "over", ending: { known: false }, log: "lost" });
});

test.concurrent("while Docker can't be reached nothing is released, and a Stop still counts", async () => {
  const t = setUp();
  const execution = t.left("start_sent", "running", { ran: true });
  t.docker.up = false;
  const runner = await t.boot();
  expect(await runner.stop(execution, "stopped")).toEqual({ confirmed: true });
  await Bun.sleep(400);
  expect(await runner.inspect(execution)).toMatchObject({ state: "running" });
  await expect(runner.cleanup(execution, "saved", "nothing")).rejects.toThrow("still running");
  t.docker.up = true;
  expect(await over(runner, execution)).toMatchObject({ ending: { success: false, reason: "stopped" } });
});
test.concurrent("a Stop of a script that had just ended keeps its real result", async () => {
  const t = setUp();
  const execution = t.left("fenced_started", "exited", { reason: "stopped" }, 0);
  expect(await over(await t.boot(), execution)).toMatchObject({ ending: { known: true, success: true, endedBeforeSignal: true } });
});
test.concurrent("killed after the signal: it still ends stopped, whatever the exit code", async () => {
  const t = setUp();
  const execution = t.left("fenced_started", "exited", { reason: "stopped", signalled: true }, 0);
  expect(await over(await t.boot(), execution)).toMatchObject({ ending: { known: true, success: false, reason: "stopped" } });
});
test.concurrent("an exit code after a restart of Docker proves nothing", async () => {
  const t = setUp();
  const execution = t.left("start_sent", "exited", { ran: true }, 0);
  t.docker.witness = "boot 2";
  expect(await over(await t.boot(), execution)).toMatchObject({ ending: { known: false }, result: "lost" });
});
test.concurrent("files that can't be saved are never a success", async () => {
  const t = setUp();
  t.files.sync = async () => {
    throw new Error("disk full");
  };
  const execution = t.left("start_sent", "exited", {}, 0);
  expect(await over(await t.boot(), execution)).toMatchObject({ ending: { known: false }, result: "lost" });
});
test.concurrent("a script that takes too long is ended without the server", async () => {
  const t = setUp();
  const runner = await t.boot();
  const spec = specOf({ limits: { ...specOf().limits, seconds: 0.2 } });
  await runner.launch(spec);
  expect(await over(runner, spec.execution)).toMatchObject({ ending: { known: true, success: false, reason: "timeout" } });
});

test.concurrent("a Stop while the container is being created: it never starts", async () => {
  const t = setUp();
  const { promise, resolve } = Promise.withResolvers<void>();
  t.docker.create = () => promise;
  const runner = await t.boot();
  const spec = specOf();
  await runner.launch(spec);
  await until(() => t.asked.includes("create"));
  await runner.stop(spec.execution, "stopped");
  resolve();
  await until(() => t.journal.row(spec.execution)?.cleaned);
  expect(t.boxes.size).toBe(0);
  expect(t.networks.made.size).toBe(0);
  expect(t.asked).not.toContain("start");
});
test.concurrent("the same launch again, also under another id, starts nothing twice", async () => {
  const t = setUp();
  const runner = await t.boot();
  const spec = specOf();
  await Promise.all([runner.launch(spec), runner.launch(spec), runner.launch({ ...spec, execution: specOf().execution })]);
  await until(async () => (await runner.inspect(spec.execution))?.state === "running");
  expect(t.asked.filter((what) => what === "start")).toHaveLength(1);
});
test.concurrent("a new epoch ends the old one and refuses its launches, also after a restart", async () => {
  const t = setUp();
  const execution = t.left("start_sent", "running");
  const other = t.left("start_sent", "running", { owner: "run/test" });
  const runner = await t.boot();
  await runner.raise_epoch({ owner: "run/build", epoch: 2 });
  await runner.raise_epoch({ owner: "run/build", epoch: 1 });
  expect(await over(runner, execution)).toMatchObject({ ending: { success: false, reason: "replaced" } });
  expect(await (await t.boot()).launch(specOf())).toEqual({ admitted: false, why: "old_epoch", again: false });
  expect(await runner.inspect(other)).toMatchObject({ state: "running" });
  expect(await runner.publish(execution, fileId, { owner: "run/build", epoch: 1 })).toMatchObject({ ok: false });
});
test.concurrent("lock is for good and stops everything", async () => {
  const t = setUp();
  const execution = t.left("start_sent", "running");
  await (await t.boot()).lock("the databases don't fit");
  const runner = await t.boot();
  expect(await over(runner, execution)).toMatchObject({ ending: { success: false, reason: "locked" } });
  expect(await runner.launch(specOf())).toEqual({ admitted: false, why: "locked", again: false });
});
test.concurrent("update mode refuses for now and is quiet once everything is over", async () => {
  const t = setUp();
  const execution = t.left("start_sent", "running");
  const runner = await t.boot();
  expect(await runner.update_mode(true)).toEqual({ quiet: false });
  const spec = specOf();
  expect(await runner.launch(spec)).toEqual({ admitted: false, why: "update", again: true });
  t.boxes.set(nameOf(execution), { state: "exited", exit: 0 });
  await over(runner, execution);
  expect(await runner.update_mode(true)).toEqual({ quiet: true });
  await runner.update_mode(false);
  expect(await runner.launch(spec)).toEqual({ admitted: true });
});
test.concurrent("a blocked secret, a login that moved on and the start key of another run are refused", async () => {
  const t = setUp();
  const runner = await t.boot();
  const secret = { id: Bun.randomUUIDv7(), version: 1, as: "TOKEN", value: "x" };
  const parsed = specOf({ secrets: [secret] });
  await runner.block({ secret: parsed.secrets[0]?.id, version: 1 });
  expect(await runner.launch(parsed)).toEqual({ admitted: false, why: "blocked", again: false });
  expect(await runner.launch(specOf({ generation: 2, secrets: [{ ...secret, version: 2 }] }))).toEqual({ admitted: true });
  const login = specOf({ generation: 3, login: { id: Bun.randomUUIDv7(), folder: "old" } });
  if (login.login) await runner.use_login(login.login.id, "new");
  expect(await runner.launch(login)).toEqual({ admitted: false, why: "login_changed", again: true });
  await runner.launch(specOf({ generation: 4, startKey: "hook/1", run: Bun.randomUUIDv7() }));
  expect(await runner.launch(specOf({ generation: 5, startKey: "hook/1", run: Bun.randomUUIDv7() }))).toEqual({ admitted: false, why: "locked", again: false });
});
test.concurrent("an image that isn't approved never runs, and approvals outlive the runner", async () => {
  const t = setUp();
  await (await t.boot()).set_allowed_images([]);
  const runner = await t.boot();
  const spec = specOf();
  await runner.launch(spec);
  expect(await over(runner, spec.execution)).toMatchObject({ state: "never_started", why: "The image isn't approved." });
  expect(t.asked).not.toContain("create");
});
test.concurrent("Docker's message never shows a secret", async () => {
  const t = setUp();
  t.docker.create = async () => {
    throw new Refused(400, "invalid environment variable: =hunter2");
  };
  const runner = await t.boot();
  const spec = specOf({ secrets: [{ id: Bun.randomUUIDv7(), version: 1, as: "", value: "hunter2" }] });
  await runner.launch(spec);
  expect(await over(runner, spec.execution)).toMatchObject({ state: "never_started", why: "invalid environment variable: =***" });
});
test.concurrent("clean-up needs quiet, removes everything and can be repeated", async () => {
  const t = setUp();
  const runner = await t.boot();
  const spec = specOf();
  await runner.launch(spec);
  await until(() => t.boxes.get(nameOf(spec.execution))?.state === "running");
  await expect(runner.cleanup(spec.execution, "saved", "nothing")).rejects.toThrow("still running");
  t.boxes.set(nameOf(spec.execution), { state: "exited", exit: 0 });
  await over(runner, spec.execution);
  await runner.cleanup(spec.execution, "saved", "nothing");
  await runner.cleanup(spec.execution, "saved", "nothing");
  expect(t.boxes.size + t.networks.made.size).toBe(0);
  expect(await runner.launch(spec)).toMatchObject({ admitted: true, facts: { state: "over", why: "cleaned up" } });
});
