// biome-ignore-all lint/suspicious/noTemplateCurlyInString: pipeline syntax
import { expect, test } from "bun:test";
import { type Pipeline, pipelineEdit, pipelineText } from "../index";

const text = (
  title: string,
  steps = "  - { id: fetch, type: script, image: alpine:3, run: ./fetch.sh }\n",
) =>
  `version: 1\nname: Validate\ntitle: ${JSON.stringify(title)}\ninputs:\n  number: { type: number }\nsteps:\n${steps}`;

const check = (yaml: string) => {
  const read = pipelineText.read(yaml);
  return read.ok ? pipelineText.compile(read.value) : read;
};

const pipeline = (yaml: string): Pipeline => {
  const read = pipelineText.read(yaml);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  return read.value;
};

const problem = (title: string) => {
  const answer = check(text(title));
  return answer.ok ? undefined : answer.problems[0]?.text;
};

const title = "#${{ inputs.number }} ${{ steps.fetch.output.title }}";

const done = (output: string, status: "succeeded" | "failed" | "skipped" = "succeeded") => ({
  status,
  output,
  tolerated: false,
});

test("a title is one line that may use inputs and the output of any step", () => {
  expect(check(text(title)).ok).toBe(true);
  expect(check(text("Build ${{ steps.fetch.output }}")).ok).toBe(true);
  expect(pipeline(pipelineText.write(pipeline(text(title))).yaml).title).toBe(title);
  expect(problem("two\nlines")).toContain("Use one line.");
  expect(problem("")).toBeDefined();
});

test("a title refuses unknown steps and inputs, a status and secrets", () => {
  expect(problem("${{ steps.gone.output }}")).toContain("gone");
  expect(problem("${{ inputs.gone }}")).toContain("gone");
  expect(problem("${{ steps.fetch.status }}")).toContain("not their status");
  expect(problem("${{ secrets.TOKEN }}")).toContain("Unknown reference");
  expect(problem("${{ steps.fetch.output")).toBeDefined();
});

test("a title is filled only once every value in it is there", () => {
  const fill = (
    steps: Record<string, ReturnType<typeof done>>,
    inputs: Record<string, string | number> = { number: 56 },
  ) => pipelineText.fillKnown(title, { inputs, steps });
  const known = done('{"title":"Desktop app"}');
  expect(fill({ fetch: known })).toBe("#56 Desktop app");
  expect(fill({})).toBeUndefined();
  expect(fill({ fetch: known }, {})).toBeUndefined();
  expect(fill({ fetch: done('{"title":"Desktop app"}', "failed") })).toBeUndefined();
  expect(fill({ fetch: done("", "skipped") })).toBeUndefined();
  expect(fill({ fetch: done("{}") })).toBeUndefined();
  expect(fill({ fetch: done("no JSON") })).toBeUndefined();
  expect(
    pipelineText.fillKnown("Review ${{ steps.fetch.output }}", {
      inputs: {},
      steps: { fetch: done("") },
    }),
  ).toBeUndefined();
});

test("a title reads the last round of a step that is repaired", () => {
  const compiled = check(
    text(
      "${{ steps.fetch.output }}",
      "  - { id: fetch, type: script, image: alpine:3, run: ./fetch.sh, fix: { agent: codex, rounds: 1 } }\n",
    ),
  );
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.problems));
  const made = compiled.value.pipeline.title ?? "";
  expect(
    pipelineText.fillKnown(made, {
      inputs: {},
      steps: { fetch: done("", "failed"), "fetch-2": done("repaired") },
    }),
  ).toBe("repaired");
});

test("renaming a step or an input changes the title too", () => {
  const before = pipeline(
    `${text(`${title} steps.fetch.output`)}  - { id: use, type: approval, message: "Go on with \${{ inputs.number }}?", when: { inputs.number: 5 } }\n`,
  );
  const step = pipelineEdit.apply(before, { do: "rename", step: "fetch", to: "load" });
  expect(step).toMatchObject({
    ok: true,
    value: { title: "#${{ inputs.number }} ${{ steps.load.output.title }} steps.fetch.output" },
  });
  expect(step.ok && pipelineEdit.difference(before, step.value)).toEqual([
    { step: "load", field: "id", before: "fetch", after: "load" },
  ]);
  const input = pipelineEdit.apply(before, { do: "rename_input", input: "number", to: "pull" });
  expect(input).toMatchObject({
    ok: true,
    value: {
      title: "#${{ inputs.pull }} ${{ steps.fetch.output.title }} steps.fetch.output",
      inputs: { pull: { type: "number" } },
      steps: [
        { id: "fetch" },
        { message: "Go on with ${{ inputs.pull }}?", when: { "inputs.pull": 5 } },
      ],
    },
  });
  for (const to of ["", "a b", "a.b"])
    expect(pipelineEdit.apply(before, { do: "rename_input", input: "number", to }).ok).toBe(false);
  expect(pipelineEdit.apply(before, { do: "rename_input", input: "gone", to: "pull" }).ok).toBe(
    false,
  );
});

test("a renamed input keeps its place and its comments in the text", () => {
  const yaml = text("${{ inputs.what }}").replace(
    "  number: { type: number }\n",
    "  # What it is about.\n  what: { type: string } # short\n  # Where.\n  branch: { type: string }\n",
  );
  for (const [input, to] of [
    ["what", "topic"],
    ["branch", "place"],
  ] as const) {
    const after = pipelineEdit.apply(pipeline(yaml), { do: "rename_input", input, to });
    if (!after.ok) throw new Error("not renamed");
    const written = pipelineText.write(after.value, yaml);
    expect(written.lostComments).toEqual([]);
    expect(written.yaml).toContain(
      yaml
        .slice(yaml.indexOf("inputs:"), yaml.indexOf("steps:"))
        .replace(`  ${input}:`, `  ${to}:`),
    );
  }
});

test("an input can't take the name of another one", () => {
  const before = pipeline(text(title).replace("inputs:\n", "inputs:\n  pull: { type: number }\n"));
  expect(pipelineEdit.apply(before, { do: "rename_input", input: "number", to: "pull" }).ok).toBe(
    false,
  );
});

test("a title that names a removed step can't be saved", () => {
  const before = pipeline(`${text(title)}  - { id: use, type: approval, message: Go? }\n`);
  const after = pipelineEdit.apply(before, { do: "remove", step: "fetch" });
  if (!after.ok) throw new Error("not removed");
  expect(pipelineText.compile(after.value)).toMatchObject({
    ok: false,
    problems: [{ at: { field: "title" } }],
  });
});
