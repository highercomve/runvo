import { expect, test } from "bun:test";
import type { Caller, Result, SavedAgentDefinition } from "@runvo/core";
import { addOwner, LOGIN, makeWorld, pipeline, request, who } from "../runs/world.test";

const name = "reviewer";

const yaml = (ref = "reviewer@1", tail = "") =>
  pipeline(
    `  # Keep this where it is\n  - id: review\n    type: agent\n    use: ${ref} # Pinned\n${tail}`,
  );

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.value;
}

async function fixture(think?: Parameters<typeof makeWorld>[3]) {
  const world = makeWorld(undefined, undefined, undefined, think);
  addOwner(world);
  const program = world.live();
  const { services } = program;
  let n = 0;
  const next = () => request(`saved-agent-${++n}`);
  const call = <A extends Parameters<typeof services.door.handle>[1]>(
    action: A,
    input: unknown,
    caller: Caller = who,
  ) =>
    services.door.handle(
      { caller, listener: "local", address: "localhost" },
      action,
      input,
      next(),
    );
  const project = value(await services.projects["project.save"](who, { name: "Site" }, next())).id;
  const saveAgent = (definition: SavedAgentDefinition, basedOn?: number) =>
    call("agent.save", { name, purpose: "Review changes", definition, basedOn });

  const savePipeline = (
    source: string,
    before?: { id: Parameters<typeof services.pipelines.compiled>[0]; version: number },
  ) =>
    services.pipelines["pipeline.save"](
      who,
      { project, yaml: source, ...(before && { id: before.id, basedOn: before.version }) },
      next(),
    );
  return { world, program, services, project, next, call, saveAgent, savePipeline };
}

test("saved agents pin the CLI, model, schema, tools and limits, with a step prompt after the instructions", async () => {
  const f = await fixture();
  f.world.store.change((tx) => {
    const login = tx.table("logins").get(LOGIN);
    if (!login) throw new Error("missing login");
    tx.table("logins").replace(login, {
      ...login,
      models: [{ id: "best", name: "Best", efforts: ["high"] }],
    });
  });
  expect(await f.saveAgent({ cli: "missing" })).toMatchObject({
    ok: false,
    problems: [{ at: { field: "agent" } }],
  });
  expect(await f.saveAgent({ cli: "claude", model: "unknown" })).toMatchObject({
    ok: false,
    problems: [{ at: { field: "model" } }],
  });
  expect(await f.saveAgent({ cli: "claude", model: "best", effort: "low" })).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining('effort "low"') }],
  });
  expect(await f.saveAgent({ cli: "claude", effort: "low" })).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("Choose a model") }],
  });
  expect(await f.saveAgent({ cli: "claude", timeout: "later" })).toMatchObject({ ok: false });
  expect(await f.saveAgent({ cli: "claude", tools: ["unknown"] })).toMatchObject({ ok: false });
  expect(await f.saveAgent({ cli: "claude", output_schema: { unknown: true } })).toMatchObject({
    ok: false,
  });
  const schema = {
    type: "object",
    properties: { passed: { type: "boolean" } },
    required: ["passed"],
  };
  value(
    await f.saveAgent({
      cli: "claude",
      model: "best",
      effort: "high",
      instructions: "Review this.",
      output_schema: schema,
      timeout: "5m",
      max_tool_calls: 20,
      knowledge: "suggest",
    }),
  );
  const source = yaml(
    "reviewer@1",
    "    prompt: Focus on tests.\n    timeout: 1m\n    max_tool_calls: 19\n    env: { REGION: west }\n    interaction: { permissions: ask }\n    knowledge: off\n",
  );
  const saved = value(await f.savePipeline(source));
  expect(
    value(await f.services.pipelines["pipeline.get"](who, { id: saved.id }, f.next())).yaml,
  ).toBe(source);
  expect(value(f.services.pipelines.compiled(saved.id)).compiled.steps[0]?.step).toEqual({
    id: "review",
    type: "agent",
    agent: "claude",
    model: "best",
    effort: "high",
    output_schema: schema,
    prompt: "Review this.\n\nFocus on tests.",
    timeout: "1m",
    max_tool_calls: 19,
    env: { REGION: "west" },
    interaction: { permissions: "ask" },
    knowledge: "off",
  });
  const inheriting = value(await f.savePipeline(yaml("reviewer@1")));
  expect(value(f.services.pipelines.compiled(inheriting.id)).compiled.steps[0]?.step).toMatchObject(
    { knowledge: "suggest" },
  );
  const conditional = (field: string) =>
    yaml() +
    `  - id: next\n    type: approval\n    message: Go on?\n    when: { steps.review.output.${field}: true }\n`;
  expect(await f.savePipeline(conditional("passed"))).toMatchObject({ ok: true });
  expect(await f.savePipeline(conditional("unknown"))).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("output_schema") }],
  });
  expect(await f.savePipeline(yaml("reviewer"))).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("newest is reviewer@1") }],
  });
  for (const field of [
    "agent: claude",
    "model: best",
    "effort: high",
    "tools: []",
    "output_schema: {}",
    "interactive: false",
  ]) {
    expect(await f.savePipeline(yaml("reviewer@1", `    ${field}\n`))).toMatchObject({
      ok: false,
      problems: [{ at: { field: "use" } }],
    });
  }
  for (const max of [20, 21]) {
    expect(await f.savePipeline(yaml("reviewer@1", `    max_tool_calls: ${max}\n`))).toMatchObject({
      ok: false,
      problems: [{ at: { field: "max_tool_calls" } }],
    });
  }
  value(await f.saveAgent({ cli: "claude", tools: ["gh"] }, 1));
  expect(await f.savePipeline(yaml("reviewer@2"))).toMatchObject({
    ok: false,
    problems: [{ at: { field: "prompt" } }],
  });
  expect(await f.savePipeline(yaml("reviewer@2", "    prompt: Here is the task.\n"))).toMatchObject(
    { ok: false, problems: [{ at: { field: "tools" } }] },
  );
  f.world.store.change((tx) =>
    tx.table("tool_logins").add({
      id: LOGIN,
      name: "work",
      tool: "gh",
      projects: [f.project],
      defaults: [f.project],
      enabled: false,
      revision: 0,
    }),
  );
  const authorized = value(
    await f.savePipeline(
      yaml("reviewer@2", "    prompt: Here is the task.\n    max_tool_calls: 500\n"),
    ),
  );
  expect(
    await f.savePipeline(
      yaml("reviewer@2", "    prompt: Here is the task.\n    max_tool_calls: 501\n"),
    ),
  ).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("default limit of 500") }],
  });
  expect(value(f.services.pipelines.compiled(authorized.id)).compiled.steps[0]?.step).toMatchObject(
    { tools: ["gh"], prompt: "Here is the task." },
  );
  f.world.store.change((tx) => {
    const login = tx.table("logins").get(LOGIN);
    if (login) tx.table("logins").replace(login, { ...login, models: [] });
  });
  expect(await f.savePipeline(yaml())).toMatchObject({
    ok: false,
    problems: [{ at: { field: "use" }, text: expect.stringContaining("reviewer@1") }],
  });
});

test("a new saved agent version changes no pipeline or run, and restarting a run or step uses the old version", async () => {
  const heard: string[] = [];
  const f = await fixture((messages) => {
    heard.push(...messages);
    return {};
  });
  value(await f.saveAgent({ cli: "claude", instructions: "Use the first definition." }));
  const saved = value(await f.savePipeline(yaml()));
  f.world.boot(f.program);
  const { run } = value(
    await f.services.starts["start.now"](who, { pipeline: saved.id, inputs: {} }, f.next()),
  );
  if (!run) throw new Error("missing run");
  expect(await f.world.pass(200, () => f.world.facts(run).state === "succeeded")).toBe(true);
  const snapshot = value(f.services.pipelines.compiled(saved.id));
  const oldRun = f.world.facts(run).compiled;
  value(await f.saveAgent({ cli: "claude", instructions: "Use the second definition." }, 1));
  expect(value(f.services.pipelines.compiled(saved.id))).toEqual(snapshot);
  expect(f.world.facts(run).compiled).toEqual(oldRun);
  expect(
    value(
      await f.call("agent.update_pipelines", {
        name,
        version: 2,
        pipelines: [{ id: saved.id, basedOn: 1 }],
      }),
    )[0]?.result.ok,
  ).toBe(true);
  expect(value(f.services.pipelines.compiled(saved.id)).compiled.steps[0]?.step).toMatchObject({
    prompt: "Use the second definition.",
  });
  f.program.dead = true;
  const restarted = f.world.live();
  f.world.boot(restarted);
  const view = value(await restarted.services.runs["run.get"](who, { id: run }, f.next()));
  value(
    await restarted.services.runs["run.press"](
      who,
      { id: run, basis: view.basis, button: "restart_step", step: "review" },
      f.next(),
    ),
  );
  expect(await f.world.pass(200, () => heard.length === 2)).toBe(true);
  expect(await f.world.pass(200, () => f.world.facts(run).state === "succeeded")).toBe(true);
  const current = value(await restarted.services.runs["run.get"](who, { id: run }, f.next()));
  const repeated = value(
    await restarted.services.runs["run.press"](
      who,
      { id: run, basis: current.basis, button: "restart_run" },
      f.next(),
    ),
  );
  expect(repeated.id).not.toBe(run);
  expect(await f.world.pass(200, () => heard.length === 3)).toBe(true);
  expect(heard).toEqual([
    "Use the first definition.",
    expect.stringMatching(/^Use the first definition\.\n\nPrevious tries/),
    "Use the first definition.",
  ]);
});

test("updating two of three pipelines keeps their YAML comments and leaves the unchecked pipeline alone", async () => {
  const f = await fixture();
  value(await f.saveAgent({ cli: "claude", instructions: "Review.", max_tool_calls: 10 }));
  const first = value(await f.savePipeline(yaml()));
  const second = value(
    await f.savePipeline(
      yaml("&review reviewer@1") +
        "  - id: second-review\n    type: agent\n    use: *review # second comment\n",
    ),
  );
  const third = value(await f.savePipeline(yaml("reviewer@1", "    max_tool_calls: 8\n")));
  value(await f.saveAgent({ cli: "claude", instructions: "Review tests.", max_tool_calls: 5 }, 1));
  const list = value(await f.call("agent.saved", {}));
  expect(list[0]).toMatchObject({
    name,
    versions: [{ version: 2 }, { version: 1 }],
    pipelines: expect.arrayContaining([
      { id: first.id, project: f.project, name: first.name, version: 1, uses: [1] },
    ]),
  });
  const updates = value(
    await f.call("agent.update_pipelines", {
      name,
      version: 2,
      pipelines: [first, second].map(({ id }) => ({ id, basedOn: 1 })),
    }),
  );
  expect(updates.map(({ result }) => result.ok)).toEqual([true, true]);
  expect(
    value(await f.services.pipelines["pipeline.get"](who, { id: first.id }, f.next())),
  ).toMatchObject({ version: 2, yaml: yaml("reviewer@2") });
  const updated = value(
    await f.services.pipelines["pipeline.get"](who, { id: second.id }, f.next()),
  );
  expect(updated.yaml).toContain("use: &review reviewer@2 # Pinned");
  expect(updated.yaml).toContain("# second comment");
  expect(value(f.services.pipelines.compiled(third.id)).version).toBe(1);

  value(await f.saveAgent({ cli: "claude", instructions: "Check tests.", max_tool_calls: 5 }, 2));
  const mixed = value(
    await f.call("agent.update_pipelines", {
      name,
      version: 3,
      pipelines: [
        { id: first.id, basedOn: 1 },
        { id: third.id, basedOn: 1 },
        { id: second.id, basedOn: 2 },
      ],
    }),
  );
  expect(mixed.map(({ result }) => (result.ok ? "updated" : result.problems[0]?.code))).toEqual([
    "changed_meanwhile",
    "invalid",
    "updated",
  ]);
  value(
    await f.call("agent.update_pipelines", {
      name,
      version: 3,
      pipelines: [{ id: third.id, basedOn: 1 }],
    }),
  );
  const audit = f.world.store.read((tx) => tx.table("audit").find());
  expect(
    audit.filter(
      (row) => row.action === "agent.update_pipelines" && row.about === name && row.allowed,
    ),
  ).toHaveLength(3);
  expect(
    audit.filter(
      (row) => row.action === "agent.update_pipelines" && row.about === first.id && row.allowed,
    ),
  ).toHaveLength(1);
  expect(
    audit.filter(
      (row) => row.action === "agent.update_pipelines" && row.about === third.id && row.allowed,
    ),
  ).toHaveLength(2);
  expect(
    [first, second, third].map(({ id }) => value(f.services.pipelines.compiled(id)).version),
  ).toEqual([2, 3, 1]);
});

test("only the owner in the app can change saved agents, and archiving keeps current pipelines working", async () => {
  const f = await fixture();
  const key: Caller = { ...who, entry: "cli" };
  const then = {
    name,
    purpose: "Review changes",
    definition: { cli: "claude", instructions: "Review." },
  };
  expect(await f.call("agent.save", then, key)).toMatchObject({
    ok: false,
    problems: [{ code: "not_allowed" }],
  });
  value(await f.call("agent.save", then));
  expect(await f.call("agent.save", then)).toMatchObject({
    ok: false,
    problems: [{ code: "invalid", text: expect.stringContaining("already exists") }],
  });
  const saved = value(await f.savePipeline(yaml()));
  value(await f.saveAgent(then.definition, 1));
  expect(await f.call("agent.delete", { name })).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("archive") }],
  });
  for (const action of ["agent.archive", "agent.delete"] as const) {
    expect(await f.call(action, { name }, key)).toMatchObject({
      ok: false,
      problems: [{ code: "not_allowed" }],
    });
  }
  value(await f.call("agent.archive", { name }));
  expect(await f.savePipeline(yaml())).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("archived") }],
  });
  expect(await f.call("agent.save", then)).toMatchObject({
    ok: false,
    problems: [{ code: "invalid", text: expect.stringContaining("already exists") }],
  });
  expect(await f.savePipeline(yaml("reviewer@2"), saved)).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("archived") }],
  });
  const renamed = yaml("reviewer@1", "    prompt: Updated task.\n").replace(
    "id: review",
    "id: check",
  );
  expect(
    await f.savePipeline(renamed + "  - { id: another, type: agent, use: reviewer@1 }\n", saved),
  ).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("archived") }],
  });
  expect(await f.savePipeline(renamed, saved)).toMatchObject({ ok: true });
  expect(value(f.services.pipelines.compiled(saved.id)).compiled.steps[0]?.step).toMatchObject({
    id: "check",
    prompt: "Review.\n\nUpdated task.",
  });
  expect(
    await f.services.starts["start.now"](who, { pipeline: saved.id, inputs: {} }, f.next()),
  ).toMatchObject({ ok: true });
  const current = value(
    await f.services.pipelines["pipeline.get"](who, { id: saved.id }, f.next()),
  );
  value(
    await f.savePipeline(
      pipeline("  - { id: other, type: agent, agent: claude, prompt: Say hello. }\n"),
      current,
    ),
  );
  value(await f.call("agent.delete", { name }));
  expect(value(await f.call("agent.saved", {}))).toEqual([]);
  expect(value(f.services.pipelines.compiled(saved.id, 1)).compiled.steps[0]?.step).toMatchObject({
    prompt: "Review.",
  });
  expect(
    f.world.store.read((tx) => tx.table("audit").find({ about: name })).map(({ action }) => action),
  ).toEqual(["agent.delete", "agent.archive", "agent.save", "agent.save"]);
  expect(
    value(await f.saveAgent({ cli: "claude", instructions: "A different definition." })),
  ).toEqual({ name, version: 3 });
  expect(await f.savePipeline(yaml())).toMatchObject({
    ok: false,
    problems: [{ code: "not_found" }],
  });
});

test("a saved fixing agent is pinned, listed and can be updated", async () => {
  const f = await fixture();
  value(
    await f.saveAgent({
      cli: "claude",
      instructions: `Keep all checks for \${{ inputs.target }}.`,
      max_tool_calls: 20,
    }),
  );
  const source = `version: 1
name: Verify
inputs: { target: { type: string } }
steps:
  - id: checks
    fix: { use: reviewer@1, max_tool_calls: 10, prompt: Keep the plan. }
    parallel:
      - { id: rules, type: script, image: alpine:3, run: "./rules.sh" }
`;
  const saved = value(await f.savePipeline(source));
  const compiled = value(f.services.pipelines.compiled(saved.id)).compiled;
  const fixes = compiled.steps.filter(({ repair }) => repair);
  expect(fixes).toHaveLength(2);
  for (const fix of fixes) {
    expect(fix).toMatchObject({
      step: { agent: "claude", max_tool_calls: 10, output_schema: { required: ["fixed", "why"] } },
      repair: { prompt: `Keep all checks for \${{ inputs.target }}.\n\nKeep the plan.` },
    });
  }
  value(
    await f.saveAgent(
      { cli: "codex", instructions: "Keep the original commands.", max_tool_calls: 20 },
      1,
    ),
  );
  const listed = value(await f.services.agents["agent.saved"](who, {}, f.next()));
  expect(listed.find((agent) => agent.name === name)?.pipelines.map(({ uses }) => uses)).toEqual([
    [1],
  ]);
  expect(f.services.pipelines.updateAgent(who, saved.id, saved.version, name, 2).ok).toBe(true);
  expect(
    value(await f.services.pipelines["pipeline.get"](who, { id: saved.id }, f.next())).yaml,
  ).toContain("reviewer@2");
  expect(
    value(f.services.pipelines.compiled(saved.id)).compiled.steps.find(({ repair }) => repair)
      ?.step,
  ).toMatchObject({ agent: "codex" });
});
