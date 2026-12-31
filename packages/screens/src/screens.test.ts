import { expect, test } from "bun:test";
import type { AskId, Button, ExecutionId, PipelineId, ProjectId, RunId } from "@runvo/core";
import { ok, refuse } from "@runvo/core";
import { fakeClient, sampleId, sampleRun } from "@runvo/fakes";
import {
  artifactPreviewKind,
  type Device,
  describeRunsAgain,
  describeSkip,
  drawPipelineYaml,
  explainButton,
  findHiddenChars,
  formatBytes,
  formatDuration,
  isRepoListedError,
  logLineTone,
  MAX_TEXT_PREVIEW_BYTES,
  openHome,
  openLog,
  openPipeline,
  openPipelineView,
  openRun,
  openRunView,
  openTrustedRepos,
  scheduleAt,
  showHiddenChars,
  showReviewText,
  summarizeGroup,
  words,
  workLimitButtons,
} from "./index";
import { openNotifications } from "./notifications";

test("a usage limit offers Try again and Stop through the work limit buttons", () => {
  expect(workLimitButtons({ choices: ["Try again", "Stop"] })).toEqual({
    goOn: "Try again",
    stop: "Stop",
    accepted: "Retry scheduled.",
  });
  expect(workLimitButtons({})).toEqual({
    goOn: "Go on",
    stop: "Stop",
    accepted: "Allowed more work.",
  });
});

const fakeDevice = (): Device => {
  const memory = new Map<string, string>();
  return {
    openLink: () => {},
    saveFile: async () => {},
    copy: async () => {},
    remember: {
      get: (name) => memory.get(name),
      set: (name, value) => void memory.set(name, value),
    },
  };
};

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("a test push on a forgotten device refreshes its status", async () => {
  let enabled = true;
  let unsubscribed = false;
  const client = fakeClient({
    "notification.prepare": () => ok({ publicKey: "public" }),
    "notification.enable": () =>
      refuse("not_allowed", "Turn off notifications on another device first."),
    "notification.status": () => ok({ enabled, standby: false }),
    "notification.test": () => {
      enabled = false;
      return refuse("not_found", "Turn on notifications on this device first.");
    },
  });
  const device = fakeDevice();
  device.push = {
    id: () => sampleId(1),
    blocked: () => undefined,
    subscribed: async () => true,
    askPermission: async () => true,
    subscribe: async () => ({
      endpoint: "https://fcm.googleapis.com/send",
      p256dh: "public",
      auth: "fixture",
    }),
    unsubscribe: async () => {
      unsubscribed = true;
    },
  };
  const screen = openNotifications(client, device);
  await flush();
  expect(screen.now()).toMatchObject({ enabled: true });
  await screen.testPush();
  expect(screen.now()).toMatchObject({
    enabled: false,
    saved: false,
    problem: "Turn on notifications on this device first.",
  });
  expect(client.asked.map(({ action }) => action)).toEqual([
    "notification.status",
    "notification.test",
    "notification.status",
  ]);
  await screen.enable();
  expect(unsubscribed).toBe(true);
  expect(screen.now()).toMatchObject({
    enabled: false,
    problem: "Turn off notifications on another device first.",
  });
  screen.close();
});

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

  const restart = words.button({
    name: "restart_step",
    step: "prepare",
    runsAgain: ["prepare", "test"],
  });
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
    "system.status": () =>
      ok({
        version: "0.1.0",
        api: 1,
        needsSetUp: false,
        signedIn: true,
        recoveryConfirmed: false,
        paused: { note: "Maintenance" },
        locked: "Restore the runner database.",
        problems: [{ code: "unavailable", text: "The disk is nearly full." }],
      }),
    "system.pause": () => (failPause ? refuse("not_allowed", "Cannot pause right now.") : ok(null)),
    "system.stop_everything": () =>
      failStop ? refuse("unavailable", "Runner offline.") : ok(null),
  });

  const home = openHome(client, fakeDevice(), null);
  await flush();

  expect(home.now().projects).toEqual({
    is: "ready",
    value: [{ id: p1, name: "Website", paused: false, running: 1, asks: 2 }],
    old: false,
  });
  expect(home.now().openAsks).toBe(2);
  expect(home.now().runningCount).toBe(1);
  expect(home.now().paused).toBe("Maintenance");
  expect(home.now().pauseInfo).toEqual({ note: "Maintenance" });
  expect(home.now().locked).toBe("Restore the runner database.");
  expect(home.now().statusProblems).toEqual([
    { code: "unavailable", text: "The disk is nearly full." },
  ]);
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

test("openRun follows the busy step until a person picks one, and keeps confirm basis", async () => {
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

  // Run advances: test finishes, publish starts running -> the page goes along
  const [step0, step1, step2] = current.steps;
  expect(step0 && step1 && step2).toBeDefined();
  if (!step0 || !step1 || !step2) return;
  current = sampleRun({
    steps: [step0, { ...step1, state: "succeeded" }, { ...step2, state: "running" }],
    basis: "8",
  });
  client.tell({ number: 1, is: "run", run: current });
  await flush();
  expect(screen.now().picked).toBe("publish");

  // Publish ends and nothing else is busy -> it stays
  current = {
    ...current,
    steps: [step0, { ...step1, state: "succeeded" }, { ...step2, state: "failed" }],
  };
  client.tell({ number: 2, is: "run", run: current });
  await flush();
  expect(screen.now().picked).toBe("publish");

  // A step picked by a person stays, also when another one is busy
  screen.pick(step0.name);
  current = { ...current, steps: [step0, { ...step1, state: "running" }, step2] };
  client.tell({ number: 3, is: "run", run: current });
  await flush();
  expect(screen.now().picked).toBe("prepare");

  const restartBtn = current.buttons[1];
  expect(restartBtn).toBeDefined();
  if (!restartBtn) return;

  // Open confirmation at basis 8
  screen.press(restartBtn, current.basis);
  expect(screen.now().confirm?.text).toContain("prepare");
  expect(screen.now().confirm?.text).toContain("test");
  expect(client.asked.filter((a) => a.action === "run.press")).toHaveLength(0);

  // Run advances to basis 9 while confirmation is open
  current = sampleRun({ steps: [{ ...step0, state: "lost" }, step1, step2], basis: "9" });
  client.tell({ number: 4, is: "run", run: current });
  await flush();

  expect(screen.now().drawing.rows[0]?.steps[0]?.state).toBe("lost");

  // confirm(true) MUST send basis 8 (captured when confirm opened), NOT 9
  const res = await screen.confirm(true);
  expect(res.ok).toBe(false);
  expect(client.asked.filter((a) => a.action === "run.press")).toEqual([
    {
      action: "run.press",
      input: { id: current.id, button: "restart_step", step: "prepare", basis: "8" },
    },
  ]);
  expect(screen.now().confirm).toBeUndefined();
  expect(screen.now().problems).toEqual([{ code: "changed_meanwhile", text: "The run moved on." }]);

  // Next action clears problems
  screen.press(restartBtn, current.basis);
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
    "run.press": () =>
      fail ? refuse("unavailable", "Runner busy.") : ok({ ...run, state: "stopped", basis: "8" }),
  });

  const screen = openRun(client, fakeDevice(), run.id as RunId);
  await flush();

  const stopBtn = run.buttons[0];
  expect(stopBtn).toBeDefined();
  if (!stopBtn) return;

  screen.press(stopBtn, run.basis);
  await flush();
  expect(screen.now().confirm).toBeUndefined();
  expect(screen.now().problems).toEqual([{ code: "unavailable", text: "Runner busy." }]);

  fail = false;
  screen.press(stopBtn, run.basis);
  await flush();
  expect(screen.now().problems).toEqual([]);
  expect(client.asked.filter((a) => a.action === "run.press")).toHaveLength(2);
  screen.close();
});

test("Try now sends the rendered basis after a refresh and shows a late refusal", async () => {
  const tryNow: Button = { name: "try_now", step: "prepare", runsAgain: [] };
  let run = sampleRun({ basis: "quota-1", buttons: [tryNow] });
  const client = fakeClient({
    "run.get": () => ok(run),
    "run.press": ({ basis }) =>
      basis === run.basis
        ? ok(run)
        : refuse("changed_meanwhile", "The run changed. Check it again before choosing an action."),
  });
  const screen = openRun(client, fakeDevice(), run.id);
  await flush();
  const rendered = screen.now().run;
  if (rendered.is !== "ready" || !rendered.value.buttons[0])
    throw new Error("Missing Try now button");
  const button = rendered.value.buttons[0];
  expect(words.button(button).label).toBe("Try now");
  run = { ...run, basis: "quota-2", buttons: [{ ...tryNow }] };
  client.tell({ number: 1, is: "run", run });
  screen.press(button, rendered.value.basis);
  screen.press(button, rendered.value.basis);
  await flush();
  expect(screen.now().confirm).toBeUndefined();
  expect(client.asked.filter((a) => a.action === "run.press")).toEqual([
    {
      action: "run.press",
      input: { id: run.id, button: "try_now", step: "prepare", basis: "quota-1" },
    },
  ]);
  expect(screen.now().problems).toEqual([
    {
      code: "changed_meanwhile",
      text: "The run changed. Check it again before choosing an action.",
    },
  ]);
  screen.close();
});

test("log lines show errors only for failed attempts and search matches keep their highlight", () => {
  const execution = { begin: 0 };
  expect(logLineTone("err", { ...execution, state: "running" }, false)).toBe("normal");
  expect(logLineTone("err", { ...execution, state: "succeeded" }, false)).toBe("normal");
  expect(logLineTone("err", { ...execution, state: "stopped" }, false)).toBe("normal");
  expect(logLineTone("err", { ...execution, state: "lost" }, false)).toBe("normal");
  expect(logLineTone("err", { ...execution, state: "failed" }, false)).toBe("error");
  expect(logLineTone("err", { state: "failed" }, false)).toBe("normal");
  expect(logLineTone("err", { state: "waiting" }, false)).toBe("normal");
  expect(logLineTone("out", { ...execution, state: "failed" }, false)).toBe("normal");
  expect(logLineTone("err", { ...execution, state: "failed" }, true)).toBe("match");
  expect(logLineTone("out", { ...execution, state: "succeeded" }, true)).toBe("match");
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

  const batch1 = Array.from({ length: 12_000 }, (_, i) => ({
    position: i,
    at: i,
    stream: "out" as const,
    text: `l${i}`,
  }));
  const batch2 = Array.from({ length: 10_000 }, (_, i) => ({
    position: 12_000 + i,
    at: 12_000 + i,
    stream: "out" as const,
    text: `l${12_000 + i}`,
  }));
  client.tell({ number: 1, is: "log", execution, lines: batch1 });
  client.tell({ number: 2, is: "log", execution, lines: batch2 });

  expect(log.now().lines).toHaveLength(20_000);
  expect(log.now().lines[0]?.position).toBe(2_000);
  expect(log.now().lines.at(-1)?.position).toBe(21_999);

  // Follow off: still capped at 20,000 without shifting the top lines being read
  log.follow(false);
  client.tell({
    number: 3,
    is: "log",
    execution,
    lines: [{ position: 22_000, at: 22_000, stream: "out", text: "l22000" }],
  });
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
        savedInputs: [
          {
            name: "release",
            values: { branch: "release", retries: 3, deploy: true },
            complete: true,
          },
        ],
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

test("P5 helpers: drawPipelineYaml, summarizeGroup, explainButton, describeSkip, artifactPreviewKind, formatters", () => {
  const parallelYaml = `version: 1
name: Parallel pipeline
steps:
  - id: checks
    fail_fast: true
    parallel:
      - id: lint_and_format_check
        type: script
        image: oven/bun:1
        run: bun run check
      - id: unit_tests_suite
        type: script
        image: oven/bun:1
        run: bun test
        continue_on_error: true
  - id: deploy
    type: script
    image: oven/bun:1
    run: ./deploy.sh
`;
  const drawn = drawPipelineYaml(parallelYaml);
  expect(drawn.problems).toEqual([]);
  expect(drawn.drawing?.rows.length).toBe(2);
  expect(drawn.drawing?.rows[0]?.group).toBe("checks");
  expect(drawn.drawing?.rows[0]?.steps.map((s) => s.name)).toEqual([
    "lint_and_format_check",
    "unit_tests_suite",
  ]);
  expect(drawn.drawing?.rows[1]?.steps.map((s) => s.name)).toEqual(["deploy"]);

  const badYaml = drawPipelineYaml("not: [valid");
  expect(badYaml.drawing).toBeUndefined();
  expect(badYaml.problems.length).toBeGreaterThan(0);

  const compiled = {
    pipeline: {
      version: 1 as const,
      name: "Parallel pipeline",
      steps: [
        {
          id: "checks",
          fail_fast: true,
          parallel: [
            {
              id: "lint_and_format_check",
              type: "script" as const,
              image: "oven/bun:1",
              run: "bun run check",
            },
            {
              id: "unit_tests_suite",
              type: "script" as const,
              image: "oven/bun:1",
              run: "bun test",
              continue_on_error: true,
            },
          ],
        },
        { id: "deploy", type: "script" as const, image: "oven/bun:1", run: "./deploy.sh" },
      ],
    },
    steps: [
      {
        step: {
          id: "lint_and_format_check",
          type: "script" as const,
          image: "oven/bun:1",
          run: "bun run check",
        },
        after: [],
        group: "checks",
      },
      {
        step: {
          id: "unit_tests_suite",
          type: "script" as const,
          image: "oven/bun:1",
          run: "bun test",
          continue_on_error: true,
        },
        after: [],
        group: "checks",
      },
      {
        step: { id: "deploy", type: "script" as const, image: "oven/bun:1", run: "./deploy.sh" },
        after: ["lint_and_format_check", "unit_tests_suite"],
      },
    ],
  };

  const blockedMap = new Map([
    [
      "lint_and_format_check",
      {
        name: "lint_and_format_check",
        state: "lost" as const,
        continuedAnyway: false,
        executions: [],
      },
    ],
    [
      "unit_tests_suite",
      {
        name: "unit_tests_suite",
        state: "failed" as const,
        continuedAnyway: false,
        executions: [],
      },
    ],
  ]);
  const blocked = summarizeGroup(
    ["lint_and_format_check", "unit_tests_suite"],
    blockedMap,
    compiled,
  );
  expect(blocked.failFast).toBe(true);
  expect(blocked.barrier).toBe("blocked");
  expect(blocked.blockedBy).toEqual(["lint_and_format_check"]);
  expect(blocked.barrierText).toContain("lint_and_format_check");
  const uncheckedMap = new Map(
    [...blockedMap].map(([name, step]) => [name, { ...step, couldntCheck: true as const }]),
  );
  expect(summarizeGroup([...uncheckedMap.keys()], uncheckedMap, compiled).barrier).toBe(
    "unchecked",
  );

  const continuedMap = new Map([
    [
      "lint_and_format_check",
      {
        name: "lint_and_format_check",
        state: "lost" as const,
        continuedAnyway: true,
        executions: [],
      },
    ],
    [
      "unit_tests_suite",
      {
        name: "unit_tests_suite",
        state: "running" as const,
        continuedAnyway: false,
        executions: [],
      },
    ],
  ]);
  const active = summarizeGroup(
    ["lint_and_format_check", "unit_tests_suite"],
    continuedMap,
    compiled,
  );
  expect(active.barrier).toBe("waiting");
  expect(active.blockedBy).toEqual([]);

  const skippedMap = new Map([
    [
      "lint_and_format_check",
      {
        name: "lint_and_format_check",
        state: "skipped" as const,
        continuedAnyway: false,
        executions: [],
      },
    ],
    [
      "unit_tests_suite",
      {
        name: "unit_tests_suite",
        state: "skipped" as const,
        continuedAnyway: false,
        executions: [],
      },
    ],
  ]);
  const allSkipped = summarizeGroup(
    ["lint_and_format_check", "unit_tests_suite"],
    skippedMap,
    compiled,
  );
  expect(allSkipped.barrier).toBe("skipped");

  const overridden = summarizeGroup(
    ["lint_and_format_check", "unit_tests_suite"],
    skippedMap,
    compiled,
    { state: "succeeded", reason: "From server" },
  );
  expect(overridden.state).toBe("succeeded");
  expect(overridden.reason).toBe("From server");

  expect(describeRunsAgain(["lint_and_format_check", "deploy"], compiled)).toEqual([
    "lint_and_format_check (in checks)",
    "deploy",
  ]);
  const explained = explainButton(
    {
      name: "restart_step",
      step: "lint_and_format_check",
      runsAgain: ["lint_and_format_check", "deploy"],
    },
    compiled,
  );
  expect(explained.explains).toContain("lint_and_format_check (in checks)");
  expect(explained.explains).toContain("deploy");

  const skip = describeSkip({
    name: "deploy",
    state: "skipped",
    continuedAnyway: false,
    executions: [],
    when: { run: false, saw: { "steps.review.output.verdict": "PASS" } },
  });
  expect(skip.summary).toContain("condition did not match");
  expect(skip.seen).toEqual([{ key: "steps.review.output.verdict", value: "PASS" }]);

  // Safety: never preview HTML or SVG inline, even if server says previewable
  expect(artifactPreviewKind({ name: "report.html", preview: "text" })).toBe("none");
  expect(artifactPreviewKind({ name: "page.HTM", preview: "image" })).toBe("none");
  expect(artifactPreviewKind({ name: "graph.svg", preview: "image" })).toBe("none");
  expect(artifactPreviewKind({ name: "icon.svgz", preview: "text" })).toBe("none");
  expect(artifactPreviewKind({ name: "shot.png", preview: "image" })).toBe("image");
  expect(artifactPreviewKind({ name: "photo.jpg", preview: "image" })).toBe("image");
  expect(artifactPreviewKind({ name: "photo.webp", preview: "image" })).toBe("image");
  expect(artifactPreviewKind({ name: "anim.gif", preview: "image" })).toBe("none");
  expect(
    artifactPreviewKind({ name: "output.log", preview: "text", size: MAX_TEXT_PREVIEW_BYTES }),
  ).toBe("text");
  expect(
    artifactPreviewKind({ name: "huge.log", preview: "text", size: MAX_TEXT_PREVIEW_BYTES + 1 }),
  ).toBe("none");
  expect(artifactPreviewKind({ name: "archive.tar.gz", preview: "none" })).toBe("none");

  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(1536)).toBe("1.5 KB");
  expect(formatBytes(12 * 1024 * 1024)).toBe("12 MB");
  expect(formatDuration(0, 45_000)).toBe("45s");
  expect(formatDuration(0, 90_000)).toBe("1m 30s");
  expect(formatDuration(0, 3_600_000 + 5 * 60_000)).toBe("1h 5m");
});

test("openRunView navigates to new run on restart_run and ignores double-taps while busy", async () => {
  const newRunId = sampleId<"run">(99) as RunId;
  const current = sampleRun({ buttons: [{ name: "restart_run", runsAgain: [] }], basis: "1" });
  const moved: RunId[] = [];
  const busyStates: boolean[] = [];
  let pressCalls = 0;

  const client = fakeClient({
    "run.get": () => ok(current),
    "run.press": () => {
      pressCalls++;
      return ok({ ...current, id: newRunId });
    },
  });

  const screen = openRunView(client, fakeDevice(), current.id, {
    onNewRun: (id) => moved.push(id),
    onBusy: (b) => busyStates.push(b),
  });
  await flush();

  screen.press({ name: "restart_run", runsAgain: [] }, current.basis);
  screen.press({ name: "restart_run", runsAgain: [] }, current.basis);
  await flush();

  expect(pressCalls).toBe(1);
  expect(moved).toEqual([newRunId]);
  expect(busyStates).toEqual([true, false]);
  screen.close();
});

test("openPipelineView sends displayed version on start, flags changed_meanwhile, and notifies on checking", async () => {
  const project = sampleId<"project">(1) as ProjectId;
  const pipeId = sampleId<"pipeline">(10) as PipelineId;
  let mode: "conflict" | "checking" = "conflict";
  const checkingIds: string[] = [];

  const client = fakeClient({
    "pipeline.get": () =>
      ok({
        id: pipeId,
        project,
        name: "Build the site",
        on: true,
        version: 4,
        yaml: sampleYaml,
        images: [],
        savedInputs: [],
      }),
    "pipeline.check": () => ok({ problems: [] }),
    "start.now": () =>
      mode === "conflict"
        ? refuse("changed_meanwhile", "This pipeline was changed elsewhere.")
        : ok({ checking: "chk-1" }),
  });

  const screen = openPipelineView(
    client,
    fakeDevice(),
    { project, pipeline: pipeId },
    {
      onChecking: (id) => checkingIds.push(id),
    },
  );
  await flush();

  const conflictRes = await screen.start();
  expect(conflictRes.ok).toBe(false);
  expect(screen.now().changedMeanwhile).toBe(true);
  const startCall = client.asked.find((a) => a.action === "start.now");
  expect(startCall?.input).toEqual({
    pipeline: pipeId,
    version: 4,
    inputs: { branch: "main", retries: 2, deploy: false },
  });

  mode = "checking";
  const checkRes = await screen.start();
  expect(checkRes.ok).toBe(true);
  expect(checkingIds).toEqual(["chk-1"]);
  screen.close();
});

test("review text marks unusual spaces, tabs and ANSI bytes while keeping its lines", () => {
  expect(showReviewText("a\u00a0\u2800\t\n\u001b[31mb")).toBe(
    "a[U+00A0][U+2800][U+0009]\n[U+001B][31mb",
  );
});

test("showHiddenChars makes bidi, zero-width and control chars visible, keeps tab/newline, omits ANSI colours", () => {
  expect(showHiddenChars("a\tb\nc")).toBe("a\tb\nc");
  expect(showHiddenChars("\u001b[31merror\u001b[0m")).toBe("error");
  expect(showHiddenChars("hi\u202Eworld")).toBe("hi[U+202E]world");
  expect(showHiddenChars("\u202A\u202B\u202C\u202D")).toBe("[U+202A][U+202B][U+202C][U+202D]");
  expect(showHiddenChars("\u2066\u2067\u2068\u2069")).toBe("[U+2066][U+2067][U+2068][U+2069]");
  expect(showHiddenChars("\u200B\u200C\u200D\u200E\u200F\uFEFF")).toBe(
    "[U+200B][U+200C][U+200D][U+200E][U+200F][U+FEFF]",
  );
  expect(showHiddenChars("\u0000\u0007\u001b\u0085\u009b")).toBe(
    "[U+0000][U+0007][U+001B][U+0085][U+009B]",
  );
});

test("starter pipeline uses alpine with RUNVO_OUTPUT/RUNVO_ARTIFACTS and Save only enables when dirty", async () => {
  const project = sampleId<"project">(1) as ProjectId;
  const pipeId = sampleId<"pipeline">(10) as PipelineId;
  let savedYaml = "";

  const client = fakeClient({
    "pipeline.check": () => ok({ problems: [] }),
    "pipeline.save": (input) => {
      savedYaml = input.yaml;
      return ok({
        id: pipeId,
        project,
        name: "Hello Runvo",
        on: true,
        version: 1,
        images: [],
        savedInputs: [],
      });
    },
  });

  const screen = openPipeline(client, fakeDevice(), { project });
  await flush();

  expect(screen.now().checkProblems).toEqual([]);
  expect(screen.now().yaml).toContain("alpine:3");
  expect(screen.now().yaml).toContain("$RUNVO_OUTPUT");
  expect(screen.now().yaml).toContain("$RUNVO_ARTIFACTS");
  expect(screen.now().yaml).toContain("steps.greet.output");
  expect(screen.now().yaml).not.toContain("bun install");
  expect(screen.now().dirty).toBe(true);
  expect(screen.now().canSave).toBe(true);

  const saved = await screen.save();
  expect(saved.ok).toBe(true);
  expect(savedYaml.length).toBeGreaterThan(0);
  expect(screen.now().dirty).toBe(false);
  expect(screen.now().canSave).toBe(false);

  screen.typeYaml(`${screen.now().yaml}\n# edit`);
  expect(screen.now().dirty).toBe(true);
  expect(screen.now().canSave).toBe(true);

  screen.close();
});

test.each([
  ["a real failure before a check that couldn't run", "failed", "rules"],
  ["a check that is tried again before an allowed gap", "running", "volume"],
] as const)("a run opens on %s", async (_case, state, expected) => {
  const gap = { state: "failed" as const, couldntCheck: true as const, executions: [] };
  const current = sampleRun({
    state,
    steps: [
      { ...gap, name: "types", continuedAnyway: state === "running" },
      state === "failed"
        ? { name: "rules", state: "failed", continuedAnyway: false, executions: [] }
        : { ...gap, name: "volume", state: "waiting", retryAt: 1, continuedAnyway: false },
    ],
  });
  const client = fakeClient({ "run.get": () => ok(current) });
  const screen = openRunView(client, fakeDevice(), current.id);
  await flush();
  expect(screen.now().picked).toBe(expected);
  screen.close();
});

test("openRunView requires confirmation saying step may already have done something for continue_anyway on lost step", async () => {
  const current = sampleRun({
    steps: [{ name: "test", state: "lost", continuedAnyway: false, executions: [] }],
    buttons: [{ name: "continue_anyway", step: "test", runsAgain: [] }],
    basis: "1",
  });
  const client = fakeClient({
    "run.get": () => ok(current),
    "run.press": () => ok(current),
  });

  const screen = openRunView(client, fakeDevice(), current.id);
  await flush();

  screen.press({ name: "continue_anyway", step: "test", runsAgain: [] }, current.basis);
  expect(screen.now().confirm?.text).toContain("may already have done something");
  expect(client.asked.filter((a) => a.action === "run.press").length).toBe(0);

  screen.close();
});

test("showHiddenChars catches full Unicode ignorable/bidi/format set, allows emoji variation selector, and findHiddenChars reports lines", () => {
  expect(showHiddenChars("\u061C\u00AD\u2028\u2029")).toBe("[U+061C][U+00AD][U+2028][U+2029]");
  expect(showHiddenChars("\u2060\u2061\u2062\u2063\u2064")).toBe(
    "[U+2060][U+2061][U+2062][U+2063][U+2064]",
  );
  expect(showHiddenChars("\u206A\u206B\u206C\u206D\u206E\u206F")).toBe(
    "[U+206A][U+206B][U+206C][U+206D][U+206E][U+206F]",
  );
  expect(showHiddenChars("\u180E\u115F\u3164\uFFF9\uFFFA\uFFFB")).toBe(
    "[U+180E][U+115F][U+3164][U+FFF9][U+FFFA][U+FFFB]",
  );
  expect(showHiddenChars("\u{E0001}")).toBe("[U+E0001]");
  // Variation selector directly after an emoji may stay hidden; standalone is shown.
  expect(showHiddenChars("👍\uFE0F")).toBe("👍\uFE0F");
  expect(showHiddenChars("a\uFE0F")).toBe("a[U+FE0F]");
  expect(findHiddenChars("ok line\nbad \u202E line\nsoft\u00ADhyphen")).toEqual([
    { line: 2, codes: ["[U+202E]"] },
    { line: 3, codes: ["[U+00AD]"] },
  ]);
});

test("openPipelineView remembers sent YAML so text typed during save stays dirty", async () => {
  const project = sampleId<"project">(1) as ProjectId;
  const pipeId = sampleId<"pipeline">(10) as PipelineId;
  let resolveSave: (() => void) | undefined;

  const baseClient = fakeClient({
    "pipeline.get": () =>
      ok({
        id: pipeId,
        project,
        name: "Build the site",
        on: true,
        version: 1,
        yaml: sampleYaml,
        images: [],
        savedInputs: [],
      }),
    "pipeline.check": () => ok({ problems: [] }),
    "pipeline.save": () =>
      ok({
        id: pipeId,
        project,
        name: "Build the site",
        on: true,
        version: 2,
        images: [],
        savedInputs: [],
      }),
  });
  const client = {
    ...baseClient,
    async call<A extends Parameters<typeof baseClient.call>[0]>(
      action: A,
      input: Parameters<typeof baseClient.call<A>>[1],
    ) {
      if (action === "pipeline.save") {
        await new Promise<void>((resolve) => {
          resolveSave = resolve;
        });
      }
      return baseClient.call(action, input);
    },
  };

  const screen = openPipelineView(client, fakeDevice(), { project, pipeline: pipeId });
  await flush();

  const firstEdit = `${sampleYaml}\n# v2`;
  screen.typeYaml(firstEdit);
  const savePromise = screen.save();
  // User keeps typing while save is in flight
  screen.typeYaml(`${firstEdit}\n# typed while saving`);
  resolveSave?.();
  await savePromise;

  expect(screen.now().dirty).toBe(true);
  expect(screen.now().canSave).toBe(true);
  screen.close();
});

test("openRunView gives Stop its own double-tap guard and forwards checking id from run.press", async () => {
  const current = sampleRun({
    buttons: [
      { name: "restart_run", runsAgain: [] },
      { name: "stop_run", runsAgain: [] },
    ],
    basis: "1",
  });
  const calls: string[] = [];
  const checkingIds: string[] = [];
  let resolveRestart: (() => void) | undefined;

  const baseClient = fakeClient({
    "run.get": () => ok(current),
    "run.press": (input) =>
      input.button === "restart_run" ? ok({ ...current, checking: "chk-restart" }) : ok(current),
  });
  const client = {
    ...baseClient,
    async call<A extends Parameters<typeof baseClient.call>[0]>(
      action: A,
      input: Parameters<typeof baseClient.call<A>>[1],
    ) {
      if (action === "run.press") {
        const button = (input as { button: string }).button;
        calls.push(button);
        if (button === "restart_run") {
          await new Promise<void>((resolve) => {
            resolveRestart = resolve;
          });
        }
      }
      return baseClient.call(action, input);
    },
  };

  const screen = openRunView(client, fakeDevice(), current.id, {
    onChecking: (id) => checkingIds.push(id),
  });
  await flush();

  screen.press({ name: "restart_run", runsAgain: [] }, current.basis);
  // While restart_run is pending, stop_run MUST still go through immediately
  screen.press({ name: "stop_run", runsAgain: [] }, current.basis);
  await flush();
  resolveRestart?.();
  await flush();

  expect(calls).toEqual(["restart_run", "stop_run"]);
  expect(checkingIds).toEqual(["chk-restart"]);
  screen.close();
});

test("openTrustedRepos loads, adds, removes, rejects duplicates, shows server errors, and reloads on projects changed event", async () => {
  const project = sampleId<"project">(1) as ProjectId;
  let stored = ["https://github.com/runvo/demo"];
  let rejectNext: string | undefined;

  const client = fakeClient({
    "project.trusted_repos.get": () => ok({ repos: stored }),
    "project.trusted_repos.set": (input) => {
      if (rejectNext) return refuse("invalid", rejectNext);
      stored = input.repos;
      return ok({ repos: stored });
    },
  });

  expect(isRepoListedError("The repository isn't on the project's trusted list.")).toBe(true);
  expect(isRepoListedError("Image alpine:missing could not be pulled.")).toBe(false);

  const screen = openTrustedRepos(client, project);
  await flush();
  expect(screen.now().loading).toBe(false);
  expect(screen.now().repos).toEqual(["https://github.com/runvo/demo"]);

  expect(await screen.add("   ")).toBe(false);
  expect(screen.now().problem).toBe("Enter a repository address.");

  expect(await screen.add("https://github.com/runvo/demo")).toBe(false);
  expect(screen.now().problem).toBe("That repository is already in the list.");

  rejectNext = "Use an https://host/owner/name address.";
  expect(await screen.add("http://example.com/a/b")).toBe(false);
  expect(screen.now().problem).toBe("Use an https://host/owner/name address.");
  expect(screen.now().repos).toEqual(["https://github.com/runvo/demo"]);

  rejectNext = undefined;
  expect(await screen.add("https://github.com/runvo/other")).toBe(true);
  expect(screen.now().repos).toEqual([
    "https://github.com/runvo/demo",
    "https://github.com/runvo/other",
  ]);

  // Another tab changes the list -> live "projects" event reloads it cleanly
  stored = ["https://github.com/runvo/from-other-tab"];
  client.tell({ number: 1, is: "changed", what: "projects" });
  await flush();
  expect(screen.now().repos).toEqual(["https://github.com/runvo/from-other-tab"]);
  expect(screen.now().note).toBe("Updated from another tab.");

  expect(await screen.remove("https://github.com/runvo/from-other-tab")).toBe(true);
  expect(screen.now().repos).toEqual([]);

  screen.close();
});

test("openPipeline saves and deletes named input sets without making the YAML dirty", async () => {
  const id = "01890000-0000-7000-8000-000000000088" as PipelineId;
  const project = "01890000-0000-7000-8000-000000000010" as ProjectId;
  const yaml =
    "version: 1\nname: Deploy\ninputs:\n  env:\n    type: string\n    required: true\nsteps:\n  - id: run\n    type: script\n    image: alpine:3\n    run: echo hi\n";
  let saved: {
    name: string;
    values: Record<string, string | number | boolean>;
    complete: boolean;
  }[] = [];
  const client = fakeClient({
    "pipeline.get": () =>
      ok({
        id,
        project,
        name: "Deploy",
        on: true,
        version: 1,
        yaml,
        images: [],
        savedInputs: saved,
      }),
    "pipeline.check": () => ok({ problems: [] }),
    "pipeline.save_inputs": (input) => {
      if (input.values === null) saved = saved.filter((s) => s.name !== input.name);
      else
        saved = [
          ...saved.filter((s) => s.name !== input.name),
          { name: input.name, values: input.values, complete: true },
        ];
      return ok({
        id,
        project,
        name: "Deploy",
        on: true,
        version: 1,
        images: [],
        savedInputs: saved,
      });
    },
  });

  const screen = openPipeline(client, fakeDevice(), { project, pipeline: id });
  await flush();
  screen.setInput("env", "staging");
  expect((await screen.saveInputs("stage")).ok).toBe(true);
  expect(screen.now().savedInputs).toEqual([
    { name: "stage", values: { env: "staging" }, complete: true },
  ]);
  expect(screen.now().dirty).toBe(false);
  expect(screen.now().version).toBe(1);

  expect((await screen.deleteInputs("stage")).ok).toBe(true);
  expect(screen.now().savedInputs).toEqual([]);
  screen.close();
});

test("scheduleAt steps long timers past 24.8 days without overflowing setTimeout", () => {
  let current = 1_000;
  let fired = 0;
  const scheduled: { delay: number; fn: () => void }[] = [];
  const cancel = scheduleAt(
    current + 5_000_000_000,
    () => {
      fired++;
    },
    {
      now: () => current,
      later: (ms, fn) => {
        scheduled.push({ delay: ms, fn });
        return () => {};
      },
    },
  );

  expect(scheduled.length).toBe(1);
  expect(scheduled[0]?.delay).toBe(2_000_000_000);
  expect(fired).toBe(0);

  current += 2_000_000_000;
  scheduled[0]?.fn();
  expect(scheduled[1]?.delay).toBe(2_000_000_000);
  expect(fired).toBe(0);

  current += 2_000_000_000;
  scheduled[1]?.fn();
  expect(scheduled[2]?.delay).toBe(1_000_000_000);
  expect(fired).toBe(0);

  current += 1_000_000_000;
  scheduled[2]?.fn();
  expect(fired).toBe(1);
  cancel();
});
