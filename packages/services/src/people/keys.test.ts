import { expect, test } from "bun:test";
import type { Operations } from "@runvo/api";
import {
  type Action,
  type PipelineId,
  type ProjectId,
  pipelineText,
  type RequestId,
  type Result,
  type RunId,
  runRules,
  type UserId,
} from "@runvo/core";
import { fakeClock, fakeStore } from "@runvo/fakes";
import { given, type Ports } from "@runvo/ports";
import { makeServices } from "..";
import type { Visitor } from "../interfaces";

const req = (n: number) => `01890000-0000-7000-8000-0000000000${10 + n}` as RequestId;

async function setup() {
  const clock = fakeClock();
  const store = fakeStore();
  const services = makeServices({ store, clock } as Partial<Ports> as Ports);
  const code = services.people.setUpCode() ?? "";
  const opened = await services.people.open(
    { code, name: "Owner", password: "a long password" },
    "local",
    "1.1.1.1",
  );
  if (!opened.ok) throw new Error("failed to set up owner");
  const owner = store.read((tx) => tx.table("users").find()[0]?.id) as UserId;
  const page: Visitor = {
    caller: { actor: { user: owner }, entry: "app" },
    listener: "local",
    address: "1.1.1.1",
    session: opened.value.cookie,
  };
  return { clock, store, services, door: services.door, people: services.people, owner, page };
}

test("keys store only a hash, start with runvo_, track lastUsed, and revoke immediately", async () => {
  const { clock, store, door, people, page } = await setup();
  const made = await door.handle(
    page,
    "person.make_key",
    { name: "Laptop", may: "read", projects: "all" },
    req(1),
  );
  expect(made.ok).toBe(true);
  if (!made.ok) return;
  expect(made.value.key.startsWith("runvo_")).toBe(true);
  expect(made.value.view.lastUsed).toBeUndefined();

  // The key itself is saved nowhere, and a repeat of the request doesn't show it again.
  expect(JSON.stringify(store.everything())).not.toContain(made.value.key);
  expect(
    await door.handle(
      page,
      "person.make_key",
      { name: "Laptop", may: "read", projects: "all" },
      req(1),
    ),
  ).toMatchObject({ ok: false, problems: [{ code: "changed_meanwhile" }] });
  const rows = store.read((tx) => tx.table("api_keys").find());
  expect(rows).toHaveLength(1);

  const auth = people.callerByKey(made.value.key, "local", "2.2.2.2");
  expect(auth.ok).toBe(true);

  const listed = await door.handle(page, "person.keys", {});
  expect(listed.ok).toBe(true);
  if (listed.ok) {
    expect(listed.value).toHaveLength(1);
    expect(listed.value[0]?.lastUsed).toBe(clock.now());
    expect(JSON.stringify(listed.value)).not.toContain(made.value.key);
  }

  const revoked = await door.handle(page, "person.revoke_key", { id: made.value.view.id }, req(2));
  expect(revoked.ok).toBe(true);
  expect(people.callerByKey(made.value.key, "local", "2.2.2.2").ok).toBe(false);
});

test("wrong keys are rate-limited per address like wrong passwords", async () => {
  const { clock, people } = await setup();
  for (let i = 0; i < 10; i++) {
    const res = people.callerByKey(`runvo_wrong_${i}`, "local", "9.9.9.9");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.problems[0]?.code).toBe("signed_out");
  }
  const blocked = people.callerByKey("runvo_wrong_11", "local", "9.9.9.9");
  expect(blocked.ok).toBe(false);
  if (!blocked.ok) expect(blocked.problems[0]?.code).toBe("not_allowed");

  // After 15 minutes the limit resets.
  clock.pass(15 * 60_000 + 1);
  const afterWait = people.callerByKey("runvo_wrong_12", "local", "9.9.9.9");
  expect(afterWait.ok).toBe(false);
  if (!afterWait.ok) expect(afterWait.problems[0]?.code).toBe("signed_out");
});

test("lists and door access respect a key's chosen projects and read/run mode", async () => {
  const { clock, store, services, door, people, page } = await setup();
  const p1 = await door.handle(page, "project.save", { name: "Alpha" }, req(1));
  const p2 = await door.handle(page, "project.save", { name: "Beta" }, req(2));
  if (!p1.ok || !p2.ok) throw new Error("failed to create projects");

  const yaml =
    "version: 1\nname: Demo\nsteps:\n  - id: s1\n    type: script\n    image: alpine:3\n    run: echo hi\n";
  const pipe1 = await door.handle(page, "pipeline.save", { project: p1.value.id, yaml }, req(3));
  const pipe2 = await door.handle(page, "pipeline.save", { project: p2.value.id, yaml }, req(4));
  if (!pipe1.ok || !pipe2.ok) throw new Error("failed to create pipelines");

  const made = await door.handle(
    page,
    "person.make_key",
    { name: "Alpha only", may: "read", projects: [p1.value.id] },
    req(5),
  );
  if (!made.ok) throw new Error("failed to create key");
  const caller = people.callerByKey(made.value.key, "private", "3.3.3.3");
  if (!caller.ok) throw new Error("key failed");
  const cliVisitor: Visitor = { caller: caller.value, listener: "local", address: "3.3.3.3" };

  expect(await door.handle(cliVisitor, "person.me", {})).toMatchObject({
    ok: true,
    value: { keyMay: "read" },
  });
  const projects = await door.handle(cliVisitor, "project.list", {});
  expect(projects.ok && projects.value.map((p) => p.id)).toEqual([p1.value.id]);

  const pipelines = await door.handle(cliVisitor, "pipeline.list", {});
  expect(pipelines.ok && pipelines.value.items.map((p) => p.id)).toEqual([pipe1.value.id]);

  const otherPipeline = await door.handle(cliVisitor, "pipeline.get", { id: pipe2.value.id });
  expect(otherPipeline.ok).toBe(false);
  if (!otherPipeline.ok) expect(otherPipeline.problems[0]?.code).toBe("not_found");

  const startRefused = await door.handle(
    cliVisitor,
    "start.now",
    { pipeline: pipe1.value.id, inputs: {} },
    req(6),
  );
  expect(startRefused.ok).toBe(false);
  if (!startRefused.ok) expect(startRefused.problems[0]?.code).toBe("not_allowed");

  // Live events and run.list only contain runs from the key's chosen project.
  const parsed = pipelineText.read(yaml);
  if (!parsed.ok) throw new Error("yaml failed");
  const compiled = pipelineText.compile(parsed.value);
  if (!compiled.ok) throw new Error("compile failed");
  const run1 = "01890000-0000-7000-8000-000000000101" as RunId;
  const run2 = "01890000-0000-7000-8000-000000000102" as RunId;
  const addRun = (id: RunId, project: ProjectId, pipeline: PipelineId) => {
    const { facts } = runRules.begin(id, compiled.value, {}, given(clock));
    store.change((tx) => {
      tx.table("runs").add({
        id,
        project,
        pipeline,
        version: 1,
        startKey: `k:${id}`,
        by: page.caller?.actor ?? { service: "app", id: "t" },
        trust: "trusted",
        facts,
        state: facts.state,
        begin: 1000,
      });
      tx.events.add({ at: 1000, about: { run: id, project }, is: "run", data: null });
    });
  };
  addRun(run1, p1.value.id, pipe1.value.id);
  addRun(run2, p2.value.id, pipe2.value.id);

  const runs = await door.handle(cliVisitor, "run.list", {});
  expect(runs.ok && runs.value.items.map((r) => r.id)).toEqual([run1]);

  const seen: string[] = [];
  const iter = services.live.follow(caller.value, ["overview"], 0)[Symbol.asyncIterator]();
  while (seen.length < 1) {
    const next = await Promise.race([
      iter.next(),
      Bun.sleep(100).then(() => ({ done: true, value: undefined })),
    ]);
    if (next.done || !next.value) break;
    if (next.value.is === "run") seen.push(next.value.run.id);
  }
  await iter.return?.();
  expect(seen).toEqual([run1]);
});

/** Two projects with a pipeline each, and callers for keys made by the owner. */
async function twoProjects() {
  const world = await setup();
  let asked = 0;
  const ask = <A extends Action>(
    who: Visitor,
    action: A,
    input: Operations[A]["in"],
    request = `r${++asked}`,
  ) => world.door.handle(who, action, input, request as RequestId);

  const value = async <T>(answer: Promise<Result<T>>) => {
    const result = await answer;
    if (!result.ok) throw new Error(result.problems[0]?.text);
    return result.value;
  };
  const yaml =
    "version: 1\nname: Demo\ninputs:\n  for: { type: string, default: nobody }\nsteps:\n  - { id: s1, type: script, image: alpine, run: echo hi }\n";
  const project = async (name: string) => {
    const { id } = await value(ask(world.page, "project.save", { name }));
    return {
      id,
      pipeline: (await value(ask(world.page, "pipeline.save", { project: id, yaml }))).id,
    };
  };
  const [mine, other] = [await project("Mine"), await project("Other")];
  const key = async (
    name: string,
    may: "read" | "read_and_run",
    projects: ProjectId[] | "all",
  ): Promise<Visitor> => {
    const made = await value(ask(world.page, "person.make_key", { name, may, projects }));
    return {
      caller: await value(Promise.resolve(world.people.callerByKey(made.key, "local", "1"))),
      listener: "local",
      address: "1",
    };
  };
  return { ...world, ask, value, mine, other, key };
}

test("a good key and the right password work, however many wrong keys come from the same address", async () => {
  const { page, door, people } = await setup();
  const made = await door.handle(
    page,
    "person.make_key",
    { name: "Laptop", may: "read", projects: "all" },
    req(1),
  );
  for (let i = 0; i < 20; i++) people.callerByKey("runvo_old", "local", "1");
  expect(people.callerByKey(made.ok ? made.value.key : "", "local", "1").ok).toBe(true);
  expect((await people.open({ password: "a long password" }, "local", "1")).ok).toBe(true);
});

test("no key works on the public address", async () => {
  const { page, door, people } = await setup();
  const made = await door.handle(
    page,
    "person.make_key",
    { name: "Laptop", may: "read", projects: "all" },
    req(1),
  );
  expect(people.callerByKey(made.ok ? made.value.key : "", "public_app", "1").ok).toBe(false);
});

test("a key for chosen projects can't tell another project's things from what doesn't exist", async () => {
  const { ask, value, page, mine, other, key } = await twoProjects();
  const { run } = await value(ask(page, "start.now", { pipeline: other.pipeline, inputs: {} }));
  if (!run) throw new Error("no run");
  const who = await key("Mine", "read_and_run", [mine.id]);
  const nothing = "01890000-0000-7000-8000-00000000ffff";
  const beyond = [
    ask(who, "run.get", { id: run }),
    ask(who, "run.get", { id: nothing as RunId }),
    ask(who, "run.files", { id: run }),
    ask(who, "run.press", { id: run, button: "stop_run", basis: "" }),
    ask(who, "pipeline.get", { id: other.pipeline }),
    ask(who, "pipeline.get", { id: nothing as PipelineId }),
    ask(who, "start.now", { pipeline: other.pipeline, inputs: {} }),
    ask(who, "run.list", { project: other.id }),
    ask(who, "pipeline.check", { project: other.id, yaml: "" }),
    ask(who, "inbox.list", { project: mine.id }),
  ];
  expect(new Set((await Promise.all(beyond)).map((answer) => JSON.stringify(answer))).size).toBe(1);
  expect(await beyond[0]).toMatchObject({ ok: false, problems: [{ code: "not_found" }] });
  expect(await value(ask(who, "pipeline.get", { id: mine.pipeline }))).toMatchObject({
    id: mine.pipeline,
  });
});

test("no key reads the settings, the audit log or the list of keys", async () => {
  const { ask, mine, key } = await twoProjects();
  for (const who of [
    await key("All", "read_and_run", "all"),
    await key("Mine", "read", [mine.id]),
  ]) {
    for (const action of ["system.settings", "system.audit", "person.keys"] as const) {
      expect(await ask(who, action, {})).toMatchObject({
        ok: false,
        problems: [{ code: "not_allowed" }],
      });
    }
  }
});

test("a request id of somebody else gives a key neither their answer nor their run", async () => {
  const { ask, value, page, mine, other, key } = await twoProjects();
  const who = await key("Mine", "read_and_run", [mine.id]);
  const theirs = await value(
    ask(page, "start.now", { pipeline: other.pipeline, inputs: {} }, "same"),
  );
  const own = await value(ask(who, "start.now", { pipeline: mine.pipeline, inputs: {} }, "same"));
  expect(own.run).toBeDefined();
  expect(own.run).not.toBe(theirs.run);
  expect(
    await value(ask(who, "start.now", { pipeline: mine.pipeline, inputs: {} }, "same")),
  ).toEqual(own);
});

test("a key is no tap: during a pause it starts, resumes and restarts nothing, but stops", async () => {
  const { ask, value, page, mine, key } = await twoProjects();
  const who = await key("Job", "read_and_run", "all");
  const { run } = await value(ask(who, "start.now", { pipeline: mine.pipeline, inputs: {} }));
  if (!run) throw new Error("no run");
  const paused = { ok: false, problems: [{ code: "paused", text: "Runvo is paused." }] };
  const press = async (as: Visitor, button: "stop_run" | "resume_run" | "restart_run") =>
    ask(as, "run.press", {
      id: run,
      button,
      basis: (await value(ask(page, "run.get", { id: run }))).basis,
    });
  for (const project of [mine.id, undefined]) {
    await value(ask(page, "system.pause", { on: true, ...(project && { project }) }));
    expect(await ask(who, "start.now", { pipeline: mine.pipeline, inputs: {} })).toMatchObject(
      paused,
    );
    if (project) expect((await press(who, "stop_run")).ok).toBe(true);
    expect(await press(who, "resume_run")).toMatchObject(paused);
    expect(await press(who, "restart_run")).toMatchObject(paused);
    if (project) await value(ask(page, "system.pause", { on: false, project }));
  }
  expect((await ask(page, "start.now", { pipeline: mine.pipeline, inputs: {} })).ok).toBe(true);
});

test("the audit log names the key that acted", async () => {
  const { ask, value, page, mine, key } = await twoProjects();
  await ask(await key("Night job", "read_and_run", "all"), "start.now", {
    pipeline: mine.pipeline,
    inputs: {},
  });
  expect((await value(ask(page, "system.audit", {}))).items[0]).toMatchObject({
    who: 'Owner, key "Night job"',
    action: "start.now",
  });
});

test("the runs of two chosen projects come newest first, page by page, each once", async () => {
  const { ask, value, page, mine, other, key } = await twoProjects();
  const started: (RunId | undefined)[] = [];
  for (let i = 0; i < 60; i++)
    started.unshift(
      (
        await value(
          ask(page, "start.now", { pipeline: (i % 2 ? mine : other).pipeline, inputs: {} }),
        )
      ).run,
    );
  const who = await key("Both", "read", [mine.id, other.id]);
  const first = await value(ask(who, "run.list", {}));
  const second = await value(ask(who, "run.list", { next: first.next }));
  expect(first.items).toHaveLength(50);
  expect([...first.items, ...second.items].map((run) => run.id)).toEqual(started as RunId[]);
  expect(second.next).toBeUndefined();
});

test("pipeline proposals are opt-in, replace an open proposal, and need a signed-in owner", async () => {
  const { door, people, page } = await setup();
  const project = await door.handle(page, "project.save", { name: "Proposals" }, req(1));
  if (!project.ok) throw new Error("Project creation failed.");
  const yaml =
    "version: 1\nname: Demo\nsteps:\n  - {id: hello, type: script, image: alpine, run: echo hello}\n";
  const target = await door.handle(
    page,
    "pipeline.save",
    { project: project.value.id, yaml },
    req(2),
  );
  if (!target.ok) throw new Error("Pipeline creation failed.");
  const visitor = async (propose: boolean, n: number): Promise<Visitor> => {
    const made = await door.handle(
      page,
      "person.make_key",
      { name: "Laptop", may: "read", projects: [project.value.id], propose },
      req(n),
    );
    if (!made.ok) throw new Error("Key creation failed.");
    const caller = people.callerByKey(made.value.key, "local", "2.2.2.2");
    if (!caller.ok) throw new Error("Key sign-in failed.");
    return { ...page, session: undefined, caller: caller.value };
  };
  const no = await visitor(false, 3);
  const yes = await visitor(true, 4);
  const input = {
    project: project.value.id,
    id: target.value.id,
    yaml: yaml.replace("echo hello", "echo goodbye"),
    why: "Change the greeting.",
  };
  expect(await door.handle(no, "pipeline.propose", input, req(5))).toMatchObject({
    ok: false,
    problems: [{ code: "not_allowed" }],
  });
  const first = await door.handle(yes, "pipeline.propose", input, req(6));
  const second = await door.handle(
    yes,
    "pipeline.propose",
    { ...input, why: "Use the farewell." },
    req(7),
  );
  if (!first.ok || !second.ok) throw new Error("Proposal creation failed.");
  expect(await door.handle(yes, "pipeline.proposal", { id: first.value.id })).toMatchObject({
    ok: true,
    value: { state: "replaced" },
  });
  expect(await door.handle(page, "pipeline.proposals", {})).toMatchObject({
    ok: true,
    value: { items: [{ id: second.value.id, keyName: "Laptop" }] },
  });
  expect(
    await door.handle(
      yes,
      "pipeline.decide_proposal",
      { id: second.value.id, decision: "save" },
      req(8),
    ),
  ).toMatchObject({ ok: false });
  expect(await door.handle(page, "pipeline.get", { id: target.value.id })).toMatchObject({
    ok: true,
    value: { version: 1 },
  });
  expect(
    await door.handle(yes, "pipeline.save", { project: project.value.id, yaml }, req(9)),
  ).toMatchObject({ ok: false });
  expect(
    await door.handle(
      page,
      "pipeline.save",
      { project: project.value.id, id: target.value.id, yaml, basedOn: 1 },
      req(10),
    ),
  ).toMatchObject({ ok: true });
  expect(
    await door.handle(
      page,
      "pipeline.decide_proposal",
      { id: second.value.id, decision: "save" },
      req(11),
    ),
  ).toMatchObject({ ok: false, problems: [{ code: "changed_meanwhile" }] });
  expect(
    await door.handle(
      page,
      "pipeline.decide_proposal",
      { id: second.value.id, decision: "reject", reason: "Keep the greeting." },
      req(12),
    ),
  ).toMatchObject({ ok: true });
  expect(await door.handle(yes, "pipeline.proposal", { id: second.value.id })).toMatchObject({
    ok: true,
    value: { state: "rejected", reason: "Keep the greeting." },
  });
  expect(await door.handle(page, "system.audit", {})).toMatchObject({
    ok: true,
    value: {
      items: expect.arrayContaining([
        expect.objectContaining({
          action: "pipeline.propose",
          who: expect.stringContaining("Laptop"),
        }),
      ]),
    },
  });
});

test("each key can have 20 open proposals and can replace one when full", async () => {
  const { door, people, page } = await setup();
  const p = await door.handle(page, "project.save", { name: "New pipelines" }, req(1));
  if (!p.ok) throw new Error("Project creation failed.");
  const newKey = async (name: string, request: number): Promise<Visitor> => {
    const made = await door.handle(
      page,
      "person.make_key",
      { name, may: "read", propose: true, projects: [p.value.id] },
      req(request),
    );
    if (!made.ok) throw new Error("Key creation failed.");
    const caller = people.callerByKey(made.value.key, "local", "2.2.2.2");
    if (!caller.ok) throw new Error("Key sign-in failed.");
    return { ...page, session: undefined, caller: caller.value };
  };
  const one = await newKey("First", 2);
  const two = await newKey("Second", 3);
  const propose = (who: Visitor, name: string, by: number) =>
    door.handle(
      who,
      "pipeline.propose",
      {
        project: p.value.id,
        why: "Add a test pipeline.",
        yaml: `version: 1\nname: ${name}\nsteps:\n  - { id: demo, type: script, image: alpine, run: echo hi }\n`,
      },
      req(by),
    );
  for (let i = 0; i < 20; i++) expect((await propose(one, `Demo ${i}`, 10 + i)).ok).toBe(true);
  expect(await propose(one, "Demo 20", 30)).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("20 open proposals") }],
  });
  expect((await propose(one, "Demo 1", 31)).ok).toBe(true);
  const mine = await propose(two, "Demo 20", 32);
  if (!mine.ok) throw new Error("Other key must have room.");
  const first = await door.handle(page, "pipeline.proposals", {});
  if (!first.ok || !first.value.next) throw new Error("Expected a second page of proposals.");
  const second = await door.handle(page, "pipeline.proposals", { next: first.value.next });
  if (!second.ok || !second.value.next) throw new Error("Expected a third page of proposals.");
  const last = await door.handle(page, "pipeline.proposals", { next: second.value.next });
  expect(last).toMatchObject({ ok: true, value: { openCount: 21, items: [expect.anything()] } });
  expect(first.value.openCount).toBe(21);
  expect(await door.handle(one, "pipeline.proposal", { id: mine.value.id })).toMatchObject({
    ok: false,
  });
  expect(
    await door.handle(
      page,
      "pipeline.decide_proposal",
      { id: mine.value.id, decision: "save" },
      req(33),
    ),
  ).toMatchObject({
    ok: true,
    value: { state: "saved", savedPipeline: expect.any(String) },
  });
  expect(await door.handle(page, "pipeline.list", { project: p.value.id })).toMatchObject({
    ok: true,
    value: { items: [{ name: "Demo 20" }] },
  });
});
