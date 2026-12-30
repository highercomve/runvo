import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { id, pipelineText, runRules, type Known } from "@runvo/core";
import { agentCatalog } from "../../packages/agents/src";
import { makeServices } from "../../packages/services/src";
import { addOwner, makeWorld, request, who } from "../../packages/services/src/runs/world.test";

const yaml = await Bun.file(join(import.meta.dir, "design.yml")).text();
const read = pipelineText.read(yaml);
if (!read.ok) throw new Error(JSON.stringify(read.problems));
const compiled = pipelineText.compile(read.value);
if (!compiled.ok) throw new Error(JSON.stringify(compiled.problems));
const steps = compiled.value.steps;
const validation = pipelineText.read(await Bun.file(join(import.meta.dir, "validate.yml")).text());
if (!validation.ok) throw new Error(JSON.stringify(validation.problems));

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const done = (value: unknown) => ({
  status: "succeeded" as const,
  tolerated: false,
  output: JSON.stringify(value),
});

function fixture(pr = 42) {
  const root = mkdtempSync(join(tmpdir(), "runvo-design-git-"));
  folders.push(root);
  const origin = join(root, "origin");
  const workspace = join(root, "workspace");
  const output = join(root, "output");
  const gitPath = Bun.which("git");
  if (!gitPath) throw new Error("Git is required.");
  const response = join(root, "api.json");
  const request = join(root, "request.json");
  const gitLog = join(root, "git.log");
  mkdirSync(origin);
  writeFileSync(join(root, "git"), '#!/bin/sh\npwd >> "$TEST_GIT_LOG"\nexec "$TEST_GIT" "$@"\n', {
    mode: 0o700,
  });
  const preload = join(root, "github.mjs");
  writeFileSync(
    preload,
    `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if ((init.method ?? "GET") === "GET" && path.endsWith("/pulls/42")) {
        return Response.json(JSON.parse(readFileSync(process.env.TEST_API)));
      }
      if (!init.method && path.endsWith("/issues/42/comments")) return Response.json([]);
      if (!init.method && path.endsWith("/pulls")) return Response.json(existsSync(process.env.TEST_REQUEST) ? [{ number: 42 }] : []);
      if (init.method === "POST" && /\\/(pulls|issues\\/42\\/comments)$/.test(path)) {
        writeFileSync(process.env.TEST_REQUEST, JSON.stringify({ path, data: JSON.parse(init.body) }));
        return Response.json({number: 42});
      }
      throw Error("Unexpected GitHub request");
    };
  `,
  );
  const env = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    NODE_OPTIONS: `--import=${preload}`,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/highercomve/runvo",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    RUNVO_OUTPUT: output,
    TEST_GIT: gitPath,
    TEST_GIT_LOG: gitLog,
    TEST_API: response,
    TEST_REQUEST: request,
  };
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync([gitPath, ...args], { cwd, env });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git(origin, "init", "-b", "main");
  writeFileSync(join(origin, "page.txt"), "Before\n");
  writeFileSync(join(origin, "LAWS.md"), "Protected\n");
  git(origin, "add", ".");
  git(origin, "commit", "-m", "Base");
  git(origin, "checkout", "-b", "topic");
  writeFileSync(join(origin, "topic.txt"), "From the PR\n");
  git(origin, "add", ".");
  git(origin, "commit", "-m", "Topic");
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "update-ref", "refs/pull/42/head", head);
  git(origin, "checkout", "main");
  writeFileSync(join(origin, "main.txt"), "From main\n");
  git(origin, "add", ".");
  git(origin, "commit", "-m", "Advance main");
  const main = git(origin, "rev-parse", "HEAD");
  git(root, "clone", origin, workspace);
  const save = (name = "highercomve/runvo") =>
    writeFileSync(
      response,
      JSON.stringify({
        head: { sha: head, ref: "topic", repo: { full_name: name } },
        base: { ref: "main", sha: main },
        state: "open",
        title: "Winter guide",
        body: "Keep the winter guide readable.\n\n## Report\n\nEarlier notes.",
      }),
    );
  save();
  const known: Known = {
    inputs: { pull_request: pr, focus: "Inbox", target: 9, fix: true },
    steps: {
      approval: done({ answer: "approved" }),
      proposal: done({
        definition: "D1. Clarify the main action (Inbox; claude, codex)",
        paths: ["page.txt"],
      }),
      scope: done({ within_scope: true, reason: "" }),
      report: done({ summary: "claude: 8/10 → 9/10" }),
      ...Object.fromEntries(
        ["types", "rules", "services", "programs", "pages"].map((id) => [id, done("")]),
      ),
    },
  };
  const run = (
    name: string,
    options?: { env?: Record<string, string>; cwd?: string; validation?: true },
  ) => {
    const step = options?.validation
      ? validation.value.steps.find((entry) => entry.id === name)
      : steps.find((entry) => entry.step.id === name)?.step;
    if (!step || !("type" in step) || step.type !== "script")
      throw new Error(`Expected script ${name}`);
    const should = step.when ? pipelineText.matches(step.when, known) : { ok: true, value: true };
    if (!should.ok || !should.value) throw new Error(`Unexpected skip of script ${name}`);
    const filled = Object.fromEntries(
      Object.entries(step.env ?? {}).map(([name, expr]) => {
        const result = pipelineText.fill(expr, known);
        if (!result.ok) throw new Error(JSON.stringify(result.problems));
        return [name, result.value];
      }),
    );
    rmSync(output, { force: true });
    writeFileSync(gitLog, "");
    const result = Bun.spawnSync(["sh", "-e", "-c", step.run], {
      cwd: options?.cwd ?? workspace,
      env: { ...env, ...filled, ...options?.env },
    });
    const log = result.stdout.toString() + result.stderr.toString();
    if (!result.exitCode)
      known.steps[name] = {
        ...done(null),
        output: Bun.file(output).size ? readFileSync(output, "utf8") : "",
      };
    return { code: result.exitCode, log };
  };
  const validate = (branch: string, body: string) => {
    const head = git(origin, "rev-parse", branch);
    git(origin, "update-ref", "refs/pull/42/head", head);
    writeFileSync(
      response,
      JSON.stringify({
        head: { sha: head, repo: { full_name: "highercomve/runvo" } },
        base: { ref: "main", sha: git(origin, "rev-parse", "main") },
        state: "open",
        body,
      }),
    );
    const checkout = join(root, "validate");
    git(root, "clone", origin, checkout);
    Object.assign(known.inputs, { pull_request: 42, definition: "", commit: head });
    expect(run("fetch", { validation: true, cwd: checkout })).toEqual({
      code: 0,
      log: expect.any(String),
    });
    return JSON.parse(known.steps.fetch?.output ?? "").definition;
  };
  return {
    main,
    head,
    origin,
    workspace,
    known,
    run,
    git,
    save,
    validate,
    pushed: () => JSON.parse(readFileSync(request, "utf8")),
    gitCalls: () => readFileSync(gitLog, "utf8").trim().split("\n"),
  };
}

test("the owner can save Design review with all six fixed reviewer forms", async () => {
  const world = makeWorld();
  addOwner(world);
  const { agents, projects, pipelines } = makeServices({
    store: world.store,
    clock: world.clock,
    backend: world.runner,
    files: world.files,
    logs: world.logs,
    agents: agentCatalog,
  });
  const project = await projects["project.save"](who, { name: "Design" }, request("project"));
  if (!project.ok) throw new Error(JSON.stringify(project.problems));
  expect(
    await agents["agent.save_model_list"](
      who,
      { name: "building", levels: [[{ agent: "claude", model: "opus" }]] },
      request("models"),
    ),
  ).toMatchObject({ ok: true });
  const saved = await pipelines["pipeline.save"](
    who,
    { project: project.value.id, yaml },
    request("design"),
  );
  expect(saved).toMatchObject({ ok: true });
  if (!saved.ok) return;
  const version = pipelines.compiled(saved.value.id);
  if (!version.ok) throw new Error(JSON.stringify(version.problems));
  const reviewers = version.value.compiled.steps
    .map(({ step }) => step)
    .filter(
      (step) =>
        step.type === "agent" &&
        ["claude", "codex", "agy", "claude_after", "codex_after", "agy_after"].includes(step.id),
    );
  expect(reviewers).toHaveLength(6);
  for (const step of reviewers) {
    expect(step).toMatchObject({
      workspace: "read_only",
      output_schema: {
        required: expect.arrayContaining(["overall", "areas"]),
        properties: {
          overall: { type: "number" },
          areas: {
            required: [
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
            ],
          },
        },
      },
    });
  }
});

test("an edit outside the approved paths blocks the patch", () => {
  const f = fixture();
  expect(f.run("fetch").code).toBe(0);
  writeFileSync(join(f.workspace, "page.txt"), "After\n");
  writeFileSync(join(f.workspace, "unrelated.txt"), "Outside the scope\n");
  expect(f.run("patch")).toMatchObject({
    code: 1,
    log: expect.stringContaining("unapproved path"),
  });
});

test("the token step rejects a substituted patch outside the approved paths", () => {
  const f = fixture();
  expect(f.run("fetch").code).toBe(0);
  writeFileSync(join(f.workspace, "page.txt"), "After\n");
  writeFileSync(join(f.workspace, "unrelated.txt"), "Outside the scope\n");
  const scope = { APPROVED_PATHS: JSON.stringify(["page.txt", "unrelated.txt"]) };
  expect(f.run("patch", { env: scope }).code).toBe(0);
  expect(f.run("publish")).toMatchObject({
    code: 1,
    log: expect.stringContaining("unapproved path"),
  });
  expect(f.git(f.origin, "rev-parse", "topic")).toBe(f.head);
});

test("publication refuses an unrelated edit in an otherwise approved file", () => {
  const f = fixture();
  expect(f.run("fetch").code).toBe(0);
  writeFileSync(join(f.workspace, "page.txt"), "After\nUnrelated footer\n");
  expect(f.run("patch").code).toBe(0);
  f.known.steps.scope = done({ within_scope: false, reason: "The footer was outside D1." });
  expect(f.run("publish")).toMatchObject({
    code: 1,
    log: expect.stringContaining("outside the approved design changes"),
  });
  expect(f.git(f.origin, "rev-parse", "topic")).toBe(f.head);
});

test.each([
  [42, "#42 Winter guide"],
  [0, "main"],
])("a review of pull request %d is called %s", (pr, name) => {
  const f = fixture(pr);
  expect(f.run("fetch")).toMatchObject({ code: 0 });
  expect(pipelineText.fillKnown(compiled.value.pipeline.title ?? "", f.known)).toBe(name);
});

test("checkout refuses a fork before fetching its code", () => {
  const f = fixture();
  f.save("fork/runvo");
  expect(f.run("fetch")).toMatchObject({
    code: 1,
    log: expect.stringContaining("Only pull requests from a branch of this repository"),
  });
  expect(f.git(f.workspace, "rev-parse", "HEAD")).toBe(f.main);
});

test("the token step applies the patch in a clean checkout and adds one commit to a divergent PR", () => {
  const f = fixture();
  expect(f.run("fetch").code).toBe(0);
  expect(f.git(f.workspace, "show", "HEAD:topic.txt")).toBe("From the PR");
  expect(f.git(f.workspace, "show", "HEAD:main.txt")).toBe("From main");
  writeFileSync(join(f.workspace, "page.txt"), "After\n");
  expect(f.run("patch").code).toBe(0);
  expect(readdirSync(f.workspace)).toEqual(["change.patch"]);
  const pushed = f.run("publish");
  expect(pushed).toMatchObject({ code: 0 });
  expect(
    f.gitCalls().every((path) => path !== f.workspace && !path.startsWith(`${f.workspace}/`)),
  ).toBe(true);
  expect(f.git(f.origin, "show", "-s", "--format=%P", "topic")).toBe(`${f.head} ${f.main}`);
  expect(f.git(f.origin, "show", "topic:page.txt")).toBe("After");
  expect(f.git(f.origin, "show", "topic:LAWS.md")).toBe("Protected");
  expect(f.pushed().path).toEndWith("/issues/42/comments");
  expect(JSON.parse(f.known.steps.publish?.output ?? "").definition).toBe(
    "Keep the winter guide readable.\n\nD1. Clarify the main action (Inbox; claude, codex)",
  );
  expect(f.validate("topic", "Keep the winter guide readable.\n\n## Report\n\nPrior notes.")).toBe(
    "Keep the winter guide readable.\n\nD1. Clarify the main action (Inbox; claude, codex)",
  );
});

test.each([
  ["short", "Inbox"],
  [
    "long",
    "the Inbox on the phone, especially how an owner reviews an approval, checks the details of a waiting run, and reads the rejection confirmation",
  ],
  ["omitted", undefined],
])(
  "a new PR with %s focus uses the approved list as its definition and supplies the numeric validation input",
  (_case, focus) => {
    const f = fixture(0);
    const inputs = pipelineText.inputs(read.value, {
      pull_request: 0,
      ...(focus !== undefined && { focus }),
    });
    if (!inputs.ok) throw new Error(JSON.stringify(inputs.problems));
    f.known.inputs = inputs.value;
    expect(f.run("fetch").code).toBe(0);
    writeFileSync(join(f.workspace, "page.txt"), "After\n");
    expect(f.run("patch").code).toBe(0);
    f.git(f.origin, "commit", "--allow-empty", "-m", "Unrelated change on main");
    expect(f.run("publish")).toMatchObject({ code: 0 });
    const { path, data } = f.pushed();
    expect(path).toEndWith("/pulls");
    expect(data.title).toBe(`Design: ${focus ?? "review"}`);
    expect(data.body.split("\n\n## Report")[0]).toBe(
      "D1. Clarify the main action (Inbox; claude, codex)",
    );
    expect(f.git(f.origin, "show", `${data.head}:page.txt`)).toBe("After");
    const { number } = JSON.parse(f.known.steps.publish?.output ?? "");
    expect(pipelineText.inputs(validation.value, { pull_request: number })).toMatchObject({
      ok: true,
      value: { pull_request: 42 },
    });
    const commit = f.git(f.origin, "rev-parse", data.head);
    expect(f.run("publish").code).toBe(0);
    expect(f.git(f.origin, "rev-parse", data.head)).toBe(commit);
    expect(f.validate(data.head, data.body)).toBe(
      "D1. Clarify the main action (Inbox; claude, codex)",
    );
  },
);

test("browser checks use the current build and remove the link even when a check fails", () => {
  const f = fixture();
  const bin = join(f.workspace, "node_modules/.bin");
  const dist = join(f.workspace, "apps/web/dist");
  mkdirSync(bin, { recursive: true });
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.html"), "old");
  writeFileSync(
    join(bin, "runvo-bun"),
    `#!/bin/sh
set -eu
case "$1" in
  node_modules/vite/bin/vite.js) printf new > "$7/index.html" ;;
  run)
    test "$(cat apps/web/dist/index.html)" = new
    exit "\${TEST_CHECK_EXIT:-0}"
    ;;
esac
`,
    { mode: 0o700 },
  );
  expect(f.run("pages", { env: { TEST_CHECK_EXIT: "5" } }).code).toBe(5);
  expect(existsSync(dist)).toBe(false);
  expect(readdirSync(join(f.workspace, "apps/web"))).toEqual([]);
  expect(f.run("pages").code).toBe(0);
  expect(readdirSync(join(f.workspace, "apps/web"))).toEqual([]);
});

test("an expired design approval ends the run successfully without launching repair", () => {
  const gate = read.value.steps.find(({ id }) => id === "approval");
  if (!gate || !("type" in gate) || gate.type !== "approval")
    throw new Error("Missing design approval.");
  const flow = pipelineText.compile({
    version: 1,
    name: "Design approval",
    steps: [
      { ...gate, when: undefined, show: undefined },
      {
        id: "repair",
        type: "script",
        image: "alpine",
        run: "false",
        when: { "steps.approval.output.answer": "approved" },
      },
    ],
  });
  if (!flow.ok) throw new Error(JSON.stringify(flow.problems));
  let serial = 0;
  const given = {
    now: 1000,
    newId: () => `01890f3d-4f4a-7000-8000-${String(++serial).padStart(12, "0")}`,
  };
  const started = runRules.begin(id<"run">().parse(given.newId()), flow.value, {}, given);
  const waiting = runRules.next(started.facts, { is: "time" }, given);
  if (!waiting.ok) throw new Error(JSON.stringify(waiting.problems));
  const attempt = waiting.value.facts.attempts.find(({ step }) => step === "approval");
  if (!attempt || attempt.approval?.until === undefined) throw new Error("Missing expiry.");
  const onTime = runRules.next(
    waiting.value.facts,
    { is: "approval_expired", attempt: attempt.id },
    given,
  );
  expect(onTime).toMatchObject({ ok: true, value: { facts: { state: "waiting" } } });
  given.now = attempt.approval.until;
  for (const event of [
    { is: "approval_expired" as const, attempt: attempt.id },
    {
      is: "approval_decided" as const,
      attempt: attempt.id,
      approve: true,
      by: { user: id<"user">().parse(given.newId()) },
    },
  ]) {
    const expired = runRules.next(waiting.value.facts, event, given);
    if (!expired.ok) throw new Error(JSON.stringify(expired.problems));
    const settled = runRules.next(expired.value.facts, { is: "time" }, given);
    if (!settled.ok) throw new Error(JSON.stringify(settled.problems));
    expect(settled.value.facts.state).toBe("succeeded");
    expect(settled.value.facts.attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          step: "approval",
          output: JSON.stringify({ answer: "expired", at: given.now }),
        }),
        expect.objectContaining({ step: "repair", state: "skipped" }),
      ]),
    );
  }
});

test("the patch step rejects protected changes and publication refuses a moved branch", () => {
  const f = fixture();
  expect(f.run("fetch").code).toBe(0);
  writeFileSync(join(f.workspace, "LAWS.md"), "Changed\n");
  expect(f.run("patch")).toMatchObject({
    code: 1,
    log: expect.stringContaining("touches the laws"),
  });
  writeFileSync(join(f.workspace, "LAWS.md"), "Protected\n");
  writeFileSync(join(f.workspace, "page.txt"), "After\n");
  expect(f.run("patch").code).toBe(0);
  f.git(f.origin, "checkout", "topic");
  f.git(f.origin, "commit", "--allow-empty", "-m", "New work");
  const moved = f.git(f.origin, "rev-parse", "HEAD");
  f.git(f.origin, "checkout", "main");
  expect(f.run("publish")).toMatchObject({
    code: 1,
    log: expect.stringContaining("branch changed meanwhile"),
  });
  expect(f.git(f.origin, "rev-parse", "topic")).toBe(moved);
});
