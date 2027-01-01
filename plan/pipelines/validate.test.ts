import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipelineText } from "@runvo/core";

const pipeline = pipelineText.read(await Bun.file(join(import.meta.dir, "validate.yml")).text());
if (!pipeline.ok) throw new Error("Invalid pipeline YAML");
const step = pipeline.value.steps.at(-1);
const script = step && "type" in step && step.type === "script" ? /node -e '([^']+)'\s*$/.exec(step.run)?.[1] : undefined;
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

function verdict(given: { marks: (string | null)[]; claude?: string; codex?: string; types?: string; state?: string; merge?: string; mainNow?: string; none?: true; evidence?: string; browser?: Record<string, string> }) {
  const folder = mkdtempSync(join(tmpdir(), "runvo-verdict-"));
  const results = (one = "met") => JSON.stringify({ results: [{ id: "R1", verdict: one, evidence: given.evidence ?? "Seen." }] });
  try {
    const { stdout, stderr, exitCode } = Bun.spawnSync([process.execPath, "-e", `${github}${script}`], {
      env: {
        PATH: process.env.PATH,
        MARKS: JSON.stringify(given.marks),
        PR: "42",
        MERGE: given.merge ?? "true",
        MAIN_NOW: given.mainNow ?? "main",
        HEAD: "head",
        MAIN: "main",
        STATE: given.state ?? "open",
        REQUIREMENTS: JSON.stringify({ requirements: given.none ? [] : [{ id: "R1", text: "It works.", proof: "Run it." }] }),
        CLAUDE: results(given.claude),
        CODEX: results(given.codex),
        SETTLED: JSON.stringify({ results: [] }),
        CHECKS: `types ${given.types ?? "succeeded"}, tests succeeded`,
        TRY_SCOPE: "succeeded",
        TRY_REQUIRED: "false",
        RUNVO_OUTPUT: join(folder, "output"),
        ...given.browser,
      },
    });
    const said = stdout.toString() + stderr.toString();
    expect(said).toContain("POST issues/42/comments");
    return { said, merged: said.includes("PUT pulls/42/merge"), exitCode };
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
  for (const other of [{ claude: "not_met" }, { codex: "unclear" }, { types: "failed" }, { state: "closed" }, { merge: "false" }, { mainNow: "newer" }, { none: true as const }]) {
    // The second answer would come only after waiting.
    const { said, merged } = verdict({ marks: [null, "success"], ...other });
    expect(merged).toBe(false);
    expect(said).toContain("Docker tests: not run.");
  }
});

test("a rare case found late is listed for later and holds nothing back", () => {
  const { said, merged } = verdict({ marks: ["success"], evidence: "Saw it work. Later: a name of 200 letters is cut @somebody." });
  expect(merged).toBe(true);
  expect(said).toContain("### For later\n- **R1** a name of 200 letters is cut @\u200bsomebody.");
  expect(verdict({ marks: ["success"] }).said).not.toContain("For later");
});

test("no agent's files reach the checks", () => {
  const order = pipeline.value.steps;
  const agents = order.slice(0, order.findIndex(({ id }) => id === "checks")).filter((item) => "type" in item && item.type === "agent" && item.workspace !== "none");
  expect(agents).toEqual([]);
  const passing = order.flatMap((item) => ("type" in item ? [] : item.parallel)).filter((step) => step.type === "agent" && step.publish);
  expect(passing).toEqual([]);
});

test("page validation needs four browser reports with pictures and video", () => {
  const answer = { tried: true, did: "Opened chat.", observed: "Draft stayed reachable.", pictures: ["chat.png"], video: "try-1.webm", faults: [] };
  const browser = {
    TRY_SCOPE: "succeeded",
    TRY_REQUIRED: "true",
    TRY_STATUS: "succeeded succeeded succeeded succeeded",
    EVIDENCE_ORIGIN: "https://runvo.example.invalid",
    RUNVO_RUN_ID: "00000000-0000-7000-8000-000000000001",
    RUNVO_RUN_ARTIFACTS: JSON.stringify(["try-phone", "try-much", "try-interruptions", "try-access"].flatMap((step) => ["chat.png", "try-1.webm"].map((name) => ({ step, name })))),
    TRY_PHONE: JSON.stringify(answer),
    TRY_MUCH: JSON.stringify(answer),
    TRY_INTERRUPTS: JSON.stringify(answer),
    TRY_ACCESS: JSON.stringify(answer),
  };
  const proved = verdict({ marks: ["success"], browser });
  expect(proved.merged).toBe(true);
  expect(proved.said).toContain("| Tried by | What happened | Result | Evidence |");
  expect(proved.said).toContain("https://runvo.example.invalid/runs/00000000-0000-7000-8000-000000000001?step=try-phone#artifact-try-phone-chat.png");
  expect(verdict({ marks: ["success"], browser: { ...browser, TRY_PHONE: "" } }).merged).toBe(false);
  expect(verdict({ marks: ["success"], browser: { ...browser, TRY_PHONE: JSON.stringify({ ...answer, video: "" }) } }).merged).toBe(false);
  expect(verdict({ marks: ["success"], browser: { ...browser, RUNVO_RUN_ARTIFACTS: "[]" } }).merged).toBe(false);
  expect(verdict({ marks: ["success"], browser: { TRY_SCOPE: "failed" } }).merged).toBe(false);

  const fault = { summary: "Draft is cut off.", steps: "Open Chat at 390px.", picture: "chat.png", baseline: false };
  const broken = verdict({ marks: ["success"], browser: { ...browser, TRY_PHONE: JSON.stringify({ ...answer, faults: [fault] }) } });
  expect(broken.merged).toBe(false);
  expect(broken.said).toContain("**T1** Draft is cut off.");
  const preexisting = verdict({ marks: ["success"], browser: { ...browser, TRY_PHONE: JSON.stringify({ ...answer, faults: [{ ...fault, baseline: true }] }) } });
  expect(preexisting.merged).toBe(true);
  expect(preexisting.said).toContain("### Already present");
  expect(preexisting.said).not.toContain("### Browser faults");
  const undocumented = verdict({ marks: ["success"], browser: { ...browser, TRY_PHONE: JSON.stringify({ ...answer, faults: [{ ...fault, baseline: true, steps: "  " }] }) } });
  expect(undocumented.merged).toBe(false);
  expect(undocumented.said).toContain("Browser evidence is incomplete");
});

test("a tester's faults are reported and block even if the rest of the report is incomplete", () => {
  const fault = (number: number, more = {}) => ({ summary: `Fault ${number}.`, steps: "Open Chat.", picture: `p${number}.png`, baseline: false, ...more });
  const answer = { tried: true, did: "Opened chat.", observed: "It broke.", pictures: ["p1.png"], video: "try-1.webm", faults: [1, 2, 3, 4, 5, 6].map((number) => fault(number)) };
  const names = ["p1.png", "p2.png", "p3.png", "p4.png", "p5.png", "p6.png", "try-1.webm"];
  const said = (phone: object) => {
    const good = JSON.stringify({ ...answer, faults: [] });
    const { said, merged } = verdict({
      marks: ["success"],
      browser: {
        TRY_REQUIRED: "true",
        TRY_STATUS: "succeeded succeeded succeeded succeeded",
        EVIDENCE_ORIGIN: "https://runvo.example.invalid",
        RUNVO_RUN_ID: "run",
        RUNVO_RUN_ARTIFACTS: JSON.stringify(["try-phone", "try-much", "try-interruptions", "try-access"].flatMap((step) => names.map((name) => ({ step, name })))),
        TRY_PHONE: JSON.stringify(phone),
        TRY_MUCH: good,
        TRY_INTERRUPTS: good,
        TRY_ACCESS: good,
      },
    });
    expect(merged).toBe(false);
    return said;
  };
  const six = said(answer);
  // The fixer takes only this title, and the lines that begin with T and a number.
  expect(six).toContain("## Validation: Does not do what was asked");
  expect(six).toContain("**T6** Fault 6. (Codex · Phone, p6.png). Steps: Open Chat.");
  expect(six).toContain("#artifact-try-phone-p6.png");
  expect(six).not.toContain("Browser evidence is incomplete");
  for (const incomplete of [{ ...answer, video: "" }, { ...answer, tried: false }, { ...answer, pictures: [], faults: [fault(1, { picture: "lost.png" })] }]) {
    const report = said(incomplete);
    expect(report).toContain("## Validation: Does not do what was asked");
    expect(report).toContain("**T1** Fault 1.");
    expect(report).toContain("| Broken |");
    expect(report).toContain("Browser evidence is incomplete");
  }
  expect(said({ ...answer, faults: Array.from({ length: 13 }, (_, index) => fault(index + 1)) })).toContain("3 more faults are in the answer of this step.");
});

test("only what surely can't change a page skips the browser", () => {
  const scope = pipeline.value.steps.find(({ id }) => id === "try-scope");
  if (!scope || !("type" in scope) || scope.type !== "script") throw Error("Expected the scope step.");
  const root = join(import.meta.dir, "../..");
  const folder = mkdtempSync(join(tmpdir(), "runvo-scope-"));
  const git = (...args: string[]) => {
    const { exitCode, stderr } = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: folder });
    if (exitCode) throw Error(stderr.toString());
  };
  try {
    git("init", "--quiet");
    cpSync(join(root, "tests/try"), join(folder, "tests/try"), { recursive: true });
    writeFileSync(join(folder, "node"), '#!/bin/sh\nexec "$TEST_BUN" "$@"\n', { mode: 0o700 });
    mkdirSync(join(folder, "node_modules"));
    symlinkSync(join(root, "node_modules/vite"), join(folder, "node_modules/vite"));
    const chatPage = "apps/web/src/ChatPage.tsx";
    mkdirSync(dirname(join(folder, chatPage)), { recursive: true });
    const original = 'export const page = <button>Open</button>;\n';
    writeFileSync(join(folder, chatPage), original);
    git("add", ".", ":!node_modules");
    git("commit", "--quiet", "-m", "Base");
    git("tag", "pr-base");
    const changed = (files: string[], body = "{}\n") => {
      git("checkout", "--quiet", "--detach", "pr-base");
      for (const file of files) {
        mkdirSync(dirname(join(folder, file)), { recursive: true });
        writeFileSync(join(folder, file), body);
      }
      git("add", ".", ":!node_modules");
      git("commit", "--quiet", "-m", "Change");
      git("tag", "--force", "pr-head");
      const output = join(folder, ".git/output");
      const { exitCode, stderr } = Bun.spawnSync(["sh", "-e", "-c", scope.run], { cwd: folder, env: { PATH: `${folder}:${process.env.PATH}`, TMPDIR: join(folder, ".git"), TEST_BUN: process.execPath, RUNVO_OUTPUT: output } });
      expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
      return JSON.parse(readFileSync(output, "utf8"));
    };
    expect(changed(["README.md", "plan/PLAN.md", "tests/x.ts", "apps/cli/src/a.ts", "packages/runner/src/a.ts", "apps/web/src/a.test.ts", "packages/core/src/fixtures/a.ts"])).toEqual({ required: false });
    for (const file of ["bun.lock", "package.json", "tsconfig.json", "apps/web/vite.config.ts", "apps/web/src/main.tsx", "packages/connectors/src/a.ts"]) {
      const found = changed([file]);
      expect(found).toMatchObject({ required: true, files: file });
      expect(found.map).toContain("`/backups`");
    }
    expect(changed([chatPage], "// The chat action.\n" + original)).toEqual({ required: false });
    expect(changed([chatPage], original.replace("Open", "Close"))).toMatchObject({ required: true });
    expect(changed([chatPage], "// @jsx customFactory\n" + original)).toMatchObject({ required: true });
    const chat = changed([chatPage, "plan/PLAN.md"]);
    expect(chat).toMatchObject({ required: true, files: "apps/web/src/ChatPage.tsx\nplan/PLAN.md" });
    expect(chat.map).toContain("`/chat`");
    expect(chat.map).not.toContain("`/backups`");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the parallel try group follows the checks and skips without a page change", async () => {
  const { parseDuration } = await import("@runvo/core");
  const steps = pipeline.value.steps;
  const group = steps.find(({ id }) => id === "try");
  const prepare = steps.find(({ id }) => id === "try-browser");
  const scope = steps.find(({ id }) => id === "try-scope");
  if (!group || !("parallel" in group) || !prepare || !("type" in prepare) || !scope || !("type" in scope)) throw Error("Expected the real-use steps.");
  expect(steps.indexOf(scope)).toBeGreaterThan(steps.findIndex(({ id }) => id === "checks"));
  expect(prepare.when).toEqual({ "steps.try-scope.output.required": true });
  expect(group.when).toEqual({ "steps.try-browser.status": "succeeded" });
  expect(group.parallel.map(({ id }) => id)).toEqual(["try-phone", "try-much", "try-interruptions", "try-access"]);
  expect(group.parallel.every((step) => step.type === "agent" && step.workspace === "read_only" && step.max_tool_calls === 300)).toBe(true);
  const duration = (step: { timeout?: string }) => parseDuration(step.timeout ?? "") ?? Infinity;
  expect(duration(scope) + duration(prepare) + Math.max(...group.parallel.map((step) => duration("timeout" in step ? step : {})))).toBeLessThanOrEqual(25 * 60_000);
});

test("unavailable checks are named apart and hold the merge without blaming the change", () => {
  const unavailable = verdict({ marks: ["error"], types: "couldnt_check" });
  expect(unavailable.merged).toBe(false);
  expect(unavailable.exitCode).toBe(75);
  expect(unavailable.said).toContain("Nothing wrong found, but not everything could be proved");
  expect(unavailable.said).toContain("Couldn’t check: types, Docker tests.");
  expect(unavailable.said).not.toContain("Does not do what was asked");

  const failed = verdict({ marks: ["failure"], types: "couldnt_check" });
  expect(failed.said).toContain("Does not do what was asked");
  expect(failed.said).toContain("Couldn’t check: types.");
});

test.each([
  ["validate", "tests"],
  ["feature", "services"],
  ["fix", "services"],
])("%s reports an npm outage before running %s", async (name, check) => {
  const definition = pipelineText.read(await Bun.file(join(import.meta.dir, `${name}.yml`)).text());
  if (!definition.ok) throw Error("Invalid pipeline YAML");
  const step = definition.value.steps
    .flatMap((item) => "parallel" in item ? item.parallel : [item])
    .find(({ id }) => id === check);
  if (step?.type !== "script") throw Error(`Missing script ${check}`);
  const result = Bun.spawnSync(["sh", "-c", `npm() { return 1; }\n${step.run}`]);
  expect(result.exitCode).toBe(75);
  expect(result.stderr.toString()).toContain("Check access to the npm registry");
});

test("all requirements met with only small page remarks says exactly what is left", () => {
  const { said, merged } = verdict({ marks: ["success"], evidence: "Saw it work. Later: The page could use more padding." });
  expect(merged).toBe(true);
  expect(said).toContain("All requirements were met. Only remarks for later remain.");
});
