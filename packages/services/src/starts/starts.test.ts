import { expect, test } from "bun:test";
import type { ExecutionId, ProjectId } from "@runvo/core";
import {
  addOwner,
  makeWorld,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "../runs/world.test";
import { trustedReposKey } from "./check";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REPO = "https://git.example.com/example/repo";

async function start(yaml: string, inputs = {}) {
  const world = makeWorld();
  const program = world.live();
  const id = await savePipeline(program, yaml);
  const project = world.store.read((tx) => tx.table("pipelines").get(id)?.project) as ProjectId;
  const now = (name = "one") =>
    program.services.starts["start.now"](who, { pipeline: id, inputs }, request(name));

  const get = (startId: string) =>
    program.services.starts["start.get"](who, { id: startId }, request(`get-${startId}`));
  const runs = () => world.store.read((tx) => tx.table("runs").find());
  const requests = () => world.store.read((tx) => tx.table("start_requests").find());
  return { ...world, services: program.services, id, project, now, get, runs, requests };
}

function configureRepo(
  store: ReturnType<typeof makeWorld>["store"],
  project: ProjectId,
  repos: string[],
) {
  store.change((tx) => {
    tx.table("settings").add({ id: trustedReposKey(project), value: repos });
  });
}

/** Runs queued `check_start`, `cleanup_check`, and `delete_check_file` jobs until none are left. */
async function drainChecks(
  world: ReturnType<typeof makeWorld>,
  services: ReturnType<ReturnType<typeof makeWorld>["live"]>["services"],
  startId: string,
  maxTicks = 25,
) {
  for (let i = 0; i < maxTicks; i++) {
    const req = world.store.read((tx) => tx.table("start_requests").get(startId));
    if (req?.state === "checking") {
      await services.starts.check(startId);
      world.clock.pass(1000);
    }
    const jobs = world.store
      .everything()
      .jobs.filter((j) => j.job.do === "cleanup_check" || j.job.do === "delete_check_file");
    for (const j of jobs) {
      if (j.job.do === "cleanup_check")
        await world.runner.cleanup(j.job.execution, j.job.disposition, "nothing");
      if (j.job.do === "delete_check_file") await world.runner.delete_files([j.job.file]);
      world.store.change((tx) => tx.jobs.done(j.id, j.lease));
    }
    const after = world.store.read((tx) => tx.table("start_requests").get(startId));
    if (after?.state !== "checking" && jobs.length === 0) return;
  }
}

test("the same tap, sent again, is the same run; another tap is another one", async () => {
  const { now, runs } = await start(pipeline(script("one")));
  const first = await now();
  expect(first.ok).toBe(true);
  expect(await now()).toEqual(first);
  expect(runs()).toHaveLength(1);
  expect(await now("two")).not.toEqual(first);
  expect(runs()).toHaveLength(2);
  expect(runs()[0]).toMatchObject({ trust: "trusted", version: 1, by: who.actor });
});

test("what the engine can't do yet is refused in words, and leaves nothing behind", async () => {
  const cases = {
    "Connections are unavailable": `${pipeline(script("one"))}workspace: { connection: github, repo: "${REPO}", ref: main }\n`,
    "Secret KEY is missing": pipeline(script("one", "    secrets: [KEY]\n")),
    memory: pipeline(script("one", "    resources: { memory: lots }\n")),
  };
  for (const [words, yaml] of Object.entries(cases)) {
    const { now, runs, store } = await start(yaml);
    expect(await now()).toMatchObject({
      ok: false,
      problems: [{ text: expect.stringContaining(words) }],
    });
    expect(runs()).toEqual([]);
    expect(store.everything().claims).toEqual({});
  }
});

test("non-HTTPS repository URLs and URLs with credentials are refused", async () => {
  const http = await start(
    `${pipeline(script("one"))}workspace: { connection: public, repo: "http://github.com/example/repo", ref: main }\n`,
  );
  expect(await http.now()).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("HTTPS") }],
  });

  const creds = await start(
    `${pipeline(script("one"))}workspace: { connection: public, repo: "https://user:token@github.com/example/repo", ref: main }\n`,
  );
  expect(await creds.now()).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("credentials") }],
  });
});

test("wrong inputs and unknown pipelines are refused", async () => {
  const { now, services } = await start(pipeline(script("one")), { nobody: "asked" });
  expect(await now()).toMatchObject({ ok: false, problems: [{ text: 'Unknown input "nobody"' }] });
  expect(
    await services.starts["start.now"](who, { pipeline: "no" as never, inputs: {} }, request("x")),
  ).toMatchObject({ ok: false, problems: [{ code: "not_found" }] });
});

test("a pause holds what nobody tapped, and a stranger's start is refused", async () => {
  const { now, services, store, id } = await start(pipeline(script("one")));
  await services.system["system.pause"](who, { on: true }, request("pause"));
  const origin = { starter: "owner" as const, code: { none: true as const }, text: [] };
  const base = {
    pipeline: id,
    inputs: {},
    by: who.actor,
    startKey: "schedule/1",
    origin,
    tapped: false,
  };
  expect(store.change((tx) => services.starts.request(tx, base))).toMatchObject({
    ok: false,
    problems: [{ code: "paused" }],
  });
  expect(
    store.change((tx) =>
      services.starts.request(tx, {
        ...base,
        tapped: true,
        origin: { ...origin, starter: "stranger" },
      }),
    ),
  ).toMatchObject({ ok: false });
  expect(await now()).toMatchObject({ ok: true });
});

test("a pause during the check of the repository refuses the start of a key, not that of a person", async () => {
  const world = await start(
    `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`,
  );
  const project = world.project;
  const key = {
    ...who,
    entry: "cli" as const,
    key: { id: "k", name: "Job", may: "read_and_run" as const, projects: "all" as const },
  };
  configureRepo(world.store, project, [REPO]);
  const launch = world.runner.launch;
  world.runner.launch = async (spec) => {
    const answer = await launch(spec);
    if (spec.kind === "source_check")
      world.runner.say(spec.execution, JSON.stringify({ commit: COMMIT, onBranch: true }));
    if (spec.kind === "source_check" || spec.kind === "checkout")
      world.runner.end(spec.execution, { success: true, output: "" });
    return answer;
  };
  await world.now("tap");
  expect(
    await world.services.starts["start.now"](
      key,
      { pipeline: world.id, inputs: {} },
      request("job"),
    ),
  ).toEqual({ ok: true, value: { checking: "page:k:job" } });
  await world.services.system["system.pause"](who, { on: true, project }, request("pause"));
  for (const id of ["page:tap", "page:k:job"]) await drainChecks(world, world.services, id);
  expect(await world.get("page:k:job")).toMatchObject({
    value: { state: "refused", problem: "Runvo was paused." },
  });
  expect(await world.get("page:tap")).toMatchObject({ value: { state: "started" } });
});

test("unlisted repository is refused by trust rules and visible via start.get", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  configureRepo(world.store, world.project, ["https://github.com/other/repo"]);

  expect(await world.now("unlisted")).toEqual({ ok: true, value: { checking: "page:unlisted" } });
  expect(await world.get("page:unlisted")).toEqual({ ok: true, value: { state: "checking" } });
  await drainChecks(world, world.services, "page:unlisted");

  expect(await world.get("page:unlisted")).toMatchObject({
    ok: true,
    value: { state: "refused", problem: expect.stringContaining("trusted list") },
  });
  expect(world.runs()).toEqual([]);
});

test("commit not on any branch (e.g. a fork commit) is refused by trust rules", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: "${COMMIT}" }\n`;
  const world = await start(yaml);
  configureRepo(world.store, world.project, [REPO]);

  const origLaunch = world.runner.launch;
  world.runner.launch = async (spec) => {
    const answer = await origLaunch(spec);
    if (spec.kind === "source_check") {
      world.runner.say(spec.execution, JSON.stringify({ commit: COMMIT, onBranch: false }));
      world.runner.end(spec.execution, { success: true, output: "" });
    }
    return answer;
  };

  expect(await world.now("fork")).toEqual({ ok: true, value: { checking: "page:fork" } });
  await drainChecks(world, world.services, "page:fork");

  expect(world.requests()[0]).toMatchObject({
    state: "refused",
    commit: COMMIT,
    problem: expect.stringContaining("branch"),
  });
  expect(world.runs()).toEqual([]);
});

test("public repo start uses helper image, saves ids before launch, retries up to 3 times, publishes reserved file, creates run", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  configureRepo(world.store, world.project, [REPO]);

  const specs: {
    kind: string;
    image: string;
    hosts: unknown;
    commit?: string;
    execution: ExecutionId;
  }[] = [];
  let checkoutCount = 0;
  let lostOnce = false;
  const origLaunch = world.runner.launch;
  world.runner.launch = async (spec) => {
    if (spec.kind === "checkout" && !lostOnce) {
      lostOnce = true;
      throw new Error("connection lost");
    }
    specs.push({
      kind: spec.kind,
      image: spec.image,
      hosts: spec.hosts,
      commit: spec.env.RUNVO_GIT_COMMIT,
      execution: spec.execution,
    });
    const answer = await origLaunch(spec);
    if (spec.kind === "source_check") {
      world.runner.say(spec.execution, JSON.stringify({ commit: COMMIT, onBranch: true }));
      world.runner.end(spec.execution, { success: true, output: "" });
    } else if (spec.kind === "checkout") {
      checkoutCount++;
      world.runner.end(
        spec.execution,
        checkoutCount < 3
          ? { success: false, output: "network flake" }
          : { success: true, output: "" },
      );
    }
    return answer;
  };

  expect(await world.now("ok-repo")).toEqual({ ok: true, value: { checking: "page:ok-repo" } });
  // Run ticks; the lost connection must throw and NOT consume a try.
  await expect(world.services.starts.check("page:ok-repo")).resolves.toBeUndefined(); // source_check launch
  await expect(world.services.starts.check("page:ok-repo")).resolves.toBeUndefined(); // source_check inspect -> commit saved
  await expect(world.services.starts.check("page:ok-repo")).rejects.toThrow("connection lost"); // checkout try 1 lost
  await drainChecks(world, world.services, "page:ok-repo");

  // Calling check again is safe and does nothing extra.
  await world.services.starts.check("page:ok-repo");

  expect(specs.filter((s) => s.kind === "source_check")).toHaveLength(1);
  expect(specs.filter((s) => s.kind === "checkout")).toHaveLength(3);
  for (const s of specs) {
    expect(s.image).toBe("helper");
    expect(s.hosts).toEqual(["git.example.com"]);
    if (s.kind === "checkout") expect(s.commit).toBe(COMMIT);
  }
  const req = world.requests()[0];
  expect(req).toMatchObject({ state: "started", commit: COMMIT, repo: REPO });
  expect(req?.checkoutFile).toBeTruthy();
  expect(req?.run).toBeTruthy();
  expect(await world.get("page:ok-repo")).toEqual({
    ok: true,
    value: { state: "started", run: req?.run },
  });

  const run = world.runs()[0];
  expect(
    await world.services.starts["start.waiting"](
      who,
      { pipeline: world.id, recent: true },
      request("recent"),
    ),
  ).toMatchObject({ ok: true, value: { items: [], recent: [{ run: run?.id }] } });
  expect(run).toMatchObject({
    id: req?.run,
    commit: COMMIT,
    repo: REPO,
    checkoutFile: req?.checkoutFile,
    trust: "trusted",
  });
});

test("stop_everything and pipeline.delete end an ongoing check", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world1 = await start(yaml);
  configureRepo(world1.store, world1.project, [REPO]);
  expect(await world1.now("s1")).toEqual({ ok: true, value: { checking: "page:s1" } });
  await world1.services.system["system.stop_everything"](who, {}, request("stop-all"));
  await drainChecks(world1, world1.services, "page:s1");
  expect(await world1.get("page:s1")).toMatchObject({
    ok: true,
    value: { state: "refused", problem: "Stopped." },
  });

  const world2 = await start(yaml);
  configureRepo(world2.store, world2.project, [REPO]);
  expect(await world2.now("s2")).toEqual({ ok: true, value: { checking: "page:s2" } });
  await world2.services.pipelines["pipeline.delete"](who, { id: world2.id }, request("del"));
  await drainChecks(world2, world2.services, "page:s2");
  expect(await world2.get("page:s2")).toMatchObject({
    ok: true,
    value: { state: "refused", problem: "The pipeline was deleted." },
  });
});

test.each([
  { title: "T5 Stop everything names the owner in the pipeline results", home: false },
  { title: "T10 Stop everything names the owner in the Home results", home: true },
])("$title", async ({ home }) => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  addOwner(world);
  configureRepo(world.store, world.project, [REPO]);
  expect(await world.now("earlier")).toMatchObject({ ok: true });
  expect(
    await world.services.starts["start.stop"](who, { id: "page:earlier" }, request("stop-one")),
  ).toMatchObject({ ok: true });
  world.clock.pass(1);
  const at = world.clock.now();
  expect(await world.now("first")).toMatchObject({ ok: true, value: { checking: "page:first" } });
  world.clock.pass(1);
  expect(await world.now("second")).toMatchObject({ ok: true, value: { checking: "page:second" } });
  for (let i = 0; i < 4; i++) {
    world.clock.pass(1);
    expect(await world.now(`waiting-${i}`)).toMatchObject({ ok: true });
  }
  await world.services.starts.check("page:first");
  await world.services.system["system.stop_everything"](who, {}, request("stop-all"));
  await drainChecks(world, world.services, "page:first");
  expect(
    await world.services.starts["start.waiting"](
      who,
      { recent: true, ...(home ? {} : { pipeline: world.id }) },
      request("recent"),
    ),
  ).toMatchObject({
    ok: true,
    value: {
      items: [],
      recent: expect.arrayContaining([
        expect.objectContaining({ id: "page:first", at, stoppedBy: "Owner" }),
        expect.objectContaining({ id: "page:second", at: at + 1, stoppedBy: "Owner" }),
        expect.objectContaining({ id: "page:earlier", at: at - 1, stoppedBy: "Owner" }),
      ]),
    },
  });
});

test("start.now refuses a stale version with changed_meanwhile, while a repeated tap keeps its first answer", async () => {
  const world = await start(pipeline(script("one")));
  const first = await world.services.starts["start.now"](
    who,
    { pipeline: world.id, inputs: {}, version: 1 },
    request("v1"),
  );
  expect(first.ok).toBe(true);
  // Save a second version of the pipeline.
  const saved2 = await world.services.pipelines["pipeline.save"](
    who,
    { project: world.project, id: world.id, basedOn: 1, yaml: pipeline(script("two")) },
    request("save2"),
  );
  expect(saved2.ok).toBe(true);
  // Same request id still returns its first answer.
  expect(
    await world.services.starts["start.now"](
      who,
      { pipeline: world.id, inputs: {}, version: 1 },
      request("v1"),
    ),
  ).toEqual(first);
  // New request id with old version is refused.
  expect(
    await world.services.starts["start.now"](
      who,
      { pipeline: world.id, inputs: {}, version: 1 },
      request("v1-again"),
    ),
  ).toMatchObject({
    ok: false,
    problems: [
      { code: "changed_meanwhile", text: "This pipeline was changed meanwhile. Load it again." },
    ],
  });
  // New request id with latest version succeeds.
  expect(
    (
      await world.services.starts["start.now"](
        who,
        { pipeline: world.id, inputs: {}, version: 2 },
        request("v2"),
      )
    ).ok,
  ).toBe(true);
});

test("source_check retries up to 3 times and refuses mismatched commit for exact SHA", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: "${COMMIT}" }\n`;
  const world = await start(yaml);
  configureRepo(world.store, world.project, [REPO]);

  let tries = 0;
  const origLaunch = world.runner.launch;
  world.runner.launch = async (spec) => {
    const answer = await origLaunch(spec);
    if (spec.kind === "source_check") {
      tries++;
      if (tries < 3) {
        world.runner.end(spec.execution, { success: false, output: "flake" });
      } else {
        const other = "f".repeat(40);
        world.runner.say(spec.execution, JSON.stringify({ commit: other, onBranch: true }));
        world.runner.end(spec.execution, { success: true, output: "" });
      }
    }
    return answer;
  };

  expect(await world.now("mismatch")).toEqual({ ok: true, value: { checking: "page:mismatch" } });
  await drainChecks(world, world.services, "page:mismatch");
  expect(tries).toBe(3);
  expect(await world.get("page:mismatch")).toMatchObject({
    ok: true,
    value: { state: "refused", problem: expect.stringContaining("does not match") },
  });
});

test("a failed source check explains the missing branch", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: missing }\n`;
  const world = await start(yaml);
  configureRepo(world.store, world.project, [REPO]);
  const launch = world.runner.launch;
  world.runner.launch = async (spec) => {
    const answer = await launch(spec);
    if (spec.kind === "source_check") {
      world.runner.say(spec.execution, "fatal: couldn't find remote ref missing", "err");
      world.runner.end(spec.execution, { success: false });
    }
    return answer;
  };
  expect(await world.now("missing-ref")).toMatchObject({
    ok: true,
    value: { checking: "page:missing-ref" },
  });
  await drainChecks(world, world.services, "page:missing-ref");
  const result = await world.get("page:missing-ref");
  expect(result).toMatchObject({
    ok: true,
    value: { state: "refused", problem: "There is no such branch or tag in the repository." },
  });
});

test("a check waiting for disk space says why and clears it when it starts", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  configureRepo(world.store, world.project, [REPO]);
  let low = true;
  const launch = world.runner.launch;
  world.runner.launch = async (spec) =>
    low ? { admitted: false, why: "disk_full", again: true } : launch(spec);
  expect(await world.now("low-disk")).toMatchObject({
    ok: true,
    value: { checking: "page:low-disk" },
  });
  await world.services.starts.check("page:low-disk");
  expect(await world.get("page:low-disk")).toMatchObject({
    ok: true,
    value: {
      state: "checking",
      reason: "The disk is nearly full. No new steps start until there is room.",
    },
  });
  low = false;
  await world.services.starts.check("page:low-disk");
  expect(await world.get("page:low-disk")).toEqual({ ok: true, value: { state: "checking" } });
});

test("a check waiting for the outside address says what to do", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  configureRepo(world.store, world.project, [REPO]);
  world.runner.launch = async () => {
    throw new Error(
      "Runvo doesn't know this computer's outside address yet. Run ./start again or enter it.",
    );
  };
  expect(await world.now("no-address")).toMatchObject({
    ok: true,
    value: { checking: "page:no-address" },
  });
  await world.services.starts.check("page:no-address");
  expect(await world.get("page:no-address")).toMatchObject({
    ok: true,
    value: {
      state: "checking",
      reason:
        "Runvo doesn't know this computer's outside address yet. Run ./start again or enter it.",
    },
  });
});

test("mismatching execution id returned by runner locks the app and refuses start", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  configureRepo(world.store, world.project, [REPO]);

  world.runner.launch = async () => ({
    admitted: true,
    facts: {
      execution: "other-exec" as ExecutionId,
      state: "over",
      log: "lost",
      result: "lost",
      spool: "lost",
      cleaned: true,
    },
  });

  expect(await world.now("other-exec")).toEqual({
    ok: true,
    value: { checking: "page:other-exec" },
  });
  await drainChecks(world, world.services, "page:other-exec");
  expect(world.services.system.locked()).toContain("another execution");
  expect(await world.get("page:other-exec")).toMatchObject({
    ok: true,
    value: { state: "refused" },
  });
});

test("project.trusted_repos get/set validates HTTPS owner/name and deduplicates", async () => {
  const world = await start(pipeline(script("one")));
  expect(
    await world.services.projects["project.trusted_repos.get"](
      who,
      { project: world.project },
      request("g0"),
    ),
  ).toEqual({ ok: true, value: { repos: [] } });
  expect(
    (
      await world.services.projects["project.trusted_repos.set"](
        who,
        { project: world.project, repos: ["http://github.com/a/b"] },
        request("s1"),
      )
    ).ok,
  ).toBe(false);
  expect(
    (
      await world.services.projects["project.trusted_repos.set"](
        who,
        { project: world.project, repos: ["https://github.com/only-owner"] },
        request("s2"),
      )
    ).ok,
  ).toBe(false);
  const okSet = await world.services.projects["project.trusted_repos.set"](
    who,
    { project: world.project, repos: ["https://git.example/a/b", "https://git.example/a/b"] },
    request("s3"),
  );
  expect(okSet).toEqual({ ok: true, value: { repos: ["https://git.example/a/b"] } });
  expect(
    await world.services.projects["project.trusted_repos.get"](
      who,
      { project: world.project },
      request("g1"),
    ),
  ).toEqual({ ok: true, value: { repos: ["https://git.example/a/b"] } });
});

test("restart_run on a checked pipeline returns checking id instead of not_found", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  configureRepo(world.store, world.project, [REPO]);

  const origLaunch = world.runner.launch;
  world.runner.launch = async (spec) => {
    const answer = await origLaunch(spec);
    if (spec.kind === "source_check") {
      world.runner.say(spec.execution, JSON.stringify({ commit: COMMIT, onBranch: true }));
      world.runner.end(spec.execution, { success: true, output: "" });
    } else if (spec.kind === "checkout") {
      world.runner.end(spec.execution, { success: true, output: "" });
    }
    return answer;
  };

  expect(await world.now("r1")).toEqual({ ok: true, value: { checking: "page:r1" } });
  await drainChecks(world, world.services, "page:r1");
  const run = world.runs()[0];
  expect(run).toBeTruthy();
  if (!run) return;
  // Mark run succeeded so restart_run is allowed.
  world.store.change((tx) =>
    tx
      .table("runs")
      .replace(run, { ...run, state: "succeeded", facts: { ...run.facts, state: "succeeded" } }),
  );
  const pressed = await world.services.runs["run.press"](
    who,
    { id: run.id, button: "restart_run", basis: String(run.facts.basis) },
    request("again1"),
  );
  expect(pressed.ok).toBe(true);
  if (pressed.ok) expect(pressed.value.checking).toBe("again:again1");
  const list = world.services.starts["start.waiting"];
  expect(await list(who, { restartOf: run.id }, request("restart list"))).toMatchObject({
    ok: true,
    value: { items: [{ id: "again:again1", restartOf: run.id }] },
  });
  await drainChecks(world, world.services, "again:again1");
  expect(
    await list(who, { restartOf: run.id, recent: true }, request("restart done")),
  ).toMatchObject({ ok: true, value: { items: [], recent: [{ run: expect.any(String) }] } });
});

test("repo start with concurrency skip checks key after checkout, refuses via start.get, and deletes checkout file", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\nconcurrency: { key: shared, on_conflict: skip }\n`;
  const world = await start(yaml);
  configureRepo(world.store, world.project, [REPO]);

  const origLaunch = world.runner.launch;
  world.runner.launch = async (spec) => {
    const answer = await origLaunch(spec);
    if (spec.kind === "source_check") {
      world.runner.say(spec.execution, JSON.stringify({ commit: COMMIT, onBranch: true }));
      world.runner.end(spec.execution, { success: true, output: "" });
    } else if (spec.kind === "checkout") {
      world.runner.end(spec.execution, { success: true, output: "" });
    }
    return answer;
  };

  expect(await world.now("first-repo")).toEqual({
    ok: true,
    value: { checking: "page:first-repo" },
  });
  await drainChecks(world, world.services, "page:first-repo");
  expect(world.runs()).toHaveLength(1);

  expect(await world.now("second-repo")).toEqual({
    ok: true,
    value: { checking: "page:second-repo" },
  });
  await drainChecks(world, world.services, "page:second-repo");
  expect(world.runs()).toHaveLength(1);
  expect(await world.get("page:second-repo")).toMatchObject({
    ok: true,
    value: { state: "refused", problem: expect.stringContaining("Skipped") },
  });
  const secondReq = world.store.read((tx) => tx.table("start_requests").get("page:second-repo"));
  expect(secondReq?.checkoutFile).toBeTruthy();
  expect(
    world.runner.asked.some(
      (a) =>
        a.request === "delete_files" &&
        JSON.stringify(a.what).includes(secondReq?.checkoutFile ?? ""),
    ),
  ).toBe(true);
});

test("the ordinary repository check creates a run linked to the idea only when it succeeds", async () => {
  const world = await start(
    `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`,
  );
  addOwner(world);
  configureRepo(world.store, world.project, [REPO]);
  const launch = world.runner.launch;
  world.runner.launch = async (spec) => {
    const answer = await launch(spec);
    if (spec.kind === "source_check")
      world.runner.say(spec.execution, JSON.stringify({ commit: COMMIT, onBranch: true }));
    if (spec.kind === "source_check" || spec.kind === "checkout")
      world.runner.end(spec.execution, { success: true, output: "" });
    return answer;
  };
  const knowledge = world.services.knowledge;
  const saved = await knowledge["knowledge.save"](
    who,
    {
      project: world.project,
      kind: "idea",
      entry: { title: "Check the cache", body: "Build the cache.", appliesWhen: "When rebuilding" },
    },
    request("save-idea"),
  );
  if (!saved.ok) throw new Error("Idea was not saved.");
  expect(
    await knowledge["knowledge.idea_start"](
      who,
      { id: saved.value.id, pipeline: world.id, version: 1, inputs: {} },
      request("build-it"),
    ),
  ).toEqual({
    ok: true,
    value: { checking: "idea:build-it" },
  });
  expect(world.runs()).toEqual([]);
  expect(
    await knowledge["knowledge.idea_start"](
      who,
      { id: saved.value.id, pipeline: world.id, version: 1, inputs: {}, confirmWaiting: false },
      request("build-it-again"),
    ),
  ).toMatchObject({ ok: false, problems: [{ code: "matching_start" }] });
  await drainChecks(world, world.services, "idea:build-it");
  const run = world.runs()[0];
  expect(run).toMatchObject({ commit: COMMIT, by: who.actor, trust: "trusted" });
  expect(
    await knowledge["knowledge.ideas"](who, { project: world.project }, request("board")),
  ).toMatchObject({
    ok: true,
    value: [{ id: saved.value.id, column: "building", runs: [{ id: run?.id }] }],
  });
});

test("a newer start replaces the older run once it is accepted, and one that is refused leaves it alone", async () => {
  const yaml =
    'version: 1\nname: Review\nworkspace: { connection: public, repo: "' +
    REPO +
    '", ref: main }\nconcurrency: { key: shared, on_conflict: cancel_previous }\nsteps:\n  - { id: approve, type: approval, message: Continue? }\n';
  const world = await start(yaml);
  addOwner(world);
  configureRepo(world.store, world.project, [REPO]);
  const launch = world.runner.launch;
  world.runner.launch = async (spec) => {
    const answer = await launch(spec);
    if (spec.kind === "source_check")
      world.runner.say(spec.execution, JSON.stringify({ commit: COMMIT, onBranch: true }));
    if (spec.kind === "source_check" || spec.kind === "checkout")
      world.runner.end(spec.execution, { success: true, output: "" });
    return answer;
  };
  await world.now("first");
  await drainChecks(world, world.services, "page:first");
  const first = world.runs()[0]?.id;
  if (!first) throw Error("The first checkout did not start a run.");
  const program = world.live();
  world.boot(program);
  expect(
    await world.pass(150, () =>
      world.facts(first).attempts.some(({ state }) => state === "waiting_input"),
    ),
  ).toBe(true);
  program.dead = true;
  expect(await world.now("second")).toMatchObject({ value: { checking: "page:second" } });
  expect(world.runs()).toHaveLength(1);
  const older = async (name: string) => {
    const answer = await world.services.runs["run.get"](who, { id: first }, request(name));
    if (!answer.ok) throw Error("The older run is missing.");
    return { state: answer.value.state, replaced: answer.value.replacedByStart };
  };
  // The question stays while the newer start is checked. Whoever acts on its answer sees that it no longer counts.
  expect(await older("checking")).toEqual({ state: "waiting", replaced: true });
  const trust = (repos: string[]) =>
    world.store.change((tx) => {
      const row = tx.table("settings").get(`trusted_repos:${world.project}`);
      if (!row) throw Error("The trusted repositories are missing.");
      tx.table("settings").replace(row, { ...row, value: repos });
    });
  trust([]);
  await drainChecks(world, world.services, "page:second");
  expect(await world.get("page:second")).toMatchObject({ value: { state: "refused" } });
  expect(await older("refused")).toEqual({ state: "waiting", replaced: undefined });
  trust([REPO]);
  await world.now("fourth");
  await world.now("third");
  await drainChecks(world, world.services, "page:third");
  await drainChecks(world, world.services, "page:fourth");
  expect(await world.get("page:fourth")).toMatchObject({
    value: { state: "refused", problem: "A newer start replaced this request." },
  });
  expect(await world.get("page:third")).toMatchObject({ value: { state: "started" } });
  expect(await older("replaced")).toEqual({ state: "stopped", replaced: true });
});

test("saving a normal start tells open pages before any check runs", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  const since = world.store.read((tx) => tx.events.last());
  await world.now();
  const events = world.store.read((tx) => tx.events.after(since, 10));
  expect(events).toContainEqual(
    expect.objectContaining({ is: "changed", data: { what: "triggers" } }),
  );
  expect(await world.get("page:one")).toEqual({ ok: true, value: { state: "checking" } });
});

test("a failed check is visible from another page and then expires", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  await world.now();
  await world.services.starts.check("page:one");
  const list = () =>
    world.services.starts["start.waiting"](
      who,
      { pipeline: world.id, recent: true },
      request("other page"),
    );
  expect(await list()).toMatchObject({
    ok: true,
    value: { items: [], recent: [{ id: "page:one", problem: expect.stringContaining("trusted") }] },
  });
  world.clock.pass(5 * 60_000);
  expect(await list()).toEqual({ ok: true, value: { items: [], recent: [] } });
});

test("waiting starts show their reason and age without revealing inputs to a key", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  configureRepo(world.store, world.project, [REPO]);
  addOwner(world);
  const key = {
    caller: {
      ...who,
      entry: "cli" as const,
      key: { id: "read-mine", name: "Read mine", may: "read" as const, projects: [] },
    },
  };
  const list = world.services.starts["start.waiting"];
  const at = world.clock.now();
  await world.now();
  world.clock.pass(1700);
  world.runner.launch = async () => ({ admitted: false, why: "disk_full", again: true });
  await world.services.starts.check("page:one");
  expect(await list(who, { pipeline: world.id }, request("pipeline"))).toMatchObject({
    ok: true,
    value: {
      items: [
        {
          id: "page:one",
          pipeline: world.id,
          startedBy: expect.any(String),
          at,
          since: world.clock.now(),
          reason: expect.stringContaining("disk"),
        },
      ],
    },
  });
  const waiting = await list(who, { project: world.project }, request("project"));
  expect(waiting.ok && waiting.value.items[0]).not.toHaveProperty("inputs");
  expect(await list(key.caller, {}, request("key"))).toEqual({ ok: true, value: { items: [] } });
});

test.each(["request limit", "disk"])("Stop wakes one check that waits for %s", async (reason) => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  addOwner(world);
  configureRepo(world.store, world.project, [REPO]);
  await world.now("first");
  await world.now("second");
  const first = "page:first";
  const second = "page:second";
  if (reason === "request limit") {
    world.store.change((tx) => {
      const row = tx.table("start_requests").get(first);
      if (row)
        tx.table("start_requests").replace(row, {
          ...row,
          limitedUntil: world.clock.now() + 60_000,
        });
    });
  } else world.runner.launch = async () => ({ admitted: false, why: "disk_full", again: true });
  world.store.change((tx) => {
    let taken = tx.jobs.take(world.clock.now(), 60);
    while (taken) {
      tx.jobs.done(taken.id, taken.lease);
      taken = tx.jobs.take(world.clock.now(), 60);
    }
  });
  await world.services.starts.check(first);
  expect(await world.get(first)).toMatchObject({
    ok: true,
    value: { state: "checking", reason: expect.stringContaining(reason) },
  });
  const stop = world.services.starts["start.stop"];
  const released = Promise.withResolvers<void>();
  const stopping = Promise.withResolvers<void>();
  const backendStop = world.runner.stop;
  world.runner.stop = async (...args) => {
    stopping.resolve();
    await released.promise;
    return backendStop(...args);
  };
  const pressed = performance.now();
  expect(await stop(who, { id: first }, request("stop"))).toMatchObject({ ok: true });
  const worker = world.services.runs.work();
  try {
    await stopping.promise;
    expect(await world.get(first)).toMatchObject({
      ok: true,
      value: { state: "refused", problem: expect.stringMatching(/^Stopped by /) },
    });
    expect(performance.now() - pressed).toBeLessThan(2_000);
    expect(await world.get(second)).toEqual({ ok: true, value: { state: "checking" } });
    await world.services.system["system.stop_everything"](who, {}, request("stop all"));
    const status = () => world.services.system["system.status"](who, {}, request("status"));
    expect(await status()).toMatchObject({ ok: true, value: { stopping: { done: false } } });
    released.resolve();
    expect(await world.pass(12, () => world.requests().every((row) => !row.checkExecution))).toBe(
      true,
    );
    expect(await status()).toMatchObject({ ok: true, value: { stopping: { done: true } } });
  } finally {
    released.resolve();
    await worker.stop();
  }
});

test("a key can start a check and sees only starts in its current scope", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  addOwner(world);
  const caller = {
    ...who,
    entry: "cli" as const,
    key: {
      id: "program",
      name: "Deploy",
      may: "read_and_run" as const,
      projects: [world.project],
      pipelines: [world.id],
    },
  };
  const ask = world.services.door.handle;
  const visitor = { caller, listener: "private" as const, address: "https://runvo.example" };
  const started = await ask(
    visitor,
    "start.now",
    { pipeline: world.id, inputs: {} },
    request("key-start"),
  );
  expect(started).toMatchObject({ ok: true, value: { checking: expect.any(String) } });
  expect(await ask(visitor, "start.waiting", {})).toMatchObject({
    ok: true,
    value: { items: [{ startedBy: "Key Deploy" }] },
  });
  const scopedOut = { ...visitor, caller: { ...caller, key: { ...caller.key, pipelines: [] } } };
  expect(await ask(scopedOut, "start.waiting", { project: world.project })).toEqual({
    ok: true,
    value: { items: [] },
  });
  expect(await ask(scopedOut, "start.waiting", { pipeline: world.id })).toMatchObject({
    ok: false,
    problems: [{ code: "not_found" }],
  });
  expect(
    await ask(scopedOut, "start.waiting", { pipeline: world.id, restartOf: undefined }),
  ).toMatchObject({ ok: false, problems: [{ code: "not_found" }] });
  if (!started.ok || !started.value.checking) throw new Error("No waiting start.");
  expect(
    await ask(visitor, "start.stop", { id: started.value.checking }, request("stop-key")),
  ).toMatchObject({ ok: false, problems: [{ code: "not_allowed" }] });
});

test("Start and Restart find matching inputs with defaults and still allow another start", async () => {
  const yaml = `${pipeline(script("one"))}inputs:\n  branch: { type: string, default: main }\n`;
  const world = await start(yaml);
  const original = await world.now("original");
  if (!original.ok || !original.value.run) throw new Error("No original run.");
  const version = await world.services.pipelines["pipeline.save"](
    who,
    {
      id: world.id,
      project: world.project,
      basedOn: 1,
      yaml: `${yaml}workspace: { connection: public, repo: "${REPO}", ref: main }\n`,
    },
    request("new workspace"),
  );
  expect(version.ok).toBe(true);
  const [run] = world.runs();
  if (!run) throw new Error("No run to restart.");
  world.store.change((tx) =>
    tx.table("runs").replace(run, {
      ...run,
      state: "succeeded",
      facts: { ...run.facts, state: "succeeded" },
    }),
  );
  const begin = (name: string, confirmWaiting: boolean, inputs = {}) =>
    world.services.starts["start.now"](
      who,
      { pipeline: world.id, inputs, confirmWaiting },
      request(name),
    );
  const restart = (confirmWaiting: boolean) =>
    world.services.runs["run.press"](
      who,
      { id: run.id, button: "restart_run", basis: String(run.facts.basis), confirmWaiting },
      request("restart"),
    );
  const warning = { ok: false, problems: [{ code: "matching_start" }] };
  const [first, second] = await Promise.all([begin("waiting", false), begin("another", false)]);
  expect(first).toEqual({ ok: true, value: { checking: "page:waiting" } });
  expect(second).toMatchObject(warning);
  expect(await restart(false)).toMatchObject(warning);
  expect(world.requests().map(({ id }) => id)).not.toContain("page:another");
  expect(await begin("different", false, { branch: "other" })).toMatchObject({ ok: true });
  expect(await restart(true)).toMatchObject({ ok: true, value: { id: expect.any(String) } });
  expect(await begin("another", true)).toEqual({ ok: true, value: { checking: "page:another" } });
  expect(await begin("another", false)).toEqual({ ok: true, value: { checking: "page:another" } });
});

test("a key and the main agent cannot see a restart of a private run", async () => {
  const world = await start(pipeline(script("one")));
  const original = await world.now();
  if (!original.ok || !original.value.run) throw new Error("No run to restart.");
  const id = original.value.run;
  const saved = await world.services.pipelines["pipeline.save"](
    who,
    {
      id: world.id,
      project: world.project,
      basedOn: 1,
      yaml: `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`,
    },
    request("workspace"),
  );
  expect(saved.ok).toBe(true);
  const [run] = world.runs();
  if (!run) throw new Error("No run to change.");
  world.store.change((tx) =>
    tx.table("runs").replace(run, {
      ...run,
      trust: "run_as_trusted",
      state: "succeeded",
      facts: { ...run.facts, state: "succeeded" },
    }),
  );
  await world.now("waiting");
  // A restart keeps the original version, so give this fixture its checked version.
  world.store.change((tx) => {
    const row = tx.table("start_requests").get("page:waiting");
    if (!row) throw new Error("No waiting start.");
    tx.table("start_requests").replace(row, { ...row, restartOf: id });
  });
  const list = world.services.starts["start.waiting"];
  expect(await list(who, {}, request("owner"))).toMatchObject({
    ok: true,
    value: { items: [{ restartOf: id }] },
  });
  const key = {
    ...who,
    entry: "cli" as const,
    key: {
      id: "key",
      name: "Automation",
      may: "use_everything" as const,
      projects: "all" as const,
    },
  };
  const agent = { ...who, entry: "main_agent" as const };
  for (const caller of [key, agent])
    expect(await list(caller, {}, request(caller.entry))).toEqual({
      ok: true,
      value: { items: [] },
    });
});

test("a review-only code check is not a start and cannot be stopped as one", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  await world.now("review");
  const id = "page:review";
  world.store.change((tx) => {
    const row = tx.table("start_requests").get(id);
    if (!row) throw new Error("No check to change.");
    tx.table("start_requests").replace(row, {
      ...row,
      textReview: true,
      textCheck: { key: "review" },
    });
  });
  expect(await world.services.starts["start.waiting"](who, {}, request("list"))).toEqual({
    ok: true,
    value: { items: [] },
  });
  expect(
    await world.services.starts["start.stop"](who, { id }, request("stop review")),
  ).toMatchObject({
    ok: false,
    problems: [{ code: "not_found" }],
  });
  expect(
    await world.services.starts["start.now"](
      who,
      {
        pipeline: world.id,
        inputs: {},
        confirmWaiting: false,
      },
      request("a real start"),
    ),
  ).toMatchObject({ ok: true, value: { checking: expect.any(String) } });
});

test("a runner reply that arrives after Stop leaves the server unlocked", async () => {
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: main }\n`;
  const world = await start(yaml);
  addOwner(world);
  configureRepo(world.store, world.project, [REPO]);
  const sent = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  world.runner.launch = async ({ execution }) => {
    sent.resolve();
    await reply.promise;
    return {
      admitted: true,
      facts: {
        execution,
        state: "over",
        cleaned: true,
        log: "lost",
        result: "lost",
        spool: "lost",
      },
    };
  };
  const id = "page:one";
  await world.now();
  const slow = world.services.starts.check(id);
  await sent.promise;
  try {
    expect(await world.services.starts["start.stop"](who, { id }, request("stop"))).toEqual({
      ok: true,
      value: null,
    });
    await world.services.starts.check(id);
  } finally {
    reply.resolve();
    await slow;
  }
  expect(world.services.system.locked()).toBeUndefined();
  expect(await world.get(id)).toMatchObject({ ok: true, value: { state: "refused" } });
  expect(world.runs()).toHaveLength(0);
});
