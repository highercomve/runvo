import { expect, test } from "bun:test";
import { type Compiled, type Pipeline, pipelineText, type ScriptStep } from "../index";

const script = (id: string, more: Partial<ScriptStep> = {}): ScriptStep => ({
  id,
  type: "script",
  image: "alpine:3",
  run: "exit 1",
  ...more,
});

const pipeline = (...steps: Pipeline["steps"]): Pipeline => ({ version: 1, name: "Checks", steps });

const compile = (data: Pipeline): Compiled => {
  const result = pipelineText.compile(data);
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.value;
};

test("compiling without fix keeps the existing DAG", () => {
  const lint = script("lint");
  const after = script("after");
  const source = pipeline({ id: "checks", parallel: [lint] }, after);
  expect(compile(source)).toEqual({
    pipeline: source,
    steps: [
      { step: lint, after: [], group: "checks" },
      { step: after, after: ["lint"] },
    ],
  });
});

test("a single script expands to two repairs by default and saves in short form", () => {
  const source = pipeline(
    script("lint", {
      fix: { agent: "codex", timeout: "10m", max_tool_calls: 20, prompt: "Keep the checks." },
    }),
  );
  const yaml = pipelineText.write(source).yaml;
  expect(pipelineText.read(yaml)).toEqual({ ok: true, value: source });
  expect(yaml).not.toContain("lint-fix-1");
  const { steps } = compile(source);
  expect(steps.map(({ step, after }) => [step.id, after])).toEqual([
    ["lint", []],
    ["lint-fix-1", ["lint"]],
    ["lint-2", ["lint-fix-1"]],
    ["lint-fix-2", ["lint-2"]],
    ["lint-3", ["lint-fix-2"]],
    ["lint-result", ["lint-3"]],
  ]);
  expect(steps[1]?.step).toMatchObject({
    type: "agent",
    agent: "codex",
    timeout: "10m",
    max_tool_calls: 20,
  });
  expect(steps[2]?.step).toMatchObject({ type: "script", continue_on_error: true, run: "exit 1" });
  expect(steps[5]?.step).toMatchObject({
    type: "script",
    network: [],
    workspace: "none",
    image: "alpine:3",
  });
});

test("a parallel repair waits for all checks and repeats the whole group", () => {
  const source = pipeline(
    {
      id: "checks",
      fix: { use: "fixer@2", rounds: 1 },
      parallel: [
        script("lint", { continue_on_error: true }),
        script("rules", { image: "node:24" }),
      ],
    },
    script("after"),
  );
  const { steps } = compile(source);
  expect(steps.map(({ step }) => step.id)).toEqual([
    "lint",
    "rules",
    "checks-fix-1",
    "lint-2",
    "rules-2",
    "checks-result",
    "after",
  ]);
  expect(steps[2]).toMatchObject({
    step: { type: "agent", use: "fixer@2" },
    after: ["lint", "rules"],
  });
  expect(steps[4]).toMatchObject({ group: "checks-2", after: ["checks-fix-1"] });
  expect(steps[5]?.step).toMatchObject({
    image: "node:24",
    env: { CHECK_1: `\${{ steps.rules|rules-2.status }}` },
  });
  expect(steps[5]?.step).toHaveProperty("env.CHECK_0");
});

test("a reporting step can read a repair's answer after its checks", () => {
  const checks = { id: "checks", fix: { agent: "codex" }, parallel: [script("lint")] };
  const summary = script("summary", { env: { WHY: `\${{ steps.checks-fix-1.output.why }}` } });
  const compiled = compile(pipeline(checks, summary));
  expect(compiled.steps.at(-1)?.step).toMatchObject({ env: summary.env });
  expect(pipelineText.compile(pipeline(summary, checks))).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("isn't finished yet") }],
  });
});

test("generated names, limits and replay safety are checked on save", () => {
  const fix = { agent: "codex" };
  const checked = (data: Pipeline) => pipelineText.read(pipelineText.write(data).yaml);
  expect(checked(pipeline(script("lint", { fix }), script("lint-2")))).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("lint-2") }],
  });
  expect(checked(pipeline(script("a".repeat(40), { fix })))).toMatchObject({
    ok: false,
    problems: [
      expect.objectContaining({ text: expect.stringContaining("too long") }),
      ...Array(4).fill(expect.anything()),
    ],
  });
  expect(
    checked(
      pipeline(...Array.from({ length: 100 }, (_, i) => script(`s${i}`, i === 0 ? { fix } : {}))),
    ),
  ).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("100 steps") }],
  });
  expect(checked(pipeline(script("lint", { fix: { ...fix, rounds: 4 } })))).toMatchObject({
    ok: false,
  });
  expect(checked(pipeline(script("lint", { fix, network: ["example.com"] })))).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("replay_safe: true") }],
  });
  expect(
    checked(pipeline(script("lint", { fix, secrets: ["TOKEN"], replay_safe: true }))),
  ).toMatchObject({ ok: true });
  expect(
    pipelineText.read(
      "version: 1\nname: Checks\nsteps: [{id: ok, type: approval, message: Go, fix: {agent: codex}}]",
    ),
  ).toMatchObject({ ok: false });
  expect(
    pipelineText.read(
      "version: 1\nname: Checks\nsteps: [{id: g, parallel: [{id: a, type: agent, agent: codex, prompt: Hi}], fix: {agent: codex}}]",
    ),
  ).toMatchObject({ ok: false });
  expect(checked(pipeline(script("lint", { when: { "@failed": ["lint"] } })))).toMatchObject({
    ok: false,
  });
});

test("fix instructions validate lookups at the check and use earlier repair rounds", () => {
  const prep = script("prep", { fix: { agent: "codex" } });
  const prompt = `Use \${{ steps.prep.output }}.`;
  const checked = pipelineText.compile(
    pipeline(prep, script("lint", { fix: { agent: "codex", prompt } })),
  );
  expect(checked).toMatchObject({
    ok: true,
    value: {
      steps: expect.arrayContaining([
        expect.objectContaining({
          repair: expect.objectContaining({
            of: "lint",
            prompt: `Use \${{ steps.prep|prep-2|prep-3.output }}.`,
          }),
        }),
      ]),
    },
  });
  const invalid = pipeline(prep, {
    id: "checks",
    parallel: [script("lint")],
    fix: { agent: "codex", prompt: `Use \${{ inputs.nope }}.` },
  });
  expect(pipelineText.read(pipelineText.write(invalid).yaml)).toMatchObject({
    ok: false,
    problems: [{ at: { step: "checks", field: "fix.prompt" } }],
  });
});

test("rechecks gate each member and preserve only the explicit retry", () => {
  const { steps, pipeline: expanded } = compile(
    pipeline({
      id: "checks",
      parallel: [script("lint", { replay_safe: true, retry: 1 })],
      fix: { agent: "codex", rounds: 1 },
    }),
  );
  expect(steps[0]?.step).not.toHaveProperty("replay_safe");
  expect(steps[2]?.step).not.toHaveProperty("replay_safe");
  expect(steps[2]?.step).toMatchObject({
    retry: 1,
    when: { "steps.checks-fix-1.output.fixed": true },
  });
  expect(expanded.steps[2]).not.toHaveProperty("when");
});
