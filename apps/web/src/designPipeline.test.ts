import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { type Known, pipelineText } from "@runvo/core";

const repo = resolve(import.meta.dir, "../../..");
const read = pipelineText.read(await Bun.file(join(repo, "plan/pipelines/design.yml")).text());
if (!read.ok) throw new Error(JSON.stringify(read.problems));
const compiled = pipelineText.compile(read.value);
if (!compiled.ok) throw new Error(JSON.stringify(compiled.problems));
const pipeline = compiled.value.pipeline;
const steps = compiled.value.steps.map(({ step }) => step);
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const done = (value: unknown) => ({
  status: "succeeded" as const,
  output: JSON.stringify(value),
  tolerated: false,
});

const proof = (word: string) => ({ digest: createHash("sha256").update(word).digest("hex") });
const image = "12-inbox-question-390-dark.png";
const missing = "14-run-error-390-dark.png";

const areas = Object.fromEntries(
  [
    "hierarchy",
    "type",
    "consistency",
    "layout",
    "navigation",
    "wording",
    "affordance",
    "feedback_states",
    "contrast_targets",
    "first_use",
  ].map((name) => [name, 8]),
);

const finding = (x: number, title: string, severity = "medium") => ({
  picture: image,
  box: { x, y: 1, width: 16, height: 12 },
  severity,
  problem: title,
  why: "The label is hard to identify.",
  change: "Use the existing prominent action style.",
});

type Outcome = {
  point: string;
  verdict: string;
  note: string;
  box: (ReturnType<typeof finding>["box"] & { picture: string }) | null;
};

const reviewer = (
  word: string,
  overall: number,
  findings: ReturnType<typeof finding>[] = [],
  outcomes: Outcome[] = [],
) => ({
  word,
  overall,
  areas,
  findings,
  keep: "Keep short labels.",
  raises_by_one: "Make the primary action easier to find.",
  outcomes,
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "runvo-design-"));
  folders.push(cwd);
  const output = join(cwd, "output");
  const bin = join(cwd, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "runvo-bun"),
    `#!/bin/sh
if [ "$1" = tests/design/shots.ts ]; then
  mkdir -p "$2"
  cp "$TEST_SHOTS/"* "$2/"
else
  exec "$TEST_BUN" "$TEST_REPO/$1" "$2" "$3"
fi
`,
    { mode: 0o700 },
  );
  const known: Known = {
    steps: {},
    inputs: { pull_request: 0, focus: "the Inbox on the phone", fix: true, target: 9 },
  };
  const env = {
    ...process.env,
    TEST_BUN: process.execPath,
    TEST_REPO: repo,
    TEST_SHOTS: join(cwd, "shots"),
    RUNVO_OUTPUT: output,
  };
  const should = (id: string) => {
    const step = steps.find((step) => step.id === id);
    if (!step) throw new Error(`Missing ${id}`);
    const group = pipeline.steps.find(
      (item) => "parallel" in item && item.parallel.some((member) => member.id === id),
    );
    const condition = { ...group?.when, ...step.when };
    const match = pipelineText.matches(condition, known);
    if (!match.ok) throw new Error(JSON.stringify(match.problems));
    return match.value;
  };

  const run = (id: string) => {
    const step = steps.find((step) => step.id === id);
    if (step?.type !== "script") throw new Error(`Missing script ${id}`);
    if (!should(id)) return { code: 0, log: "", skipped: true };
    const filled = Object.fromEntries(
      Object.entries(step.env ?? {}).map(([name, value]) => {
        const result = pipelineText.fill(value, known);
        if (!result.ok) throw new Error(JSON.stringify(result.problems));
        return [name, result.value];
      }),
    );
    rmSync(output, { force: true });
    const artifacts = join(cwd, `artifacts-${id}`);
    const result = Bun.spawnSync(["sh", "-e", "-c", step.run], {
      cwd,
      env: { ...env, RUNVO_ARTIFACTS: artifacts, ...filled },
    });
    const log = result.stdout.toString() + result.stderr.toString();
    if (result.exitCode === 0)
      known.steps[id] = {
        ...done(null),
        output: Bun.file(output).size ? readFileSync(output, "utf8") : "",
      };
    return { code: result.exitCode, log, artifacts };
  };

  const manifest = (round: string, noPictures = false) => {
    const dir = round === "seed" ? env.TEST_SHOTS : join(cwd, ".runvo-design", round);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "shots.json"),
      JSON.stringify({
        pictures: noPictures
          ? []
          : [{ file: image, width: 32, height: 32, shows: "Inbox question" }],
        missing: [{ file: missing, reason: "Browser did not reach the missing-run state." }],
      }),
    );
    if (!noPictures) copyFileSync(join(repo, "apps/web/public/favicon-32.png"), join(dir, image));
    return dir;
  };

  const first = (overall: number, visible = 2) => {
    manifest("seed");
    expect(run("before")).toMatchObject({ code: 0 });
    expect(JSON.parse(readFileSync(output, "utf8"))).toEqual({
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(Bun.file(join(cwd, ".runvo-design/before/read-this.webp")).size).toBeGreaterThan(1000);
    const word = "HARBORVIEW";
    known.steps.before = done(proof(word)); // Stand-in for the matching word read by the reviewers.
    known.steps.claude = done(
      reviewer(word, overall, [
        finding(-4, "Question action"),
        finding(100, "Outside the picture"),
        finding(5, "Response text", "high"),
      ]),
    );
    known.steps.codex = done(
      reviewer(visible >= 2 ? word : "guess", overall, [finding(-4, "Same question action")]),
    );
    known.steps.agy = done(reviewer("guess", 0, [finding(1, "I did not see it")]));
    return run("scores");
  };

  const propose = (conflict = "") => {
    known.steps.synthesis = done({
      groups: [
        {
          findings: [2],
          pages: "Inbox",
          change: "Keep the response text together",
          paths: ["apps/web/src/InboxReply.tsx"],
          conflict,
        },
        {
          findings: [1, 3],
          pages: "Inbox",
          change: "Clarify the question action",
          paths: ["apps/web/src/InboxPage.tsx", "apps/web/src/inbox.test.ts"],
          conflict: "",
        },
      ],
    });
    return run("proposal");
  };
  const getOutput = () => JSON.parse(readFileSync(output, "utf8"));
  const round = () => JSON.parse(readFileSync(join(cwd, ".runvo-design/round-one.json"), "utf8"));
  return { cwd, known, run, should, manifest, first, propose, getOutput, round };
}

test("a blind reviewer cannot lower the score or mark a picture, and coincident boxes keep their labels", async () => {
  const f = fixture();
  const scores = f.first(8);
  expect(scores).toMatchObject({ code: 0 });
  const round = f.round();
  expect(round.overall).toBe(8);
  expect(round.reviews[2]).toEqual({ maker: "agy", error: "could not see the pictures" });
  expect(round.findings.map(({ problem }: { problem: string }) => problem)).toEqual([
    "Question action",
    "Response text",
    "Same question action",
  ]);
  expect(round.findings[0].box).toEqual({ x: 0, y: 1, width: 12, height: 12 });
  const artifacts = scores.artifacts ?? "";
  expect(readdirSync(artifacts).sort()).toEqual(["design-review.md", "r1-12-390-d.webp"]);
  const report = readFileSync(join(artifacts, "design-review.md"), "utf8");
  expect(report).toContain(`Missing ${missing}`);
  expect(report).toContain("Feedback and states 8, Contrast and target sizes 8");
  expect(report).not.toContain("feedback_states");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ offline: true });
    const data = readFileSync(join(artifacts, "r1-12-390-d.webp")).toString("base64");
    const labelRows = await page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/webp;base64,${data}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Could not read the marked picture.");
      context.drawImage(image, 0, 0);
      return [10, 34, 58].filter((y) => {
        const [red, green] = context.getImageData(2, y, 1, 1).data;
        return (red ?? 0) > 100 && (green ?? 255) < 40;
      });
    }, data);
    expect(labelRows).toEqual([10, 34, 58]);
  } finally {
    await browser.close();
  }
});

test("one reviewer seeing the pictures fails the round with the visibility reason", () => {
  const f = fixture();
  expect(f.first(8, 1)).toMatchObject({
    code: 1,
    log: expect.stringContaining("could not see the pictures"),
  });
});

test("the fixed scoring form accepts both boundaries and rejects out-of-range scores in any field", () => {
  const f = fixture();
  expect(f.first(8).code).toBe(0);
  const valid = (boundary: number) => ({
    ...reviewer("HARBORVIEW", boundary),
    areas: Object.fromEntries(Object.keys(areas).map((area) => [area, boundary])),
  });
  f.known.steps.claude = done(valid(0));
  f.known.steps.codex = done(valid(10));
  f.known.steps.agy = done(valid(11));
  expect(f.run("scores").code).toBe(0);
  expect(f.getOutput()).toMatchObject({
    overall: 5,
    reviewers: { claude: "0/10", codex: "10/10", agy: "invalid scores" },
  });
  f.known.steps.agy = done({ ...valid(6), areas: { ...areas, layout: -1 } });
  expect(f.run("scores").code).toBe(0);
  expect(f.getOutput()).toMatchObject({ overall: 5, reviewers: { agy: "invalid scores" } });
  expect(f.round().areas).toEqual(Object.fromEntries(Object.keys(areas).map((area) => [area, 5])));
});

test("a missing picture is reported and a wholly missing set fails", () => {
  const f = fixture();
  expect(f.first(8).code).toBe(0);
  expect(f.round().missing).toEqual([
    { file: missing, reason: "Browser did not reach the missing-run state." },
  ]);
  f.manifest("before", true);
  expect(f.run("scores")).toMatchObject({
    code: 1,
    log: expect.stringContaining("No pictures could be taken."),
  });
});

test("the full council review stays in the workspace even when it exceeds the environment limit", () => {
  const f = fixture();
  expect(f.first(8).code).toBe(0);
  const text = "界".repeat(500);
  const full = Array.from({ length: 12 }, (_, i) => ({
    ...finding(i, text),
    why: text,
    change: text,
  }));
  for (const maker of ["claude", "codex", "agy"])
    f.known.steps[maker] = done(reviewer("HARBORVIEW", 8, full));
  expect(f.run("scores").code).toBe(0);
  expect(Buffer.byteLength(JSON.stringify(f.getOutput()))).toBeLessThan(1024);
  const evidence = f.round();
  expect(evidence.findings).toHaveLength(36);
  expect(Buffer.byteLength(JSON.stringify(evidence))).toBeGreaterThan(100 * 1024);
  expect(f.propose().code).toBe(0);
});

test("without a yes the plan is left for the owner and no repair, second round or publication runs", () => {
  const f = fixture();
  expect(f.first(8).code).toBe(0);
  const proposal = f.propose("PLAN.md says to keep this control together.");
  expect(proposal.code).toBe(0);
  expect(f.getOutput().definition).toBe("D1. Clarify the question action (Inbox)");
  expect(f.getOutput().summary).toContain("D1. Clarify the question action (Inbox; claude, codex)");
  expect(f.getOutput().summary).toContain(
    "Files: apps/web/src/InboxPage.tsx, apps/web/src/inbox.test.ts",
  );
  expect(f.getOutput().paths).toEqual(["apps/web/src/InboxPage.tsx", "apps/web/src/inbox.test.ts"]);
  expect(readFileSync(join(proposal.artifacts ?? "", "design-plan.md"), "utf8")).toContain(
    "PLAN.md says to keep this control together.",
  );
  expect(f.should("approval")).toBe(true);
  expect(steps.find(({ id }) => id === "approval")).toMatchObject({
    message: "Fix these?",
    on_reject: "continue",
    interaction: { notify: ["telegram"] },
  });
  f.known.steps.approval = done({ answer: "rejected" });
  for (const step of [
    "repair",
    "types",
    "rules",
    "services",
    "programs",
    "pages",
    "after",
    "claude_after",
    "report",
    "patch",
    "scope",
    "publish",
  ]) {
    expect(f.should(step)).toBe(false);
    f.known.steps[step] = { status: "skipped", output: "", tolerated: false };
  }
});

test("a review at target and a review-only run both skip approval", () => {
  const f = fixture();
  expect(f.first(9).code).toBe(0);
  expect(f.propose().code).toBe(0);
  expect(f.should("approval")).toBe(false);
  f.known.inputs.target = 10;
  f.known.inputs.fix = false;
  expect(f.propose().code).toBe(0);
  expect(f.should("approval")).toBe(false);
});

test("the second review follows moved elements, clips to the shorter after picture, and reports both scores", async () => {
  const f = fixture();
  expect(f.first(8).code).toBe(0);
  expect(f.propose().code).toBe(0);
  expect(f.getOutput().definition.split("\n")).toEqual([
    "D1. Clarify the question action (Inbox)",
    "D2. Keep the response text together (Inbox)",
  ]);
  f.known.steps.approval = done({ answer: "approved" });
  expect(f.should("repair")).toBe(true);
  expect(f.should("types")).toBe(true);
  expect(f.should("after")).toBe(true);
  expect(f.run("after")).toMatchObject({ code: 0 });
  expect(f.run("after")).toMatchObject({ code: 0 }); // Manual retry replaces its previous output.
  expect(await Bun.file(join(f.cwd, ".runvo-design/round-one.json")).exists()).toBe(false);
  const directory = join(f.cwd, ".runvo-design/after");
  const manifest = JSON.parse(readFileSync(join(directory, "shots.json"), "utf8"));
  Object.assign(manifest.pictures[0], { width: 64, height: 20 });
  writeFileSync(join(directory, "shots.json"), JSON.stringify(manifest));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 64, height: 20 } });
    await page.setContent(
      '<body style="margin:0;background:#1100aa"><div style="position:absolute;left:48px;top:4px;width:16px;height:16px;background:#00ed00"></div></body>',
    );
    await page.screenshot({ path: join(directory, image) });
  } finally {
    await browser.close();
  }
  f.known.steps.after = done(proof("ORCHARDWAY"));
  const outcomes: Outcome[] = [
    {
      point: "D1",
      verdict: "solved",
      note: "The action now stands out.",
      box: { picture: image, x: 48, y: 4, width: 16, height: 26 },
    },
    {
      point: "D2",
      verdict: "worse",
      note: "The answer wraps more.",
      box: { picture: image, x: 5, y: 1, width: 16, height: 12 },
    },
  ];
  f.known.steps.claude_after = done(reviewer("ORCHARDWAY", 9, [], outcomes));
  f.known.steps.codex_after = done(
    reviewer(
      "ORCHARDWAY",
      8.5,
      [finding(2, "Answer wraps more")],
      [
        {
          point: "D1",
          verdict: "not_visible",
          note: "The control was difficult to find.",
          box: null,
        },
        outcomes[1] ?? { point: "D2", verdict: "worse", note: "", box: null },
      ],
    ),
  );
  f.known.steps.agy_after = done(reviewer("", 0));
  const report = f.run("report");
  expect(report).toMatchObject({ code: 0 });
  const dir = report.artifacts ?? "";
  const text = readFileSync(join(dir, "design-comparison.md"), "utf8");
  expect(text).toContain("claude: 8/10 → 9/10");
  expect(text).toContain("claude: Solved — The action now stands out.");
  expect(text).toContain("claude: Worse — The answer wraps more.");
  expect(text).toContain("Couldn’t assess from the pictures");
  for (const name of ["D1-before-after.webp", "D2-before-after.webp", "r2-12-390-d.webp"]) {
    expect(readFileSync(join(dir, name)).subarray(8, 12).toString()).toBe("WEBP");
  }
  const preview = await chromium.launch();
  try {
    const page = await preview.newPage({ offline: true });
    const data = readFileSync(join(dir, "D1-before-after.webp")).toString("base64");
    const color = await page.evaluate(async (data) => {
      const image = new Image();
      image.src = "data:image/webp;base64," + data;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Could not read comparison.");
      context.drawImage(image, 0, 0);
      return Array.from(context.getImageData(image.width - 8, 34 + 16, 1, 1).data);
    }, data);
    expect(color[0]).toBeLessThan(35);
    expect(color[1]).toBeGreaterThan(200);
    expect(color[2]).toBeLessThan(35);
  } finally {
    await preview.close();
  }
});

test("the report compares the same region when a solved label was removed", () => {
  const f = fixture();
  expect(f.first(8).code).toBe(0);
  expect(f.propose().code).toBe(0);
  f.known.steps.approval = done({ answer: "approved" });
  expect(f.run("after").code).toBe(0);
  f.known.steps.after = done(proof("ORCHARDWAY"));
  const outcomes = [
    { point: "D1", verdict: "solved", note: "The redundant label was removed.", box: null },
  ];
  f.known.steps.claude_after = done(reviewer("ORCHARDWAY", 9, [], outcomes));
  f.known.steps.codex_after = done(reviewer("ORCHARDWAY", 9, [], outcomes));
  f.known.steps.agy_after = done(reviewer("", 0));
  const report = f.run("report");
  expect(report).toMatchObject({ code: 0 });
  const artifacts = report.artifacts ?? "";
  const text = readFileSync(join(artifacts, "design-comparison.md"), "utf8");
  expect(text).toContain("The redundant label was removed.");
  expect(text).toContain("Used the original region in both pictures for D1");
  const comparison = readFileSync(join(artifacts, "D1-before-after.webp"));
  expect(comparison.subarray(8, 12).toString()).toBe("WEBP");
  expect(
    comparison.equals(
      readFileSync(join(f.cwd, ".runvo-design/results/after/D1-before-after.webp")),
    ),
  ).toBe(true);
});

test("the final report retains a solved verdict with surviving evidence and names only saved comparisons", () => {
  const f = fixture();
  expect(f.first(8).code).toBe(0);
  expect(f.propose().code).toBe(0);
  f.known.steps.approval = done({ answer: "approved" });
  expect(f.run("after").code).toBe(0);
  const directory = join(f.cwd, ".runvo-design/after");
  const manifest = JSON.parse(readFileSync(join(directory, "shots.json"), "utf8"));
  const surviving = "03-overview-390-dark.png";
  copyFileSync(join(directory, image), join(directory, surviving));
  rmSync(join(directory, image));
  Object.assign(manifest.pictures[0], { file: surviving, shows: "Overview" });
  manifest.missing.push({
    file: image,
    reason: "Browser did not reach the focused Inbox question.",
  });
  writeFileSync(join(directory, "shots.json"), JSON.stringify(manifest));
  f.known.steps.after = done(proof("ORCHARDWAY"));
  f.known.steps.claude_after = done(
    reviewer(
      "ORCHARDWAY",
      9,
      [],
      [
        {
          point: "D1",
          verdict: "solved",
          note: "The revised action is visible on the Overview.",
          box: { picture: surviving, x: 1, y: 1, width: 16, height: 12 },
        },
      ],
    ),
  );
  f.known.steps.codex_after = done(
    reviewer(
      "ORCHARDWAY",
      9,
      [],
      [{ point: "D1", verdict: "solved", note: "No picture to support this.", box: null }],
    ),
  );
  f.known.steps.agy_after = done(reviewer("", 0));
  const report = f.run("report");
  expect(report).toMatchObject({ code: 0 });
  const artifacts = report.artifacts ?? "";
  const text = readFileSync(join(artifacts, "design-comparison.md"), "utf8");
  expect(readdirSync(artifacts)).toEqual(["design-comparison.md"]);
  expect(text).toContain("claude: Solved — The revised action is visible on the Overview.");
  expect(text).toContain("codex: Couldn’t assess from the pictures — The picture is missing.");
  expect(text).toContain("Comparison unavailable");
  expect(text).not.toContain("D1-before-after.webp");
  expect(text).toContain(`Missing ${image}`);
});
