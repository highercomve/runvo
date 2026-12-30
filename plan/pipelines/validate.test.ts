import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipelineText } from "@runvo/core";

const pipeline = pipelineText.read(await Bun.file(join(import.meta.dir, "validate.yml")).text());
if (!pipeline.ok) throw new Error("Invalid pipeline YAML");
const step = pipeline.value.steps.at(-1);

const script =
  step && "type" in step && step.type === "script"
    ? /node -e '([^']+)'\s*$/.exec(step.run)?.[1]
    : undefined;

if (!script) throw new Error("Expected the verdict's script");

// GitHub answers with one state after another; time passes only while the script waits.
const github = `
  const marks = JSON.parse(process.env.MARKS), calls = [];
  let now = 0;
  Date.now = () => now;
  globalThis.setTimeout = (go, ms) => { now += ms; queueMicrotask(go); };
  globalThis.fetch = async (url, { method }) => {
    if (method !== "GET") console.log(method, url.split("runvo/")[1]);
    if (url.endsWith("/status")) {
      const state = marks.length > 1 ? marks.shift() : marks[0];
      return Response.json({ statuses: state ? [{ context: "docker-tests", state }] : [] });
    }
    return Response.json({ object: { sha: process.env.MAIN_NOW } });
  };
`;

function verdict(given: {
  marks: (string | null)[];
  claude?: string;
  codex?: string;
  types?: string;
  state?: string;
  merge?: string;
  mainNow?: string;
  none?: true;
  evidence?: string;
}) {
  const folder = mkdtempSync(join(tmpdir(), "runvo-verdict-"));
  const results = (one = "met") =>
    JSON.stringify({ results: [{ id: "R1", verdict: one, evidence: given.evidence ?? "Seen." }] });
  try {
    const { stdout, stderr } = Bun.spawnSync([process.execPath, "-e", `${github}${script}`], {
      env: {
        PATH: process.env.PATH,
        MARKS: JSON.stringify(given.marks),
        PR: "42",
        MERGE: given.merge ?? "true",
        MAIN_NOW: given.mainNow ?? "main",
        HEAD: "head",
        MAIN: "main",
        STATE: given.state ?? "open",
        REQUIREMENTS: JSON.stringify({
          requirements: given.none ? [] : [{ id: "R1", text: "It works.", proof: "Run it." }],
        }),
        CLAUDE: results(given.claude),
        CODEX: results(given.codex),
        SETTLED: JSON.stringify({ results: [] }),
        CHECKS: `types ${given.types ?? "succeeded"}, tests succeeded`,
        RUNVO_OUTPUT: join(folder, "output"),
      },
    });
    const said = stdout.toString() + stderr.toString();
    expect(said).toContain("POST issues/42/comments");
    return { said, merged: said.includes("PUT pulls/42/merge") };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("a pull request is merged only after its Docker tests passed", () => {
  expect(verdict({ marks: ["success"] }).merged).toBe(true);
  expect(verdict({ marks: [null, "pending", "success"], codex: "docker_test" }).merged).toBe(true);
  const failed = verdict({ marks: ["pending", "failure"] });
  expect(failed.merged).toBe(false);
  expect(failed.said).toContain("Docker tests: failed.");
  const never = verdict({ marks: [null] });
  expect(never.merged).toBe(false);
  expect(never.said).toContain("Docker tests: not run.");
});

test("it doesn't wait for Docker tests when something else is in the way", () => {
  for (const other of [
    { claude: "not_met" },
    { codex: "unclear" },
    { types: "failed" },
    { state: "closed" },
    { merge: "false" },
    { mainNow: "newer" },
    { none: true as const },
  ]) {
    // The second answer would come only after waiting.
    const { said, merged } = verdict({ marks: [null, "success"], ...other });
    expect(merged).toBe(false);
    expect(said).toContain("Docker tests: not run.");
  }
});

test("a rare case found late is listed for later and holds nothing back", () => {
  const { said, merged } = verdict({
    marks: ["success"],
    evidence: "Saw it work. Later: a name of 200 letters is cut @somebody.",
  });
  expect(merged).toBe(true);
  expect(said).toContain("### For later\n- **R1** a name of 200 letters is cut @\u200bsomebody.");
  expect(verdict({ marks: ["success"] }).said).not.toContain("For later");
});

test("no agent's files reach the checks", () => {
  const order = pipeline.value.steps;
  const agents = order
    .slice(
      0,
      order.findIndex(({ id }) => id === "checks"),
    )
    .filter((item) => "type" in item && item.type === "agent" && item.workspace !== "none");
  expect(agents).toEqual([]);
  const passing = order
    .flatMap((item) => ("type" in item ? [] : item.parallel))
    .filter((step) => step.type === "agent" && step.publish);
  expect(passing).toEqual([]);
});
