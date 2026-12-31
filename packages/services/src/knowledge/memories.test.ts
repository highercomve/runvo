import { expect, test } from "bun:test";
import { id, type KnowledgeId, type Memory, type Result } from "@runvo/core";
import { askIdOf, fakeVault } from "@runvo/fakes";
import { story } from "../agents/story.test";
import { agent, who } from "../runs/world.test";

const take = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.value;
};

const lesson = {
  title: "Local cache",
  appliesWhen: "When checking a change.",
  body: "Run the cache service first.",
};

const call = () => id<"knowledge">().parse(Bun.randomUUIDv7());
const basis = ({ id, version }: Memory) => ({ id, version });

test("suggestions replay once, survive completion, and a stale batch still approves matching entries", async () => {
  const s = await story([agent("one", "    knowledge: suggest\n"), agent("two")], {
    think: (heard, step) => (step === "one" && heard.length === 1 ? { asks: ["Go on?"] } : {}),
  });
  await s.becomes("waiting_input");
  const shim = [...s.world.runner.shims.values()][0];
  if (!shim) throw new Error("No shim");
  const first = call();
  const second = call();
  const suggest = (call: KnowledgeId, text = lesson) =>
    shim.emit({ is: "remember", call, delivery: call, text });
  suggest(first);
  suggest(first);
  suggest(second, { ...lesson, title: "Second memory" });
  await s.until(() => s.world.store.read((tx) => tx.table("knowledge_items").find().length) === 2);
  const get = () => s.services().knowledge;
  const list = async () =>
    take(await get()["knowledge.search"](who, { state: "suggested" }, s.next())).items;
  expect((await list()).map(({ id }) => id).sort()).toEqual([first, second].sort());
  const items = await list();
  expect(items[0]?.origin).toEqual({ run: s.run, step: "one" });
  const shown = items.map(basis);
  const edited = { ...lesson, body: "Use the newer cache." };
  take(
    await get()["knowledge.decide"](
      who,
      { items: [{ id: first, version: 1 }], decision: "approve", edit: edited },
      s.next(),
    ),
  );
  expect(
    await get()["knowledge.decide"](who, { items: shown, decision: "approve" }, s.next()),
  ).toMatchObject({ ok: false, problems: [{ code: "changed_meanwhile" }] });
  expect(await list()).toEqual([]);

  take(
    await s
      .services()
      .inbox["inbox.answer"](who, { id: askIdOf("Go on?"), text: "Go on" }, s.next()),
  );
  await s.becomes("succeeded", "two");
  const launch = s.launches().at(-1)?.spec;
  expect(launch?.agent?.remember).toBeUndefined();
  expect(launch?.agent?.memoryIndex).toContain("Local cache");
  expect(launch?.agent?.memoryIndex).toContain("Second memory");
  expect(launch?.memories?.files.some(({ text }) => text.includes(edited.body))).toBe(true);
  expect(launch?.memories?.files).toHaveLength(2);
  expect((await s.view()).steps[1]?.memories?.sort()).toEqual([lesson.title, "Second memory"]);
  expect(await list()).toEqual([]);
});

test("rejected repeats, credentials and excess suggestions leave only a reason in activity", async () => {
  const s = await story([agent("one", "    knowledge: suggest\n")], {
    vault: fakeVault(),
    think: () => ({ asks: ["Wait?"] }),
  });
  await s.becomes("waiting_input");
  const shim = [...s.world.runner.shims.values()][0];
  if (!shim) throw new Error("No shim");
  const send = (text: typeof lesson, item = call()) =>
    shim.emit({ is: "remember", call: item, delivery: item, text });
  const first = call();
  send(lesson, first);
  const attempt = s.latest().id;
  await s.until(() => !!s.world.store.read((tx) => tx.table("knowledge_items").get(first)));
  send({ ...lesson, appliesWhen: "When checking anything." });
  await s.until(() =>
    s.world.store.read((tx) =>
      tx
        .table("activities")
        .find({ attempt })
        .some(({ activity }) => activity.title === "This memory is already in the Inbox."),
    ),
  );
  take(
    await s
      .services()
      .knowledge["knowledge.decide"](
        who,
        { items: [{ id: first, version: 1 }], decision: "reject", reason: "Already documented." },
        s.next(),
      ),
  );
  s.world.store.change((tx) => {
    const execution = tx.table("executions").find({ attempt })[0];
    if (!execution) throw new Error("Missing execution");
    tx.table("executions").replace(execution, {
      ...execution,
      activity: { items: 10_001, bytes: 50_000_001, calls: 0 },
    });
  });
  send({ ...lesson, appliesWhen: "When checking anything." });
  // The same text in use for every project isn't suggested again either.
  const known = {
    title: "Known everywhere",
    appliesWhen: "When building.",
    body: "Build with one worker.",
  };
  const everywhere = take(
    await s.services().knowledge["knowledge.save"](who, { project: null, entry: known }, s.next()),
  );
  send(known);
  const value = ["fixture", "credential", "from", "vault"].join("-");
  take(await s.services().connections["secret.save"](who, { name: "CACHE_TEST", value }, s.next()));
  send({ ...lesson, title: "Private", body: value });
  send({ ...lesson, title: "Private", body: ["-----BEGIN", "PRIVATE KEY-----"].join(" ") });
  // Create project-wide pending suggestions from earlier attempts, independent of this attempt's
  // request limit.
  const run = s.world.store.read((tx) => tx.table("runs").get(s.run));
  if (!run) throw new Error("No run");
  s.world.store.change((tx) => {
    const item = tx.table("knowledge_items").get(first);
    if (!item) throw new Error("No memory");
    const version = tx.table("knowledge_versions").get(`${first}/1`);
    if (!version) throw new Error("No version");
    for (let i = 0; i < 20; i++) {
      const item = call();
      tx.table("knowledge_items").add({
        id: item,
        project_id: run.project,
        kind: "lesson",
        state: "suggested",
        version: 1,
        created_at: i,
      });
      tx.table("knowledge_versions").add({
        ...version,
        id: `${item}/1`,
        item_id: item,
        title: `Earlier suggestion ${i}`,
      });
    }
  });
  send({ ...lesson, title: "Too many" });
  const activity = () =>
    s.world.store.read((tx) =>
      tx
        .table("activities")
        .find({ attempt })
        .map(({ activity }) => activity.title),
    );
  await s.until(() => activity().includes("This project already has 20 open memory suggestions."));
  expect(
    s.world.store.read(
      (tx) =>
        tx
          .table("activities")
          .find({ attempt })
          .find(({ activity }) => activity.title === "The memory may contain a secret.")?.activity
          .result,
    ),
  ).toBe(2);
  expect(activity()).toContain("You already rejected this memory.");
  expect(activity()).toContain("This memory is already in use.");
  expect(activity().join()).not.toContain(value);
  expect(
    s.world.store.read((tx) => tx.table("knowledge_items").find({ state: "suggested" }).length),
  ).toBe(20);
  expect(
    take(
      await s.services().knowledge["knowledge.search"](who, { global: true }, s.next()),
    ).items.map(({ id }) => id),
  ).toEqual([everywhere.id]);
  expect(
    take(await s.services().knowledge["knowledge.get"](who, { id: first }, s.next())),
  ).toMatchObject({ state: "rejected", reason: "Already documented." });
});

test("only a signed-in owner can manage memories and project scopes are isolated", async () => {
  const s = await story([agent("one"), agent("two", "    knowledge: off\n")]);
  const services = s.services();
  const origin = s.world.store.read((tx) => tx.table("runs").get(s.run)?.project);
  if (!origin) throw new Error("No project");
  const other = take(
    await services.projects["project.save"](who, { name: "Another site" }, s.next()),
  ).id;
  const input = { project: origin, entry: lesson };
  expect(
    await services.door.handle(
      { caller: who, listener: "local", address: "local" },
      "knowledge.save",
      input,
      s.next(),
    ),
  ).toMatchObject({ ok: false });
  expect(
    await services.knowledge["knowledge.save"]({ ...who, entry: "cli" }, input, s.next()),
  ).toMatchObject({ ok: false });
  const global = take(
    await services.knowledge["knowledge.save"](
      who,
      { project: null, entry: { ...lesson, title: "Shared" } },
      s.next(),
    ),
  );
  const privateMemory = take(
    await services.knowledge["knowledge.save"](who, { project: origin, entry: lesson }, s.next()),
  );
  expect(
    await services.knowledge["knowledge.save"](
      who,
      { id: privateMemory.id, basedOn: 1, project: other, entry: lesson },
      s.next(),
    ),
  ).toMatchObject({ ok: false });
  const outside = take(
    await services.knowledge["knowledge.save"](
      who,
      { project: other, entry: { ...lesson, title: "Other project only" } },
      s.next(),
    ),
  );
  for (const entry of [global, outside]) {
    expect(
      await services.knowledge["knowledge.link"](
        who,
        { from: privateMemory.id, to: entry.id, how: "supports" },
        s.next(),
      ),
    ).toMatchObject({ ok: false });
  }
  const keyed = {
    ...who,
    key: { id: "testing", name: "Testing", may: "read", projects: "all" },
  } as const;
  expect(
    await services.knowledge["knowledge.get"](keyed, { id: global.id }, s.next()),
  ).toMatchObject({ ok: false, problems: [{ code: "not_allowed" }] });
  await s.becomes("succeeded", "two");
  const [reading, off] = s.launches().map(({ spec }) => spec);
  expect(reading?.memories?.files.map(({ path }) => path).sort()).toEqual([
    `global/${global.id}.md`,
    `projects/${origin}/${privateMemory.id}.md`,
  ]);
  expect(reading?.agent?.memoryIndex).not.toContain("Other project only");
  expect(off?.memories).toBeUndefined();
  expect(off?.agent?.memoryIndex).toBeUndefined();

  const moved = take(
    await services.knowledge["knowledge.save"](
      who,
      { id: privateMemory.id, basedOn: 1, project: null, entry: { ...lesson, title: "Moved" } },
      s.next(),
    ),
  );
  expect(moved.project).toBeNull();
  const restored = take(
    await services.knowledge["knowledge.save"](
      who,
      { id: moved.id, basedOn: 2, project: origin, entry: lesson, restore: 1 },
      s.next(),
    ),
  );
  expect(restored).toMatchObject({ title: lesson.title, version: 3, project: origin });
  take(
    await services.knowledge["knowledge.decide"](
      who,
      { items: [basis(restored)], decision: "retire" },
      s.next(),
    ),
  );
  const audit = s.world.store.read((tx) => tx.table("audit").find({ about: restored.id }));
  expect(audit.map(({ action }) => action).sort()).toEqual([
    "knowledge.decide",
    "knowledge.save",
    "knowledge.save",
    "knowledge.save",
  ]);
});

test("a checkpoint keeps the snapshot and a new attempt gets the latest approved version", async () => {
  const question = "Continue this attempt?";
  const s = await story([agent("one")], {
    think: (heard) => (heard.length === 1 ? { asks: [question] } : {}),
  });
  const project = s.world.store.read((tx) => tx.table("runs").get(s.run)?.project);
  if (!project) throw new Error("No project");
  const first = take(
    await s.services().knowledge["knowledge.save"](who, { project, entry: lesson }, s.next()),
  );
  await s.becomes("waiting_input");
  const original = s.launches()[0]?.spec.memories;
  if (!original) throw new Error("Missing memories");
  const after = { ...lesson, title: "Updated cache", body: "Start the new cache." };
  take(
    await s
      .services()
      .knowledge["knowledge.save"](
        who,
        { id: first.id, basedOn: first.version, project, entry: after },
        s.next(),
      ),
  );
  const shim = [...s.world.runner.shims.values()][0];
  if (!shim) throw new Error("No shim");
  s.world.clock.pass(600_000);
  await s.until(() => shim.commands.some(({ do: action }) => action === "checkpoint"));
  shim.emit({ is: "checkpointed" });
  await s.until(() => s.latest().quiet);
  await s.restart();
  await s.services().runs.reconcile();
  expect(s.world.runner.asked.findLast(({ request }) => request === "tidy_skills")?.what).toEqual([
    [original.hash],
  ]);
  take(
    await s.services().inbox["inbox.answer"](who, { id: askIdOf(question), text: "Yes" }, s.next()),
  );
  await s.becomes("succeeded");
  expect(s.launches()[1]?.spec.memories).toEqual(original);
  expect((await s.view()).steps[0]?.memories).toEqual([lesson.title]);

  await s.quiet();
  take(await s.press("restart_step", "one"));
  await s.becomes("waiting_input");
  expect(s.launches()[2]?.spec.memories?.files[0]?.text).toContain(after.body);
  expect((await s.view()).steps[0]?.memories).toEqual([after.title]);
});

test("questions and suggestions share the attempt's open request limit", async () => {
  const s = await story([agent("one", "    knowledge: suggest\n")], {
    think: () => ({ asks: Array.from({ length: 19 }, (_, i) => `Question ${i}?`) }),
  });
  await s.becomes("waiting_input");
  const shim = [...s.world.runner.shims.values()][0];
  if (!shim) throw new Error("No shim");
  for (const title of ["Fits", "Does not fit"]) {
    const item = call();
    shim.emit({ is: "remember", call: item, delivery: item, text: { ...lesson, title } });
  }
  const attempt = s.latest().id;
  await s.until(() =>
    s.world.store.read((tx) =>
      tx
        .table("activities")
        .find({ attempt })
        .some(({ activity }) => activity.title === "This attempt has reached its request limit."),
    ),
  );
  expect(
    take(
      await s.services().knowledge["knowledge.search"](who, { state: "suggested" }, s.next()),
    ).items.map(({ title }) => title),
  ).toEqual(["Fits"]);
  expect(s.asks().filter(({ kind }) => kind === "question")).toHaveLength(19);
});

test("suggestions at capacity refuse later questions and permissions without failing the step", async () => {
  const s = await story([agent("one", "    knowledge: suggest\n")], {
    think: (heard) => (heard.length === 1 ? { holds: true } : {}),
  });
  const execution = () => [...s.world.runner.shims.values()][0];
  await s.until(() => s.latest().agent?.active === true);
  const shim = execution();
  if (!shim) throw new Error("No shim");
  for (let i = 0; i < 20; i++) {
    const item = call();
    shim.emit({
      is: "remember",
      call: item,
      delivery: item,
      text: { ...lesson, title: `Memory ${i}` },
    });
  }
  const question = askIdOf("One more question");
  const permission = askIdOf("One more permission");
  shim.emit({ is: "asks", ask: question, kind: "question", text: "One more question" });
  shim.emit({ is: "asks", ask: permission, kind: "permission", text: "One more permission" });
  await s.until(() =>
    shim.commands.some(
      (command) => command.do === "decide" && command.ask === permission && !command.allow,
    ),
  );
  expect(s.asks()).toEqual([]);
  shim.emit({ is: "settled", ask: permission });
  shim.emit({
    is: "turn_ended",
    turn: 1,
    how: "normal",
    calls: { total: 0, open: [], failed: [] },
    used: { calls: 0, milliseconds: 0 },
    text: "Done",
  });
  await s.becomes("succeeded");
  expect(s.heard().flat()).toContain(
    "Your request was refused because this attempt has reached its request limit.",
  );
  expect(
    take(await s.services().knowledge["knowledge.search"](who, { state: "suggested" }, s.next()))
      .items,
  ).toHaveLength(20);
});

test("deleting a project hides its suggestions and invalidates a decision from an old Inbox", async () => {
  const s = await story([agent("one", "    knowledge: suggest\n")], {
    think: (heard) => (heard.length === 1 ? { holds: true } : {}),
  });
  await s.until(() => s.latest().agent?.active === true);
  const shim = [...s.world.runner.shims.values()][0];
  const project = s.world.store.read((tx) => tx.table("runs").get(s.run)?.project);
  if (!shim || !project) throw new Error("No shim or project");
  const item = call();
  shim.emit({ is: "remember", call: item, delivery: item, text: lesson });
  shim.emit({
    is: "turn_ended",
    turn: 1,
    how: "normal",
    calls: { total: 0, open: [], failed: [] },
    used: { calls: 0, milliseconds: 0 },
  });
  await s.becomes("succeeded");
  const services = s.services();
  expect(
    take(
      await services.knowledge["knowledge.search"](who, { state: "suggested" }, s.next()),
    ).items.map(({ id }) => id),
  ).toEqual([item]);
  take(await services.projects["project.delete"](who, { id: project }, s.next()));
  expect(
    take(await services.knowledge["knowledge.search"](who, { state: "suggested" }, s.next())).items,
  ).toEqual([]);
  expect(
    await services.knowledge["knowledge.decide"](
      who,
      { items: [{ id: item, version: 1 }], decision: "approve" },
      s.next(),
    ),
  ).toMatchObject({
    ok: false,
    problems: [{ code: "changed_meanwhile" }],
  });
});

test("Knowledge filters work together, keep their next page, and count topics in use", async () => {
  const s = await story([agent("one")]);
  const knowledge = s.services().knowledge;
  const save = async (kind: "finding" | "lesson", topic: string, title: string) =>
    take(
      await knowledge["knowledge.save"](
        who,
        { project: null, kind, topic, entry: { ...lesson, title } },
        s.next(),
      ),
    );
  for (let i = 0; i < 51; i++) await save("finding", "Tests", `Cache ${i}`);
  await save("lesson", "Tests", "Another lesson");
  await save("finding", "Build", "Another topic");
  const retired = await save("finding", "Tests", "Retired entry");
  const old = await save("lesson", "Old", "Only a retired entry");
  take(
    await knowledge["knowledge.decide"](
      who,
      { items: [basis(retired)], decision: "retire" },
      s.next(),
    ),
  );
  take(
    await knowledge["knowledge.decide"](who, { items: [basis(old)], decision: "retire" }, s.next()),
  );
  const search = { global: true, kind: "finding", topic: "Tests", state: "in_use" } as const;
  const first = take(await knowledge["knowledge.search"](who, search, s.next()));
  expect(first.items).toHaveLength(50);
  expect(
    first.items.every(
      (item) => item.kind === "finding" && item.topic === "Tests" && item.state === "in_use",
    ),
  ).toBe(true);
  expect(first.topics).toEqual([
    { topic: "Build", count: 1 },
    { topic: "Old", count: 0 },
    { topic: "Tests", count: 52 },
  ]);
  expect(first.next).toBeDefined();
  const second = take(
    await knowledge["knowledge.search"](who, { ...search, next: first.next }, s.next()),
  );
  expect(second.items).toHaveLength(1);
  expect(first.items.some(({ id }) => id === second.items[0]?.id)).toBe(false);
  expect(
    take(
      await knowledge["knowledge.search"](who, { ...search, state: "retired" }, s.next()),
    ).items.map(({ id }) => id),
  ).toEqual([retired.id]);
  expect(
    await knowledge["knowledge.search"](
      { ...who, key: { id: "testing", name: "Testing", may: "read", projects: "all" } },
      search,
      s.next(),
    ),
  ).toMatchObject({ ok: false });
});

test("Knowledge details include sources, both link directions, use, feedback, and history across an edit", async () => {
  const s = await story([agent("one")]);
  const knowledge = s.services().knowledge;
  const save = async (title: string) =>
    take(
      await knowledge["knowledge.save"](
        who,
        { project: null, kind: "finding", topic: "Tests", entry: { ...lesson, title } },
        s.next(),
      ),
    );
  const item = await save("Cache");
  const first = await save("First");
  const second = await save("Second");
  expect(item.fromInternet).toBeUndefined();
  s.world.store.change((tx) => {
    const items = tx.table("knowledge_items");
    const saved = items.get(item.id);
    if (saved) items.replace(saved, { ...saved, from_internet: 1 });
    for (const [kind, ref] of [
      ["link", "https://example.test/cache"],
      ["run", s.run],
      ["commit", "abcdef0"],
    ] as const)
      tx.table("knowledge_sources").add({
        id: Bun.randomUUIDv7(),
        item_id: item.id,
        version: 1,
        kind,
        ref,
        quote: "From the source.",
        seen_at: 1,
      });
    for (const [at, how, verdict] of [
      [1, "given", "helped"],
      [2, "searched", "not_needed"],
      [3, "searched", "wrong"],
    ] as const)
      tx.table("knowledge_uses").add({
        id: Bun.randomUUIDv7(),
        item_id: item.id,
        version: 1,
        run_id: s.run,
        attempt_id: id<"attempt">().parse(Bun.randomUUIDv7()),
        step_id: "one",
        how,
        at,
        verdict,
        sentence: `Feedback ${at}`,
      });
  });
  const edited = take(
    await knowledge["knowledge.save"](
      who,
      {
        ...basis(item),
        basedOn: item.version,
        project: null,
        entry: { ...lesson, body: "New text" },
      },
      s.next(),
    ),
  );
  expect(edited).toMatchObject({ kind: "finding", topic: "Tests" });
  const keyed = {
    ...who,
    key: { id: "testing", name: "Testing", may: "read", projects: "all" },
  } as const;
  expect(
    await knowledge["knowledge.link"](
      keyed,
      { from: item.id, to: first.id, how: "supports" },
      s.next(),
    ),
  ).toMatchObject({
    ok: false,
    problems: [{ code: "not_allowed" }],
  });
  take(
    await knowledge["knowledge.link"](
      who,
      { from: item.id, to: first.id, how: "supports" },
      s.next(),
    ),
  );
  take(
    await knowledge["knowledge.link"](
      who,
      { from: second.id, to: item.id, how: "part_of" },
      s.next(),
    ),
  );
  take(
    await knowledge["knowledge.decide"](
      who,
      { items: [basis(edited)], decision: "retire", reason: "The cache is gone." },
      s.next(),
    ),
  );
  expect(take(await knowledge["knowledge.get"](who, { id: item.id }, s.next()))).toMatchObject({
    body: "New text",
    fromInternet: true,
    sources: expect.arrayContaining(
      [
        { kind: "link", ref: "https://example.test/cache", quote: "From the source." },
        { kind: "run", ref: s.run, quote: "From the source." },
        { kind: "commit", ref: "abcdef0", quote: "From the source." },
      ].map((source) => expect.objectContaining(source)),
    ),
    links: [
      { id: first.id, title: "First", relation: "supports", incoming: false },
      { id: second.id, title: "Second", relation: "part_of", incoming: true },
    ],
    uses: [
      { run: s.run, step: "one", at: 3, how: "searched", verdict: "wrong", sentence: "Feedback 3" },
      {
        run: s.run,
        step: "one",
        at: 2,
        how: "searched",
        verdict: "not_needed",
        sentence: "Feedback 2",
      },
      { run: s.run, step: "one", at: 1, how: "given", verdict: "helped", sentence: "Feedback 1" },
    ],
    versions: [
      { version: 2, actor: who.actor, createdAt: expect.any(Number) },
      { version: 1, actor: who.actor },
    ],
    decisions: [
      {
        version: 2,
        decision: "retire",
        actor: who.actor,
        at: expect.any(Number),
        reason: "The cache is gone.",
      },
      { version: 2, decision: "edit", actor: who.actor },
      { version: 1, decision: "approve", actor: who.actor },
    ],
  });
});

test("unused knowledge uses the last recorded use or the approval date, and can be retired and restored", async () => {
  const s = await story([agent("one")]);
  const knowledge = s.services().knowledge;
  async function save(title: string) {
    return take(
      await knowledge["knowledge.save"](
        who,
        { project: null, entry: { ...lesson, title } },
        s.next(),
      ),
    );
  }
  const never = await save("Never used");
  const old = await save("Old use");
  const recent = await save("Recent use");
  const age = 90 * 24 * 60 * 60 * 1000;
  const firstUse = s.world.clock.now() + 1;
  const attempt = s.latest().id;
  function used(memory: Memory, how: "given" | "searched") {
    s.world.store.change((tx) =>
      tx.table("knowledge_uses").add({
        id: `use/${memory.id}`,
        item_id: memory.id,
        version: memory.version,
        how,
        run_id: s.run,
        step_id: "one",
        attempt_id: attempt,
        at: s.world.clock.now(),
      }),
    );
  }
  s.world.clock.pass(1);
  used(old, "searched");
  s.world.clock.pass(age - 1);
  used(recent, "given");
  const justApproved = await save("Just approved");
  s.world.store.change((tx) => {
    const table = tx.table("knowledge_items");
    const before = table.get(justApproved.id);
    if (!before) throw new Error("Missing newly approved entry");
    table.replace(before, { ...before, created_at: s.world.clock.now() - age - 1 });
  });
  const list = async () =>
    take(await knowledge["knowledge.search"](who, { global: true, unused: true }, s.next())).items;
  expect((await list()).map(({ title, lastUsed }) => [title, lastUsed])).toEqual([
    ["Never used", null],
  ]);
  s.world.clock.pass(1);
  const unused = await list();
  expect(unused.map(({ title, lastUsed }) => [title, lastUsed]).sort()).toEqual([
    ["Never used", null],
    ["Old use", firstUse],
  ]);
  take(
    await knowledge["knowledge.decide"](
      who,
      { items: unused.map(basis), decision: "retire", reason: "Unused." },
      s.next(),
    ),
  );
  expect(await list()).toEqual([]);
  take(
    await knowledge["knowledge.decide"](
      who,
      { items: [basis(never)], decision: "restore" },
      s.next(),
    ),
  );
  expect(take(await knowledge["knowledge.get"](who, { id: never.id }, s.next()))).toMatchObject({
    state: "in_use",
    version: 2,
  });
  take(
    await knowledge["knowledge.decide"](
      who,
      { items: [basis(old)], decision: "restore" },
      s.next(),
    ),
  );
  expect(await list()).toEqual([]);
});

test("batch rejection has one reason, leaves unselected arrivals, and skips a changed version", async () => {
  const s = await story([agent("one")]);
  const { knowledge } = s.services();
  const at = s.world.clock.now();
  const first = call();
  const stale = call();
  const arrival = call();
  const internet = call();
  s.world.store.change((tx) => {
    for (const [id, version] of [
      [first, 1],
      [stale, 2],
      [arrival, 1],
      [internet, 1],
    ] as const) {
      tx.table("knowledge_items").add({
        id,
        project_id: null,
        kind: "lesson",
        state: "suggested",
        version,
        created_at: at,
        ...(id === internet && { from_internet: 1 }),
      });
      for (let n = 1; n <= version; n++) {
        tx.table("knowledge_versions").add({
          id: `${id}/${n}`,
          item_id: id,
          version: n,
          title: lesson.title,
          applies_when: lesson.appliesWhen,
          body: lesson.body,
          actor: who.actor,
          created_at: at,
        });
      }
    }
  });
  expect(
    await knowledge["knowledge.decide"](
      who,
      { items: [{ id: first, version: 1 }], decision: "keep", edit: lesson },
      s.next(),
    ),
  ).toMatchObject({
    ok: false,
    problems: [{ code: "invalid" }],
  });
  const batch = [
    { id: first, version: 1 },
    { id: stale, version: 1 },
  ];
  expect(
    await knowledge["knowledge.decide"](who, { items: batch, decision: "reject" }, s.next()),
  ).toMatchObject({ ok: false, problems: [{ code: "invalid" }] });
  expect(
    await knowledge["knowledge.decide"](
      who,
      { items: [{ id: internet, version: 1 }, ...batch], decision: "approve" },
      s.next(),
    ),
  ).toMatchObject({ ok: false, problems: [{ code: "invalid" }] });
  expect(
    await knowledge["knowledge.decide"](
      who,
      { items: batch, decision: "reject", reason: "It is already documented." },
      s.next(),
    ),
  ).toMatchObject({
    ok: false,
    problems: [
      {
        code: "changed_meanwhile",
        text: expect.stringContaining("One entry changed and was skipped."),
      },
    ],
  });
  expect(take(await knowledge["knowledge.get"](who, { id: first }, s.next()))).toMatchObject({
    state: "rejected",
    reason: "It is already documented.",
  });
  const pending = take(
    await knowledge["knowledge.search"](who, { state: "suggested" }, s.next()),
  ).items;
  expect(pending.map(({ id, version }) => [id, version]).sort()).toEqual(
    [
      [stale, 2],
      [arrival, 1],
      [internet, 1],
    ].sort(),
  );
});

test.each([false, true])(
  "batch approval reports every outcome at capacity (stale entry: %s)",
  async (stale) => {
    const s = await story([agent("one")]);
    const { knowledge } = s.services();
    const suggested = [call(), call(), call()];
    const at = s.world.clock.now();
    s.world.store.change((tx) => {
      for (let n = 0; n < 199; n++) {
        tx.table("knowledge_items").add({
          id: id<"knowledge">().parse(s.world.clock.newId()),
          project_id: null,
          kind: "lesson",
          state: "in_use",
          version: 1,
          created_at: at,
        });
      }
      for (const entry of suggested) {
        tx.table("knowledge_items").add({
          id: entry,
          project_id: null,
          kind: "lesson",
          state: "suggested",
          version: 1,
          created_at: at,
        });
        tx.table("knowledge_versions").add({
          id: `${entry}/1`,
          item_id: entry,
          version: 1,
          title: lesson.title,
          applies_when: lesson.appliesWhen,
          body: lesson.body,
          actor: who.actor,
          created_at: at,
        });
      }
    });
    const items = suggested
      .slice(0, stale ? 3 : 2)
      .map((id, index) => ({ id, version: index === 2 ? 2 : 1 }));
    const result = await knowledge["knowledge.decide"](
      who,
      { items, decision: "approve" },
      s.next(),
    );
    expect(result).toMatchObject({
      ok: false,
      problems: [
        { code: "invalid", text: expect.stringContaining("1 entry was approved.") },
        ...(stale
          ? [
              {
                code: "changed_meanwhile",
                text: expect.stringContaining("One entry changed and was skipped."),
              },
            ]
          : []),
      ],
    });
    expect(
      take(await knowledge["knowledge.search"](who, { state: "suggested" }, s.next()))
        .items.map(({ id }) => id)
        .sort(),
    ).toEqual(suggested.slice(1).sort());
  },
);
