import { expect, test } from "bun:test";
import { agentText, type ProjectId, type Result } from "@runvo/core";
import { fakeVault } from "@runvo/fakes";
import { DAY_MS, tidyUp } from "../retention";
import {
  addOwner,
  LOGIN,
  makeWorld,
  pipeline,
  request,
  savePipeline,
  script,
  who,
} from "./world.test";

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.problems[0]?.text);
  return result.value;
}

test("Given reads the original attempt text and sends only masked, delivered messages to allowed readers", async () => {
  const placeholder = "fixture-private-value";
  const hidden = "*".repeat(placeholder.length);
  const previous = "output-private-fixture";
  const details = `Long input
${"x".repeat(1000)}
Last line`;
  const hiddenOutput = "*".repeat(previous.length);
  const world = makeWorld(
    (step) => ({ success: true, output: `From ${step}: ${previous}` }),
    undefined,
    fakeVault(),
    () => ({ holds: true }),
  );
  const program = world.live();
  const { starts, runs, door, connections, agents, live, pipelines } = program.services;
  addOwner(world);
  value(
    await connections["secret.save"](who, { name: "HIDDEN", value: placeholder }, request("save")),
  );
  value(
    await connections["secret.save"](
      who,
      { name: "OTHER", value: previous },
      request("save output fixture"),
    ),
  );
  const schema = {
    type: "object",
    properties: { passed: { type: "boolean" } },
    required: ["passed"],
  };
  value(
    await agents["agent.save"](
      who,
      {
        name: "reviewer",
        purpose: "Review the output",
        definition: {
          cli: "claude",
          instructions: "Read carefully.",
          output_schema: schema,
          timeout: "5m",
          max_tool_calls: 20,
        },
      },
      request("agent"),
    ),
  );
  // biome-ignore lint/suspicious/noTemplateCurlyInString: pipeline syntax
  const template = "Input ${{ inputs.title }}\nOutput ${{ steps.source.output }}";
  const yaml = `${pipeline(
    script("source", "    secrets: [HIDDEN]\n    env: { REGION: west }\n"),
    `  - id: check
    type: agent
    use: reviewer@1
    when: { inputs.go: true }
    prompt: |-
      ${template.replaceAll("\n", "\n      ")}
`,
  )}inputs:\n  title: { type: string }\n  details: { type: string }\n  go: { type: boolean }\nconcurrency: { key: review, on_conflict: queue }\n`;
  const pipelineId = await savePipeline(program, yaml);
  const { run } = value(
    await starts["start.now"](
      who,
      { pipeline: pipelineId, inputs: { title: `Review ${placeholder}`, details, go: true } },
      request("start"),
    ),
  );
  if (!run) throw new Error("No run");
  const visitor = { caller: who, listener: "local" as const, address: "1.1.1.1" };
  const view = async () => value(await runs["run.get"](who, { id: run }, request("get")));
  const read = (
    input: { attempt: string; id: string } | { id: string; step: string },
    caller = who,
  ) => door.handle({ ...visitor, caller }, "run.given", input);
  expect(await read({ id: run, step: "check" })).toMatchObject({
    ok: true,
    value: {
      type: "agent",
      text: {
        state: "template",
        prompt: `Read carefully.

${template}`,
      },
    },
  });
  expect(await read({ id: run, step: "source" })).toEqual({
    ok: true,
    value: {
      type: "script",
      image: "alpine:3",
      command: "./source.sh",
      env: ["REGION"],
      secrets: ["HIDDEN"],
    },
  });
  expect(await view()).toMatchObject({
    inputs: { title: `Review ${hidden}` },
    title: `Review ${hidden}`,
  });
  expect(world.facts(run).inputs.title === `Review ${placeholder}`).toBe(true);

  const queued = value(
    await starts["start.now"](
      who,
      { pipeline: pipelineId, inputs: { title: "Queued", details: "", go: true } },
      request("queue"),
    ),
  );
  if (!queued.run) throw new Error("No queued run");
  expect(
    value(await runs["run.get"](who, { id: queued.run }, request("queued view"))).waitingFor,
  ).toEqual({ id: run, name: `Review ${hidden}` });
  expect(
    value(await runs["run.list"](who, { pipeline: pipelineId }, request("list"))).items.find(
      ({ id }) => id === run,
    )?.title,
  ).toBe(`Review ${hidden}`);
  expect(
    value(await pipelines["pipeline.get"](who, { id: pipelineId }, request("pipeline"))).lastRun
      ?.waitingFor?.name,
  ).toBe(`Review ${hidden}`);
  value(
    await runs["run.press"](
      who,
      {
        id: queued.run,
        button: "stop_run",
        basis: value(await runs["run.get"](who, { id: queued.run }, request("queue basis"))).basis,
      },
      request("stop queue"),
    ),
  );

  const beforeWork = world.store.read((tx) => tx.events.last());
  world.boot(program);
  expect(
    await world.pass(400, () => world.facts(run).attempts.at(-1)?.agent?.active === true),
  ).toBe(true);
  const first = world.facts(run).attempts.at(-1)?.id;
  if (!first) throw new Error("No first attempt");
  expect(world.facts(run).attempts[0]?.output?.includes(previous)).toBe(true);
  const prompt = `Read carefully.\n\nInput Review ${hidden}\nOutput From source: ${hiddenOutput}\n\n${agentText("output", [JSON.stringify(schema)])}`;
  expect(await read({ id: run, attempt: first })).toMatchObject({
    ok: true,
    value: {
      type: "agent",
      agent: "claude",
      actualModel: "best",
      saved: { name: "reviewer", version: 1 },
      timeout: "5m",
      callLimit: 20,
      text: { state: "recorded", prompt, messages: [] },
    },
  });
  expect(JSON.stringify(await view())).not.toContain(JSON.stringify(prompt).slice(1, -1));
  expect(JSON.stringify(await view())).not.toContain(JSON.stringify(template).slice(1, -1));
  expect(JSON.stringify((await view()).steps)).not.toContain(JSON.stringify(details).slice(1, -1));
  for await (const event of live.follow(who, [{ run }], beforeWork)) {
    if (event.is !== "run") continue;
    expect(event.run).not.toHaveProperty("inputs");
    expect(event.run.steps.find(({ name }) => name === "check")).not.toHaveProperty("when");
    expect(JSON.stringify(event.run)).not.toContain(JSON.stringify(details).slice(1, -1));
    expect(JSON.stringify(event.run)).not.toContain(JSON.stringify(template).slice(1, -1));
    break;
  }
  world.store.change((tx) => {
    const row = tx.table("runs").get(run);
    const next = structuredClone(row);
    const agent = next?.facts.attempts.find(({ id }) => id === first)?.agent;
    if (!row || !next || !agent) throw new Error("No conversation");
    agent.messages.unshift({
      id: "01900000-0000-7000-8000-000000000015",
      kind: "record",
      state: "applied",
      text: "Earlier conversation.",
    });
    agent.messages.push(
      {
        id: "01900000-0000-7000-8000-000000000011",
        kind: "answer",
        state: "applied",
        text: `Yes: ${placeholder}`,
      },
      {
        id: "01900000-0000-7000-8000-000000000012",
        kind: "continue",
        state: "withdrawn",
        text: "Go on.",
      },
      {
        id: "01900000-0000-7000-8000-000000000013",
        kind: "warning",
        state: "in_doubt",
        text: "Check first.",
      },
      { id: "unsent", kind: "answer", state: "due", text: "Still queued." },
    );
    tx.table("runs").replace(row, next);
  });
  expect(await read({ id: run, attempt: first })).toMatchObject({
    ok: true,
    value: {
      text: {
        state: "recorded",
        prompt,
        messages: [
          { kind: "answer", text: `Yes: ${hidden}` },
          { kind: "continue", text: "Go on." },
          { kind: "warning", text: "Check first." },
          { kind: "record", text: "Earlier conversation." },
        ],
      },
    },
  });
  expect(JSON.stringify(await read({ id: run, attempt: first })).includes("Still queued.")).toBe(
    false,
  );
  const { project } = await view();
  const key = {
    ...who,
    entry: "cli" as const,
    key: { id: "reader", name: "Reader", may: "read" as const, projects: [project] },
  };
  const outside = {
    ...key,
    key: { ...key.key, projects: ["01900000-0000-7000-8000-000000000500" as ProjectId] },
  };
  expect((await read({ id: run, attempt: first }, key)).ok).toBe(true);
  expect(await read({ id: queued.run, attempt: first }, key)).toMatchObject({
    ok: false,
    problems: [{ code: "not_found" }],
  });
  expect((await door.handle(visitor, "run.given", { attempt: first })).ok).toBe(false);
  expect(await read({ id: run, attempt: first }, outside)).toMatchObject({
    ok: false,
    problems: [{ code: "not_found" }],
  });
  expect(
    await door.handle({ listener: "local", address: visitor.address }, "run.given", {
      id: run,
      attempt: first,
    }),
  ).toMatchObject({ ok: false, problems: [{ code: "signed_out" }] });

  value(
    await runs["run.press"](
      who,
      { id: run, button: "stop_run", basis: (await view()).basis },
      request("stop"),
    ),
  );
  expect(await world.pass(400, () => world.facts(run).state === "stopped")).toBe(true);
  value(
    await runs["run.press"](
      who,
      { id: run, button: "restart_step", step: "check", basis: (await view()).basis },
      request("restart"),
    ),
  );
  expect(
    await world.pass(400, () => world.facts(run).attempts.at(-1)?.agent?.active === true),
  ).toBe(true);
  const second = world.facts(run).attempts.at(-1)?.id;
  if (!second) throw new Error("No second attempt");
  expect(second).not.toBe(first);
  expect(await read({ id: run, attempt: second })).toMatchObject({
    ok: true,
    value: {
      text: {
        state: "recorded",
        prompt: expect.stringContaining(`${prompt}\n\nPrevious tries in this run`),
        messages: [],
      },
    },
  });
  expect(await read({ id: run, attempt: first })).toMatchObject({
    ok: true,
    value: {
      text: {
        messages: expect.arrayContaining([
          expect.objectContaining({ kind: "answer", text: `Yes: ${hidden}` }),
        ]),
      },
    },
  });
  program.dead = true;
  world.clock.pass(15 * DAY_MS);
  await tidyUp({ ...world, backend: world.runner });
  const restarted = world.live();
  const readAfter = () =>
    restarted.services.door.handle(visitor, "run.given", { id: run, attempt: first });
  expect(await readAfter()).toMatchObject({
    ok: true,
    value: { text: { state: "recorded", prompt } },
  });
  const { runs: finishing } = restarted.services;
  const ending = value(await finishing["run.get"](who, { id: run }, request("before stop")));
  value(
    await finishing["run.press"](
      who,
      { id: run, button: "stop_run", basis: ending.basis },
      request("stop again"),
    ),
  );
  world.boot(restarted);
  expect(await world.pass(400, () => world.facts(run).state === "stopped")).toBe(true);
  const owner = { ...visitor, session: "owner-session" };
  const preview = value(
    await restarted.services.door.handle(owner, "system.space_to_free", { id: run }),
  );
  expect(
    value(
      await restarted.services.door.handle(
        owner,
        "system.free_up_space",
        { id: run, basis: preview.basis },
        request("free"),
      ),
    ).runs,
  ).toBe(1);
  await tidyUp({ ...world, backend: world.runner });
  expect(await readAfter()).toMatchObject({
    ok: true,
    value: {
      text: {
        state: "recorded",
        prompt,
        messages: expect.arrayContaining([
          expect.objectContaining({ kind: "answer", text: `Yes: ${hidden}` }),
        ]),
      },
    },
  });
  restarted.dead = true;
  world.clock.pass(14 * DAY_MS);
  const after = () =>
    world.live().services.door.handle(visitor, "run.given", { id: run, attempt: first });
  expect(await after()).toMatchObject({ ok: true, value: { text: { state: "recorded", prompt } } });
  await tidyUp({ ...world, backend: world.runner });
  expect(await after()).toMatchObject({ ok: true, value: { text: { state: "removed" } } });
});

test("Given shows the template until an agent receives its prompt and marks a skipped agent", async () => {
  const world = makeWorld();
  const program = world.live();
  const { starts, runs } = program.services;
  addOwner(world);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: pipeline syntax
  const template = "Review ${{ inputs.title }}";
  const yaml = `${pipeline(
    `  - id: skipped
    type: agent
    agent: claude
    when: { inputs.go: true }
    prompt: ${template}
`,
    `  - id: pending
    type: agent
    agent: claude
    prompt: ${template}
`,
  )}inputs:\n  title: { type: string }\n  go: { type: boolean }\n`;
  const pipelineId = await savePipeline(program, yaml);
  const { run } = value(
    await starts["start.now"](
      who,
      { pipeline: pipelineId, inputs: { title: "this change", go: false } },
      request("start"),
    ),
  );
  if (!run) throw new Error("No run");
  world.store.change((tx) => tx.table("logins").remove(LOGIN));
  world.boot(program);
  expect(await world.pass(100, () => world.facts(run).attempts[1]?.agent !== undefined)).toBe(true);
  const [skipped, pending] = world.facts(run).attempts;
  if (!skipped || !pending) throw new Error("No steps");
  expect(pending.agent?.messages[0]).toMatchObject({
    kind: "prompt",
    text: "Review this change",
    state: "due",
  });
  expect(
    await runs["run.given"](who, { id: run, attempt: pending.id }, request("pending")),
  ).toMatchObject({
    ok: true,
    value: { text: { state: "template", prompt: template } },
  });
  expect(
    await runs["run.given"](who, { id: run, attempt: skipped.id }, request("skipped")),
  ).toMatchObject({
    ok: true,
    value: { text: { state: "skipped", prompt: template } },
  });
});
