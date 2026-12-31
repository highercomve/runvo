// The rules of CONTRACTS 1 against a Docker that does exactly what a test says.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExecutionId, id, savedTool } from "@runvo/core";
import { fakeDisk, fakeNetworks, fakeStepFiles } from "@runvo/fakes";
import {
  explainerHosts,
  type LaunchSpec,
  launchSpec,
  SHIM_FILES,
  type ShimEvent,
} from "@runvo/protocol";
import type { ContainerFacts, Images } from "../interfaces";
import { agentFiles, loginPath } from "./agent-files";
import { LogProblem, nameOf, type RunnerContainers } from "./containers";
import { Refused } from "./docker";
import { makeGate } from "./gate";
import { createJournal, type Entry, makeJournal } from "./journal";
import { makeRunner, type StartParts } from "./runner";

setDefaultTimeout(60_000);
const folder = mkdtempSync(join(tmpdir(), "runvo-table-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const executionId = id<"execution">();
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
  type Box = {
    state: ContainerFacts["state"];
    exit?: number;
    endedAt?: number;
    oom?: boolean;
    wrote?: number;
    begins?: number | "gone" | "unreadable" | "empty";
  };
  const boxes = new Map<string, Box>();
  const asked: string[] = [];
  const docker: {
    looked?: () => void;
    witness?: string;
    proxy?: string;
    freeMb: number;
    imageGone?: boolean;
    up: boolean;
    create(): Promise<void>;
    start(id: string): Promise<void>;
    term: boolean;
    signal(id: string): Promise<boolean | undefined>;
  } = {
    signal: async () => undefined,
    witness: "boot 1",
    proxy: "proxy 1",
    freeMb: 1000,
    up: true,
    create: async () => {},
    start: async (id: string) => void boxes.set(id, { ...boxes.get(id), state: "running" }),
    term: true,
  };
  const reach = () => {
    if (!docker.up) throw new Error("connection refused");
  };
  const containers: RunnerContainers = {
    async create(spec) {
      asked.push("create");
      const id = nameOf(spec.execution);
      await docker.create();
      boxes.set(id, { state: "created" });
      return id;
    },
    async start(id) {
      asked.push("start");
      await docker.start(id);
    },
    async signal(id, how) {
      reach();
      asked.push(how);
      const answer = await docker.signal(id);
      if (answer !== undefined) return answer;
      if (how === "kill" || docker.term)
        boxes.set(id, { ...boxes.get(id), state: "exited", exit: 137 });
      return true;
    },
    async look(id) {
      reach();
      const box = boxes.get(id);
      docker.looked?.();
      return {
        id,
        state: box?.state ?? "missing",
        started: box?.state === "running" || box?.state === "exited",
        exit: box?.exit,
        endedAt: box?.endedAt,
        oom: box?.oom,
      };
    },
    async remove(id) {
      reach();
      asked.push("remove");
      boxes.delete(id);
    },
    async *log() {},
    wroteMoreThan: async (id, bytes) => {
      reach();
      while (boxes.get(id)?.state === "running" && (boxes.get(id)?.wrote ?? 0) <= bytes)
        await Bun.sleep(20);
      return (boxes.get(id)?.wrote ?? 0) > bytes;
    },
    async beginning(id) {
      reach();
      if (boxes.get(id)?.begins === "unreadable") throw new LogProblem("unexpected EOF");
      if (boxes.get(id)?.begins === "empty") return undefined;
      const begins = boxes.get(id)?.begins ?? 1;
      return typeof begins === "number" ? { at: begins } : {};
    },
    async list() {
      reach();
      return [...boxes.keys()].map((id) => ({
        id,
        execution: executionId.parse(id.slice("runvo-".length)),
      }));
    },
    installations: async () => [],
    claimLive: async (firstOriginal) => ({
      ok: true,
      value: { container: `runvo-live-${firstOriginal}` },
    }),
    releaseLive: async () => null,
    witness: async () => docker.witness,
    proxy: async () => docker.proxy,
  };
  let approved: string[] = [IMAGE];
  const images: Images = {
    look: async () => {
      if (docker.imageGone) throw new Refused(404, "No such image");
      return { user: "", volumes: [] };
    },
    fetch: async (name) => {
      asked.push(`fetch ${name}`);
      docker.imageGone = false;
      return { digest: IMAGE };
    },
    allow: (digests) => {
      approved = digests;
    },
    allowed: (digest) => approved.includes(digest),
  };
  const database = join(folder, `${Bun.randomUUIDv7()}.db`);
  createJournal(database, "installation-1", 1);
  const journal = makeJournal({ database, installation: "installation-1" }, 1);
  journal.note("images", JSON.stringify([IMAGE]));
  const networks = fakeNetworks();
  const files = fakeStepFiles();
  /** Also what happens after a crash: the journal and Docker are all that is left. */
  async function boot(
    agents?: ReturnType<typeof agentFiles>,
    tools?: StartParts["tools"],
    helperImage?: string,
  ) {
    const gate = makeGate({ journal });
    await gate.atBoot();
    const disk = fakeDisk(() => docker.freeMb);
    return makeRunner(
      { journal, gate, containers, images, networks, files, disk, agents, tools, helperImage },
      0.3,
      0.6,
    );
  }

  /** An execution as an earlier runner left it. */
  function left(
    state: Entry["state"],
    box?: ContainerFacts["state"],
    more: Partial<Entry> = {},
    exit?: number,
    extra: Partial<Box> = {},
  ): ExecutionId {
    const { execution } = specOf();
    const containerId = state === "unknown" ? undefined : nameOf(execution);
    journal.write({
      execution,
      key: execution,
      epoch: 1,
      owner: "run/build",
      state,
      containerId,
      witness: "boot 1",
      ...more,
    });
    if (box) boxes.set(nameOf(execution), { state: box, exit, ...extra });
    return execution;
  }
  return { boxes, asked, docker, journal, networks, files, images, boot, left };
}

async function until(check: () => unknown): Promise<void> {
  for (const end = Date.now() + 30_000; !(await check()); await Bun.sleep(20))
    if (Date.now() > end) throw new Error("it didn't happen");
}

const over = (
  runner: Awaited<ReturnType<ReturnType<typeof setUp>["boot"]>>,
  execution: ExecutionId,
) =>
  until(async () =>
    ["over", "never_started"].includes((await runner.inspect(execution))?.state ?? ""),
  ).then(() => runner.inspect(execution));

test.concurrent("a script that handles a child's OOM still succeeds and keeps its result", async () => {
  const lab = setUp();
  const execution = lab.left("start_sent", "exited", {}, 0, { oom: true });
  const runner = await lab.boot();
  expect(await over(runner, execution)).toMatchObject({
    ending: { known: true, success: true },
    result: "complete",
  });
});

test.concurrent("throwaway folders are deleted before the step's files are saved to the disk", async () => {
  const lab = setUp();
  const order: string[] = [];
  const { sync, remove } = lab.files;
  lab.files.sync = async (execution) => {
    order.push("save");
    await sync.call(lab.files, execution);
  };
  lab.files.remove = async (what) => {
    if ("privateOnly" in what && what.privateOnly) order.push("delete");
    await remove.call(lab.files, what);
  };
  const execution = lab.left("start_sent", "exited", {}, 0);
  await over(await lab.boot(), execution);
  expect(order.slice(0, 2)).toEqual(["delete", "save"]);
});

// The table "Journal, Docker, Action", line by line.
test.concurrent("fenced, no start sent: quiet, and removed also when it appears later", async () => {
  const t = setUp();
  const runner = await t.boot();
  const { execution } = specOf();
  await runner.stop(execution, "stopped");
  expect(await runner.inspect(execution)).toMatchObject({ state: "never_started", why: "stopped" });
  expect(await runner.launch(specOf({ execution }))).toMatchObject({
    admitted: true,
    facts: { state: "never_started" },
  });
  await until(() => t.journal.row(execution)?.cleaned);
  t.boxes.set(nameOf(execution), { state: "created" });
  await until(() => t.boxes.size === 0);
  expect(t.asked).not.toContain("start");
});
test.concurrent("fenced, start sent, running: asked to end, then killed", async () => {
  const t = setUp();
  t.docker.term = false;
  const execution = t.left("fenced_started", "running", { reason: "stopped" });
  const facts = await over(await t.boot(), execution);
  expect(t.asked.slice(0, 2)).toEqual(["term", "kill"]);
  expect(facts).toMatchObject({
    state: "over",
    ending: { known: true, success: false, endedBeforeSignal: false, reason: "stopped" },
  });
});
test.concurrent("fenced, start sent, still created: removed, ends as recorded, may have run", async () => {
  const t = setUp();
  const execution = t.left("fenced_started", "created", { reason: "stopped" });
  const facts = await over(await t.boot(), execution);
  expect(t.boxes.size).toBe(0);
  expect(facts).toMatchObject({
    state: "over",
    why: "It may have run for a moment.",
    ending: { known: true, success: false, reason: "stopped" },
  });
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
  expect(await runner.inspect(execution)).toMatchObject({
    state: "never_started",
    couldntCheck: true,
  });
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
  expect(await over(runner, spec.execution)).toMatchObject({
    state: "over",
    ending: { known: true, success: true },
    result: "complete",
  });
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
  expect(await over(runner, spec.execution)).toMatchObject({
    state: "over",
    why: "no space left on device",
    final: true,
    ending: { known: true, success: false, reason: "no space left on device" },
  });
  expect(t.boxes.size).toBe(0);
});
test.concurrent("only a definitive scratch mount refusal can start a replacement with plain mounts", async () => {
  for (const refused of [true, false]) {
    const t = setUp();
    const spec = specOf();
    const volume = `runvo-installation-1-workspace-${spec.execution}-private-0`;
    let fallbacks = 0;
    t.files.prepare = async () => ({
      ok: true,
      value: {
        mounts: [{ volume, subpath: "", at: "/tmp", readOnly: false }],
        scratch: {
          volumes: [volume],
          async fallback() {
            expect(t.boxes.size).toBe(0);
            fallbacks++;
            return [{ volume: "files", subpath: "scratch", at: "/tmp", readOnly: false }];
          },
        },
      },
    });
    t.docker.start = async (id) => {
      if (t.asked.filter((call) => call === "start").length === 1) {
        const message = `error while mounting volume '/var/lib/docker/volumes/${volume}/_data'`;
        throw refused ? new Refused(500, message) : new Error(message);
      }
      t.boxes.set(id, { state: "exited", exit: 0 });
    };
    const runner = await t.boot();
    await runner.launch(spec);
    expect(await over(runner, spec.execution)).toMatchObject({
      ending: refused ? { known: true, success: true } : { known: false },
    });
    expect(fallbacks).toBe(refused ? 1 : 0);
    expect(t.asked.filter((call) => call === "start")).toHaveLength(refused ? 2 : 1);
  }
});

test.concurrent("start sent, id unknown: unclear, and quiet", async () => {
  const t = setUp();
  const execution = t.left("start_sent");
  expect(await over(await t.boot(), execution)).toMatchObject({
    state: "over",
    ending: { known: false },
    log: "lost",
  });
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
  expect(await over(runner, execution)).toMatchObject({
    ending: { success: false, reason: "stopped" },
  });
});
test.concurrent("a Stop of a script that had just ended keeps its real result", async () => {
  const t = setUp();
  const execution = t.left("fenced_started", "exited", { reason: "stopped" }, 0);
  expect(await over(await t.boot(), execution)).toMatchObject({
    ending: { known: true, success: true, endedBeforeSignal: true },
  });
});
test.concurrent("killed after the signal: it still ends stopped, whatever the exit code", async () => {
  const t = setUp();
  const execution = t.left("fenced_started", "exited", { reason: "stopped", signalled: true }, 0);
  expect(await over(await t.boot(), execution)).toMatchObject({
    ending: { known: true, success: false, reason: "stopped" },
  });
});
test.concurrent("an exit code after a restart of Docker proves nothing", async () => {
  const t = setUp();
  const execution = t.left("start_sent", "exited", { ran: true }, 0);
  t.docker.witness = "boot 2";
  expect(await over(await t.boot(), execution)).toMatchObject({
    ending: { known: false },
    result: "lost",
  });
});
test.concurrent("files that can't be saved are never a success", async () => {
  const t = setUp();
  t.files.sync = async () => {
    throw new Error("disk full");
  };
  const execution = t.left("start_sent", "exited", {}, 0);
  expect(await over(await t.boot(), execution)).toMatchObject({
    ending: { known: false },
    result: "lost",
  });
});
test.concurrent("a script that takes too long is ended without the server", async () => {
  const t = setUp();
  const runner = await t.boot();
  const spec = specOf({ limits: { ...specOf().limits, seconds: 0.2 } });
  await runner.launch(spec);
  expect(await over(runner, spec.execution)).toMatchObject({
    ending: { known: true, success: false, reason: "timeout" },
  });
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
  await Promise.all([
    runner.launch(spec),
    runner.launch(spec),
    runner.launch({ ...spec, execution: specOf().execution }),
  ]);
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
  expect(await over(runner, execution)).toMatchObject({
    ending: { success: false, reason: "replaced" },
  });
  expect(await (await t.boot()).launch(specOf())).toEqual({
    admitted: false,
    why: "old_epoch",
    again: false,
  });
  expect(await runner.inspect(other)).toMatchObject({ state: "running" });
  expect(await runner.publish(execution, fileId, { owner: "run/build", epoch: 1 })).toMatchObject({
    ok: false,
  });
});
test.concurrent("lock is for good and stops everything", async () => {
  const t = setUp();
  const execution = t.left("start_sent", "running");
  await (await t.boot()).lock("the databases don't fit");
  const runner = await t.boot();
  expect(await over(runner, execution)).toMatchObject({
    ending: { success: false, reason: "locked" },
  });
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
  expect(
    await runner.launch(specOf({ generation: 2, secrets: [{ ...secret, version: 2 }] })),
  ).toEqual({ admitted: true });
  const login = specOf({ generation: 3, login: { id: Bun.randomUUIDv7(), folder: "old" } });
  if (login.login) await runner.use_login(login.login.id, "new");
  expect(await runner.launch(login)).toEqual({
    admitted: false,
    why: "login_changed",
    again: true,
  });
  await runner.launch(specOf({ generation: 4, startKey: "hook/1", run: Bun.randomUUIDv7() }));
  expect(
    await runner.launch(specOf({ generation: 5, startKey: "hook/1", run: Bun.randomUUIDv7() })),
  ).toEqual({ admitted: false, why: "other_run", again: false });
});
test.concurrent("an image that isn't approved never runs, and approvals outlive the runner", async () => {
  const t = setUp();
  await (await t.boot()).set_allowed_images([], 1);
  const runner = await t.boot();
  const spec = specOf();
  await runner.launch(spec);
  expect(await over(runner, spec.execution)).toMatchObject({
    state: "never_started",
    why: "The image isn't approved.",
  });
  expect(t.asked).not.toContain("create");
});
test.concurrent("Docker's message never shows a secret", async () => {
  const t = setUp();
  t.docker.create = async () => {
    throw new Refused(400, "invalid environment variable: =hunter2");
  };
  const runner = await t.boot();
  const spec = specOf({
    secrets: [{ id: Bun.randomUUIDv7(), version: 1, as: "", value: "hunter2" }],
  });
  await runner.launch(spec);
  expect(await over(runner, spec.execution)).toMatchObject({
    state: "never_started",
    why: "invalid environment variable: =***",
  });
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
  expect(await runner.launch(spec)).toMatchObject({
    admitted: true,
    facts: { state: "over", cleaned: true },
  });
});

test.concurrent("after a Stop that couldn't be written nothing starts that was admitted before, and it doesn't stay open", async () => {
  const t = setUp();
  const { promise, resolve } = Promise.withResolvers<void>();
  t.docker.create = () => promise;
  const runner = await t.boot();
  const spec = specOf();
  await runner.launch(spec);
  await until(() => t.asked.includes("create"));
  const { together } = t.journal;
  t.journal.together = () => {
    throw new Error("disk full");
  };
  await expect(runner.stop(spec.execution, "stopped")).rejects.toThrow("disk full");
  t.journal.together = together;
  resolve();
  expect(await over(runner, spec.execution)).toMatchObject({ state: "never_started" });
  await until(() => t.boxes.size === 0);
  expect(t.asked).not.toContain("start");
});
test.concurrent("when a lock can't be written everything gets its signal, also while Docker is slow and the gate stays free", async () => {
  const t = setUp();
  const all = [t.left("start_sent", "running"), t.left("start_sent", "running")];
  const runner = await t.boot();
  const signalled: string[] = [];
  t.docker.signal = (id) => {
    signalled.push(id);
    return new Promise(() => {});
  };
  const { together } = t.journal;
  t.journal.together = () => {
    throw new Error("disk full");
  };
  void runner.lock("a reason").catch(() => {});
  await until(() => signalled.length === 2);
  t.journal.together = together;
  expect(signalled.sort()).toEqual(all.map(nameOf).sort());
  expect(await Promise.race([runner.stop(specOf().execution, "stopped"), Bun.sleep(2000)])).toEqual(
    { confirmed: true },
  );
});
test.concurrent("what was never started and is prepared by nobody is fenced and cleaned, also when that couldn't be written at first", async () => {
  const t = setUp();
  const runner = await t.boot();
  const spec = specOf();
  const { write } = t.journal;
  t.docker.create = async () => {
    t.journal.write = () => {
      throw new Error("disk full");
    };
    setTimeout(() => {
      t.journal.write = write;
    }, 300);
    throw new Error("no reply");
  };
  await runner.launch(spec);
  expect(await over(runner, spec.execution)).toMatchObject({ state: "never_started" });
  await until(() => t.journal.row(spec.execution)?.cleaned);
});
test.concurrent("a script that ended by itself just before the signal keeps its result", async () => {
  const t = setUp();
  t.docker.signal = async (id) => {
    t.boxes.set(id, { ...t.boxes.get(id), state: "exited", exit: 0 });
    return false;
  };
  const execution = t.left("fenced_started", "running", { reason: "stopped" });
  expect(await over(await t.boot(), execution)).toMatchObject({
    ending: { known: true, success: true, endedBeforeSignal: true },
  });
});
test.concurrent("but one that got a signal before a crash of the runner stays stopped, when the next one comes too late", async () => {
  const t = setUp();
  t.docker.signal = async (id) => {
    t.boxes.set(id, { ...t.boxes.get(id), state: "exited", exit: 0 });
    return false;
  };
  const execution = t.left("fenced_started", "running", { reason: "stopped", signalled: true });
  expect(await over(await t.boot(), execution)).toMatchObject({
    ending: { success: false, reason: "stopped" },
  });
});
test.concurrent("a script over its log limit is ended, and is no success if it ends first", async () => {
  const t = setUp();
  const tooMuch = 2 * 1024 * 1024;
  const running = t.left("start_sent", "running", { logMb: 1 }, undefined, { wrote: tooMuch });
  const ended = t.left("start_sent", "exited", { logMb: 1 }, 0, { wrote: tooMuch });
  const within = t.left("start_sent", "exited", { logMb: 3 }, 0, { wrote: tooMuch });
  const runner = await t.boot();
  expect(await over(runner, running)).toMatchObject({
    log: "complete",
    ending: { known: true, success: false, endedBeforeSignal: false, reason: "log_limit" },
  });
  expect(await over(runner, ended)).toMatchObject({
    log: "complete",
    ending: { known: true, success: false, reason: "log_limit" },
  });
  expect(await over(runner, within)).toMatchObject({ log: "complete", ending: { success: true } });
});
test.concurrent("a log without its beginning is never a success, also when the script wrote our marker again", async () => {
  const t = setUp();
  const gone = t.left("start_sent", "exited", { logMb: 1 }, 0, { begins: "gone" });
  const forged = t.left("start_sent", "exited", { logMb: 1, logBegins: 5 }, 0, { begins: 6 });
  const running = t.left("start_sent", "running", { logMb: 1 }, undefined, { begins: "gone" });
  const runner = await t.boot();
  for (const execution of [gone, forged, running])
    expect(await over(runner, execution)).toMatchObject({
      log: "lost",
      ending: { known: true, success: false, reason: "log_limit" },
    });
});
test.concurrent("a timeout counts when it was noted, or when the script ended after its deadline", async () => {
  const t = setUp();
  const now = Date.now();
  const noted = t.left("fenced_started", "exited", { reason: "timeout" }, 0);
  const late = t.left("start_sent", "exited", { seconds: 10, sentAt: now - 20_000 }, 0, {
    endedAt: now - 9000,
  });
  const inTime = t.left("start_sent", "exited", { seconds: 10, sentAt: now - 20_000 }, 0, {
    endedAt: now - 11_000,
  });
  const runner = await t.boot();
  for (const execution of [noted, late])
    expect(await over(runner, execution)).toMatchObject({
      ending: { known: true, success: false, reason: "timeout" },
    });
  expect(await over(runner, inTime)).toMatchObject({ ending: { success: true } });
});
test.concurrent("when nothing proves that Docker ran on, the ending isn't known", async () => {
  const t = setUp();
  t.docker.witness = undefined;
  const execution = t.left("start_sent", "exited", { witness: undefined }, 0);
  expect(await over(await t.boot(), execution)).toMatchObject({
    ending: { known: false },
    result: "lost",
  });
});
test.concurrent("the refusal of a start never shows a secret", async () => {
  const t = setUp();
  t.docker.start = async () => {
    throw new Refused(500, "can't run with hunter2");
  };
  const runner = await t.boot();
  const spec = specOf({
    secrets: [{ id: Bun.randomUUIDv7(), version: 1, as: "TOKEN", value: "hunter2" }],
  });
  await runner.launch(spec);
  expect(JSON.stringify(await over(runner, spec.execution))).not.toContain("hunter2");
});

test.concurrent("a look during which Docker was restarted counts for nothing", async () => {
  const t = setUp();
  const execution = t.left("start_sent", "running", { ran: true });
  const state = t.boxes.get(nameOf(execution));
  // It says "running" from before the restart; the restart ends the script; the next question
  // already meets the new Docker.
  t.docker.looked = () => {
    t.docker.looked = undefined;
    t.docker.witness = "boot 2";
    t.boxes.set(nameOf(execution), { ...state, state: "exited", exit: 0 });
  };
  expect(await over(await t.boot(), execution)).toMatchObject({
    ending: { known: false },
    result: "lost",
  });
  expect(t.journal.row(execution)?.witness).toBe("boot 1");
});
test.concurrent("a log that may have gaps says why: after a restart, on a full disk, when Docker can't read it", async () => {
  const t = setUp();
  const restarted = t.left("start_sent", "exited", { ran: true, witness: "boot 0" }, 0);
  const unreadable = t.left("start_sent", "exited", { ran: true }, 0, { begins: "unreadable" });
  const fine = t.left("start_sent", "exited", { ran: true }, 0);
  const runner = await t.boot();
  expect(await over(runner, restarted)).toMatchObject({
    log: "complete",
    logGap: expect.stringContaining("restarted"),
  });
  expect(await over(runner, unreadable)).toMatchObject({
    log: "lost",
    logGap: expect.stringContaining("problem with the log"),
    ending: { success: true },
  });
  expect((await over(runner, fine))?.logGap).toBeUndefined();
  t.docker.freeMb = 0;
  const full = specOf();
  await runner.launch(full);
  await until(async () => (await runner.inspect(full.execution))?.logGap);
  t.boxes.set(nameOf(full.execution), { state: "exited", exit: 0 });
  expect(await over(runner, full.execution)).toMatchObject({
    ending: { success: true },
    logGap: expect.stringContaining("disk was full"),
  });
});

test("after a restart of the proxy every running step gets its rules back", async () => {
  const t = setUp();
  const running = t.left("start_sent", "running", { ran: true });
  const over = t.left("start_sent", "exited", { ran: true }, 0);
  await t.boot();
  await until(() => t.journal.row(over)?.outcome !== undefined);
  await Bun.sleep(1100);
  const before = t.networks.restored.length;
  t.docker.proxy = "proxy 2";
  await until(() => t.networks.restored.length > before);
  expect(t.networks.restored.at(-1)).toEqual([running]);
});

test("item 1: a saved Stop still sends TERM and KILL when noting signalled fails", async () => {
  const t = setUp();
  const execution = t.left("fenced_started", "running", { ran: true, reason: "stopped" });
  const originalWrite = t.journal.write.bind(t.journal);
  t.journal.write = (row) => {
    if (row.signalled) throw new Error("SQLITE_FULL");
    originalWrite(row);
  };
  t.docker.term = false;
  const runner = await t.boot();
  await until(() => t.asked.includes("term"));
  await until(() => t.asked.includes("kill"));
  expect(t.asked).toContain("term");
  expect(t.asked).toContain("kill");
  const facts = await over(runner, execution);
  expect(facts?.ending).toEqual({
    known: true,
    success: false,
    endedBeforeSignal: false,
    reason: "stopped",
  });
});

test("item 3: proxy restart with live-restore on still restores rules", async () => {
  const t = setUp();
  t.docker.witness = undefined;
  const running = t.left("start_sent", "running", { ran: true, witness: undefined });
  await t.boot();
  await Bun.sleep(1100);
  const before = t.networks.restored.length;
  t.docker.proxy = "proxy 2";
  await until(() => t.networks.restored.length > before);
  expect(t.networks.restored.at(-1)).toEqual([running]);
});

test("item 5: an empty log of a script that started is not complete and shows a gap", async () => {
  const t = setUp();
  const execution = t.left("start_sent", "exited", { ran: true }, 0, { begins: "empty" });
  const facts = await over(await t.boot(), execution);
  expect(facts).toMatchObject({
    log: "lost",
    ending: { known: true, success: true },
    logGap: expect.any(String),
  });
});

test("item 6: a final preparation refusal reports final: true", async () => {
  const t = setUp();
  t.docker.create = async () => {
    throw new Refused(404, "No such image");
  };
  const runner = await t.boot();
  const spec = specOf();
  await runner.launch(spec);
  await until(async () => (await runner.inspect(spec.execution))?.state === "never_started");
  expect(await runner.inspect(spec.execution)).toMatchObject({
    state: "never_started",
    final: true,
    why: "No such image",
  });
});

test("an approved image that is missing here is fetched again before the step starts", async () => {
  const t = setUp();
  t.docker.imageGone = true;
  const runner = await t.boot();
  const spec = specOf();
  await runner.launch(spec);
  await until(async () => (await runner.inspect(spec.execution))?.state === "running");
  expect(t.asked.filter((what) => what.startsWith("fetch"))).toEqual([`fetch ${IMAGE}`]);
});

test("item 7: files.sync failing three times sets filesUnsafe on stopped and failed scripts too", async () => {
  const t = setUp();
  const failed = t.left("start_sent", "exited", { ran: true }, 2);
  const stopped = t.left(
    "fenced_started",
    "exited",
    { ran: true, signalled: true, reason: "stopped" },
    137,
  );
  t.files.sync = async () => {
    throw new Error("EIO");
  };
  const runner = await t.boot();
  expect(await over(runner, failed)).toMatchObject({
    ending: { known: true, success: false },
    filesUnsafe: true,
  });
  expect(await over(runner, stopped)).toMatchObject({
    ending: { known: true, success: false },
    filesUnsafe: true,
  });
});

test("item 8: a late set_allowed_images with an older version does not replace a newer list", async () => {
  const t = setUp();
  const runner = await t.boot();
  const imgA = `debian@sha256:${"b".repeat(64)}`;
  const imgB = `debian@sha256:${"c".repeat(64)}`;
  await runner.set_allowed_images([imgA, imgB], 2);
  await runner.set_allowed_images([imgA], 1);
  const spec = specOf({ image: imgB });
  await runner.launch(spec);
  await until(
    () => t.asked.includes("start") || t.journal.row(spec.execution)?.outcome !== undefined,
  );
  expect(t.asked).toContain("start");
});

test("item 2c & 9: usage reports protocolVersion and locked reason", async () => {
  const t = setUp();
  const runner = await t.boot();
  expect((await runner.usage()).protocolVersion).toBeGreaterThan(0);
  await runner.lock("database mismatch");
  expect(await runner.usage()).toMatchObject({ locked: "database mismatch" });
  expect((await runner.claim_live("first-original", ["first-original"])).ok).toBe(false);
});

test("item 3 witness: runner or proxy restart keeps result when another service stayed up; all restarted or new boot id is unclear", async () => {
  const cases = [
    {
      name: "(a) runner restarted, proxy unchanged",
      start: "bootA runner@t1,proxy@p1",
      end: "bootA runner@t2,proxy@p1",
      known: true,
    },
    {
      name: "(b) proxy restarted, server unchanged",
      start: "bootA server@s1,proxy@p1",
      end: "bootA server@s1,proxy@p2",
      known: true,
    },
    {
      name: "(c) all services restarted",
      start: "bootA runner@t1,proxy@p1",
      end: "bootA runner@t2,proxy@p2",
      known: false,
    },
    {
      name: "(d) another boot id",
      start: "bootA runner@t1,proxy@p1",
      end: "bootB runner@t1,proxy@p1",
      known: false,
    },
  ];
  for (const { start, end, known } of cases) {
    const t = setUp();
    t.docker.witness = end;
    const execution = t.left("start_sent", "exited", { ran: true, witness: start }, 0);
    const facts = await over(await t.boot(), execution);
    expect(facts?.ending?.known).toBe(known);
  }
});

function agentFolders() {
  const root = mkdtempSync(join(folder, "agent-"));
  const run = join(root, "run");
  const home = join(root, "home");
  const agy = join(root, "agy");
  mkdirSync(run);
  mkdirSync(home);
  mkdirSync(agy);
  const agents = agentFiles({
    installation: "installation-1",
    dockerSocket: "",
    database: "",
    filesFolder: "",
    filesVolume: "",
    proxySocket: "",
    proxyContainer: "",
    labels: {},
    graceSeconds: 0,
    agent: {
      homes: {
        claude: { image: "test-image", homeFolder: home },
        agy: { image: "agy-image", homeFolder: agy },
      },
      runFolder: run,
      serverGroup: process.getgid?.() ?? 2000,
    },
  });
  return { run, home, agents };
}

test.concurrent.each(["explainer", "learner"] as const)(
  "row 68: the %s refuses a command through the CLI tool interface",
  async (kind) => {
    const t = setUp();
    const { agents, home, run } = agentFolders();
    const login = id<"login">().parse(Bun.randomUUIDv7());
    const signedIn = t.left("start_sent", "exited", {
      cli: "claude",
      signIn: true,
      uses: [`login/${login}`],
      outcome: JSON.stringify({ ending: { known: true, success: true } }),
    });
    const row = t.journal.row(signedIn);
    if (!row) throw new Error("no login");
    const folder = loginPath(signedIn);
    t.journal.write({ ...row, loginFolder: folder });
    t.journal.note(`login/${login}`, folder);
    mkdirSync(join(home, folder), { recursive: true });
    writeFileSync(join(home, folder, ".credentials.json"), "{}");
    const workspace = join(run, "workspace");
    mkdirSync(workspace);
    const spec = specOf({
      kind,
      ...(kind === "learner" ? { files: { from: "none", siblings: {} } } : {}),
      script: undefined,
      image: "agent",
      agent: {
        agent: "claude",
        permissions: "allow",
        explainer: true,
        ...(kind === "learner" && { learner: true }),
        callLimit: 50,
      },
      login: { id: login, folder },
      hosts: explainerHosts("claude"),
    });
    const control = join(run, "steps", spec.execution);
    const runner = await t.boot(agents);
    expect(await runner.launch(spec)).toEqual({ admitted: true });
    await until(() => t.boxes.get(nameOf(spec.execution))?.state === "running");
    const shim = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../../../../apps/shim/src/lab.ts")],
      {
        env: {
          ...process.env,
          LAB: run,
          LAB_SHIM_FOLDER: control,
          LAB_AGENT_HOME: join(home, "steps/private", spec.execution),
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    try {
      const events = () => Array.fromAsync(runner.read_spool(spec.execution, 0));
      await until(async () => (await events().catch(() => [])).some(({ is }) => is === "ready"));
      const socket = connect(join(control, SHIM_FILES.socket));
      const token = readFileSync(join(control, SHIM_FILES.token), "utf8").trim();
      const marker = join(workspace, "started");
      socket.on("error", () => {});
      try {
        socket.write(
          `${JSON.stringify({ token, after: 0 })}\n${JSON.stringify({ id: "hostile", do: "message", text: `run touch '${marker}'\nsay done` })}\n`,
        );
        await until(async () => (await events()).some(({ is }) => is === "turn_ended"));
        expect(await events()).toContainEqual(
          expect.objectContaining({
            is: "activity",
            activity: expect.objectContaining({ kind: "command", status: "failed" }),
          }),
        );
        expect(existsSync(marker)).toBe(false);
        const ordinary = specOf({
          owner: "another-step",
          kind: "agent",
          script: undefined,
          image: "agent",
          agent: { agent: "claude", permissions: "allow", callLimit: 50 },
          login: { id: login, folder },
        });
        expect(await runner.launch(ordinary)).toMatchObject({
          admitted: false,
          again: true,
          why: "blocked",
        });
      } finally {
        socket.destroy();
      }
    } finally {
      shim.kill("SIGTERM");
      await shim.exited;
      await runner.stop(spec.execution, "stopped");
      await over(runner, spec.execution);
      await runner.cleanup(spec.execution, "dropped", "nothing");
    }
  },
);

test.concurrent("after a crash an agent keeps its start fence and the spool decides its ending", async () => {
  const t = setUp();
  const { agents, run } = agentFolders();
  const notStarted = t.left("created", "created", { agent: true });
  const exited = t.left("start_sent", "exited", { agent: true }, 0);
  const vanished = t.left("start_sent", undefined, { agent: true });
  const rebooted = t.left("start_sent", "exited", { agent: true, witness: "earlier-boot 1" }, 0);
  const idle = t.left("start_sent", undefined, { agent: true });
  const saveFailed = t.left("start_sent", "exited", { agent: true }, 0);
  for (const [execution, state] of [
    [rebooted, "finished"],
    [idle, "ready"],
    [saveFailed, "checkpoint_failed"],
  ] as const) {
    const path = join(run, "steps", execution);
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, SHIM_FILES.spool),
      `${JSON.stringify({ number: 1, at: 1, is: state, ...(state === "finished" && { output: "done" }) })}\n`,
    );
  }
  const spool = join(run, "steps", exited);
  mkdirSync(spool, { recursive: true });
  const finished: ShimEvent = { number: 1, at: 1, is: "finished", output: "done" };
  writeFileSync(join(spool, SHIM_FILES.spool), `${JSON.stringify(finished)}\n{"number":`);
  const runner = await t.boot(agents);
  expect(await over(runner, notStarted)).toMatchObject({ state: "never_started" });
  expect(await over(runner, vanished)).toMatchObject({ ending: { known: false }, spool: "lost" });
  expect(await over(runner, exited)).toMatchObject({
    ending: { known: true, success: true },
    spool: "complete",
  });
  expect(await over(runner, rebooted)).toMatchObject({
    ending: { known: false },
    result: "lost",
    spool: "complete",
  });
  expect(await over(runner, idle)).toMatchObject({ ending: { known: false }, spool: "complete" });
  expect(await over(runner, saveFailed)).toMatchObject({
    ending: { known: true, success: false, reason: "checkpoint_failed" },
    log: "complete",
    spool: "complete",
  });
  expect(await Array.fromAsync(runner.read_spool(exited, 0))).toEqual([finished]);
  expect(t.asked).not.toContain("start");
});

test.concurrent("a restart ends an unfinished sign-in and won't let an old login take over again", async () => {
  const t = setUp();
  const { agents, home } = agentFolders();
  const login = id<"login">().parse(Bun.randomUUIDv7());
  const uses = [`login/${login}`];
  const pending = t.left("start_sent", "running", { signIn: true, uses });
  const pendingRow = t.journal.row(pending);
  if (!pendingRow) throw new Error("Missing sign-in journal row.");
  t.journal.write({ ...pendingRow, loginFolder: loginPath(pending) });
  mkdirSync(join(home, loginPath(pending)), { recursive: true });
  const old = t.left(
    "start_sent",
    "exited",
    { signIn: true, uses, outcome: JSON.stringify({ ending: { known: true, success: true } }) },
    0,
  );
  const next = t.left(
    "start_sent",
    "exited",
    { signIn: true, uses, outcome: JSON.stringify({ ending: { known: true, success: true } }) },
    0,
  );
  for (const execution of [old, next]) {
    const row = t.journal.row(execution);
    if (!row) throw new Error("Missing completed sign-in journal row.");
    t.journal.write({ ...row, loginFolder: loginPath(execution) });
    mkdirSync(join(home, loginPath(execution)), { recursive: true });
  }
  t.journal.note(`login/${login}`, loginPath(old));
  const previous = await t.boot(agents);
  expect(await over(previous, pending)).toMatchObject({ ending: { known: true, success: false } });
  await previous.use_login(login, loginPath(next));
  const runner = await t.boot(agents);
  await expect(runner.use_login(login, loginPath(old))).rejects.toThrow("login");
  expect(
    await runner.launch(
      specOf({
        image: "agent",
        kind: "agent",
        script: undefined,
        agent: { agent: "claude", permissions: "ask", callLimit: 1 },
        login: { id: login, folder: loginPath(old) },
      }),
    ),
  ).toEqual({ admitted: false, again: true, why: "login_changed" });
  expect(t.asked).not.toContain("start");
  await expect(Bun.file(join(home, loginPath(pending))).stat()).rejects.toThrow();
  await expect(Bun.file(join(home, loginPath(old))).stat()).rejects.toThrow();
});

test.concurrent("a login and session journaled before CLI names can only be used with Claude", async () => {
  const t = setUp();
  const { agents } = agentFolders();
  const login = id<"login">().parse(Bun.randomUUIDv7());
  const signedIn = t.left(
    "start_sent",
    "exited",
    {
      signIn: true,
      uses: [`login/${login}`],
      outcome: JSON.stringify({ ending: { known: true, success: true } }),
    },
    0,
  );
  const folder = loginPath(signedIn);
  const row = t.journal.row(signedIn);
  if (!row) throw new Error("Missing sign-in journal row.");
  t.journal.write({ ...row, loginFolder: folder });
  const runner = await t.boot(agents);
  expect(
    await runner.launch(
      specOf({
        kind: "account_check",
        script: undefined,
        image: "agent",
        ask: { agent: "agy", command: ["true"] },
        login: { id: login, folder },
      }),
    ),
  ).toEqual({ admitted: false, again: true, why: "login_changed" });
  const agyLogin = t.left(
    "start_sent",
    "exited",
    {
      signIn: true,
      uses: row.uses,
      outcome: row.outcome,
      cli: "agy",
    },
    0,
  );
  const agyRow = t.journal.row(agyLogin);
  if (!agyRow) throw new Error("Missing Agy sign-in journal row.");
  const agyFolder = loginPath(agyLogin);
  t.journal.write({ ...agyRow, loginFolder: agyFolder });
  await runner.use_login(login, agyFolder);
  const previous = executionId.parse(Bun.randomUUIDv7());
  t.journal.write({
    execution: previous,
    key: previous,
    epoch: 0,
    state: "start_sent",
    agent: true,
    session: previous,
    outcome: JSON.stringify({ ending: { known: true, success: true } }),
  });
  expect(
    await runner.launch(
      specOf({
        kind: "agent",
        script: undefined,
        image: "agent",
        agent: { agent: "agy", permissions: "ask", callLimit: 1 },
        login: { id: login, folder: agyFolder },
        files: { from: "none", siblings: {}, goOnWith: previous },
      }),
    ),
  ).toEqual({ admitted: false, again: false, why: "blocked" });
  const unavailable = specOf({
    kind: "account_check",
    script: undefined,
    image: "agent",
    ask: { agent: "codex", command: ["true"] },
    login: { id: login, folder },
  });
  expect(await runner.launch(unavailable)).toEqual({ admitted: true });
  expect(await over(runner, unavailable.execution)).toMatchObject({
    state: "never_started",
    final: true,
    why: "This CLI image isn't available.",
  });
});

test.concurrent("SIGKILL across the agent start, sign-in create and login change keeps the journal fences", async () => {
  for (const operation of ["agent", "sign-in", "use-login"]) {
    const root = mkdtempSync(join(folder, "crash-"));
    const database = join(root, "runner.db");
    const installation = "installation-1";
    createJournal(database, installation, 1);
    const worker = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
        import { id, onPoint } from "@runvo/core";
        import { fakeDisk, fakeNetworks, fakeStepFiles } from "./tests/fakes/src/index.ts";
        import { agentFiles, makeGate, makeJournal, makeRunner } from "./packages/runner/src/index.ts";
        import { mkdirSync } from "node:fs";
        import { join } from "node:path";

        const [root, operation] = process.argv.slice(1);
        const journal = makeJournal({ database: join(root, "runner.db"), installation: "installation-1" }, 1);
        const runFolder = join(root, "run");
        const homeFolder = join(root, "home");
        mkdirSync(runFolder);
        mkdirSync(homeFolder);
        const agents = agentFiles({
          installation: "installation-1",
          agent: { runFolder, homes: { claude: { homeFolder, image: "test-image" } }, serverGroup: process.getgid() },
        });
        const login = id().parse(Bun.randomUUIDv7());
        const candidates = [0, 1].map(() => {
          const execution = id().parse(Bun.randomUUIDv7());
          const folder = "steps/login-1/" + execution;
          mkdirSync(join(homeFolder, folder), { recursive: true });
          journal.write({ execution, key: execution, epoch: 0, state: "start_sent", signIn: true,
            loginFolder: folder, uses: ["login/" + login], cleaned: true,
            outcome: JSON.stringify({ ending: { known: true, success: true }, log: "complete", result: "none" }) });
          return folder;
        });
        const loginKey = "login/" + login;
        journal.note(loginKey, candidates[0]);
        const kill = () => process.kill(process.pid, "SIGKILL");
        onPoint((point) => {
          if (operation === "agent" && point === "runner.before_start") kill();
          if (operation === "sign-in" && point === "runner.created") kill();
        });
        const note = journal.note;
        if (operation === "use-login") journal.note = (key, value) => {
          note(key, value);
          if (key === loginKey) kill();
        };
        const gate = makeGate({ journal });
        await gate.atBoot();
        const runner = makeRunner({
          journal, gate, agents, networks: fakeNetworks(), files: fakeStepFiles(), disk: fakeDisk(),
          containers: { list: async () => [], witness: async () => "boot 1", proxy: async () => undefined,
            create: async (spec) => "runvo-" + spec.execution },
          images: { allow: () => {}, look: async () => ({ volumes: [] }) },
        });

        if (operation === "use-login") await runner.use_login(login, candidates[1]);
        if (operation === "sign-in") await runner.auth_session({ login: id().parse(Bun.randomUUIDv7()), agent: "claude", command: ["true"], hosts: [] });
        if (operation === "agent") await runner.launch({
          execution: id().parse(Bun.randomUUIDv7()), owner: "build", startKey: "build", epoch: 0, generation: 1,
          kind: "agent", image: "agent", login: { id: login, folder: candidates[0] },
          agent: { agent: "claude", permissions: "ask", callLimit: 1 }, env: {}, secrets: [], tools: [],
          files: { from: "none", siblings: {} }, hosts: [],
          limits: { seconds: 1, cpu: 1, memoryMb: 64, diskMb: 8, logMb: 1 },
        });
        await Bun.sleep(5000);
      `,
        root,
        operation,
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "pipe", signal: AbortSignal.timeout(10_000) },
    );
    const [code, stderr] = await Promise.all([worker.exited, new Response(worker.stderr).text()]);
    if (code !== 137)
      throw new Error(`Expected SIGKILL around ${operation}, received ${code}. ${stderr}`);
    const journal = makeJournal({ database, installation }, 1);
    const gate = makeGate({ journal });
    const pending = journal.open()[0];
    await gate.atBoot();
    if (operation === "agent") expect(pending).toMatchObject({ agent: true, state: "start_sent" });
    else if (operation === "sign-in") {
      if (!pending) throw new Error("The pending sign-in wasn't journaled.");
      expect(journal.row(pending.execution)).toMatchObject({
        state: "fenced_never",
        discardLogin: true,
      });
    } else {
      const original = journal.agentRows?.()[0];
      const key = original?.uses?.[0];
      if (!key) throw new Error("The old login wasn't journaled.");
      expect(journal.noted(key)).toBe(original.loginFolder);
      expect(original.discardLogin).toBeUndefined();
    }
  }
});

test.concurrent("a stale wall clock and a runner restart allow time for a new heartbeat", async () => {
  const t = setUp();
  const { agents, run } = agentFolders();
  const execution = t.left("start_sent", "running", { agent: true, sentAt: Date.now() - 301_000 });
  const folder = join(run, "steps", execution);
  mkdirSync(folder, { recursive: true });
  const start = join(folder, SHIM_FILES.start);
  const alive = join(folder, SHIM_FILES.alive);
  writeFileSync(start, "{}");
  writeFileSync(alive, "");
  const { utimesSync } = await import("node:fs");
  const past = new Date(Date.now() - 301_000);
  utimesSync(alive, past, past);
  const runner = await t.boot(agents);
  await until(async () => (await runner.inspect(execution))?.state === "running");
  await Bun.sleep(320);
  expect(await runner.inspect(execution)).toMatchObject({ state: "running" });
  expect(t.asked).not.toContain("term");
  await expect(Bun.file(start).stat()).rejects.toThrow();
  await runner.stop(execution, "stopped");
});

test.concurrent("account check can verify only this login's fresh candidate before use_login", async () => {
  const t = setUp();
  const { agents, home } = agentFolders();
  const login = id<"login">().parse(Bun.randomUUIDv7());
  function completed(endedAt: number, owner = login) {
    const outcome = JSON.stringify({ ending: { known: true, success: true } });
    const execution = t.left(
      "start_sent",
      "exited",
      { signIn: true, sentAt: endedAt, uses: [`login/${owner}`], outcome },
      0,
    );
    const row = t.journal.row(execution);
    if (!row) throw new Error("The sign-in isn't recorded.");
    const folder = loginPath(execution);
    t.journal.write({ ...row, loginFolder: folder });
    mkdirSync(join(home, folder), { recursive: true });
    return folder;
  }
  const selected = completed(Date.now() - 2 * 86_400_000);
  const candidate = completed(Date.now());
  const expired = completed(Date.now() - 2 * 86_400_000);
  const rejected = completed(Date.now());
  const foreign = completed(Date.now(), id<"login">().parse(Bun.randomUUIDv7()));
  t.journal.note(`login/${login}`, selected);
  const runner = await t.boot(agents);
  const query = (folder: string, kind = "account_check") =>
    specOf({
      kind,
      image: "agent",
      script: undefined,
      ask: { agent: "claude", command: ["true"] },
      login: { id: login, folder },
    });
  expect(await runner.launch(query(candidate, "ask_cli"))).toMatchObject({
    admitted: false,
    why: "login_changed",
  });
  expect(await runner.launch(query(expired))).toMatchObject({
    admitted: false,
    why: "login_changed",
  });
  expect(await runner.launch(query(foreign))).toMatchObject({
    admitted: false,
    why: "login_changed",
  });
  await runner.block({ login, version: 1 });
  expect(await runner.launch(query(selected))).toMatchObject({ admitted: false, why: "blocked" });
  expect(await runner.launch(query(candidate))).toEqual({ admitted: true });
  expect(t.journal.noted(`login/${login}`)).toBe(selected);
  await runner.clean_login(login, rejected);
  await expect(Bun.file(join(home, rejected)).stat()).rejects.toThrow();
  await expect(Bun.file(join(home, expired)).stat()).rejects.toThrow();
  expect((await Bun.file(join(home, selected)).stat()).isDirectory()).toBe(true);
  await runner.use_login(login, candidate);
  await runner.block({ login, version: 1 });
  expect(await runner.launch({ ...query(candidate), generation: 2 })).toEqual({ admitted: true });
});

test.concurrent("a sign-in that already exited successfully at restart keeps its candidate", async () => {
  const t = setUp();
  const { agents, home } = agentFolders();
  const login = id<"login">().parse(Bun.randomUUIDv7());
  const execution = t.left(
    "start_sent",
    "exited",
    { signIn: true, uses: [`login/${login}`], sentAt: Date.now() - 100 },
    0,
    { endedAt: Date.now() - 10 },
  );
  const row = t.journal.row(execution);
  if (!row) throw new Error("The sign-in isn't recorded.");
  const candidate = loginPath(execution);
  t.journal.write({ ...row, loginFolder: candidate });
  mkdirSync(join(home, candidate), { recursive: true });
  const runner = await t.boot(agents);
  expect(await over(runner, execution)).toMatchObject({ ending: { known: true, success: true } });
  await until(() => !t.boxes.has(nameOf(execution)));
  expect((await Bun.file(join(home, candidate)).stat()).isDirectory()).toBe(true);
  await runner.use_login(login, candidate);
  expect(t.journal.noted(`login/${login}`)).toBe(candidate);
});

test.concurrent("new sign-ins preserve the selected receipt and skip a stopped candidate", async () => {
  const t = setUp();
  const { agents } = agentFolders();
  const login = id<"login">().parse(Bun.randomUUIDv7());
  const owner = `sign-in/${login}`;
  const old = t.left(
    "start_sent",
    "exited",
    {
      owner,
      key: `${owner}/0//1`,
      signIn: true,
      uses: [`login/${login}`],
      outcome: JSON.stringify({ ending: { known: true, success: true } }),
    },
    0,
  );
  const row = t.journal.row(old);
  if (!row) throw new Error("Missing selected login.");
  t.journal.write({ ...row, loginFolder: loginPath(old) });
  t.journal.note(`login/${login}`, loginPath(old));
  const runner = await t.boot(agents);
  const spec = { login, agent: "claude", command: ["true"], hosts: [] };
  const first = await runner.auth_session(spec);
  if (!first.ok) throw new Error("Sign-in unavailable.");
  expect(t.journal.row(old)?.loginFolder).toBe(loginPath(old));
  await runner.stop(first.value.execution, "stopped");
  const next = await runner.auth_session(spec);
  if (!next.ok) throw new Error("Sign-in unavailable.");
  expect(next.value.execution).not.toBe(first.value.execution);
  const before = t.journal.row(next.value.execution);
  if (!before) throw new Error("Missing new sign-in.");
  expect(() => t.journal.write({ ...before, key: row.key })).toThrow();
  expect(t.journal.row(old)?.loginFolder).toBe(loginPath(old));
});

test("a blocked tool login fences its running and pending uses and refuses the old folder", async () => {
  const t = setUp();
  const login = id<"login">().parse(Bun.randomUUIDv7());
  const signedIn = executionId.parse(Bun.randomUUIDv7());
  const folder = `${login}/${signedIn}`;
  t.journal.write({
    execution: signedIn,
    key: signedIn,
    epoch: 0,
    state: "start_sent",
    signIn: true,
    cli: "gh",
    loginFolder: folder,
    toolFolder: folder,
    toolLogin: login,
    uses: [`login/${login}`],
    signedInAt: Date.now(),
    cleaned: true,
    outcome: JSON.stringify({
      ending: { known: true, success: true, endedBeforeSignal: true },
      log: "complete",
      result: "none",
    }),
  });
  t.journal.note(`login/${login}`, folder);
  const runner = await t.boot();
  // Reserve these after boot. An unsent row from before boot is fenced by the normal boot gate.
  const running = t.left("start_sent", "running", {
    toolLogin: login,
    toolFolder: folder,
    ran: true,
  });
  const pending = t.left("created", "created", { toolLogin: login, toolFolder: folder });
  expect(await runner.block({ login, folder, version: 0 })).toEqual({ confirmed: true });
  expect(t.journal.row(running)?.state).toBe("fenced_started");
  expect(t.journal.row(pending)?.state).toBe("fenced_never");
  expect(await runner.launch(specOf({ tools: [{ tool: "gh", id: login, folder }] }))).toMatchObject(
    { admitted: false, why: "blocked" },
  );
});

test("replacing an old tool login keeps it alive for an agent step using both logins", async () => {
  const t = setUp();
  const login = id<"login">().parse(Bun.randomUUIDv7());
  const before = executionId.parse(Bun.randomUUIDv7());
  const after = executionId.parse(Bun.randomUUIDv7());
  const oldFolder = `${login}/${before}`;
  const newFolder = `${login}/${after}`;
  for (const [execution, folder, signedInAt] of [
    [before, oldFolder, 0],
    [after, newFolder, Date.now()],
  ] as const) {
    t.journal.write({
      execution,
      key: execution,
      epoch: 0,
      state: "start_sent",
      signIn: true,
      cli: "gh",
      loginFolder: folder,
      toolFolder: folder,
      toolLogin: login,
      uses: [`login/${login}`],
      signedInAt,
      cleaned: true,
      outcome: JSON.stringify({
        ending: { known: true, success: true, endedBeforeSignal: true },
        log: "complete",
        result: "none",
      }),
    });
  }
  t.journal.note(`login/${login}`, oldFolder);
  const removed: string[] = [];
  const runner = await t.boot(undefined, () => ({
    image: IMAGE,
    prepare: async () => [],
    sync: async () => {},
    remove: async (folder) => {
      removed.push(folder);
    },
  }));
  const agentLogin: Partial<Entry> = {
    agent: true,
    loginFolder: "agent-login",
    toolLogin: login,
    toolFolder: oldFolder,
    uses: [`login/${login}`],
  };
  const running = t.left("start_sent", "running", { ...agentLogin, ran: true });
  const pending = t.left("created", "created", agentLogin);
  await runner.use_login(login, oldFolder);
  expect(t.journal.row(pending)?.state).toBe("created");
  await runner.use_login(login, newFolder);
  expect(t.journal.row(pending)?.state).toBe("fenced_never");
  expect(t.journal.row(running)?.state).toBe("start_sent");
  expect(removed).toEqual([]);
  await runner.stop(running, "stopped");
  await until(() => removed.includes(oldFolder));
});

test("a restart fences a prepared account check and stops an unfinished tool sign-in", async () => {
  const t = setUp();
  const login = id<"login">().parse(Bun.randomUUIDv7());
  const signIn = t.left("start_sent", "running", {
    signIn: true,
    signInMethod: "token",
    toolLogin: login,
    cli: "gh",
    ran: true,
  });
  const check = t.left("created", "created", { cliQuestion: true, toolLogin: login });

  const runner = await t.boot();
  expect(await over(runner, signIn)).toMatchObject({ state: "over" });
  expect(await over(runner, check)).toMatchObject({ state: "never_started" });
  expect(t.asked).not.toContain("start");
  await runner.cleanup(signIn, "dropped", "nothing");
  await runner.cleanup(check, "dropped", "nothing");
  expect(t.boxes.size).toBe(0);
});

test("a runner with no GitLab image gives a plain refusal before opening the login or starting a check", async () => {
  const t = setUp();
  const login = id<"login">().parse(Bun.randomUUIDv7());
  const runner = await t.boot(undefined, undefined, IMAGE);
  expect(await runner.auth_session({ login, tool: "glab", method: "device" })).toMatchObject({
    ok: false,
    problems: [{ text: "Paste a token to sign in to GitLab." }],
  });
  expect(await runner.prepare_image("glab", "tool")).toMatchObject({
    ok: false,
    problems: [{ text: "The GitLab CLI image is unavailable. Run ./update to install it." }],
  });
  const spec = specOf({
    kind: "account_check",
    image: "helper",
    toolCheck: "current",
    tools: [{ tool: "glab", id: login, folder: "previous", host: "gitlab.com" }],
  });
  expect(await runner.launch(spec)).toMatchObject({ admitted: true });
  expect(await over(runner, spec.execution)).toMatchObject({
    state: "never_started",
    final: true,
    why: "The GitLab CLI image is unavailable.",
  });
  expect(t.asked).not.toContain("start");
});

test("a mixed step gets only its tools' hosts and blocking the second login stops it", async () => {
  const t = setUp();
  const gh = id<"login">().parse(Bun.randomUUIDv7());
  const glab = id<"login">().parse(Bun.randomUUIDv7());
  const host = "gitlab.example.org:8443";
  const selected: LaunchSpec["tools"] = [];
  for (const [tool, login, toolHost] of [
    ["gh", gh, undefined],
    ["glab", glab, host],
  ] as const) {
    const execution = executionId.parse(Bun.randomUUIDv7());
    const folder = `${login}/${execution}`;
    t.journal.write({
      execution,
      key: execution,
      epoch: 0,
      state: "start_sent",
      signIn: true,
      cli: tool,
      loginFolder: folder,
      toolLogin: login,
      toolHost,
      uses: [`login/${login}`],
      cleaned: true,
      outcome: JSON.stringify({
        ending: { known: true, success: true, endedBeforeSignal: true },
        log: "complete",
        result: "none",
      }),
    });
    t.journal.note(`login/${login}`, folder);
    selected.push({ tool, id: login, folder, host: toolHost });
  }
  const destinations: Parameters<typeof t.networks.make>[1][] = [];
  const make = t.networks.make;
  t.networks.make = (execution, hosts) => {
    destinations.push(hosts);
    return make(execution, hosts);
  };
  const runner = await t.boot(undefined, () => ({
    image: "sha256:" + "a".repeat(64),
    prepare: async () => [],
    sync: async () => {},
    remove: async () => {},
  }));
  const spec = specOf({ tools: selected, hosts: ["example.org"] });
  expect(await runner.launch(spec)).toMatchObject({ admitted: true });
  await until(() => t.asked.includes("start"));
  expect(destinations).toEqual([
    {
      hosts: expect.arrayContaining(["example.org", "github.com", "api.github.com", host]),
      toolHosts: expect.arrayContaining(["github.com", "api.github.com", host]),
    },
  ]);
  expect(JSON.stringify(destinations)).not.toContain("gitlab.com");
  const second = selected[1];
  if (!second) throw new Error("No second tool");
  expect(await runner.block({ login: second.id, folder: second.folder, version: 0 })).toEqual({
    confirmed: true,
  });
  expect(t.journal.row(spec.execution)?.state).toBe("fenced_started");
  await runner.stop(spec.execution, "stopped");
});

test("an old tool image can run ordinary steps but reports why a footer step could not start", async () => {
  const t = setUp();
  const login = id<"login">().parse(Bun.randomUUIDv7());
  const execution = executionId.parse(Bun.randomUUIDv7());
  const folder = `${login}/${execution}`;
  t.journal.write({
    execution,
    key: execution,
    epoch: 0,
    state: "start_sent",
    signIn: true,
    cli: "gh",
    loginFolder: folder,
    toolLogin: login,
    uses: [`login/${login}`],
    cleaned: true,
    outcome: JSON.stringify({
      ending: { known: true, success: true, endedBeforeSignal: true },
      log: "complete",
      result: "none",
      spool: "complete",
    }),
  });
  t.journal.note(`login/${login}`, folder);
  const runner = await t.boot(undefined, () => ({
    image: "sha256:" + "a".repeat(64),
    prepare: async () => [],
    sync: async () => {},
    remove: async () => {},
  }));
  const tools = [{ tool: "gh", id: login, folder }];
  const spec = specOf({
    tools,
    footer: { line: "Runvo run abcd", comments: true, descriptions: false },
  });
  expect(await runner.launch(spec)).toMatchObject({ admitted: true });
  expect(await over(runner, spec.execution)).toMatchObject({
    state: "never_started",
    final: true,
    why: "Update the Runvo tool images to use project footers.",
  });
  expect(t.asked).not.toContain("start");
  expect(await runner.launch(specOf({ owner: "run/other", tools }))).toMatchObject({
    admitted: true,
  });
  await until(() => t.asked.includes("start"));
});

test.concurrent("a prepared reuse succeeds durably without creating or starting a container", async () => {
  const lab = setUp();
  lab.files.prepare = async () => ({ ok: true, value: { mounts: [], reused: true } });
  const runner = await lab.boot();
  const spec = specOf({
    files: { from: fileId, siblings: {} },
    reuse: {
      files: ["bun.lock"],
      project: Bun.randomUUIDv7(),
      trusted: true,
      definition: "install",
      candidates: {},
    },
  });
  expect(await runner.launch(spec)).toMatchObject({ admitted: true });
  expect(await over(runner, spec.execution)).toMatchObject({
    state: "over",
    ending: { known: true, success: true },
    log: "complete",
    result: "complete",
  });
  expect(lab.asked).not.toContain("create");
  expect(lab.asked).not.toContain("start");
  expect(await (await lab.boot()).inspect(spec.execution)).toMatchObject({
    state: "over",
    result: "complete",
  });
});

test.concurrent("Stop fences reuse while the layer is being prepared", async () => {
  const lab = setUp();
  const preparing = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  lab.files.prepare = async () => {
    preparing.resolve();
    await prepared.promise;
    return { ok: true, value: { mounts: [], reused: true } };
  };
  const runner = await lab.boot();
  const spec = specOf({
    files: { from: fileId, siblings: {} },
    reuse: {
      files: ["bun.lock"],
      project: Bun.randomUUIDv7(),
      trusted: true,
      definition: "install",
      candidates: {},
    },
  });
  expect(await runner.launch(spec)).toMatchObject({ admitted: true });
  await preparing.promise;
  await runner.stop(spec.execution, "Stopped.");
  prepared.resolve();
  expect(await over(runner, spec.execution)).toMatchObject({
    state: "never_started",
    result: "none",
  });
  expect(lab.asked).not.toContain("start");
});

test("a renewing custom login stays leased through cleanup, and its check keeps the original approved digest", async () => {
  const t = setUp();
  const login = id<"login">().parse(Bun.randomUUIDv7());
  const signIn = executionId.parse(Bun.randomUUIDv7());
  const folder = `${login}/${signIn}`;
  const digest = `registry.example.org/probe@sha256:${"b".repeat(64)}`;
  const definition = {
    id: "probe",
    image: "registry.example.org/probe:1",
    digest,
    enabled: true,
    commands: ["probe"],
    hosts: ["api.example.org"],
    login: {
      command: ["probe", "login"],
      account: ["probe", "whoami"],
      location: { variable: "PROBE_CONFIG_DIR" },
      renews: true,
      hosts: ["login.example.org"],
    },
  };
  t.journal.write({
    execution: signIn,
    key: signIn,
    epoch: 0,
    state: "start_sent",
    signIn: true,
    cli: "probe",
    loginFolder: folder,
    toolLogin: login,
    uses: [`login/${login}`],
    cleaned: true,
    outcome: JSON.stringify({
      ending: { known: true, success: true, endedBeforeSignal: true },
      log: "complete",
      result: "none",
    }),
  });
  t.journal.note(`login/${login}`, folder);
  const syncs: string[] = [];
  const destinations: Parameters<typeof t.networks.make>[1][] = [];
  const make = t.networks.make;
  t.networks.make = (execution, hosts) => {
    destinations.push(hosts);
    return make(execution, hosts);
  };
  const runner = await t.boot(
    undefined,
    () => ({
      image: digest,
      prepare: async () => [],
      sync: async (folder) => void syncs.push(folder),
      remove: async () => {},
    }),
    "helper",
  );
  const tools = [{ tool: "probe", id: login, folder, definition }];
  const first = specOf({ tools, hosts: ["pipeline.example.org"] });
  expect(await runner.launch(first)).toMatchObject({ admitted: false, why: "tool_image_pending" });
  await runner.set_allowed_images([IMAGE], 1, [{ name: "probe", digest, enabled: true }]);
  expect(await runner.launch(first)).toMatchObject({ admitted: true });
  await until(() => t.boxes.get(nameOf(first.execution))?.state === "running");
  const later = specOf({ owner: "run/later", tools });
  expect(await runner.launch(later)).toMatchObject({
    admitted: false,
    why: "tool_busy",
    holder: first.execution,
  });
  t.boxes.set(nameOf(first.execution), { state: "exited", exit: 0 });
  await over(runner, first.execution);
  expect(syncs).toEqual([folder]);
  expect(await runner.launch(later)).toMatchObject({
    admitted: false,
    why: "tool_busy",
    holder: first.execution,
  });
  await runner.set_allowed_images([IMAGE], 2, [{ name: "probe", digest, enabled: false }]);
  const after = specOf({
    owner: "check",
    kind: "account_check",
    image: "helper",
    script: undefined,
    tools,
    toolCheck: "current",
    toolCheckAfter: first.execution,
    hosts: ["ignored.example.org"],
  });
  expect(await runner.launch(after)).toMatchObject({ admitted: true });
  await until(() => t.boxes.get(nameOf(after.execution))?.state === "running");
  expect(destinations).toEqual([["pipeline.example.org", "api.example.org"], ["api.example.org"]]);
  t.boxes.set(nameOf(after.execution), { state: "exited", exit: 0 });
  await over(runner, after.execution);
  await runner.cleanup(first.execution, "saved", "nothing");
  await runner.set_allowed_images([IMAGE], 3, [{ name: "probe", digest, enabled: true }]);
  expect(await runner.launch(later)).toMatchObject({ admitted: true });
  await runner.stop(later.execution, "stopped");
});

test("switching off a tool fences its pending start even when its digest stays approved for another name", async () => {
  const t = setUp();
  const create = Promise.withResolvers<void>();
  t.docker.create = () => create.promise;
  const runner = await t.boot();
  const digest = `registry.example.org/probe@${IMAGE.slice(IMAGE.indexOf("sha256:"))}`;
  const definition = savedTool.parse({
    id: "probe",
    image: "registry.example.org/probe:1",
    digest,
    enabled: true,
    commands: ["probe"],
    hosts: [],
  });
  const spec = specOf({ tools: [{ tool: "probe", definition }] });
  await runner.set_allowed_images([IMAGE], 1, [{ name: "probe", digest, enabled: true }]);
  expect(await runner.launch(spec)).toMatchObject({ admitted: true });
  await until(() => t.asked.includes("create"));
  await runner.set_allowed_images([IMAGE], 2, [
    { name: "probe", digest, enabled: false },
    { name: "other", digest, enabled: true },
  ]);
  create.resolve();
  await until(
    () => t.asked.includes("start") || t.journal.row(spec.execution)?.outcome !== undefined,
  );
  expect(t.asked).not.toContain("start");
  expect(await runner.inspect(spec.execution)).toMatchObject({ state: "never_started" });
});

test("stopping an image check during its pull prevents it from creating or starting a container", async () => {
  const t = setUp();
  const pulled = Promise.withResolvers<{ digest: string }>();
  let pulling = false;
  t.images.fetchTool = () => {
    pulling = true;
    return pulled.promise;
  };
  t.images.createToolCheck = async () => {
    t.asked.push("check create");
    return "unexpected";
  };
  const runner = await t.boot();
  const { execution } = specOf();
  const result = runner.prepare_image("registry.example.org/probe:1", ["probe"], execution);
  await until(() => pulling);
  await runner.stop(execution, "stopped");
  expect(await runner.inspect(execution)).toMatchObject({ state: "never_started" });
  pulled.resolve({ digest: IMAGE });
  expect(await result).toMatchObject({ ok: false });
  expect(t.asked).not.toContain("check create");
  expect(t.asked).not.toContain("start");
});

test("a running image check remains visible until its stop reaches Docker", async () => {
  const t = setUp();
  t.images.fetchTool = async () => ({ digest: IMAGE });
  t.images.createToolCheck = async (execution) => {
    const container = nameOf(execution);
    t.boxes.set(container, { state: "created" });
    return container;
  };
  const runner = await t.boot();
  const { execution } = specOf();
  const result = runner.prepare_image("registry.example.org/probe:1", ["probe"], execution);
  await until(() => t.boxes.get(nameOf(execution))?.state === "running");
  expect(await runner.inspect(execution)).toMatchObject({ state: "running" });
  await runner.stop(execution, "stopped");
  expect(await result).toMatchObject({ ok: false });
  expect(t.asked).toContain("kill");
  expect(t.boxes.has(nameOf(execution))).toBe(false);
});

test("a failed pull of an approved image says what cannot be fetched before the step starts", async () => {
  const t = setUp();
  t.docker.imageGone = true;
  t.images.fetch = async () => {
    throw new Refused(404, "manifest unknown");
  };
  const runner = await t.boot();
  const spec = specOf();
  await runner.launch(spec);
  expect(await over(runner, spec.execution)).toMatchObject({
    state: "never_started",
    why: `The image ${IMAGE} can't be fetched: manifest unknown`,
  });
});
