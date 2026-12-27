import { expect, test } from "bun:test";
import type { ExecutionId, ProjectId, RunId } from "@runvo/core";
import { ok, refuse } from "@runvo/core";
import { fakeClient, sampleId, sampleRun } from "@runvo/fakes";
import { type Device, openHome, openLog, openRun, words } from "./index";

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

test("words names lost as unclear and explains buttons that rerun steps", () => {
  expect(words.state("lost")).toEqual({ label: "Unclear", tone: "asks" });
  expect(words.state("running")).toEqual({ label: "Running", tone: "busy" });
  expect(words.state("succeeded")).toEqual({ label: "Done", tone: "good" });
  expect(words.state("failed")).toEqual({ label: "Failed", tone: "bad" });

  const restart = words.button({ name: "restart_step", step: "prepare", runsAgain: ["prepare", "test"] });
  expect(restart.label).toBe("Restart prepare");
  expect(restart.explains).toContain("prepare");
  expect(restart.explains).toContain("test");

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

  // Next action clears previous problem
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

test("openRun keeps the basis seen when confirm opened and surfaces refusal problems", async () => {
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

  const restartBtn = current.buttons[1];
  expect(restartBtn).toBeDefined();
  if (!restartBtn) return;

  // Open confirmation at basis 7
  screen.press(restartBtn);
  expect(screen.now().confirm?.text).toContain("prepare");
  expect(screen.now().confirm?.text).toContain("test");
  expect(client.asked.filter((a) => a.action === "run.press")).toHaveLength(0);

  // Run advances to basis 9 while confirmation is still open
  const [step0, step1, step2] = current.steps;
  expect(step0 && step1 && step2).toBeDefined();
  if (!step0 || !step1 || !step2) return;
  current = sampleRun({ steps: [{ ...step0, state: "lost" as const }, step1, step2], basis: "9" });
  client.tell({ number: 1, is: "run", run: current });
  await flush();

  // Drawing comes from the single watched view source
  expect(screen.now().drawing.rows[0]?.steps[0]?.state).toBe("lost");

  // confirm(true) MUST send basis 7 (what the person saw when confirm opened), NOT 9
  const res = await screen.confirm(true);
  expect(res.ok).toBe(false);
  expect(client.asked.filter((a) => a.action === "run.press")).toEqual([{ action: "run.press", input: { id: current.id, button: "restart_step", step: "prepare", basis: "7" } }]);
  // Refusal closes confirm and puts the problem in state.problems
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

test("openLog opens with from -500, loads earlier lines, fills gaps and handles start_over", async () => {
  const execution = sampleId<"execution">(12) as ExecutionId;
  const calls: number[] = [];
  const allLines = Array.from({ length: 600 }, (_, i) => ({
    position: i,
    at: 1000 + i,
    stream: (i % 10 === 0 ? "err" : "out") as "out" | "err",
    text: `line ${i}`,
  }));

  const client = fakeClient({
    "run.log": (input) => {
      calls.push(input.from);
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
  expect(log.now().lines).toHaveLength(500);

  // Load earlier lines before position 100 -> should ask from 0
  log.earlier();
  await flush();
  expect(calls[1]).toBe(0);
  expect(log.now().lines[0]?.position).toBe(0);
  expect(log.now().lines).toHaveLength(600);

  // Live event with a gap (position 602 arrives while last is 599)
  allLines.push(
    { position: 600, at: 2000, stream: "out", text: "line 600" },
    { position: 601, at: 2001, stream: "out", text: "line 601" },
    { position: 602, at: 2002, stream: "out", text: "line 602" },
  );
  const line602 = allLines[602];
  expect(line602).toBeDefined();
  if (!line602) return;
  client.tell({ number: 1, is: "log", execution, lines: [line602] });
  await flush();

  expect(calls).toContain(600);
  expect(log.now().lines.some((l) => l.position === 600)).toBe(true);
  expect(log.now().lines.some((l) => l.position === 601)).toBe(true);
  expect(log.now().lines.some((l) => l.position === 602)).toBe(true);

  // Search works on merged lines
  log.search("line 601");
  expect(log.now().found).toEqual([601]);

  // start_over refills missing lines from the end of loaded buffer
  allLines.push({ position: 603, at: 2003, stream: "out", text: "line 603" });
  client.tell({ number: 2, is: "start_over" });
  await flush();
  expect(log.now().lines.some((l) => l.position === 603)).toBe(true);

  log.close();
});

test("openLog caps memory at 20,000 lines while following", async () => {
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

  log.close();
});

test("openLog surfaces missing/error message", async () => {
  const execution = sampleId<"execution">(99) as ExecutionId;
  const client = fakeClient({
    "run.log": () => refuse("not_found", "This log was removed."),
  });

  const log = openLog(client, fakeDevice(), execution);
  await flush();

  expect(log.now().missing).toBe("This log was removed.");
  log.close();
});
