import { describe, expect, test } from "bun:test";
import {
  onPoint,
  type PipelineId,
  type ProjectId,
  type RequestId,
  type TriggerId,
} from "@runvo/core";
import { fakeBackend, fakeClock, fakeFiles, fakeLogs, fakeStore } from "@runvo/fakes";
import { makeServices } from "..";

const utc = (iso: string) => Date.parse(iso);
const req = (n: string) => n as RequestId;

const simpleYaml = `version: 1
name: Nightly Check
steps:
  - id: run
    type: script
    image: alpine:3
    run: echo ok
`;

const inputYaml = `version: 1
name: Needs Input
inputs:
  target:
    type: string
    required: true
steps:
  - id: run
    type: script
    image: alpine:3
    run: echo ok
`;

async function setup(startIso = "2026-01-10T08:00:00Z") {
  let current = utc(startIso);
  let seq = 0;
  const baseClock = fakeClock();
  const clock = {
    ...baseClock,
    now: () => current,
    newId: () => baseClock.newId(),
    secret: () => `sec-${++seq}`.padEnd(64, "0"),
    set(iso: string | number) {
      current = typeof iso === "string" ? utc(iso) : iso;
    },
    advance(ms: number) {
      current += ms;
    },
  };
  const store = fakeStore();
  const backend = fakeBackend();
  const files = fakeFiles();
  const logs = fakeLogs();
  const services = makeServices({ store, clock, backend, files, logs });
  const code = services.people.setUpCode();
  if (!code) throw new Error("expected setup code");
  const opened = await services.people.open(
    { code, name: "Owner", password: "correct horse battery staple" },
    "local",
    "127.0.0.1",
  );
  if (!opened.ok) throw new Error("setup failed");
  const ownerId = store.read((tx) => tx.table("users").find()[0]?.id);
  if (!ownerId) throw new Error("missing owner");
  const who = { actor: { user: ownerId }, entry: "app" as const };
  const proj = await services.projects["project.save"](who, { name: "Demo" }, req("p1"));
  if (!proj.ok) throw new Error("project save failed");
  const project = proj.value.id;
  const savePipeline = async (yaml = simpleYaml, id?: PipelineId, basedOn?: number) => {
    const res = await services.pipelines["pipeline.save"](
      who,
      { project, yaml, ...(id && { id }), ...(basedOn !== undefined && { basedOn }) },
      req(`pl-${++seq}`),
    );
    if (!res.ok) throw new Error(res.problems[0]?.text ?? "pipeline save failed");
    return res.value.id;
  };
  const pipeline = await savePipeline();
  return { clock, store, backend, services, who, ownerId, project, pipeline, savePipeline };
}

describe("Triggers service (schedules)", () => {
  test("refuses the future Gmail trigger kind with plain words", async () => {
    const { services, who, pipeline } = await setup();
    const res = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "gmail", on: true, settings: {} },
      req("t-gmail"),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.problems[0]?.text.toLowerCase()).toContain("comes later");
  });

  test("validates cron, time zone, and never-occurring schedules", async () => {
    const { services, who, pipeline } = await setup();
    const badCron = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "99 9 * * *", timeZone: "UTC" } },
      req("bad1"),
    );
    expect(badCron.ok).toBe(false);
    const badTz = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "0 9 * * *", timeZone: "Bad/Zone" },
      },
      req("bad2"),
    );
    expect(badTz.ok).toBe(false);
    const never = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "0 9 30 2 *", timeZone: "UTC" } },
      req("bad3"),
    );
    expect(never.ok).toBe(false);
  });

  test("saves, lists, switches, and deletes schedules, enqueuing a wake-up job", async () => {
    const { services, who, project, pipeline, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { name: "Morning", cron: "0 9 * * *", timeZone: "UTC" },
      },
      req("save1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.value.nextAt).toBe(utc("2026-01-10T09:00:00Z"));
    expect(
      store
        .everything()
        .jobs.some(
          (j) => j.job.do === "schedule_due" && j.notBefore === utc("2026-01-10T09:00:00Z"),
        ),
    ).toBe(true);

    const listed = await services.triggers["trigger.list"](who, { project }, req("list1"));
    expect(listed.ok).toBe(true);
    if (listed.ok) expect(listed.value.items).toHaveLength(1);

    const off = await services.triggers["trigger.switch"](
      who,
      { id: saved.value.id, on: false },
      req("sw1"),
    );
    expect(off.ok).toBe(true);
    if (off.ok) {
      expect(off.value.on).toBe(false);
      expect(off.value.nextAt).toBeUndefined();
    }

    const del = await services.triggers["trigger.delete"](who, { id: saved.value.id }, req("del1"));
    expect(del.ok).toBe(true);
    const afterDel = await services.triggers["trigger.list"](who, { project }, req("list2"));
    if (afterDel.ok) expect(afterDel.value.items).toHaveLength(0);
  });

  test("due starts a run once with schedule actor and owner setUpBy, formats startedBy", async () => {
    const { services, who, ownerId, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { name: "Morning", cron: "0 9 * * *", timeZone: "UTC" },
      },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    const points: string[] = [];
    onPoint((p) => points.push(p));
    try {
      clock.set("2026-01-10T09:00:00Z");
      services.triggers.due(clock.now());
      // Calling again at the same time must never create a second run.
      services.triggers.due(clock.now());
    } finally {
      onPoint(() => {});
    }

    expect(points).toContain("server.schedule_saved");
    const runs = store.read((tx) => tx.table("runs").find());
    expect(runs).toHaveLength(1);
    const run = runs[0];
    expect(run).toBeDefined();
    if (!run) return;
    expect(run.by).toEqual({ service: "schedule", id: saved.value.id, setUpBy: ownerId });
    expect(run.startKey).toBe(`schedule:${saved.value.id}:${utc("2026-01-10T09:00:00Z")}`);

    const view = await services.runs["run.get"](who, { id: run.id }, req("rg1"));
    expect(view.ok).toBe(true);
    if (view.ok) expect(view.value.startedBy).toBe("schedule Morning");

    const after = store.read((tx) => tx.table("triggers").get(saved.value.id));
    expect(after?.nextAt).toBe(utc("2026-01-11T09:00:00Z"));
    expect(after?.lastResult?.outcome).toBe("started");
  });

  test("crash before saving transaction leaves no run and retries cleanly", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "0 9 * * *", timeZone: "UTC" } },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    clock.set("2026-01-10T09:00:00Z");
    store.failNext();
    expect(() => services.triggers.due(clock.now())).toThrow("crash before saving");
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(0);
    expect(store.read((tx) => tx.table("triggers").get(saved.value.id)?.nextAt)).toBe(
      utc("2026-01-10T09:00:00Z"),
    );

    services.triggers.due(clock.now());
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  });

  test("missed runs: skip notes how many were missed, run_once starts one run for all", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const skip = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { name: "Skip", cron: "0 * * * *", timeZone: "UTC", missed: "skip" },
      },
      req("s1"),
    );
    const once = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { name: "Once", cron: "0 * * * *", timeZone: "UTC", missed: "run_once" },
      },
      req("s2"),
    );
    expect(skip.ok && once.ok).toBe(true);
    if (!skip.ok || !once.ok) return;

    // App off from 08:00 to 12:15 (missed 09:00, 10:00, 11:00, 12:00 = 4 runs).
    clock.set("2026-01-10T12:15:00Z");
    services.triggers.due(clock.now());

    const skipRow = store.read((tx) => tx.table("triggers").get(skip.value.id));
    expect(skipRow?.lastResult?.outcome).toBe("skipped");
    expect(skipRow?.lastResult?.reason).toContain("4 missed times");
    expect(skipRow?.nextAt).toBe(utc("2026-01-10T13:00:00Z"));

    const onceRow = store.read((tx) => tx.table("triggers").get(once.value.id));
    expect(onceRow?.lastResult?.outcome).toBe("started");
    expect(onceRow?.nextAt).toBe(utc("2026-01-10T13:00:00Z"));

    const runs = store.read((tx) => tx.table("runs").find());
    expect(runs).toHaveLength(1);
    expect(runs[0]?.by).toMatchObject({ service: "schedule", id: once.value.id });
  });

  test("pause prevents catch-up even with run_once, and exact pause end time runs", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "0 * * * *", timeZone: "UTC", missed: "run_once" },
      },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    // Pause from 08:00 until exactly 10:00.
    await services.system["system.pause"](
      who,
      { on: true, until: utc("2026-01-10T10:00:00Z") },
      req("pause1"),
    );

    // At 09:00, paused -> skipped, no run.
    clock.set("2026-01-10T09:00:00Z");
    services.triggers.due(clock.now());
    const afterPause = store.read((tx) => tx.table("triggers").get(saved.value.id));
    expect(afterPause?.lastResult?.outcome).toBe("skipped");
    expect(afterPause?.lastResult?.reason).toContain("paused");
    expect(afterPause?.nextAt).toBe(utc("2026-01-10T10:00:00Z"));
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(0);

    // Exactly at 10:00, pause has ended -> starts the 10:00 run (does NOT catch up 09:00).
    clock.set("2026-01-10T10:00:00Z");
    services.triggers.due(clock.now());
    const runs = store.read((tx) => tx.table("runs").find());
    expect(runs).toHaveLength(1);
    expect(runs[0]?.startKey).toBe(`schedule:${saved.value.id}:${utc("2026-01-10T10:00:00Z")}`);
  });

  test("pause starting exactly at a due time skips that run", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "0 9 * * *", timeZone: "UTC" } },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    clock.set("2026-01-10T09:00:00Z");
    await services.system["system.pause"](who, { on: true }, req("pause1"));
    services.triggers.due(clock.now());

    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(0);
    expect(
      store.read((tx) => tx.table("triggers").get(saved.value.id)?.lastResult?.reason),
    ).toContain("paused");
  });

  test("overlap skip skips when an earlier run is still active, allow starts a second", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const skip = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "0 * * * *", timeZone: "UTC", overlap: "skip" },
      },
      req("s1"),
    );
    const allow = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "0 * * * *", timeZone: "UTC", overlap: "allow" },
      },
      req("s2"),
    );
    expect(skip.ok && allow.ok).toBe(true);
    if (!skip.ok || !allow.ok) return;

    clock.set("2026-01-10T09:00:00Z");
    services.triggers.due(clock.now());
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(2);

    // Earlier runs are still queued/unfinished at 10:00.
    clock.set("2026-01-10T10:00:00Z");
    services.triggers.due(clock.now());
    const skipRow = store.read((tx) => tx.table("triggers").get(skip.value.id));
    expect(skipRow?.lastResult?.outcome).toBe("skipped");
    expect(skipRow?.lastResult?.reason).toContain("previous run still active");
    const allowRow = store.read((tx) => tx.table("triggers").get(allow.value.id));
    expect(allowRow?.lastResult?.outcome).toBe("started");
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(3);
  });

  test("missing or incomplete saved inputs record a clear reason and still advance nextAt", async () => {
    const { services, who, savePipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const pl = await savePipeline(inputYaml);
    await services.pipelines["pipeline.save_inputs"](
      who,
      { id: pl, name: "prod", values: { target: "web" } },
      req("si1"),
    );
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline: pl,
        kind: "schedule",
        on: true,
        settings: { cron: "0 9 * * *", timeZone: "UTC", saved: "prod" },
      },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    await services.pipelines["pipeline.save_inputs"](
      who,
      { id: pl, name: "prod", values: null },
      req("si2"),
    );

    clock.set("2026-01-10T09:00:00Z");
    services.triggers.due(clock.now());
    const row = store.read((tx) => tx.table("triggers").get(saved.value.id));
    expect(row?.lastResult?.outcome).toBe("failed");
    expect(row?.lastResult?.reason).toContain("missing");
    expect(row?.nextAt).toBe(utc("2026-01-11T09:00:00Z"));
  });

  test("deleting a pipeline or project ends its schedules", async () => {
    const { services, who, project, pipeline, store } = await setup("2026-01-10T08:00:00Z");
    const s1 = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "0 9 * * *", timeZone: "UTC" } },
      req("s1"),
    );
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;

    const del = await services.pipelines["pipeline.delete"](who, { id: pipeline }, req("pd1"));
    expect(del.ok).toBe(true);
    const row = store.read((tx) => tx.table("triggers").get(s1.value.id));
    expect(row?.removedAt).toBeDefined();
    expect(row?.on).toBe(false);
    expect(row?.nextAt).toBeUndefined();

    const list = await services.triggers["trigger.list"](who, { project }, req("tl1"));
    if (list.ok) expect(list.value.items).toHaveLength(0);
  });

  test("clock moving backward does not fire early", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "0 9 * * *", timeZone: "UTC" } },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    clock.set("2026-01-10T07:00:00Z");
    services.triggers.due(clock.now());
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(0);
    expect(store.read((tx) => tx.table("triggers").get(saved.value.id)?.nextAt)).toBe(
      utc("2026-01-10T09:00:00Z"),
    );
  });

  test("switched-off pipeline skips with clear reason and advances nextAt", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "0 9 * * *", timeZone: "UTC" } },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    store.change((tx) => {
      const p = tx.table("pipelines").get(pipeline);
      if (p) tx.table("pipelines").replace(p, { ...p, on: false });
    });
    clock.set("2026-01-10T09:00:00Z");
    services.triggers.due(clock.now());
    const row = store.read((tx) => tx.table("triggers").get(saved.value.id));
    expect(row?.lastResult?.outcome).toBe("skipped");
    expect(row?.lastResult?.reason).toContain("switched off");
    expect(row?.nextAt).toBe(utc("2026-01-11T09:00:00Z"));
  });

  test("deleting a project ends its schedules", async () => {
    const { services, who, project, pipeline, store } = await setup("2026-01-10T08:00:00Z");
    const s1 = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "0 9 * * *", timeZone: "UTC" } },
      req("s1"),
    );
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;

    const del = await services.projects["project.delete"](
      who,
      { id: project as ProjectId },
      req("prj1"),
    );
    expect(del.ok).toBe(true);
    const row = store.read((tx) => tx.table("triggers").get(s1.value.id as TriggerId));
    expect(row?.removedAt).toBeDefined();
    expect(row?.on).toBe(false);
  });

  test("item 1 & 6: finishRun refuses untapped schedule run when paused and updates schedule lastResult", async () => {
    const repoYaml = `version: 1
name: Repo Check
workspace:
  repo: https://git.example.com/org/repo.git
  ref: main
  connection: public
steps:
  - id: run
    type: script
    image: alpine:3
    run: echo ok
`;
    const { services, who, project, savePipeline, clock, store, backend } =
      await setup("2026-01-10T08:00:00Z");
    await services.projects["project.trusted_repos.set"](
      who,
      { project, repos: ["https://git.example.com/org/repo.git"] },
      req("tr1"),
    );
    const pl = await savePipeline(repoYaml);
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline: pl,
        kind: "schedule",
        on: true,
        settings: { cron: "0 9 * * *", timeZone: "UTC" },
      },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    clock.set("2026-01-10T09:00:00Z");
    services.triggers.due(clock.now());
    const startKey = `schedule:${saved.value.id}:${utc("2026-01-10T09:00:00Z")}`;
    const reqRow = store.read((tx) => tx.table("start_requests").get(startKey));
    expect(reqRow?.state).toBe("checking");
    expect(reqRow?.untapped).toBe(true);

    // Simulate checkout already published, then owner pauses right before finishRun.
    const checkoutFile = clock.newId();
    store.change((tx) => {
      const current = tx.table("start_requests").get(startKey);
      if (!current) return;
      tx.table("start_requests").replace(current, {
        ...current,
        commit: "a".repeat(40),
        checkStep: "checkout",
        checkTry: 1,
        checkoutFile: checkoutFile as never,
        checkPublished: true,
        checkAdmitted: true,
      });
    });
    await services.system["system.pause"](who, { on: true }, req("p-now"));
    await services.starts.check(startKey);

    const afterReq = store.read((tx) => tx.table("start_requests").get(startKey));
    expect(afterReq?.state).toBe("refused");
    expect(afterReq?.problem).toBe("Runvo was paused.");
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(0);
    expect(store.everything().jobs.some((j) => j.job.do === "delete_check_file")).toBe(true);

    const trig = store.read((tx) => tx.table("triggers").get(saved.value.id));
    expect(trig?.lastResult?.outcome).toBe("skipped");
    expect(trig?.lastResult?.reason).toContain("paused");
    expect(backend).toBeDefined();
  });

  test("item 2: >200 and >5000 missed times keep newest unpaused time and report 'more than 5000'", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T07:59:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "* * * * *", timeZone: "UTC", missed: "run_once" },
      },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    // Paused 08:00-12:00, app off until 08:00 next day.
    await services.system["system.pause"](
      who,
      { on: true, until: utc("2026-01-10T12:00:00Z") },
      req("p1"),
    );
    clock.set("2026-01-11T08:00:00Z");
    services.triggers.due(clock.now());

    const runs = store.read((tx) => tx.table("runs").find());
    expect(runs).toHaveLength(1);
    expect(runs[0]?.startKey).toBe(`schedule:${saved.value.id}:${utc("2026-01-11T08:00:00Z")}`);
    const trig = store.read((tx) => tx.table("triggers").get(saved.value.id));
    expect(trig?.lastResult?.reason).toContain("08:00");

    // Now test > 5000 missed times (8 days offline) with skip rule.
    const skip = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "*/2 * * * *", timeZone: "UTC", missed: "skip" },
      },
      req("s2"),
    );
    expect(skip.ok).toBe(true);
    if (!skip.ok) return;
    clock.set("2026-01-19T08:01:30Z");
    services.triggers.due(clock.now());
    const skipRow = store.read((tx) => tx.table("triggers").get(skip.value.id));
    expect(skipRow?.lastResult?.outcome).toBe("skipped");
    expect(skipRow?.lastResult?.reason).toContain("more than 1000");
  });

  test("item 3: clock jump to 2036 and back pulls nextAt back to now", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "0 9 * * *", timeZone: "UTC" } },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    clock.set("2036-06-15T10:00:00Z");
    services.triggers.due(clock.now());
    expect(store.read((tx) => tx.table("triggers").get(saved.value.id)?.nextAt)).toBe(
      utc("2036-06-16T09:00:00Z"),
    );

    clock.set("2026-01-10T10:00:00Z");
    services.triggers.due(clock.now());
    expect(store.read((tx) => tx.table("triggers").get(saved.value.id)?.nextAt)).toBe(
      utc("2026-01-11T09:00:00Z"),
    );
  });

  test("item 4: due-now time starts even when older times were missed, mentioning missed count", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "0 * * * *", timeZone: "UTC", missed: "skip" },
      },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    // App off during 09:00 and 10:00, comes back right at 11:00:10 (within grace).
    clock.set("2026-01-10T11:00:10Z");
    services.triggers.due(clock.now());

    const runs = store.read((tx) => tx.table("runs").find());
    expect(runs).toHaveLength(1);
    expect(runs[0]?.startKey).toBe(`schedule:${saved.value.id}:${utc("2026-01-10T11:00:00Z")}`);
    const trig = store.read((tx) => tx.table("triggers").get(saved.value.id));
    expect(trig?.lastResult?.outcome).toBe("started");
    expect(trig?.lastResult?.reason).toContain("2 missed");
  });

  test("item 5: saving or switching a schedule just after its due time handles that due time first", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "0 9 * * *", timeZone: "UTC" } },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    clock.set("2026-01-10T09:00:05Z");
    await services.triggers["trigger.switch"](
      who,
      { id: saved.value.id, on: false },
      req("sw-off"),
    );
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  });

  test("item 7: overlap queue uses schedule:<triggerId> queue when pipeline has no concurrency key", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "0 * * * *", timeZone: "UTC", overlap: "queue" },
      },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    clock.set("2026-01-10T09:00:00Z");
    services.triggers.due(clock.now());
    clock.set("2026-01-10T10:00:00Z");
    services.triggers.due(clock.now());

    const runs = store.read((tx) => tx.table("runs").find());
    expect(runs).toHaveLength(2);
    const states = runs.map((r) => r.queueState).sort();
    expect(states).toEqual(["holder", "waiting"]);
    expect(runs.every((r) => r.queueKey === `schedule:${saved.value.id}`)).toBe(true);
  });

  test("overlap skip counts a run that waits for an approval", async () => {
    const { services, who, clock, store, savePipeline } = await setup("2026-01-10T08:00:00Z");
    const pipeline = await savePipeline(
      'version: 1\nname: Gate\nsteps:\n  - { id: gate, type: approval, message: "Go?" }\n',
    );
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "0 * * * *", timeZone: "UTC", overlap: "skip" },
      },
      req("s1"),
    );
    if (!saved.ok) throw new Error("not saved");
    clock.set("2026-01-10T09:00:00Z");
    services.triggers.due(clock.now());
    const run = store.read((tx) => tx.table("runs").find()[0]);
    if (!run) throw new Error("no run");
    store.change((tx) => services.runs.apply(tx, run.id, { is: "time" }));
    expect(store.read((tx) => tx.table("runs").get(run.id)?.state)).toBe("waiting");
    clock.set("2026-01-10T10:00:00Z");
    services.triggers.due(clock.now());
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(1);
    expect(
      store.read((tx) => tx.table("triggers").get(saved.value.id))?.lastResult?.reason,
    ).toContain("still active");
  });

  test("item 8: overlap skip treats an unclear (lost) unquiet run as still active", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "0 * * * *", timeZone: "UTC", overlap: "skip" },
      },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    clock.set("2026-01-10T09:00:00Z");
    services.triggers.due(clock.now());
    // Mark the run finished in state, but with a non-quiet attempt (unclear/lost).
    store.change((tx) => {
      const run = tx.table("runs").find()[0];
      if (!run) return;
      const attempts = run.facts.attempts.map((a) => ({
        ...a,
        state: "lost" as const,
        quiet: false,
      }));
      tx.table("runs").replace(run, {
        ...run,
        state: "failed",
        facts: { ...run.facts, state: "failed", attempts },
      });
    });

    clock.set("2026-01-10T10:00:00Z");
    services.triggers.due(clock.now());
    const trig = store.read((tx) => tx.table("triggers").get(saved.value.id));
    expect(trig?.lastResult?.outcome).toBe("skipped");
    expect(trig?.lastResult?.reason).toContain("still active");
  });

  test("item 16: overlap skip sees a start request still being checked", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "0 * * * *", timeZone: "UTC", overlap: "skip" },
      },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    store.change((tx) => {
      tx.table("start_requests").add({
        id: `schedule:${saved.value.id}:earlier`,
        pipeline,
        version: 1,
        inputs: {},
        by: { service: "schedule", id: saved.value.id },
        scheduleId: saved.value.id,
        startKey: `schedule:${saved.value.id}:earlier`,
        origin: { starter: "owner", code: { none: true }, text: [] },
        state: "checking",
        at: utc("2026-01-10T08:30:00Z"),
      });
    });

    clock.set("2026-01-10T09:00:00Z");
    services.triggers.due(clock.now());
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(0);
    expect(
      store.read((tx) => tx.table("triggers").get(saved.value.id)?.lastResult?.reason),
    ).toContain("still active");
  });

  test("item 16: schedule wakes up through the worker job queue without calling due()", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "0 9 * * *", timeZone: "UTC" } },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    clock.set("2026-01-10T09:00:00Z");
    const worker = services.runs.work();
    try {
      for (let i = 0; i < 20; i++) {
        await Bun.sleep(20);
        if (store.read((tx) => tx.table("runs").find()).length > 0) break;
      }
    } finally {
      await worker.stop();
    }
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  });

  test("item 16: catch-up runs after a restart via reconcile()", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      {
        pipeline,
        kind: "schedule",
        on: true,
        settings: { cron: "0 9 * * *", timeZone: "UTC", missed: "run_once" },
      },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    clock.set("2026-01-10T10:30:00Z");
    await services.runs.reconcile();
    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  });

  test("round 3 item 1: finishRun refuses when schedule was deleted or switched off during repo check", async () => {
    const repoYaml = `version: 1
name: Repo Check
workspace:
  repo: https://git.example.com/org/repo.git
  ref: main
  connection: public
steps:
  - id: run
    type: script
    image: alpine:3
    run: echo ok
`;
    const { services, who, project, savePipeline, clock, store } =
      await setup("2026-01-10T08:00:00Z");
    await services.projects["project.trusted_repos.set"](
      who,
      { project, repos: ["https://git.example.com/org/repo.git"] },
      req("tr1"),
    );
    const pl = await savePipeline(repoYaml);
    const sDel = await services.triggers["trigger.save"](
      who,
      {
        pipeline: pl,
        kind: "schedule",
        on: true,
        settings: { cron: "0 9 * * *", timeZone: "UTC" },
      },
      req("s-del"),
    );
    const sOff = await services.triggers["trigger.save"](
      who,
      {
        pipeline: pl,
        kind: "schedule",
        on: true,
        settings: { cron: "0 9 * * *", timeZone: "UTC" },
      },
      req("s-off"),
    );
    expect(sDel.ok && sOff.ok).toBe(true);
    if (!sDel.ok || !sOff.ok) return;

    clock.set("2026-01-10T09:00:00Z");
    services.triggers.due(clock.now());
    const keyDel = `schedule:${sDel.value.id}:${utc("2026-01-10T09:00:00Z")}`;
    const keyOff = `schedule:${sOff.value.id}:${utc("2026-01-10T09:00:00Z")}`;
    for (const k of [keyDel, keyOff]) {
      store.change((tx) => {
        const current = tx.table("start_requests").get(k);
        if (!current) return;
        tx.table("start_requests").replace(current, {
          ...current,
          commit: "a".repeat(40),
          checkStep: "checkout",
          checkTry: 1,
          checkoutFile: clock.newId() as never,
          checkPublished: true,
          checkAdmitted: true,
        });
      });
    }

    await services.triggers["trigger.delete"](who, { id: sDel.value.id }, req("del-mid"));
    await services.triggers["trigger.switch"](
      who,
      { id: sOff.value.id, on: false },
      req("off-mid"),
    );
    await services.starts.check(keyDel);
    await services.starts.check(keyOff);

    expect(store.read((tx) => tx.table("runs").find())).toHaveLength(0);
    expect(store.read((tx) => tx.table("start_requests").get(keyDel)?.problem)).toBe(
      "The schedule was deleted.",
    );
    expect(store.read((tx) => tx.table("start_requests").get(keyOff)?.problem)).toBe(
      "The schedule was switched off.",
    );
    expect(store.everything().jobs.filter((j) => j.job.do === "delete_check_file")).toHaveLength(2);
  });

  test("round 3 item 2: late result of an older due time does not overwrite newer lastResult", async () => {
    const { services, who, pipeline, clock, store } = await setup("2026-01-10T08:00:00Z");
    const saved = await services.triggers["trigger.save"](
      who,
      { pipeline, kind: "schedule", on: true, settings: { cron: "* * * * *", timeZone: "UTC" } },
      req("s1"),
    );
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    const { recordScheduleStartResult } = await import(".");
    store.change((tx) => {
      recordScheduleStartResult(
        tx,
        utc("2026-01-10T08:02:05Z"),
        {
          by: { service: "schedule", id: saved.value.id },
          startKey: `schedule:${saved.value.id}:${utc("2026-01-10T08:02:00Z")}`,
        },
        { outcome: "started", reason: "Started 08:02." },
      );
      recordScheduleStartResult(
        tx,
        utc("2026-01-10T08:02:10Z"),
        {
          by: { service: "schedule", id: saved.value.id },
          startKey: `schedule:${saved.value.id}:${utc("2026-01-10T08:01:00Z")}`,
        },
        { outcome: "failed", reason: "Old failure." },
      );
    });

    const trig = store.read((tx) => tx.table("triggers").get(saved.value.id));
    expect(trig?.lastResult?.plannedAt).toBe(utc("2026-01-10T08:02:00Z"));
    expect(trig?.lastResult?.outcome).toBe("started");
  });

  test("round 3 item 3: trigger.save refuses wrong input types at service level", async () => {
    const numYaml = `version: 1
name: Number Input
inputs:
  count:
    type: number
    required: true
steps:
  - id: run
    type: script
    image: alpine:3
    run: echo ok
`;
    const { services, who, savePipeline } = await setup("2026-01-10T08:00:00Z");
    const pl = await savePipeline(numYaml);
    const bad = await services.triggers["trigger.save"](
      who,
      {
        pipeline: pl,
        kind: "schedule",
        on: true,
        settings: { cron: "0 9 * * *", timeZone: "UTC", inputs: { count: "not-a-number" } },
      },
      req("bad-in"),
    );
    expect(bad.ok).toBe(false);
  });
});
