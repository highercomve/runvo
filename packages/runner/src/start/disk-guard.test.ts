import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttemptId, ExecutionId, RunId } from "@runvo/core";
import type { LaunchSpec } from "@runvo/protocol";
import { makeDisk } from "../disk";
import type { ContainerFacts, RunnerSettings, StepFiles } from "../interfaces";
import type { RunnerContainers } from "./containers";
import { makeGate } from "./gate";
import { createJournal, makeJournal } from "./journal";
import { makeRunner } from "./runner";

const DIGEST = `alpine@sha256:${"a".repeat(64)}`;
const EXEC_1 = "01890000-0000-7000-8000-000000000901" as ExecutionId;
const EXEC_2 = "01890000-0000-7000-8000-000000000902" as ExecutionId;
const EXEC_3 = "01890000-0000-7000-8000-000000000903" as ExecutionId;
const RUN_1 = "01890000-0000-7000-8000-000000000910" as RunId;
const ATT_1 = "01890000-0000-7000-8000-000000000921" as AttemptId;
const ATT_2 = "01890000-0000-7000-8000-000000000922" as AttemptId;
const ATT_3 = "01890000-0000-7000-8000-000000000923" as AttemptId;

const specFor = (execution: ExecutionId, attempt: AttemptId, startKey: string): LaunchSpec => ({
  owner: `${RUN_1}/${attempt}`,
  epoch: 1,
  execution,
  startKey,
  run: RUN_1,
  attempt,
  generation: 1,
  kind: "script",
  image: DIGEST,
  script: "sleep 60",
  env: {},
  secrets: [],
  tools: [],
  files: { from: "empty", siblings: {} },
  hosts: [],
  limits: { seconds: 60, cpu: 1, memoryMb: 128, diskMb: 100, logMb: 10 },
});

function fakeContainers() {
  const states = new Map<string, ContainerFacts>();
  const signals: { id: string; how: "term" | "kill" }[] = [];
  const removed: string[] = [];
  let seq = 0;
  const containers: RunnerContainers = {
    async create() {
      const id = `c-${++seq}`;
      states.set(id, { id, state: "created", started: false });
      return id;
    },
    async start(id) {
      const cur = states.get(id);
      if (cur) states.set(id, { ...cur, state: "running", started: true });
    },
    async signal(id, how) {
      signals.push({ id, how });
      const cur = states.get(id);
      if (!cur) return false;
      // Simulate script exiting 0 just after term to prove runner's "disk" reason wins!
      states.set(id, { ...cur, state: "exited", exit: 0, endedAt: Date.now() });
      return true;
    },
    async look(id) {
      return states.get(id) ?? { id, state: "missing", started: false };
    },
    async remove(id) {
      removed.push(id);
      states.delete(id);
    },
    async *log() {},
    async list() {
      return [];
    },
    async witness() {
      return "w1";
    },
    async proxy() {
      return "p1";
    },
    async wroteMoreThan() {
      return false;
    },
    async beginning() {
      return undefined;
    },
    async installations() {
      return [];
    },
    async claimLive(firstOriginal) {
      return { ok: true, value: { container: `runvo-live-${firstOriginal}` } };
    },
    async releaseLive() {
      return null;
    },
  };
  return { containers, signals, removed, states };
}

function fakeFiles(calls: string[]): StepFiles {
  return {
    hasWorkspace: async () => true,
    async prepare() {
      return { ok: true, value: { mounts: [] } };
    },
    async sync() {},
    async collect() {
      return { ok: true, value: { output: "", artifacts: [] } };
    },
    async publish() {
      return { ok: true, value: { hash: "0".repeat(64) } };
    },
    async takeBack() {
      return { ok: true, value: null };
    },
    async copy() {
      return { ok: true, value: null };
    },
    async *workspace() {},
    async *artifact() {},
    async remove(what) {
      if ("execution" in what) {
        calls.push(`remove:${what.execution}:${what.privateOnly ? "private" : "all"}`);
        // Simulate a slow removal queued behind a collect helper (item 1).
        await Bun.sleep(500);
      }
    },
  };
}

async function withEnv(fn: (dir: string, settings: RunnerSettings) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "runvo-p4-runner-"));
  try {
    const db = join(dir, "runner.db");
    const filesFolder = join(dir, "files");
    await mkdir(filesFolder, { recursive: true });
    createJournal(db, "P4", 1);
    const settings: RunnerSettings = {
      installation: "P4",
      dockerSocket: "",
      database: db,
      filesFolder,
      filesVolume: "vol",
      proxySocket: "",
      proxyContainer: "proxy",
      labels: {},
      graceSeconds: 1,
    };
    await fn(dir, settings);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("makeRunner refuses new launches on low disk, drops ballast & removes temp files first on emergency, and stops fastest-growing step with reason 'disk'", async () => {
  await withEnv(async (_dir, settings) => {
    const journal = makeJournal(settings, 1);
    const { containers, signals } = fakeContainers();
    const fileCalls: string[] = [];
    let currentLevel: "low" | "emergency" | undefined;
    let trigger: ((level: "low" | "emergency") => void) | undefined;
    const realDisk = makeDisk(settings, { ballastMb: 0, ballastFiles: 5, pollMs: 60_000 });
    await realDisk.ensureBallast();
    expect(await realDisk.hasBallast()).toBe(true);

    const disk = {
      ...realDisk,
      level: async () => currentLevel,
      watch: (cb: (level: "low" | "emergency") => void) => {
        trigger = cb;
        return () => {};
      },
    };
    const parts = {
      journal,
      containers,
      images: {
        look: async () => ({ user: "1000", volumes: [] }),
        fetch: async () => ({ digest: DIGEST }),
        allow: () => {},
        allowed: () => true,
      },
      networks: {
        make: async () => ({ name: "net" }),
        remove: async () => {},
        restore: async () => {},
      },
      files: fakeFiles(fileCalls),
      disk,
    };
    const gate = makeGate(parts);
    await gate.atBoot();
    const runner = makeRunner({ ...parts, gate }, 1, 5);

    // Launch two running executions.
    expect(await runner.launch(specFor(EXEC_1, ATT_1, "s1"))).toMatchObject({ admitted: true });
    expect(await runner.launch(specFor(EXEC_2, ATT_2, "s2"))).toMatchObject({ admitted: true });
    await Bun.sleep(50);

    // Make EXEC_2 much larger on disk so it is picked as victim.
    await mkdir(join(settings.filesFolder, "attempts", EXEC_1), { recursive: true });
    await writeFile(join(settings.filesFolder, "attempts", EXEC_1, "small"), "x");
    await mkdir(join(settings.filesFolder, "attempts", EXEC_2), { recursive: true });
    await writeFile(join(settings.filesFolder, "attempts", EXEC_2, "big"), Buffer.alloc(200_000));

    // Seed an ended uncleaned execution to verify temp/private files go first (row 62).
    journal.write({
      execution: EXEC_3,
      key: "ended/3",
      epoch: 1,
      state: "start_sent",
      outcome: JSON.stringify({
        ending: { known: true, success: true, endedBeforeSignal: true },
        log: "complete",
        result: "complete",
      }),
      cleaned: false,
    });

    // Low disk refuses new launches with disk_full + again: true.
    currentLevel = "low";
    trigger?.("low");
    await Bun.sleep(30);
    expect(
      await runner.launch(
        specFor("01890000-0000-7000-8000-000000000904" as ExecutionId, ATT_3, "s3"),
      ),
    ).toEqual({
      admitted: false,
      why: "disk_full",
      again: true,
    });
    expect(fileCalls).toContain(`remove:${EXEC_3}:private`);

    // Emergency drops ballast and stops only the largest/fastest-growing step (EXEC_2) with reason
    // "disk".
    currentLevel = "emergency";
    trigger?.("emergency");
    let e2 = await runner.inspect(EXEC_2);
    for (let i = 0; i < 30 && e2?.state !== "over"; i++) {
      await Bun.sleep(50);
      e2 = await runner.inspect(EXEC_2);
    }
    // Calling emergency again while EXEC_2 is still not cleaned must NOT stop EXEC_1 yet.
    trigger?.("emergency");
    await Bun.sleep(100);

    expect(await realDisk.hasBallast()).toBe(false);
    expect(e2?.state).toBe("over");
    expect(e2?.ending).toMatchObject({ known: true, success: false, reason: "disk" });
    // Item 8: disk stop sends "kill" directly without a grace period.
    expect(signals.some((s) => s.how === "kill")).toBe(true);
    // EXEC_1 is untouched.
    expect((await runner.inspect(EXEC_1))?.state).toBe("running");
  });
});

test("row 33: runner killed while stopping a step on a full disk finishes the stop after restart", async () => {
  await withEnv(async (_dir, settings) => {
    const fileCalls: string[] = [];
    const { containers, signals } = fakeContainers();
    const disk = makeDisk(settings, { ballastMb: 0, ballastFiles: 0, pollMs: 60_000 });
    const parts = {
      journal: makeJournal(settings, 1),
      containers,
      images: {
        look: async () => ({ user: "1000", volumes: [] }),
        fetch: async () => ({ digest: DIGEST }),
        allow: () => {},
        allowed: () => true,
      },
      networks: {
        make: async () => ({ name: "net" }),
        remove: async () => {},
        restore: async () => {},
      },
      files: fakeFiles(fileCalls),
      disk,
    };

    // Simulate a step that was fenced for "disk" and runner crashed before sending the signal.
    const containerId = await containers.create(specFor(EXEC_1, ATT_1, "s1"), "net", []);
    await containers.start(containerId);
    parts.journal.write({
      execution: EXEC_1,
      key: `${RUN_1}/${ATT_1}/1/${ATT_1}/1`,
      owner: `${RUN_1}/${ATT_1}`,
      epoch: 1,
      state: "fenced_started",
      containerId,
      witness: "w1",
      ran: true,
      reason: "disk",
      signalled: false,
      cleaned: false,
    });

    // Restart runner with the same journal and Docker state.
    const gate = makeGate(parts);
    await gate.atBoot();
    const runner = makeRunner({ ...parts, gate }, 1, 5);
    for (let i = 0; i < 100 && (await runner.inspect(EXEC_1))?.state !== "over"; i++)
      await Bun.sleep(50);

    expect(signals).toEqual([{ id: containerId, how: "kill" }]);
    const after = await runner.inspect(EXEC_1);
    expect(after?.state).toBe("over");
    expect(after?.ending).toMatchObject({ known: true, success: false, reason: "disk" });
    await expect(stat(settings.database)).resolves.toBeDefined();
  });
});
