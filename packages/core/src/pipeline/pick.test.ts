import { expect, test } from "bun:test";
import { pipelineEdit } from "./edit";
import { pipelineText } from "./text";

const earlier = "  - {id: make, type: agent, agent: claude, prompt: Make it}\n";
const choice = "{agent: codex, model: gpt, effort: medium}";

const review = (pick: string, extra = "") =>
  `  - id: review\n    type: agent\n    prompt: Review it\n    pick_from: ${pick}\n${extra}`;

const read = (...steps: string[]) =>
  pipelineText.read(`version: 1\nname: Review\nsteps:\n${steps.join("")}`);

test("reads named and ranked choices in agent steps and fixes", () => {
  expect(read(earlier, review("building", "    other_maker_than: make\n"))).toMatchObject({
    ok: true,
    value: { steps: [{}, { pick_from: "building", other_maker_than: "make" }] },
  });
  expect(read(review(`[[${choice}], [{agent: claude, model: opus}]]`))).toMatchObject({
    ok: true,
    value: {
      steps: [
        {
          pick_from: [
            [{ agent: "codex", model: "gpt", effort: "medium" }],
            [{ agent: "claude", model: "opus" }],
          ],
        },
      ],
    },
  });
  expect(read(review(`[[], [${choice}]]`)).ok).toBe(true);
  const fix = read(
    earlier,
    `  - id: check\n    type: script\n    image: alpine:3\n    run: false-test\n    fix: {pick_from: [[${choice}]], other_maker_than: make}\n`,
  );
  if (!fix.ok) throw new Error(JSON.stringify(fix));
  expect(pipelineText.compile(fix.value)).toMatchObject({
    ok: true,
    value: {
      steps: [
        {},
        {},
        { step: { type: "agent", pick_from: [[{ agent: "codex" }]], other_maker_than: "make" } },
        {},
        {},
        {},
        {},
      ],
    },
  });
});

test("rejects empty and duplicate choices, other agent settings and non-earlier makers", () => {
  for (const inline of ["[]", "[[]]", `[[${choice}], [${choice}]]`, "[[{agent: claude}]]"]) {
    expect(read(review(inline)).ok).toBe(false);
  }
  for (const setting of ["agent: claude", "model: opus", "effort: medium", "use: reviewer@1"]) {
    expect(read(review("building", `    ${setting}\n`))).toMatchObject({
      ok: false,
      problems: [{ text: expect.stringContaining("pick_from") }],
    });
  }
  expect(read(review("building", "    other_maker_than: make\n"), earlier)).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("earlier step") }],
  });
  const siblings = read(
    "  - id: group\n    parallel:\n      - {id: make, type: agent, agent: claude, prompt: Make it}\n      - {id: review, type: agent, pick_from: building, other_maker_than: make, prompt: Review it}\n",
  );
  expect(siblings).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("earlier step") }],
  });
});

test("renaming the maker and writing other changes preserves the model selection", () => {
  const parsed = read(earlier, review("building", "    other_maker_than: make\n"));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed));
  const changed = pipelineEdit.apply(parsed.value, { do: "rename", step: "make", to: "produce" });
  if (!changed.ok) throw new Error(JSON.stringify(changed));
  const { yaml } = pipelineText.write(changed.value);
  expect(pipelineText.read(yaml)).toMatchObject({
    ok: true,
    value: { steps: [{ id: "produce" }, { pick_from: "building", other_maker_than: "produce" }] },
  });
});

test("only inline model levels can set what happens at the subscription limit", () => {
  for (const policy of ["wait", "next"]) {
    expect(read(review(`[[${choice}]]`, `    on_limit: ${policy}\n`))).toMatchObject({
      ok: true,
      value: { steps: [{ on_limit: policy }] },
    });
  }
  expect(read(review("building", "    on_limit: next\n")).ok).toBe(false);
  expect(read(review(`[[${choice}]]`, "    on_limit: skip\n")).ok).toBe(false);
});
