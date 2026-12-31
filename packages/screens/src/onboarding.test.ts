import { expect, test } from "bun:test";
import type { PipelineId, ProjectId, RunId } from "@runvo/core";
import { ok } from "@runvo/core";
import { fakeClient, sampleId, sampleRun } from "@runvo/fakes";
import { type Device, openHome } from "./index";

const fakeDevice = (): Device => ({
  openLink: () => {},
  saveFile: async () => {},
  copy: async () => {},
  remember: { get: () => undefined, set: () => {} },
});

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const helloExample = {
  name: "Hello",
  group: "Start small",
  needs: [],
  about: "One script step that prints a line.",
  yaml: "version: 1\nname: Hello\nsteps:\n  - id: greet\n    type: script\n    image: alpine:3.22\n    run: echo hi\n",
};

test("openHome computes gettingStarted from real state in order and marks the next open step", async () => {
  const p1 = sampleId<"project">(1) as ProjectId;
  const r1 = sampleId<"run">(1) as RunId;
  let recoveryConfirmed = false;
  let projects: { id: ProjectId; name: string; paused: boolean; running: number; asks: number }[] =
    [];
  let succeeded: ReturnType<typeof sampleRun>[] = [];
  let onboardingHidden = false;
  const savedSettings: unknown[] = [];

  const client = fakeClient({
    "project.list": () => ok(projects),
    "run.list": () => ok({ items: succeeded }),
    "system.status": () =>
      ok({
        version: "0.1.0",
        api: 1,
        needsSetUp: false,
        signedIn: true,
        recoveryConfirmed,
        problems: [],
      }),
    "system.settings": () => ok(onboardingHidden ? { onboardingHidden: true } : {}),
    "system.save_settings": (input) => {
      savedSettings.push(input);
      onboardingHidden = (input as { onboardingHidden?: boolean }).onboardingHidden === true;
      return ok(null);
    },
  });

  const home = openHome(client, fakeDevice(), null);
  await flush();
  expect(
    home.now().gettingStarted?.steps.map((s) => ({ id: s.id, done: s.done, next: s.next })),
  ).toEqual([
    { id: "recovery", done: false, next: true },
    { id: "project", done: false, next: false },
    { id: "example", done: false, next: false },
  ]);
  expect(home.now().gettingStarted?.allDone).toBe(false);
  expect(home.now().gettingStarted?.hidden).toBe(false);

  await home.setGettingStartedHidden(true);
  expect(savedSettings).toEqual([{ onboardingHidden: true }]);
  await home.setGettingStartedHidden(false);
  expect(savedSettings).toEqual([{ onboardingHidden: true }, { onboardingHidden: false }]);
  home.close();

  recoveryConfirmed = true;
  const home2 = openHome(client, fakeDevice(), null);
  await flush();
  expect(
    home2.now().gettingStarted?.steps.map((s) => ({ id: s.id, done: s.done, next: s.next })),
  ).toEqual([
    { id: "recovery", done: true, next: false },
    { id: "project", done: false, next: true },
    { id: "example", done: false, next: false },
  ]);
  home2.close();

  projects = [{ id: p1, name: "Demo", paused: false, running: 0, asks: 0 }];
  const home3 = openHome(client, fakeDevice(), null);
  await flush();
  expect(
    home3.now().gettingStarted?.steps.map((s) => ({ id: s.id, done: s.done, next: s.next })),
  ).toEqual([
    { id: "recovery", done: true, next: false },
    { id: "project", done: true, next: false },
    { id: "example", done: false, next: true },
  ]);
  home3.close();

  succeeded = [sampleRun({ id: r1, state: "succeeded" })];
  const home4 = openHome(client, fakeDevice(), null);
  await flush();
  expect(home4.now().gettingStarted?.allDone).toBe(true);
  home4.close();
});

test("openHome marks gettingStarted as blocked in standby, paused, or locked states", async () => {
  const baseStatus = {
    version: "0.1.0",
    api: 1,
    needsSetUp: false,
    signedIn: true,
    recoveryConfirmed: false,
    problems: [],
  };
  const cases: {
    override: { standby?: { originals: string[] }; locked?: string; paused?: { note?: string } };
    expected: "standby" | "locked" | "paused";
  }[] = [
    { override: { standby: { originals: ["orig-1"] } }, expected: "standby" },
    { override: { locked: "Database mismatch" }, expected: "locked" },
    { override: { paused: { note: "Break" } }, expected: "paused" },
  ];
  for (const { override, expected } of cases) {
    const client = fakeClient({
      "project.list": () => ok([]),
      "run.list": () => ok({ items: [] }),
      "system.settings": () => ok({}),
      "system.status": () => ok({ ...baseStatus, ...override }),
    });
    const home = openHome(client, fakeDevice(), null);
    await flush();
    expect(home.now().gettingStarted?.blocked).toBe(expected);
    const runRes = await home.runExample();
    expect(runRes.ok).toBe(false);
    home.close();
  }
});

test("runExample creates Hello pipeline once, reuses it and any active/done run, and deduplicates double taps", async () => {
  const p1 = sampleId<"project">(1) as ProjectId;
  const pipe1 = sampleId<"pipeline">(1) as PipelineId;
  const run1 = sampleId<"run">(1) as RunId;
  let savedCount = 0;
  let startCount = 0;
  let existingPipelines: {
    id: PipelineId;
    project: ProjectId;
    name: string;
    on: boolean;
    version: number;
    images: [];
    savedInputs: [];
  }[] = [];
  let existingRuns: ReturnType<typeof sampleRun>[] = [];

  const client = fakeClient({
    "project.list": () => ok([{ id: p1, name: "First", paused: false, running: 0, asks: 0 }]),
    "run.list": (input) => {
      const hasPipeline = Boolean((input as { pipeline?: string }).pipeline);
      return ok({ items: hasPipeline ? existingRuns : [] });
    },
    "system.status": () =>
      ok({
        version: "0.1.0",
        api: 1,
        needsSetUp: false,
        signedIn: true,
        recoveryConfirmed: true,
        problems: [],
      }),
    "system.settings": () => ok({}),
    "pipeline.list": () => ok({ items: existingPipelines }),
    "pipeline.examples": () => ok([helloExample]),
    "pipeline.save": () => {
      savedCount++;
      const saved = {
        id: pipe1,
        project: p1,
        name: "Hello",
        on: true,
        version: 1,
        images: [] as [],
        savedInputs: [] as [],
      };
      existingPipelines = [saved];
      return ok(saved);
    },
    "start.now": () => {
      startCount++;
      existingRuns = [sampleRun({ id: run1, pipeline: pipe1, state: "running" })];
      return ok({ run: run1 });
    },
  });

  const home = openHome(client, fakeDevice(), null);
  await flush();

  // Double tap while in flight makes only one pipeline and one run.
  const [first, second] = await Promise.all([home.runExample(), home.runExample()]);
  expect(first).toEqual(ok({ run: run1 }));
  expect(second).toEqual(ok({ run: run1 }));
  expect(savedCount).toBe(1);
  expect(startCount).toBe(1);

  // Calling again after reload reuses the existing Hello pipeline and run.
  const homeAfterReload = openHome(client, fakeDevice(), null);
  await flush();
  const third = await homeAfterReload.runExample();
  expect(third).toEqual(ok({ run: run1 }));
  expect(savedCount).toBe(1);
  expect(startCount).toBe(1);

  home.close();
  homeAfterReload.close();
});
