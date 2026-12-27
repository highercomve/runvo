import { expect, test } from "bun:test";
import type { AskId, ExecutionId, PipelineId, ProjectId, RunId } from "@runvo/core";
import { ok, refuse } from "@runvo/core";
import { fakeClient, sampleId, sampleRun } from "@runvo/fakes";
import { type Device, openHome, openLog, openPipeline, openRun, words } from "./index";

const fakeDevice = (): Device => {
  const memory = new Map<string, string>();
  return {
    openLink: () => {},
    saveFile: async () => {},
    askForPush: async () => undefined,
    copy: async () => {},
    remember: {
      get: (name) => memory.get(name),
      set: (name, value) => void memory.set(name, value),
    },
  };
};

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const sampleYaml = `version: 1
name: Build the site
inputs:
  branch:
    type: string
    required: true
    default: main
  retries:
    type: number
    default: 2
  deploy:
    type: boolean
    default: false
steps:
  - id: prepare
    type: script
    image: oven/bun:1
    run: bun install
  - id: test
    type: script
    image: oven/bun:1
    run: bun test
`;

test("words names lost as unclear and explains buttons that rerun steps", () => {
  expect(words.state("lost")).toEqual({ label: "Unclear", tone: "asks" });
  expect(words.state("running")).toEqual({ label: "Running", tone: "busy" });
  expect(words.state("succeeded")).toEqual({ label: "Done", tone: "good" });
  expect(words.state("failed")).toEqual({ label: "Failed", tone: "bad" });

  const restart = words.button({ name: "restart_step", step: "prepare", runsAgain: ["prepare", "test"] });
  expect(restart.label).toBe("Restart prepare");
  expect(restart.explains).toContain("prepare");
  expect(restart.explains).toContain("test");

  const cont = words.button({ name: "continue_anyway", step: "test", runsAgain: [] });
  expect(cont.label).toBe("Continue anyway without test");

  expect(words.time(1_000, 3_000)).toBe("just now");
  expect(words.time(0, 45_000)).toBe("45s ago");
  expect(words.time(0, 5 * 60_000)).toBe("5m ago");
  expect(words.time(0, 3 * 3_600_000)).toBe("3h ago");
  expect(words.time(0, 2 * 86_400_000)).toBe("2d ago");
});

test("openHome loads projects, tracks live asks, pauses, stops everything, and surfaces problems", async () => {
  const p1 = sampleId<"project">(1) as ProjectId;
  let failPause = false;
  let failStop = false;
  const client = fakeClient({
    "project.list": () => ok([{ id: p1, name: "Website", paused: false, running: 1, asks: 2 }]),
    "system.status": () => ok({ version: "0.1.0", api: 1, needsSetUp: false, signedIn: true, paused: { note: "Maintenance" }, problems: [] }),
    "system.pause": () => (failPause ? refuse("not_allowed", "Cannot pause right now.") : ok(null)),
    "system.stop_everything": () => (failStop ? refuse("unavailable", "Runner offline.") : ok(null)),
  });

  const home = openHome(client, fakeDevice(), null);
  await flush();

  expect(home.now().projects).toEqual({ is: "ready", value: [{ id: p1, name: "Website", paused: false, running: 1, asks: 2 }], old: false });
  expect(home.now().openAsks).toBe(2);
  expect(home.now().paused).toBe("Maintenance");
  expect(home.now().connection).toBe("connected");
  expect(home.now().problems).toEqual([]);

  client.tell({ number: 1, is: "asks", open: 5 });
  expect(home.now().openAsks).toBe(5);

  failPause = true;
  await home.pause(true, p1);
  expect(home.now().problems).toEqual([{ code: "not_allowed", text: "Cannot pause right now." }]);

  failPause = false;
  await home.pause(false, p1);
  expect(home.now().problems).toEqual([]);

  failStop = true;
  await home.stopEverything();
  expect(home.now().problems).toEqual([{ code: "unavailable", text: "Runner offline." }]);

  failStop = false;
  await home.stopEverything();
  expect(home.now().problems).toEqual([]);

  home.close();
});

test("openRun keeps picked step stable when run advances and keeps confirm basis", async () => {
  let current = sampleRun({ basis: "7" });
  const client = fakeClient({
    "run.get": () => ok(current),
    "run.press": (input) => {
      if (input.basis !== current.basis) return refuse("changed_meanwhile", "The run moved on.");
      current = { ...current, basis: String(Number(current.basis) + 1) };
      return ok(current);
    },
  });

  const screen = openRun(client, fakeDevice(), current.id as RunId);
  await flush();

  // Auto-picks the running step ("test")
  expect(screen.now().picked).toBe("test");

  // Run advances: test finishes, publish starts running -> picked MUST STAY "test"!
  const [step0, step1, step2] = current.steps;
  expect(step0 && step1 && step2).toBeDefined();
  if (!step0 || !step1 || !step2) return;
  current = sampleRun({
    steps: [step0, { ...step1, state: "succeeded" }, { ...step2, state: "running" }],
    basis: "8",
  });
  client.tell({ number: 1, is: "run", run: current });
  await flush();
  expect(screen.now().picked).toBe("test");

  const restartBtn = current.buttons[1];
  expect(restartBtn).toBeDefined();
  if (!restartBtn) return;

  // Open confirmation at basis 8
  screen.press(restartBtn);
  expect(screen.now().confirm?.text).toContain("prepare");
  expect(screen.now().confirm?.text).toContain("test");
  expect(client.asked.filter((a) => a.action === "run.press")).toHaveLength(0);

  // Run advances to basis 9 while confirmation is open
  current = sampleRun({ steps: [{ ...step0, state: "lost" }, step1, step2], basis: "9" });
  client.tell({ number: 2, is: "run", run: current });
  await flush();

  expect(screen.now().drawing.rows[0]?.steps[0]?.state).toBe("lost");

  // confirm(true) MUST send basis 8 (captured when confirm opened), NOT 9
  const res = await screen.confirm(true);
  expect(res.ok).toBe(false);
  expect(client.asked.filter((a) => a.action === "run.press")).toEqual([{ action: "run.press", input: { id: current.id, button: "restart_step", step: "prepare", basis: "8" } }]);
  expect(screen.now().confirm).toBeUndefined();
  expect(screen.now().problems).toEqual([{ code: "changed_meanwhile", text: "The run moved on." }]);

  // Next action clears problems
  screen.press(restartBtn);
  expect(screen.now().problems).toEqual([]);
  const res2 = await screen.confirm(true);
  expect(res2.ok).toBe(true);
  expect(screen.now().problems).toEqual([]);

  screen.close();
});

test("openRun sends stop_run directly when runsAgain is empty and puts refusal in problems", async () => {
  const run = sampleRun();
  let fail = true;
  const client = fakeClient({
    "run.get": () => ok(run),
    "run.press": () => (fail ? refuse("unavailable", "Runner busy.") : ok({ ...run, state: "stopped", basis: "8" })),
  });

  const screen = openRun(client, fakeDevice(), run.id as RunId);
  await flush();

  const stopBtn = run.buttons[0];
  expect(stopBtn).toBeDefined();
  if (!stopBtn) return;

  screen.press(stopBtn);
  await flush();
  expect(screen.now().confirm).toBeUndefined();
  expect(screen.now().problems).toEqual([{ code: "unavailable", text: "Runner busy." }]);

  fail = false;
  screen.press(stopBtn);
  await flush();
  expect(screen.now().problems).toEqual([]);
  expect(client.asked.filter((a) => a.action === "run.press")).toHaveLength(2);
  screen.close();
});

test("openLog opens with -500, loads earlier, refills gaps after failure, clears missing, and supports search navigation", async () => {
  const execution = sampleId<"execution">(12) as ExecutionId;
  const calls: number[] = [];
  let failCatchUp = false;
  const allLines = Array.from({ length: 600 }, (_, i) => ({
    position: i,
    at: 1000 + i,
    stream: (i % 10 === 0 ? "err" : "out") as "out" | "err",
    text: i % 100 === 5 ? `match needle ${i}` : `line ${i}`,
  }));

  const client = fakeClient({
    "run.log": (input) => {
      calls.push(input.from);
      if (failCatchUp && input.from >= 600) return refuse("unavailable", "Can't reach the server.");
      if (input.from < 0) {
        const start = Math.max(0, allLines.length + input.from);
        return ok({ lines: allLines.slice(start), next: allLines.length, over: false });
      }
      const end = Math.min(allLines.length, input.from + 500);
      return ok({ lines: allLines.slice(input.from, end), next: end, over: false });
    },
  });

  const log = openLog(client, fakeDevice(), execution);
  await flush();

  expect(calls[0]).toBe(-500);
  expect(log.now().lines[0]?.position).toBe(100);
  expect(log.now().loadedTail).toBe(true);

  log.earlier();
  await flush();
  expect(calls[1]).toBe(0);
  expect(log.now().lines[0]?.position).toBe(0);

  // Search turns Follow off and supports next/prev match wrap
  log.search("needle");
  expect(log.now().follow).toBe(false);
  expect(log.now().found.length).toBe(6);
  expect(log.now().matchIndex).toBe(0);
  log.nextMatch();
  expect(log.now().matchIndex).toBe(1);
  log.prevMatch();
  expect(log.now().matchIndex).toBe(0);
  log.prevMatch();
  expect(log.now().matchIndex).toBe(5);

  // Turn follow back on; gap arrives while catch-up fails -> sets missing
  log.follow(true);
  allLines.push(
    { position: 600, at: 2000, stream: "out", text: "line 600" },
    { position: 601, at: 2001, stream: "out", text: "line 601" },
    { position: 602, at: 2002, stream: "out", text: "line 602" },
  );
  failCatchUp = true;
  const line602 = allLines[602];
  expect(line602).toBeDefined();
  if (!line602) return;
  client.tell({ number: 1, is: "log", execution, lines: [line602] });
  await flush();
  expect(log.now().missing).toBe("Can't reach the server.");

  // Server comes back: start_over retries missing range and clears missing
  failCatchUp = false;
  client.tell({ number: 2, is: "start_over" });
  await flush();
  expect(log.now().missing).toBeUndefined();
  expect(log.now().lines.some((l) => l.position === 600)).toBe(true);
  expect(log.now().lines.some((l) => l.position === 601)).toBe(true);

  log.close();
});

test("openLog caps at 20,000 lines when Follow is on and off, and keeps following by last position", async () => {
  const execution = sampleId<"execution">(55) as ExecutionId;
  const client = fakeClient({
    "run.log": () => ok({ lines: [], next: 0, over: false }),
  });

  const log = openLog(client, fakeDevice(), execution);
  await flush();

  const batch1 = Array.from({ length: 12_000 }, (_, i) => ({ position: i, at: i, stream: "out" as const, text: `l${i}` }));
  const batch2 = Array.from({ length: 10_000 }, (_, i) => ({ position: 12_000 + i, at: 12_000 + i, stream: "out" as const, text: `l${12_000 + i}` }));
  client.tell({ number: 1, is: "log", execution, lines: batch1 });
  client.tell({ number: 2, is: "log", execution, lines: batch2 });

  expect(log.now().lines).toHaveLength(20_000);
  expect(log.now().lines[0]?.position).toBe(2_000);
  expect(log.now().lines.at(-1)?.position).toBe(21_999);

  // Follow off: still capped at 20,000 without shifting the top lines being read
  log.follow(false);
  client.tell({ number: 3, is: "log", execution, lines: [{ position: 22_000, at: 22_000, stream: "out", text: "l22000" }] });
  expect(log.now().lines).toHaveLength(20_000);
  expect(log.now().lines[0]?.position).toBe(2_000);

  log.close();
});

test("openLog setEnded(true) asks the log once more", async () => {
  const execution = sampleId<"execution">(77) as ExecutionId;
  let calls = 0;
  const client = fakeClient({
    "run.log": () => {
      calls++;
      return ok({ lines: [], next: 0, over: calls >= 2 });
    },
  });

  const log = openLog(client, fakeDevice(), execution);
  await flush();
  expect(calls).toBe(1);
  expect(log.now().over).toBe(false);

  log.setEnded(true);
  await flush();
  expect(calls).toBe(2);
  expect(log.now().over).toBe(true);

  log.close();
});

test("openPipeline tracks dirty state, gates start on saved YAML, and surfaces waitsFor", async () => {
  const project = sampleId<"project">(1) as ProjectId;
  const pipeId = sampleId<"pipeline">(10) as PipelineId;
  const askId = sampleId<"ask">(99) as AskId;
  const client = fakeClient({
    "pipeline.get": () =>
      ok({
        id: pipeId,
        project,
        name: "Build the site",
        on: true,
        version: 3,
        yaml: sampleYaml,
        images: [],
        savedInputs: [{ name: "release", values: { branch: "release", retries: 3, deploy: true }, complete: true }],
      }),
    "pipeline.check": () => ok({ problems: [] }),
    "pipeline.save": (input) =>
      ok({
        id: pipeId,
        project,
        name: "Build the site",
        on: true,
        version: (input.basedOn ?? 3) + 1,
        images: [],
        savedInputs: [],
      }),
    "start.now": () => ok({ waitsFor: askId }),
  });

  const screen = openPipeline(client, fakeDevice(), { project, pipeline: pipeId });
  await flush();

  expect(screen.now().loading).toBe(false);
  expect(screen.now().dirty).toBe(false);
  expect(screen.now().canStart).toBe(true);
  expect(screen.now().inputValues.branch).toBe("release");
  expect(screen.now().inputValues.retries).toBe("3");
  expect(screen.now().inputValues.deploy).toBe(true);

  // Editing YAML marks dirty, disables start, and keeps inputs from saved version
  screen.typeYaml(sampleYaml.replace("branch:", "other:"));
  expect(screen.now().dirty).toBe(true);
  expect(screen.now().canStart).toBe(false);
  expect(screen.now().inputRules.branch).toBeDefined();

  // Save clears dirty and re-enables start
  screen.typeYaml(`${sampleYaml}\n`);
  const saved = await screen.save();
  expect(saved.ok).toBe(true);
  expect(screen.now().dirty).toBe(false);
  expect(screen.now().canStart).toBe(true);

  // Start returning waitsFor stores waitsFor in state
  const started = await screen.start();
  expect(started.ok).toBe(true);
  expect(screen.now().waitsFor).toBe(askId);

  screen.close();
});
