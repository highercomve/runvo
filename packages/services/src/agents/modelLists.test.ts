import { expect, test } from "bun:test";
import type { Result } from "@runvo/core";
import { addOwner, makeWorld, pipeline, request, script, who } from "../runs/world.test";

const claude = [[{ agent: "claude", model: "opus" }]];
const codex = [[{ agent: "codex", model: "gpt" }]];

const agent = (fields: string) =>
  `  - id: work\n    type: agent\n    prompt: Work\n    ${fields}\n`;

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.value;
}

test("a model list has optimistic versions and each pipeline version keeps its own copy", async () => {
  const world = makeWorld();
  addOwner(world);
  const { agents, projects, pipelines } = world.live().services;
  const project = value(
    await projects["project.save"](who, { name: "Project" }, request("project")),
  ).id;
  const name = "building";
  const yaml = pipeline(agent("pick_from: building"));
  expect(
    value(await pipelines["pipeline.check"](who, { project, yaml }, request("check"))).problems,
  ).toMatchObject([{ text: 'There is no model list named "building".' }]);
  const invalid = pipeline(agent("pick_from: [[{agent: missing, model: anything}]]"));
  expect(
    value(
      await pipelines["pipeline.check"](who, { project, yaml: invalid }, request("unknown CLI")),
    ).problems,
  ).toMatchObject([{ text: 'There is no agent "missing".' }]);
  const first = value(
    await agents["agent.save_model_list"](who, { name, levels: claude }, request("list 1")),
  );
  expect(
    await agents["agent.save_model_list"](who, { name, levels: claude }, request("duplicate")),
  ).toMatchObject({
    ok: false,
    problems: [{ text: 'A model list named "building" already exists. Choose another name.' }],
  });
  expect(value(await agents["agent.model_lists"](who, {}, request("lists")))).toEqual([first]);
  const before = value(
    await pipelines["pipeline.save"](who, { project, yaml }, request("pipeline 1")),
  );
  expect(
    await agents["agent.save_model_list"](
      who,
      { name, basedOn: 2, levels: codex },
      request("stale"),
    ),
  ).toMatchObject({ ok: false, problems: [{ code: "changed_meanwhile" }] });
  expect(
    value(
      await agents["agent.save_model_list"](
        who,
        { name, basedOn: 1, levels: codex },
        request("list 2"),
      ),
    ),
  ).toEqual({ name, version: 2, levels: codex });
  expect(await agents["agent.delete_model_list"](who, { name }, request("in use"))).toMatchObject({
    ok: false,
  });
  const after = value(
    await pipelines["pipeline.save"](
      who,
      { project, id: before.id, basedOn: 1, yaml },
      request("pipeline 2"),
    ),
  );
  expect(
    value(pipelines.compiled(before.id, before.version)).compiled.steps[0]?.step,
  ).toMatchObject({ pick_from: claude });
  expect(value(pipelines.compiled(after.id, after.version)).compiled.steps[0]?.step).toMatchObject({
    pick_from: codex,
  });
  expect(
    value(await pipelines["pipeline.get"](who, { id: before.id, version: 1 }, request("yaml")))
      .yaml,
  ).toBe(yaml);
  value(await pipelines["pipeline.delete"](who, { id: after.id }, request("delete pipeline")));
  value(await agents["agent.delete_model_list"](who, { name }, request("delete list")));
  expect(value(await agents["agent.model_lists"](who, {}, request("list after delete")))).toEqual(
    [],
  );
  expect(
    value(await agents["agent.save_model_list"](who, { name, levels: claude }, request("recreate")))
      .version,
  ).toBe(3);
});

test("saved agents and check fixes resolve named lists", async () => {
  const world = makeWorld();
  addOwner(world);
  const { agents, projects, pipelines } = world.live().services;
  const project = value(
    await projects["project.save"](who, { name: "Project" }, request("project")),
  ).id;
  const definition = { pick_from: "building" };
  expect(
    await agents["agent.save"](
      who,
      { name: "fixer", purpose: "Fix", definition },
      request("unknown"),
    ),
  ).toMatchObject({ ok: false });
  value(
    await agents["agent.save_model_list"](
      who,
      { name: "building", levels: claude },
      request("list"),
    ),
  );
  expect(
    await agents["agent.save"](
      who,
      { name: "fixer", purpose: "Fix", definition: { ...definition, cli: "claude" } },
      request("conflict"),
    ),
  ).toMatchObject({ ok: false });
  value(
    await agents["agent.save"](
      who,
      { name: "fixer", purpose: "Fix", definition },
      request("create"),
    ),
  );
  expect(
    await agents["agent.delete_model_list"](who, { name: "building" }, request("in use")),
  ).toMatchObject({ ok: false });
  const yaml = pipeline(agent("use: fixer@1"), script("check", "    fix: {use: fixer@1}\n"));
  const saved = value(
    await pipelines["pipeline.save"](who, { project, yaml }, request("pipeline")),
  );
  expect(
    value(pipelines.compiled(saved.id))
      .compiled.steps.filter(({ step }) => step.type === "agent")
      .map(({ step }) => step),
  ).toMatchObject([
    { id: "work", pick_from: claude },
    { id: "check-fix-1", pick_from: claude },
    { id: "check-fix-2", pick_from: claude },
  ]);
});

test("inline choices check the known model and effort, while named lists keep owner choices", async () => {
  const world = makeWorld();
  addOwner(world);
  world.store.change((tx) => {
    const table = tx.table("logins");
    const login = table.find({ agent: "claude" })[0];
    if (login)
      table.replace(login, {
        ...login,
        models: [{ id: "opus", name: "Opus", efforts: ["medium"] }],
      });
  });
  const { agents, projects, pipelines } = world.live().services;
  const project = value(
    await projects["project.save"](who, { name: "Project" }, request("project")),
  ).id;
  const missing = "{agent: claude, model: wrong}";
  const effort = "{agent: claude, model: opus, effort: wrong}";
  expect(
    value(
      await pipelines["pipeline.check"](
        who,
        { project, yaml: pipeline(agent(`pick_from: [[${missing}]]`)) },
        request("model"),
      ),
    ).problems,
  ).toMatchObject([
    {
      at: { step: "work", field: "pick_from" },
      text: expect.stringContaining('doesn\'t offer the model "wrong"'),
    },
  ]);
  expect(
    value(
      await pipelines["pipeline.check"](
        who,
        {
          project,
          yaml: pipeline(script("check", `    fix: {pick_from: [[${effort}]], rounds: 1}\n`)),
        },
        request("effort"),
      ),
    ).problems,
  ).toMatchObject([
    {
      at: { step: "check", field: "fix.pick_from" },
      text: expect.stringContaining('doesn\'t offer the effort "wrong"'),
    },
  ]);
  expect(
    await agents["agent.save"](
      who,
      {
        name: "fixer",
        purpose: "Fix",
        definition: { pick_from: [[{ agent: "claude", model: "opus", effort: "wrong" }]] },
      },
      request("saved effort"),
    ),
  ).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining('doesn\'t offer the effort "wrong"') }],
  });
  const levels = [[{ agent: "claude", model: "wrong" }]];
  value(
    await agents["agent.save_model_list"](who, { name: "named", levels }, request("named list")),
  );
  expect(
    value(
      await pipelines["pipeline.check"](
        who,
        { project, yaml: pipeline(agent("pick_from: named")) },
        request("named check"),
      ),
    ).problems,
  ).toEqual([]);
});

test("model lists reject unknown CLIs on save and when compiling an existing row", async () => {
  const world = makeWorld();
  addOwner(world);
  const { agents, projects, pipelines } = world.live().services;
  const project = value(
    await projects["project.save"](who, { name: "Project" }, request("project")),
  ).id;
  const levels = [[{ agent: "missing", model: "any" }]];
  expect(
    await agents["agent.save_model_list"](who, { name: "invalid", levels }, request("unknown CLI")),
  ).toMatchObject({ ok: false, problems: [{ text: 'There is no agent "missing".' }] });
  world.store.change((tx) => tx.table("model_lists").add({ id: "old-list", levels, version: 1 }));
  expect(
    value(
      await pipelines["pipeline.check"](
        who,
        { project, yaml: pipeline(agent("pick_from: old-list")) },
        request("old list"),
      ),
    ).problems,
  ).toMatchObject([{ text: 'There is no agent "missing".' }]);
});

test("pipeline versions keep the quota policy of their saved model list", async () => {
  const world = makeWorld();
  addOwner(world);
  const { agents, projects, pipelines } = world.live().services;
  const project = value(
    await projects["project.save"](who, { name: "Project" }, request("project")),
  ).id;
  const name = "building";
  const yaml = pipeline(agent("pick_from: building"));
  const save = (onLimit: "next" | "wait", basedOn?: number) =>
    agents["agent.save_model_list"](
      who,
      { name, levels: claude, onLimit, basedOn },
      request(onLimit),
    );
  expect(value(await save("next")).onLimit).toBe("next");
  const first = value(await pipelines["pipeline.save"](who, { project, yaml }, request("first")));
  expect(value(await save("wait", 1)).onLimit).toBe("wait");
  const second = value(
    await pipelines["pipeline.save"](
      who,
      { project, id: first.id, basedOn: 1, yaml },
      request("second"),
    ),
  );
  expect(value(pipelines.compiled(first.id, 1)).compiled.steps[0]?.step).toMatchObject({
    on_limit: "next",
  });
  expect(value(pipelines.compiled(second.id, 2)).compiled.steps[0]?.step).toMatchObject({
    on_limit: "wait",
  });
});
