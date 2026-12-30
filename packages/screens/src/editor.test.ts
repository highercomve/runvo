import { expect, test } from "bun:test";
import type { PipelineId, ProjectId } from "@runvo/core";
import { modelChoiceKey, ok, pipelineText, refuse } from "@runvo/core";
import { fakeClient, sampleId } from "@runvo/fakes";
import { type Device, openEditor } from "./index";

const project = sampleId<"project">(1) as ProjectId;
const id = sampleId<"pipeline">(2) as PipelineId;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const yaml = `# keep me\nversion: 1\nname: Example\nsteps:\n  - id: build\n    type: script\n    image: alpine:3\n    run: echo hello\n  - id: review\n    type: agent\n    agent: codex\n    prompt: "Read ${"$"}{{ steps.build.output }}"\n  - id: gate\n    type: approval\n    message: Go?\n`;

function device(): Device {
  const values = new Map<string, string>();
  return {
    openLink() {},
    async saveFile() {},
    async copy() {},
    remember: {
      get: (key) => values.get(key),
      set: (key, value) => {
        values.set(key, value);
      },
    },
  };
}

function client() {
  return fakeClient({
    "pipeline.get": () =>
      ok({ id, project, name: "Example", on: true, version: 4, yaml, images: [], savedInputs: [] }),
    "pipeline.save": (input) =>
      ok({
        id,
        project,
        name: "Example",
        on: true,
        version: (input.basedOn ?? 0) + 1,
        images: [],
        savedInputs: [],
      }),
    "agent.list": () =>
      ok([
        {
          login: sampleId<"login">(3),
          agent: "codex",
          name: "Codex",
          state: "ready",
          slots: 1,
          working: 0,
        },
      ]),
    "agent.choices": () =>
      ok({
        models: [{ id: "server-model", name: "Server model", efforts: ["low", "high"] }],
        at: 1,
      }),
  });
}

test("editor loads, exposes every field group, and gets choices from the server", async () => {
  const api = client();
  const screen = openEditor(api, device(), { project, pipeline: id });
  await flush();
  expect(screen.now().loading).toBe(false);
  expect(screen.now().drawing.rows.map((r) => r.steps[0]?.name)).toEqual([
    "build",
    "review",
    "gate",
  ]);
  expect(screen.now().fields.map((f) => f.name)).toContain("concurrency.on_conflict");
  screen.pick("review");
  await flush();
  expect(screen.now().fields.map((f) => f.name)).toContain("interaction.notify");
  expect(screen.now().fields.map((f) => f.name)).toContain("resources.cpu");
  expect(screen.now().fields.find((f) => f.name === "knowledge")).toMatchObject({
    value: "read",
    choices: {
      is: "ready",
      value: [
        { id: "off", name: "Off" },
        { id: "read", name: "Read" },
        { id: "suggest", name: "Read and suggest" },
      ],
    },
  });
  screen.set("knowledge", "suggest");
  expect(screen.now().fields.find((f) => f.name === "knowledge")?.value).toBe("suggest");
  expect(screen.now().fields.find((f) => f.name === "agent")?.choices).toMatchObject({
    is: "ready",
    value: [{ id: "codex" }],
  });
  expect(screen.now().fields.find((f) => f.name === "model")?.choices).toMatchObject({
    is: "ready",
    value: [{ id: "server-model" }],
  });
  screen.set("model", "server-model");
  expect(screen.now().fields.find((f) => f.name === "effort")?.choices).toMatchObject({
    value: [{ id: "low" }, { id: "high" }],
  });
  screen.askChoicesAgain();
  await flush();
  expect(
    api.asked.some(
      (call) =>
        call.action === "agent.choices" &&
        typeof call.input === "object" &&
        call.input !== null &&
        "askAgain" in call.input &&
        call.input.askAgain === true,
    ),
  ).toBe(true);
  screen.pick("gate");
  expect(screen.now().fields.map((f) => f.name)).toContain("on_reject");
  screen.close();
});

test("edits, results, step problems, group settings, comments, and undo share one YAML", async () => {
  const screen = openEditor(client(), device(), { project, yaml });
  expect(screen.now().canSave).toBe(true);
  screen.edit({
    do: "add",
    step: { id: "lint", type: "script", image: "alpine:3", run: "echo lint" },
    at: { beside: "build" },
  });
  const group = screen.now().drawing.rows[0]?.group;
  expect(group).toBe("build-lint");
  screen.pick(group);
  screen.set("fail_fast", true);
  expect(screen.now().fields.find((f) => f.name === "fail_fast")?.value).toBe(true);
  screen.pick("review");
  const promptBefore = screen.now().fields.find((field) => field.name === "prompt")?.value;
  screen.insertResultOf("build", "prompt");
  expect(screen.now().fields.find((field) => field.name === "prompt")?.value).not.toEqual(
    promptBefore,
  );
  screen.edit({ do: "rename", step: "build", to: "compile" });
  expect(screen.now().yaml).toContain("steps.compile.output");
  expect(screen.now().yaml).toContain("# keep me");
  screen.edit({ do: "remove", step: "compile" });
  expect(
    screen
      .now()
      .drawing.rows.flatMap((r) => r.steps)
      .find((s) => s.name === "review")?.problems.length,
  ).toBeGreaterThan(0);
  expect(screen.now().canSave).toBe(false);
  screen.undo();
  expect(screen.now().yaml).toContain("id: compile");
  screen.redo();
  expect(screen.now().yaml).not.toContain("id: compile");
  screen.close();
});

test("choosing a saved agent keeps the step's knowledge setting", async () => {
  const api = fakeClient({
    "agent.saved": () =>
      ok([
        {
          name: "reviewer",
          archived: false,
          pipelines: [],
          versions: [
            {
              version: 1,
              purpose: "Review changes",
              definition: { cli: "codex", instructions: "Review the changes.", knowledge: "off" },
            },
          ],
        },
      ]),
  });
  const screen = openEditor(api, device(), { project, yaml });
  await flush();
  screen.pick("review");
  screen.set("use", "reviewer@1");
  expect(screen.now().fields.find((field) => field.name === "knowledge")?.value).toBe("off");
  screen.set("knowledge", "suggest");
  expect(screen.now().yaml).toContain("use: reviewer@1");
  expect(screen.now().yaml).toContain("knowledge: suggest");
  expect(screen.now().fields.find((field) => field.name === "knowledge")?.value).toBe("suggest");
  screen.close();
});

test("places and moves come from the pipeline layout, with problems on moved steps", () => {
  const screen = openEditor(client(), device(), { project, yaml });
  expect(screen.places("new")).toContainEqual({ beside: "build" });
  expect(screen.places("review")).toContain("first");
  screen.edit({ do: "move", step: "review", at: "first" });
  expect(screen.now().drawing.rows[0]?.steps[0]?.name).toBe("review");
  expect(screen.now().drawing.rows[0]?.steps[0]?.problems.length).toBeGreaterThan(0);
  expect(screen.now().canSave).toBe(false);
  screen.close();
});

test("YAML errors keep the last drawing, and field typing is one undo step", () => {
  const screen = openEditor(client(), device(), { project, yaml });
  screen.pick("build");
  screen.set("run", "echo one");
  screen.set("run", "echo two");
  screen.undo();
  expect(screen.now().fields.find((f) => f.name === "run")?.value).toBe("echo hello");
  screen.typeYaml("version: [");
  expect(screen.now().yamlBroken).toBeDefined();
  expect(screen.now().drawing.rows[0]?.steps[0]?.name).toBe("build");
  expect(screen.now().canSave).toBe(false);
  screen.typeYaml(yaml);
  expect(screen.now().yamlBroken).toBeUndefined();
  screen.close();
});

test("drafts can be restored or discarded, and save uses basedOn while preserving edits typed during save", async () => {
  const memory = device();
  const api = client();
  const first = openEditor(api, memory, { project, pipeline: id });
  await flush();
  first.pick();
  first.set("name", "Unsaved");
  first.close();
  const second = openEditor(api, memory, { project, pipeline: id });
  await flush();
  expect(second.now().draft).toContain("Unsaved");
  second.restoreDraft();
  expect(second.now().yaml).toContain("Unsaved");
  const saved = await second.save();
  expect(saved.ok).toBe(true);
  expect(
    api.asked.some(
      (call) =>
        call.action === "pipeline.save" &&
        typeof call.input === "object" &&
        call.input !== null &&
        "basedOn" in call.input &&
        call.input.basedOn === 4,
    ),
  ).toBe(true);
  second.close();
  const third = openEditor(api, memory, { project, pipeline: id });
  await flush();
  expect(third.now().draft).toBeUndefined();
  third.close();
});

test("copy and given YAML open as new pipelines, while a proposal marks changed steps", async () => {
  const api = client();
  const copied = openEditor(api, device(), { project, copy: id });
  await flush();
  expect(copied.now().canSave).toBe(true);
  await copied.save();
  const copySave = api.asked.find((call) => call.action === "pipeline.save");
  expect(copySave?.input).not.toHaveProperty("id");
  copied.close();

  const example = openEditor(client(), device(), { project, yaml });
  expect(example.now().canSave).toBe(true);
  example.close();

  const proposed = yaml.replace("run: echo hello", "run: echo proposed");
  const proposal = openEditor(client(), device(), {
    project,
    pipeline: id,
    yaml: proposed,
    proposal: true,
  });
  await flush();
  expect(proposal.now().drawing.rows[0]?.steps[0]?.changed).toBe(true);
  expect(proposal.now().canSave).toBe(true);
  proposal.close();
});

test("an optional empty field leaves YAML and typing during save stays unsaved", async () => {
  const api = client();
  const screen = openEditor(api, device(), { project, pipeline: id });
  await flush();
  screen.pick("build");
  screen.set("timeout", "5m");
  expect(screen.now().yaml).toContain("timeout: 5m");
  screen.set("timeout", "");
  expect(screen.now().yaml).not.toContain("timeout:");
  screen.pick();
  screen.set("name", "Before save");
  const saving = screen.save();
  screen.set("name", "During save");
  expect((await saving).ok).toBe(true);
  expect(screen.now().yaml).toContain("During save");
  expect(screen.now().canSave).toBe(true);
  screen.close();
});

test("empty required fields leave YAML incomplete until filled again", () => {
  const screen = openEditor(client(), device(), { project, yaml });
  screen.pick("build");
  screen.set("run", "");
  expect(screen.now().yaml).not.toContain("run:");
  expect(screen.now().drawing.rows[0]?.steps[0]?.problems.length).toBeGreaterThan(0);
  expect(screen.now().canSave).toBe(false);
  screen.set("run", "echo restored");
  expect(screen.now().canSave).toBe(true);
  screen.pick();
  screen.set("name", "");
  expect(screen.now().yaml).not.toContain("name:");
  expect(screen.now().canSave).toBe(false);
  screen.set("name", "Restored");
  expect(screen.now().canSave).toBe(true);
  screen.close();
});

test("pipeline settings can be filled one field at a time", () => {
  const screen = openEditor(client(), device(), { project, yaml });
  screen.set("workspace.connection", "github");
  expect(screen.now().yaml).toContain("connection: github");
  expect(screen.now().canSave).toBe(false);
  screen.set("workspace.repo", "owner/repo");
  screen.set("workspace.ref", "main");
  expect(screen.now().canSave).toBe(true);
  screen.set("workspace.connection", "");
  expect(screen.now().yaml).not.toContain("connection:");
  expect(screen.now().canSave).toBe(false);
  screen.close();
});

test("redo restores the invalid edited drawing and its problem", () => {
  const screen = openEditor(client(), device(), { project, yaml });
  screen.edit({ do: "remove", step: "build" });
  expect(screen.now().drawing.rows[0]?.steps[0]?.name).toBe("review");
  expect(screen.now().drawing.rows[0]?.steps[0]?.problems.length).toBeGreaterThan(0);
  screen.undo();
  screen.redo();
  expect(screen.now().drawing.rows[0]?.steps[0]?.name).toBe("review");
  expect(screen.now().drawing.rows[0]?.steps[0]?.problems.length).toBeGreaterThan(0);
  screen.close();
});

test("lost YAML comments are visible after removing their step", () => {
  const annotated = yaml.replace("  - id: gate", "  # approval note\n  - id: gate");
  const screen = openEditor(client(), device(), { project, yaml: annotated });
  screen.edit({ do: "remove", step: "gate" });
  expect(screen.now().commentsAtRisk).toContain("approval note");
  expect(screen.now().yaml).toBe(annotated);
  screen.confirmCommentLoss(false);
  expect(screen.now().yaml).toBe(annotated);
  screen.edit({ do: "remove", step: "gate" });
  screen.confirmCommentLoss(true);
  expect(screen.now().lostComments).toContain("approval note");
  screen.undo();
  expect(screen.now().lostComments).toEqual([]);
  screen.redo();
  expect(screen.now().lostComments).toContain("approval note");
  screen.close();
});

test("a refused save keeps YAML, reports a changed version, and a second save cannot start", async () => {
  const api = fakeClient({
    "pipeline.save": () => refuse("changed_meanwhile", "Someone saved a newer version."),
    "agent.list": () => ok([]),
  });
  const screen = openEditor(api, device(), { project, yaml });
  screen.set("name", "Changed");
  const before = screen.now().yaml;
  const pending = screen.save();
  expect((await screen.save()).ok).toBe(false);
  expect((await pending).ok).toBe(false);
  expect(screen.now().changedMeanwhile).toBe(true);
  expect(screen.now().yaml).toBe(before);
  expect(api.asked.filter((call) => call.action === "pipeline.save")).toHaveLength(1);
  screen.close();
});

test("a refused removal or a failed save can be followed by saving; a refused name can't", async () => {
  let answers = 0;
  const api = fakeClient({
    "pipeline.save": () =>
      ++answers === 1
        ? refuse("unavailable", "The server is busy.")
        : ok({
            id,
            project,
            name: "New pipeline",
            on: true,
            version: 2,
            images: [],
            savedInputs: [],
          }),
    "agent.list": () => ok([]),
  });
  const screen = openEditor(api, device(), { project });
  screen.edit({ do: "remove", step: "first" });
  expect(screen.now().problems).toHaveLength(1);
  expect(screen.now().canSave).toBe(true);
  screen.pick("first");
  screen.set("id", "not a name");
  expect(screen.now().canSave).toBe(false);
  screen.set("run", "echo Hi");
  expect((await screen.save()).ok).toBe(false);
  expect(screen.now().problems[0]?.text).toBe("The server is busy.");
  expect((await screen.save()).ok).toBe(true);
  screen.close();
});

test("hundreds of fixed-seed edits keep YAML and drawing aligned, with exact first YAML after undo", () => {
  const screen = openEditor(client(), device(), { project, yaml });
  const first = screen.now().yaml;
  let seed = 1234567;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed;
  };
  for (let i = 0; i < 320; i++) {
    const action = random() % 5;
    if (action === 0) screen.undo();
    else if (action === 1) screen.redo();
    else if (action === 2) {
      screen.pick();
      screen.set("name", `Name ${random()}`);
    } else {
      screen.pick("build");
      screen.set("run", `echo ${random()}`);
    }
    const read = pipelineText.read(screen.now().yaml);
    expect(read.ok).toBe(true);
    if (read.ok) {
      const fromDrawing = screen.now().drawing.rows.map((row) => ({
        group: row.group,
        steps: row.steps.map((step) => ({ name: step.name, type: step.type })),
      }));
      const fromYaml = read.value.steps.map((item) => ({
        group: "parallel" in item ? item.id : undefined,
        steps: ("parallel" in item ? item.parallel : [item]).map((step) => ({
          name: step.id,
          type: step.type,
        })),
      }));
      expect(fromDrawing).toEqual(fromYaml);
    }
  }
  while (screen.now().canUndo) screen.undo();
  expect(screen.now().yaml).toBe(first);
  screen.close();
});

test("a remembered draft keeps its base version and detects a newer server version", async () => {
  const memory = device();
  const first = openEditor(client(), memory, { project, pipeline: id });
  await flush();
  first.set("name", "My draft");
  first.close();
  const stored = memory.remember.get(`runvo:editor:${project}:${id}`);
  expect(JSON.parse(stored ?? "")).toMatchObject({
    basedOn: 4,
    yaml: expect.stringContaining("My draft"),
  });
  const newerYaml = yaml.replace("name: Example", "name: From someone else");
  const api = fakeClient({
    "pipeline.get": () =>
      ok({
        id,
        project,
        name: "From someone else",
        on: true,
        version: 5,
        yaml: newerYaml,
        images: [],
        savedInputs: [],
      }),
    "pipeline.save": () => refuse("changed_meanwhile", "A newer version exists."),
  });
  const second = openEditor(api, memory, { project, pipeline: id });
  await flush();
  second.restoreDraft();
  expect(second.now().yaml).toContain("My draft");
  expect(second.now().changedMeanwhile).toBe(true);
  expect(second.now().canSave).toBe(false);
  expect(api.asked.filter((call) => call.action === "pipeline.save")).toHaveLength(0);
  second.close();
});

test("a conflict offers taking the newer version with Undo, or an explicit save on it", async () => {
  let serverVersion = 4;
  let serverYaml = yaml;
  const api = fakeClient({
    "pipeline.get": () =>
      ok({
        id,
        project,
        name: "Example",
        on: true,
        version: serverVersion,
        yaml: serverYaml,
        images: [],
        savedInputs: [],
      }),
    "pipeline.save": (input) =>
      input.basedOn === serverVersion
        ? ok({
            id,
            project,
            name: "Example",
            on: true,
            version: serverVersion + 1,
            images: [],
            savedInputs: [],
          })
        : refuse("changed_meanwhile", "A newer version exists."),
  });
  const screen = openEditor(api, device(), { project, pipeline: id });
  await flush();
  screen.set("name", "Mine");
  serverVersion = 5;
  serverYaml = yaml.replace("name: Example", "name: Theirs");
  expect((await screen.save()).ok).toBe(false);
  expect(screen.now().changedMeanwhile).toBe(true);
  expect((await screen.takeNewerVersion()).ok).toBe(true);
  expect(screen.now().yaml).toContain("Theirs");
  screen.undo();
  expect(screen.now().yaml).toContain("Mine");
  screen.set("name", "Mine again");
  serverVersion = 6;
  serverYaml = yaml.replace("name: Example", "name: Theirs again");
  expect((await screen.save()).ok).toBe(false);
  expect((await screen.saveAnyway()).ok).toBe(true);
  expect(api.asked.filter((call) => call.action === "pipeline.save").at(-1)?.input).toMatchObject({
    basedOn: 6,
  });
  screen.close();
});

test("field kinds distinguish choices, pairs, inputs, text lists, and condition references", async () => {
  const withInputs = yaml.replace("steps:\n", "inputs:\n  branch: { type: string }\nsteps:\n");
  const screen = openEditor(client(), device(), { project, yaml: withInputs });
  expect(screen.now().fields.find((field) => field.name === "inputs")?.kind).toBe("inputs");
  const conflict = screen.now().fields.find((field) => field.name === "concurrency.on_conflict");
  expect(conflict?.kind).toBe("choice");
  expect(conflict?.choices).toMatchObject({
    is: "ready",
    value: [
      { id: "cancel_previous", name: "Stop the older run" },
      { id: "queue", name: "Wait in line" },
      { id: "skip", name: "Skip the new one" },
    ],
  });
  expect(screen.now().fields.find((field) => field.name === "inputs")?.choices).toMatchObject({
    is: "ready",
    value: [{ id: "string" }, { id: "number" }, { id: "boolean" }],
  });
  expect(screen.now().fields.find((field) => field.name === "workspace.ref")?.label).toBe(
    "Branch, tag or commit",
  );
  screen.pick("review");
  await flush();
  expect(screen.now().fields.find((field) => field.name === "env")?.kind).toBe("pairs");
  expect(screen.now().fields.find((field) => field.name === "tools")?.kind).toBe("list");
  expect(screen.now().fields.find((field) => field.name === "workspace")?.kind).toBe("switch");
  screen.set("workspace", true);
  expect(screen.now().fields.find((field) => field.name === "workspace")?.value).toBe(true);
  expect(screen.now().yaml).toContain("workspace: none");
  screen.set("workspace", false);
  expect(screen.now().yaml).not.toContain("workspace: none");
  const when = screen.now().fields.find((field) => field.name === "when");
  expect(when?.kind).toBe("condition");
  expect(when?.choices).toMatchObject({
    is: "ready",
    value: expect.arrayContaining([
      { id: "inputs.branch", name: "Input: branch" },
      { id: "steps.build.status", name: "build status" },
      { id: "steps.build.output", name: "build result" },
    ]),
  });
  expect(screen.now().fields.find((field) => field.name === "interaction.permissions")?.label).toBe(
    "Commands and file changes",
  );
  expect(screen.now().fields.find((field) => field.name === "timeout")?.help).toContain("10m");
  expect(screen.now().fields.find((field) => field.name === "resources.memory")?.help).toContain(
    "512mb",
  );
  expect(screen.now().fields.find((field) => field.name === "network")?.help).toContain(
    "github.com",
  );
  screen.close();
});

test("agent choices are fetched once when an agent is picked, then refreshed on request", async () => {
  const api = client();
  const screen = openEditor(api, device(), { project, pipeline: id });
  await flush();
  expect(api.asked.filter((call) => call.action === "agent.list")).toHaveLength(0);
  screen.pick("review");
  screen.pick("review");
  await flush();
  expect(api.asked.filter((call) => call.action === "agent.list")).toHaveLength(1);
  screen.pick("build");
  screen.pick("review");
  await flush();
  expect(api.asked.filter((call) => call.action === "agent.list")).toHaveLength(1);
  expect(screen.now().fields.find((field) => field.name === "model")?.choices?.is).toBe("ready");
  screen.askChoicesAgain();
  await flush();
  expect(api.asked.filter((call) => call.action === "agent.choices")).toHaveLength(2);
  screen.close();
});

test("an unreadable draft is ignored and untouched starter text is never remembered", async () => {
  const memory = device();
  memory.remember.set(`runvo:editor:${project}:${id}`, "broken json");
  const existing = openEditor(client(), memory, { project, pipeline: id });
  await flush();
  expect(existing.now().draft).toBeUndefined();
  existing.close();
  const fresh = openEditor(client(), memory, { project });
  expect(memory.remember.get(`runvo:editor:${project}:new`)).toBeUndefined();
  fresh.set("name", "Temporary");
  fresh.undo();
  expect(memory.remember.get(`runvo:editor:${project}:new`)).toBe("");
  fresh.close();
});

test("the editor saves other changes to steps with model lists without losing their selections", async () => {
  const api = client();
  const screen = openEditor(api, device(), {
    project,
    yaml: yaml
      .replace("agent: codex", "pick_from: building\n    other_maker_than: build")
      .replace("run: echo hello", "run: echo hello\n    fix: {pick_from: building}"),
  });
  screen.pick("review");
  expect(screen.now().fields.some(({ name }) => name === "agent")).toBe(false);
  screen.set("prompt", "Review the results.");
  expect(screen.now().canSave).toBe(true);
  await screen.save();
  expect(api.asked.find(({ action }) => action === "pipeline.save")?.input).toMatchObject({
    yaml: expect.stringContaining("pick_from: building\n    other_maker_than: build"),
  });
  expect(pipelineText.read(screen.now().yaml)).toMatchObject({
    ok: true,
    value: { steps: [{ fix: { pick_from: "building" } }, {}, {}] },
  });
  screen.close();
});

test("named model lists, local choices, and both model modes share the YAML that is saved", async () => {
  const levels = [
    [
      { agent: "codex", model: "server-model", effort: "high" },
      { agent: "claude", model: "other" },
    ],
  ];
  const source = `version: 1
name: Model picks
steps:
  - id: maker
    type: agent
    agent: claude
    prompt: Make it
  - id: prep
    type: script
    image: alpine
    run: prep
  - id: review
    type: agent
    agent: codex
    model: server-model
    effort: low
    prompt: Review it
  - id: check
    type: script
    image: alpine
    run: check
    fix: {agent: claude, rounds: 2}
  - id: checks
    parallel:
      - {id: one, type: script, image: alpine, run: one}
      - {id: two, type: script, image: alpine, run: two}
    fix: {pick_from: building, rounds: 3}
  - id: later
    type: agent
    agent: codex
    prompt: Finish it
`;
  const api = fakeClient({
    "agent.model_lists": () => ok([{ name: "building", version: 3, levels }]),
    "pipeline.get": () =>
      ok({
        id,
        project,
        name: "Model picks",
        on: true,
        version: 4,
        yaml: source,
        images: [],
        savedInputs: [],
      }),
    "pipeline.save": () =>
      ok({ id, project, name: "Model picks", on: true, version: 5, images: [], savedInputs: [] }),
  });
  const screen = openEditor(api, device(), { project, pipeline: id });
  try {
    await flush();
    expect(screen.now().problems).toEqual([]);
    expect(screen.now().canSave).toBe(true);
    screen.pick("review");
    screen.set("model_mode", "automatic");
    expect(screen.now().fields.find((field) => field.name === "pick_from")).toMatchObject({
      value: "building",
    });
    expect(
      screen.now().fields.find((field) => field.name === "other_maker_than")?.choices,
    ).toMatchObject({ value: [{ id: "maker" }] });
    screen.set("other_maker_than", "maker");
    screen.set("pick_from", []);
    expect(screen.now().fields.find((field) => field.name === "pick_from")?.value).toBe("building");
    const custom = [[{ agent: "claude", model: "other" }]];
    screen.set("pick_from", custom);
    screen.set("model_mode", "one");
    expect(screen.now().fields.find((field) => field.name === "model")?.value).toBe("server-model");
    expect(screen.now().fields.find((field) => field.name === "effort")?.value).toBe("low");
    screen.set("model_mode", "automatic");
    expect(screen.now().fields.find((field) => field.name === "pick_from")?.value).toEqual(custom);
    expect(screen.now().fields.find((field) => field.name === "other_maker_than")?.value).toBe(
      "maker",
    );
    screen.pick("check");
    screen.set("fix.model_mode", "automatic");
    screen.set("fix.other_maker_than", "review");
    screen.pick("checks");
    screen.set("fix.pick_from", custom);
    screen.typeYaml(
      screen
        .now()
        .yaml.replace(
          "other_maker_than: maker",
          "other_maker_than: maker # Keep the earlier CLI out",
        ),
    );
    expect(screen.now().fields.find((field) => field.name === "fix.pick_from")?.value).toEqual(
      custom,
    );
    expect((await screen.save()).ok).toBe(true);
    const sent = api.asked.find(({ action }) => action === "pipeline.save")?.input;
    expect(sent).toMatchObject({ id, project, basedOn: 4, yaml: screen.now().yaml });
    expect(pipelineText.read(screen.now().yaml)).toMatchObject({
      ok: true,
      value: {
        steps: [
          { id: "maker" },
          { id: "prep" },
          { id: "review", pick_from: custom, other_maker_than: "maker" },
          { id: "check", fix: { pick_from: "building", other_maker_than: "review", rounds: 2 } },
          { id: "checks", fix: { pick_from: custom, rounds: 3 } },
          { id: "later" },
        ],
      },
    });
  } finally {
    screen.close();
  }
});

const preferred = { agent: "codex", model: "server-model", effort: "low" };
const alternate = { agent: "claude", model: "other" };
const fallback = { agent: "codex", model: "server-model", effort: "high" };

test.each([[[[preferred], [alternate], [fallback]]], [[[preferred, alternate], [fallback]]]])(
  "unchecked choices keep their places and ties while the YAML only holds checked choices (%j)",
  (levels) => {
    const api = client();
    const screen = openEditor(api, device(), {
      project,
      yaml: yaml.replace("agent: codex", `pick_from: ${JSON.stringify(levels)}`),
    });
    const pick = () => screen.now().fields.find((field) => field.kind === "model-pick");
    const toggle = (choice: typeof preferred | typeof alternate) => {
      const draft = pick()?.draft;
      if (!draft) throw new Error("Missing choices");
      const key = modelChoiceKey(choice);
      screen.set("model_levels", {
        ...draft,
        unchecked: draft.unchecked.includes(key)
          ? draft.unchecked.filter((item) => item !== key)
          : [...draft.unchecked, key],
      });
    };
    try {
      screen.pick("review");
      toggle(preferred);
      toggle(alternate);
      expect(pick()?.value).toEqual([[fallback]]);
      screen.pick("build");
      screen.typeYaml(screen.now().yaml.replace("# keep me", "# changed comment"));
      screen.pick("review");
      toggle(preferred);
      toggle(alternate);
      expect(pick()?.value).toEqual(levels);
      toggle(preferred);
      const edited = screen.now().yaml.replace("other", "new-model");
      expect(edited).not.toBe(screen.now().yaml);
      screen.typeYaml(edited);
      expect(pick()?.draft).toMatchObject({ unchecked: [] });
    } finally {
      screen.close();
    }
  },
);

test("renames and undo keep both model modes and reload direct model choices", async () => {
  const api = fakeClient({
    "agent.model_lists": () => ok([{ name: "building", version: 1, levels: [[alternate]] }]),
    "agent.list": () =>
      ok([
        {
          login: sampleId<"login">(3),
          agent: "codex",
          name: "Codex",
          state: "ready",
          slots: 1,
          working: 0,
        },
      ]),
    "agent.choices": () =>
      ok({
        models: [{ id: "server-model", name: "Server model", efforts: ["low", "high"] }],
        at: 1,
      }),
  });
  const source = yaml
    .replace(
      "  - id: review",
      "  - {id: maker, type: agent, agent: claude, prompt: Make it}\n  - id: review",
    )
    .replace("agent: codex", "agent: codex\n    model: server-model\n    effort: low");
  const screen = openEditor(api, device(), { project, yaml: source });
  const field = (name: string) => screen.now().fields.find((field) => field.name === name);
  try {
    screen.pick("review");
    await flush();
    screen.set("model_mode", "automatic");
    screen.undo();
    await flush();
    expect(field("model")).toMatchObject({
      value: "server-model",
      choices: { value: [{ id: "server-model" }] },
    });
    expect(field("effort")).toMatchObject({
      value: "low",
      choices: { value: [{ id: "low" }, { id: "high" }] },
    });
    screen.set("model_mode", "automatic");
    screen.set("other_maker_than", "maker");
    screen.typeYaml(screen.now().yaml.replace("id: review", "id: review # its name"));
    screen.set("id", "audit");
    expect(screen.now().commentsAtRisk).toContain("its name");
    expect(screen.now().picked).toBe("review");
    screen.confirmCommentLoss(false);
    screen.set("id", "audit");
    screen.confirmCommentLoss(true);
    screen.set("model_mode", "one");
    expect(screen.now().picked).toBe("audit");
    expect(field("effort")?.value).toBe("low");
    screen.pick("maker");
    screen.set("id", "builder");
    if (screen.now().commentsAtRisk.length) screen.confirmCommentLoss(true);
    screen.pick("audit");
    screen.set("model_mode", "automatic");
    expect(field("other_maker_than")?.value).toBe("builder");
    expect(screen.now().canSave).toBe(true);
  } finally {
    screen.close();
  }
});

test("a pipeline can refresh the list used by a saved agent and retry when the list reappears", async () => {
  const source = yaml.replace("agent: codex", "use: reviewer@1");
  let lists: { name: string; levels: (typeof preferred)[][]; version: number }[] = [];
  const api = fakeClient({
    "agent.saved": () =>
      ok([
        {
          name: "reviewer",
          archived: true,
          pipelines: [],
          versions: [{ version: 1, purpose: "Review", definition: { pick_from: "building" } }],
        },
      ]),
    "agent.model_lists": () => ok(lists),
    "pipeline.get": () =>
      ok({
        id,
        project,
        name: "Example",
        on: true,
        version: 4,
        yaml: source,
        images: [],
        savedInputs: [],
      }),
    "pipeline.save": () =>
      lists.length
        ? ok({ id, project, name: "Example", on: true, version: 5, images: [], savedInputs: [] })
        : refuse("invalid", 'There is no model list named "building".', {
            step: "review",
            field: "pick_from",
          }),
  });
  const screen = openEditor(api, device(), { project, pipeline: id });
  try {
    await flush();
    expect(screen.now().canSave).toBe(true);
    expect((await screen.save()).ok).toBe(false);
    expect(screen.now().problems[0]?.text).toContain("There is no model list");
    lists = [{ name: "building", version: 2, levels: [[preferred]] }];
    api.tell({ number: 1, is: "changed", what: "agents" });
    expect(screen.now().canSave).toBe(true);
    expect((await screen.save()).ok).toBe(true);
    expect(
      api.asked.filter(({ action }) => action === "pipeline.save").map(({ input }) => input),
    ).toEqual([
      { project, id, basedOn: 4, yaml: source },
      { project, id, basedOn: 4, yaml: source },
    ]);
  } finally {
    screen.close();
  }
});

test("an inline model list edits and restores the quota policy in YAML", async () => {
  const screen = openEditor(
    fakeClient({
      "agent.model_lists": () =>
        ok([{ name: "building", version: 1, levels: [[{ agent: "codex", model: "gpt" }]] }]),
    }),
    device(),
    { project, yaml: yaml.replace("agent: codex", "pick_from: [[{agent: codex, model: gpt}]]") },
  );
  try {
    await flush();
    screen.pick("review");
    screen.set("on_limit", "next");
    expect(screen.now().fields.find(({ name }) => name === "pick_from")).toMatchObject({
      onLimit: "next",
    });
    expect(screen.now().yaml).toContain("on_limit: next");
    screen.set("model_mode", "one");
    expect(screen.now().yaml).not.toContain("on_limit");
    screen.set("model_mode", "automatic");
    expect(screen.now().yaml).toContain("on_limit: next");
    screen.set("pick_from", "building");
    expect(screen.now().yaml).not.toContain("on_limit");
  } finally {
    screen.close();
  }
});

test("an example with no agent opens as an editable drawing and needs an agent before Save", async () => {
  const api = client();
  const browser = device();
  const seed = yaml.replace("    agent: codex\n", "");
  const screen = openEditor(api, browser, { project, example: "Missing agent", yaml: seed });
  expect(screen.now().drawing.rows.map(({ steps }) => steps[0]?.name)).toEqual([
    "build",
    "review",
    "gate",
  ]);
  expect(screen.now().canSave).toBe(false);
  expect(screen.now().problems[0]?.text).toContain("Choose an agent");
  screen.pick("review");
  await flush();
  screen.set("agent", "codex");
  expect(screen.now().canSave).toBe(true);
  expect(api.asked.some(({ action }) => action === "pipeline.save")).toBe(false);
  screen.close();
  const blank = openEditor(api, browser, { project });
  expect(blank.now().draft).toBeUndefined();
  blank.close();
  const reopened = openEditor(api, browser, { project, example: "Missing agent", yaml: seed });
  expect(reopened.now().draft).toContain("agent: codex");
  reopened.close();
});

test("an example locks its drawing on invalid references, even with an agent choice still open", () => {
  const screen = openEditor(client(), device(), { project, example: "Example", yaml });
  try {
    screen.typeYaml(
      yaml.replace("    agent: codex\n", "") +
        '\n  - { id: extra, type: script, image: alpine, run: echo, env: { TEXT: "${{ steps.missing.output }}" } }\n',
    );
    expect(screen.now().yamlBroken?.at?.line).toBeDefined();
    expect(screen.now().canSave).toBe(false);
  } finally {
    screen.close();
  }
});

test("an example permits an open repair-agent choice and locates other repair errors", () => {
  const seed = `version: 1
name: Fix a check
steps:
  - id: check
    type: script
    image: alpine
    run: "false"
    fix: { rounds: 2 }
`;
  const screen = openEditor(client(), device(), { project, example: "Fix a check", yaml: seed });
  try {
    expect(screen.now().yamlBroken).toBeUndefined();
    expect(screen.now().canSave).toBe(false);
    expect(screen.now().problems[0]?.text).toContain("Choose an agent");
    screen.typeYaml(seed.replace("    fix:", "    network: [example.org]\n    fix:"));
    expect(screen.now().yamlBroken?.at).toMatchObject({
      line: 4,
      step: "check",
      field: "replay_safe",
    });
    expect(screen.now().canSave).toBe(false);
    screen.typeYaml(seed.replace("rounds: 2", "agent: codex, rounds: 2"));
    expect(screen.now().canSave).toBe(true);
  } finally {
    screen.close();
  }
});

test("the editor shows, changes and keeps what the runs are called, also when a step or an input is renamed", async () => {
  const title = "#${{ inputs.number }} ${{ steps.build.output }}";
  const api = fakeClient({
    "pipeline.get": () =>
      ok({
        id,
        project,
        name: "Example",
        on: true,
        version: 4,
        yaml: yaml.replace(
          "steps:",
          `title: "${title}"\ninputs:\n  number: { type: number }\nsteps:`,
        ),
        images: [],
        savedInputs: [],
      }),
    "agent.list": () => ok([]),
  });
  const screen = openEditor(api, device(), { project, pipeline: id });
  await flush();
  const field = () => screen.now().fields.find(({ name }) => name === "title");
  expect(field()).toMatchObject({ label: "Runs are called", value: title });
  screen.set("name", "Other");
  expect(field()?.value).toBe(title);
  screen.edit({ do: "rename", step: "build", to: "make" });
  screen.edit({ do: "rename_input", input: "number", to: "pull" });
  screen.pick(undefined);
  expect(field()?.value).toBe("#${{ inputs.pull }} ${{ steps.make.output }}");
  expect(screen.now().yaml).toContain("# keep me");
  screen.set("title", "${{ steps.gone.output }}");
  expect(field()?.problem ?? JSON.stringify(screen.now().problems)).toContain("gone");
  expect(screen.now().canSave).toBe(false);
  screen.set("title", undefined);
  expect(screen.now().yaml).not.toContain("title:");
  expect(screen.now().canSave).toBe(true);
});
