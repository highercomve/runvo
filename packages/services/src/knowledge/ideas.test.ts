import { expect, test } from "bun:test";
import { id, type Result } from "@runvo/core";
import { fakeVault } from "@runvo/fakes";
import { story } from "../agents/story.test";
import {
  addOwner,
  agent,
  makeWorld,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "../runs/world.test";
import { knowledgeCall } from "./tools";

function take<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.value;
}

test("only the owner starts an approved idea, and its run and answer stay with it", async () => {
  const world = makeWorld();
  addOwner(world);
  const program = world.live();
  const target = await savePipeline(
    program,
    `${pipeline(script("build"))}inputs: {title: {type: string}}\n`,
  );
  const services = program.services;
  const knowledge = services.knowledge;
  const project = world.store.read((tx) => tx.table("pipelines").get(target)?.project);
  if (!project) throw new Error("Missing project");
  const entry = {
    title: "Cache packages",
    appliesWhen: "When building",
    body: "Keep the package cache.",
  };
  const idea = take(
    await knowledge["knowledge.save"](who, { project, kind: "idea", entry }, request("save")),
  );
  take(
    await knowledge["knowledge.save"](
      who,
      { project, kind: "lesson", entry: { ...entry, title: "Not an idea" } },
      request("lesson"),
    ),
  );
  const board = async () =>
    take(await knowledge["knowledge.ideas"](who, { project }, request("board")));
  expect((await board()).map(({ column, title }) => [column, title])).toEqual([
    ["approved", "Cache packages"],
  ]);
  expect(
    take(await knowledge["knowledge.ideas"](who, { project: null }, request("global"))),
  ).toEqual([]);
  const start = { id: idea.id, pipeline: target, version: 1, inputs: { title: "A changed title" } };
  expect(
    await services.door.handle(
      { caller: who, listener: "local", address: "local" },
      "knowledge.idea_start",
      start,
      request("unsigned"),
    ),
  ).toMatchObject({ ok: false });
  expect(
    await knowledge["knowledge.idea_start"](
      { ...who, key: { id: "test", name: "Test", may: "read_and_run", projects: "all" } },
      start,
      request("key"),
    ),
  ).toMatchObject({ ok: false });
  expect(
    await knowledge["knowledge.idea_start"](
      { actor: { service: "main_agent", id: "agent" }, entry: "main_agent" },
      start,
      request("agent"),
    ),
  ).toMatchObject({ ok: false });
  expect(world.store.read((tx) => tx.table("runs").find())).toHaveLength(0);
  const started = take(await knowledge["knowledge.idea_start"](who, start, request("start")));
  const run = id<"run">().parse(started.run);
  expect(take(await knowledge["knowledge.idea_start"](who, start, request("start")))).toEqual(
    started,
  );
  expect(world.store.read((tx) => tx.table("runs").get(run))).toMatchObject({
    by: who.actor,
    facts: { inputs: start.inputs },
  });
  expect(await board()).toMatchObject([
    { column: "building", runs: [{ id: run, removed: false }] },
  ]);
  const pull = "https://github.com/runvo/runvo/pull/40";
  const link = (change: string) =>
    knowledge["knowledge.idea_link"](who, { id: idea.id, run, change }, request(change));
  for (const address of [
    "javascript:alert(1)",
    "https://github.com.example.org/runvo/runvo/pull/40",
    "https://example.org/runvo/runvo/pull/40",
    "https://user@github.com/runvo/runvo/pull/40",
    `${pull}?next=x`,
  ])
    expect(await link(address)).toMatchObject({ ok: false });
  take(await link(pull));
  expect(await board()).toMatchObject([{ runs: [{ changes: [{ url: pull, merged: false }] }] }]);
  const mark = (done: boolean) =>
    knowledge["knowledge.idea_done"](who, { id: idea.id, done }, request(String(done)));
  take(await mark(true));
  expect(await board()).toMatchObject([{ column: "done", doneAt: world.clock.now() }]);
  take(
    await knowledge["knowledge.idea_answer"](
      who,
      { id: idea.id, verdict: "yes", sentence: "The cache made builds faster." },
      request("answer"),
    ),
  );
  take(await mark(false));
  expect(await board()).toMatchObject([{ column: "building" }]);
  world.store.change((tx) => tx.table("runs").remove(run));
  expect(await board()).toMatchObject([
    { column: "building", runs: [{ id: run, removed: true, changes: [{ url: pull }] }] },
  ]);
  const detail = take(await knowledge["knowledge.get"](who, { id: idea.id }, request("detail")));
  expect(detail.ideaAnswers).toMatchObject([
    { verdict: "yes", sentence: "The cache made builds faster." },
  ]);
  expect(
    world.store
      .read((tx) => tx.table("audit").find({ about: idea.id }))
      .map(({ action }) => action),
  ).toEqual(
    expect.arrayContaining([
      "knowledge.idea_start",
      "knowledge.idea_link",
      "knowledge.idea_done",
      "knowledge.idea_answer",
    ]),
  );
});

test("publishing any step's output and a split artifact connects both requests and keeps them when files are deleted", async () => {
  const pull = "https://github.com/runvo/runvo/pull/7";
  const merge = "https://gitlab.com/runvo/runvo/-/merge_requests/8";
  const file = id<"file">().parse("01900000-0000-7000-8000-000000000001");
  const world = makeWorld(
    (step) => ({
      success: true,
      output: step === "first" ? JSON.stringify({ pull_request: pull }) : "Finished",
    }),
    (runner) => ({
      async collect(execution) {
        const found = await runner.collect(execution);
        return found.ok && found.value.output === "Finished"
          ? {
              ok: true,
              value: {
                ...found.value,
                artifacts: [{ id: file, name: "change.txt", size: merge.length }],
              },
            }
          : found;
      },
      async *read_artifact() {
        yield Buffer.from(merge.slice(0, 12)).toString("base64");
        yield Buffer.from(merge.slice(12)).toString("base64");
      },
    }),
  );
  addOwner(world);
  const program = world.live();
  const { knowledge, runs } = program.services;
  const target = await savePipeline(program, pipeline(script("first"), script("second")));
  const idea = take(
    await knowledge["knowledge.save"](
      who,
      {
        project: null,
        kind: "idea",
        entry: { title: "Split work", body: "Build and review.", appliesWhen: "When building" },
      },
      request("global-idea"),
    ),
  );
  world.boot(program);
  const run = id<"run">().parse(
    take(
      await knowledge["knowledge.idea_start"](
        who,
        { id: idea.id, pipeline: target, version: 1, inputs: {} },
        request("start"),
      ),
    ).run,
  );
  expect(await world.pass(130, () => world.facts(run).state === "succeeded")).toBe(true);
  expect(take(await runs["run.get"](who, { id: run }, request("run"))).idea).toEqual({
    id: idea.id,
    project: null,
  });
  const board = async () =>
    take(await knowledge["knowledge.ideas"](who, { project: null }, request("ideas")));
  expect.soft(await board()).toMatchObject([
    {
      column: "building",
      runs: [{ state: "succeeded", removed: false, changes: [{ url: pull }, { url: merge }] }],
    },
  ]);
  const manual = "https://github.com/runvo/runvo/pull/10";
  const corrected = "https://github.com/runvo/runvo/pull/11";
  take(
    await knowledge["knowledge.idea_link"](
      who,
      { id: idea.id, run, change: manual },
      request("paste"),
    ),
  );
  expect((await board())[0]?.runs[0]?.changes.map(({ url }) => url)).toEqual([pull, merge, manual]);
  const edit = (change: string) =>
    knowledge["knowledge.idea_link"](
      who,
      { id: idea.id, run, published: pull, change },
      request("correct"),
    );
  take(await edit(corrected));
  expect((await board())[0]?.runs[0]?.changes.map(({ url }) => url)).toEqual([
    corrected,
    merge,
    manual,
  ]);
  take(await edit(""));
  const freed = (spaceFreedAt?: number) =>
    world.store.change((tx) => {
      const row = tx.table("runs").get(run);
      if (row) tx.table("runs").replace(row, { ...row, spaceFreedAt });
    });
  freed(world.clock.now());
  expect((await board())[0]?.runs[0]?.removed).toBe(true);
  freed();
  expect((await board())[0]?.runs[0]?.removed).toBe(false);
  world.store.change((tx) => {
    const artifact = tx.table("artifacts").get(file);
    if (!artifact) throw new Error("Missing saved file");
    tx.table("artifacts").replace(artifact, {
      ...artifact,
      removedAt: world.clock.now(),
      deleted: true,
    });
  });
  expect(await board()).toMatchObject([
    { runs: [{ removed: true, changes: [{ url: pull }, { url: merge }, { url: manual }] }] },
  ]);
});

test("cleanup of a file that could not be collected does not mark its idea run as removed", async () => {
  const file = id<"file">().parse("01900000-0000-7000-8000-000000000002");
  const world = makeWorld(
    () => ({ success: true, output: "" }),
    (runner) => ({
      async collect(execution) {
        const found = await runner.collect(execution);
        return found.ok
          ? {
              ok: true,
              value: { ...found.value, artifacts: [{ id: file, name: "report.txt", size: 5 }] },
            }
          : found;
      },
      async *read_artifact() {
        yield Buffer.from("short", "utf8").subarray(0, 2).toString("base64");
      },
    }),
  );
  addOwner(world);
  const program = world.live();
  const { knowledge } = program.services;
  const target = await savePipeline(program, pipeline(script("build")));
  const entry = {
    title: "Make a report",
    body: "Summarize the run.",
    appliesWhen: "After a build",
  };
  const idea = take(
    await knowledge["knowledge.save"](who, { project: null, kind: "idea", entry }, request("idea")),
  );
  world.boot(program);
  const run = id<"run">().parse(
    take(
      await knowledge["knowledge.idea_start"](
        who,
        { id: idea.id, pipeline: target, version: 1, inputs: {} },
        request("start"),
      ),
    ).run,
  );
  expect(
    await world.pass(
      130,
      () =>
        world.facts(run).state === "failed" &&
        !!world.store.read((tx) => tx.table("artifacts").get(file)?.deleted),
    ),
  ).toBe(true);
  expect(
    take(await knowledge["knowledge.ideas"](who, { project: null }, request("board"))),
  ).toMatchObject([{ runs: [{ state: "failed", removed: false }] }]);
});

test("idea answers and decoded request links cannot contain a saved fixture credential", async () => {
  const value = "example-fixture-value";
  const pull = "https://github.com/runvo/runvo/pull/17";
  const encoded = `"https://github.com/\\u0065${value.slice(1)}/repo/pull/8"`;
  const world = makeWorld(
    (step) => ({ success: true, output: step === "build" ? encoded : pull }),
    undefined,
    fakeVault(),
  );
  addOwner(world);
  const program = world.live();
  const { connections, knowledge } = program.services;
  take(await connections["secret.save"](who, { name: "FIXTURE", value }, request("credential")));
  const target = await savePipeline(
    program,
    pipeline(script("build", "    secrets: [FIXTURE]\n"), script("review")),
  );
  const entry = {
    title: "Build a feature",
    body: "Publish a request.",
    appliesWhen: "When building",
  };
  const idea = take(
    await knowledge["knowledge.save"](who, { project: null, kind: "idea", entry }, request("idea")),
  );
  world.boot(program);
  const run = id<"run">().parse(
    take(
      await knowledge["knowledge.idea_start"](
        who,
        { id: idea.id, pipeline: target, version: 1, inputs: {} },
        request("start"),
      ),
    ).run,
  );
  expect(await world.pass(130, () => world.facts(run).state === "succeeded")).toBe(true);
  expect
    .soft(take(await knowledge["knowledge.ideas"](who, { project: null }, request("board"))))
    .toMatchObject([{ runs: [{ changes: [{ url: pull }] }] }]);
  take(await knowledge["knowledge.idea_done"](who, { id: idea.id, done: true }, request("done")));
  expect(
    await knowledge["knowledge.idea_answer"](
      who,
      { id: idea.id, verdict: "yes", sentence: `It used ${value}.` },
      request("answer"),
    ),
  ).toMatchObject({ ok: false });
});

test("agent suggestions show their sources and reason and go through the existing approval and rejection flow", async () => {
  const s = await story([agent("one", "    knowledge: suggest\n")], {
    think: () => ({ asks: ["Wait?"] }),
  });
  await s.becomes("waiting_input");
  const call = (tool: "remember" | "read_knowledge", args: object, number: string) =>
    s.world.store.change((tx) => {
      const run = tx.table("runs").get(s.run);
      const row = tx.table("executions").find({ run: s.run })[0];
      const attempt = run?.facts.attempts.at(-1);
      if (!run || !row || !attempt) throw new Error("The reviewing agent did not start.");
      return knowledgeCall(
        tx,
        s.world.clock,
        { id: number.repeat(64), tool, args },
        row,
        run,
        attempt,
        () => false,
      );
    });
  const note = {
    title: "Use a cache",
    body: "Keep the package files.",
    kind: "idea",
    applies_when: "When building",
    reason: "Most builds download the same files.",
    sources: [{ kind: "link", ref: "https://example.com/cache" }],
  };
  expect(call("remember", note, "a").sent).toBe(true);
  expect(call("remember", { ...note, title: "Different fix", sources: [] }, "b").sent).toBe(true);
  const knowledge = s.services().knowledge;
  const project = s.world.store.read((tx) => tx.table("runs").get(s.run)?.project);
  if (!project) throw new Error("Missing project");
  const board = async () => take(await knowledge["knowledge.ideas"](who, { project }, s.next()));
  const found = (await board()).find(({ title }) => title === note.title);
  const other = (await board()).find(({ title }) => title === "Different fix");
  if (!found || !other) throw new Error("Missing suggestions");
  expect(found).toMatchObject({
    column: "suggested",
    suggestionReason: note.reason,
    sources: note.sources,
    runs: [],
  });
  const pipeline = s.world.store.read((tx) => tx.table("runs").get(s.run)?.pipeline);
  if (!pipeline) throw new Error("Missing pipeline");
  expect(
    await knowledge["knowledge.idea_start"](
      who,
      { id: found.id, pipeline, version: 1, inputs: {} },
      s.next(),
    ),
  ).toMatchObject({ ok: false });
  take(
    await knowledge["knowledge.decide"](
      who,
      {
        items: [{ id: found.id, version: 1 }],
        decision: "approve",
        edit: {
          title: note.title,
          body: "Keep verified packages.",
          appliesWhen: note.applies_when,
        },
      },
      s.next(),
    ),
  );
  take(
    await knowledge["knowledge.decide"](
      who,
      { items: [{ id: other.id, version: 1 }], decision: "reject", reason: "Too much upkeep." },
      s.next(),
    ),
  );
  expect(await board()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: found.id,
        column: "approved",
        body: "Keep verified packages.",
        runs: [],
      }),
      expect.objectContaining({
        id: other.id,
        column: "rejected",
        reason: "Too much upkeep.",
        runs: [],
      }),
    ]),
  );
  expect(s.world.store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  take(await knowledge["knowledge.idea_done"](who, { id: found.id, done: true }, s.next()));
  take(
    await knowledge["knowledge.idea_answer"](
      who,
      { id: found.id, verdict: "no", sentence: "Setup took longer." },
      s.next(),
    ),
  );
  const history = call("read_knowledge", { entry: found.id, section: "history" }, "c");
  expect(history.sent).toBe(true);
  expect(JSON.parse(history.text.slice(history.text.indexOf("\n") + 1)).history).toContainEqual(
    expect.objectContaining({ verdict: "no", sentence: "Setup took longer." }),
  );
});

test.each(["github", "gitlab"] as const)(
  "a signed %s merge suggests Done without opening the provider",
  async (provider) => {
    const vault = fakeVault();
    const world = makeWorld(undefined, undefined, vault);
    addOwner(world);
    const program = world.live();
    const { knowledge, triggers } = program.services;
    const target = await savePipeline(program, pipeline(script("build")));
    const project = world.store.read((tx) => tx.table("pipelines").get(target)?.project);
    if (!project) throw new Error("Missing project");
    const idea = take(
      await knowledge["knowledge.save"](
        who,
        {
          project,
          kind: "idea",
          entry: { title: "Use a cache", body: "Keep packages.", appliesWhen: "When building" },
        },
        request("save"),
      ),
    );
    const started = take(
      await knowledge["knowledge.idea_start"](
        who,
        { pipeline: target, version: 1, id: idea.id, inputs: {} },
        request("start"),
      ),
    );
    const run = id<"run">().parse(started.run);
    const address = `https://${provider}.com`;
    const repo = `${address}/team/site${provider === "github" ? ".git" : ""}`;
    const pull = `${address}/${provider === "github" ? "Team/Site" : "team/site"}/${provider === "github" ? "pull" : "-/merge_requests"}/9`;
    take(
      await knowledge["knowledge.idea_link"](
        who,
        { id: idea.id, run, change: pull.replace("https:", "http:") },
        request("link"),
      ),
    );
    const trigger = id<"trigger">().parse(world.clock.newId());
    const connection = id<"secret">().parse(world.clock.newId());
    const proof = world.clock.secret();
    world.store.change((tx) => {
      tx.table("connections").add({
        id: connection,
        kind: provider,
        name: "Provider",
        address,
        version: 1,
        on: true,
        sealed: vault.seal(world.clock.secret(), connection, 1),
        old: [],
        createdAt: world.clock.now(),
        createdBy: who.actor,
      });
      tx.table("triggers").add({
        id: trigger,
        project,
        pipeline: target,
        kind: provider,
        on: true,
        by: who.actor,
        settings: { repository: "team/site", connection: "Provider" },
        githubRevision: 1,
        httpProof: { version: 1, sealed: vault.seal(proof, trigger, 1) },
      });
    });
    const sender = { id: 1, login: "owner", username: "owner" };
    const at = new Date(world.clock.now()).toISOString();
    const deliver = (merged: boolean, delivery: string, valid: boolean) => {
      const headers =
        provider === "github"
          ? { "x-github-event": "pull_request", "x-github-delivery": delivery }
          : { "x-gitlab-event": "Merge Request Hook", "webhook-id": delivery };
      const body =
        provider === "github"
          ? {
              action: "closed",
              repository: { id: 5, full_name: "team/site", html_url: repo },
              sender,
              pull_request: {
                id: 10,
                number: 9,
                html_url: pull,
                user: sender,
                title: "Cache",
                body: "",
                updated_at: at,
                merged,
                head: { ref: "change", sha: "a".repeat(40), repo: { id: 5 } },
              },
            }
          : {
              object_kind: "merge_request",
              project: { id: 5, path_with_namespace: "team/site", web_url: repo },
              user: sender,
              object_attributes: {
                id: 10,
                iid: 9,
                title: "Cache",
                description: "",
                author_id: 1,
                updated_at: at,
                url: pull,
                source_branch: "change",
                source_project_id: 5,
                action: merged ? "merge" : "close",
              },
            };
      return triggers.repository(
        provider,
        trigger,
        headers,
        new TextEncoder().encode(JSON.stringify(body)),
        (secret) => valid && secret === proof,
      );
    };

    const board = async () =>
      take(await knowledge["knowledge.ideas"](who, { project }, request("board")));
    expect(await deliver(true, "unsigned", false)).toBeUndefined();
    expect(await deliver(false, "closed", true)).toBeDefined();
    expect(await board()).toMatchObject([
      {
        column: "building",
        runs: [{ changes: [{ url: pull.replace("https:", "http:"), merged: false }] }],
      },
    ]);
    expect(await deliver(true, "merged", true)).toBeDefined();
    expect(await board()).toMatchObject([
      {
        column: "building",
        runs: [{ changes: [{ url: pull.replace("https:", "http:"), merged: true }] }],
      },
    ]);
    expect(world.store.read((tx) => tx.table("runs").find())).toHaveLength(1);
  },
);
