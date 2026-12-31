import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Caller, id, pipelineText, type Result, type Value } from "@runvo/core";
import {
  askIdOf,
  fakeAgents,
  fakeBackend,
  fakeClock,
  fakeFiles,
  fakeLogs,
  fakeStore,
  fakeVault,
} from "@runvo/fakes";
import { makeServices } from "..";
import { knowledgeCall } from "../knowledge/tools";
import { addOwner, makeWorld, request, who } from "../runs/world.test";
import { trustedReposKey } from "../starts/check";
import { examples } from "./examples";

test("the catalogue groups nine copies and reports missing setup without saving anything", async () => {
  const store = fakeStore();
  const services = makeServices({
    store,
    clock: fakeClock(),
    backend: fakeBackend(),
    agents: fakeAgents,
    files: fakeFiles(),
    logs: fakeLogs(),
  });
  const project = await services.projects["project.save"](
    who,
    { name: "Examples" },
    request("project"),
  );
  if (!project.ok) throw new Error("No project");
  const result = await services.pipelines["pipeline.examples"](
    who,
    { project: project.value.id },
    request("examples"),
  );
  if (!result.ok) throw new Error("No examples");
  expect(result.value).toHaveLength(9);
  expect(new Set(result.value.map((item) => item.group)).size).toBeGreaterThan(1);
  expect(result.value.find(({ name }) => name === "Review a pull request")?.needs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "agent", missing: true }),
      expect.objectContaining({ kind: "tool", missing: true }),
      expect.objectContaining({ kind: "connection", missing: true }),
    ]),
  );
  expect(result.value.find(({ name }) => name === "Release notes")?.needs).toContainEqual(
    expect.objectContaining({ kind: "secret", missing: true }),
  );
  const repoExamples = [
    "Build a feature",
    "Fix a failing check",
    "Try to break it",
    "Release notes",
  ];
  for (const { name, yaml, needs } of result.value) {
    if (repoExamples.includes(name))
      expect(needs).toContainEqual(expect.objectContaining({ kind: "repository", missing: true }));
    const parsed = take(pipelineText.read(yaml, { draft: true }));
    for (const item of parsed.steps) {
      const choices = "parallel" in item ? [item.fix, ...item.parallel] : [item];
      for (const choice of choices) {
        const settings =
          choice &&
          ("type" in choice
            ? choice.type === "agent"
              ? choice
              : choice.type === "script"
                ? choice.fix
                : undefined
            : choice);
        expect(settings?.agent).toBeUndefined();
        expect(settings?.model).toBeUndefined();
        expect(settings?.pick_from).toBeUndefined();
        expect(settings?.use).toBeUndefined();
      }
    }
  }
  const hello = result.value.find(({ name }) => name === "Hello");
  expect(pipelineText.read(hello?.yaml ?? "").ok).toBe(true);
  expect(store.everything().jobs).toEqual([]);
  expect(
    store.read((tx) => [
      tx.table("pipelines").find(),
      tx.table("runs").find(),
      tx.table("triggers").find(),
    ]),
  ).toEqual([[], [], []]);
});

function take<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.problems.map(({ text }) => text).join("\n"));
  return result.value;
}

const repo = "https://github.com/owner/repo";
const gitlabHost = "gitlab.example.org:8443";
const folders: string[] = [];
afterEach(() => {
  mock.restore();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function scripts() {
  const root = mkdtempSync(join(tmpdir(), "runvo-example-"));
  folders.push(root);
  const workspace = join(root, "work");
  const isolated = join(root, "isolated");
  const origin = join(root, "origin.git");
  const output = join(root, "output");
  const published = join(root, "published");
  const trace = join(root, "git-trace");
  mkdirSync(workspace);
  mkdirSync(isolated);
  const env = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    TMPDIR: root,
    RUNVO_OUTPUT: output,
    RUNVO_TEST_ROOT: root,
    NODE_OPTIONS: `--require=${join(root, "fetch.cjs")}`,
    GIT_CONFIG_COUNT: "1",
    GIT_TRACE: trace,
    GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
    GIT_CONFIG_VALUE_0: repo,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.org",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.org",
  };
  writeFileSync(
    join(root, "fetch.cjs"),
    `
    global.fetch = async (url, options) => {
      if (String(url).startsWith("https://api.crossref.org/works?")) {
        if (new URL(url).searchParams.get("query") !== "Testing") throw Error("Wrong search");
        return Response.json({ message: { items: [{ title: ["A source"], URL: "https://example.org/study" }] } });
      }
      if (url !== "https://api.github.com/repos/owner/repo/releases" || options?.method !== "POST") throw Error("Unexpected request");
      require("node:fs").writeFileSync(${JSON.stringify(published)}, options.body);
      return Response.json({ html_url: "https://github.com/owner/repo/releases/tag/v2" });
    };
  `,
  );
  const tool = `#!/bin/sh
set -eu
case "$2" in
  diff) echo "The repository diff" ;;
  comment|note) printf '%s' "$6" ;;
  list) if [ -f "$RUNVO_TEST_ROOT/pr" ]; then cat "$RUNVO_TEST_ROOT/pr"; fi ;;
  create)
    test "$5" = --base=main
    if [ -f "$RUNVO_TEST_ROOT/fail" ]; then exit 1; fi
    echo "https://github.com/owner/repo/pull/12" | tee "$RUNVO_TEST_ROOT/pr" ;;
  *) exit 1 ;;
esac
`;
  for (const command of ["gh", "glab"]) writeFileSync(join(root, command), tool, { mode: 0o700 });
  function git(...args: string[]) {
    const answer = Bun.spawnSync(["git", ...args], { cwd: workspace, env });
    if (answer.exitCode !== 0) throw new Error(answer.stderr.toString());
    return answer.stdout;
  }
  git("init", "-q", "-b", "main");
  writeFileSync(join(workspace, "verify.sh"), '#!/bin/sh\n[ "$(cat result.txt)" = fixed ]\n', {
    mode: 0o700,
  });
  writeFileSync(join(workspace, "result.txt"), "broken");
  writeFileSync(join(workspace, "latin.txt"), Uint8Array.of(97, 10));
  git("add", ".");
  git("commit", "-qm", "Start");
  git("tag", "v1");
  git("commit", "--allow-empty", "-qm", "Add a feature");
  git("clone", "--bare", ".", origin);
  git("remote", "add", "origin", repo);
  const commit = git("rev-parse", "HEAD").toString().trim();
  function run(script: string, values: Record<string, string>, withoutFiles = false) {
    rmSync(output, { force: true });
    const { exitCode, stderr, stdout } = Bun.spawnSync(["sh", "-c", script], {
      cwd: withoutFiles ? isolated : workspace,
      env: { ...env, ...values },
    });
    const success = exitCode === 0;
    return {
      success,
      output: existsSync(output) ? readFileSync(output, "utf8") : "",
      log: stderr.toString() + stdout.toString(),
    };
  }
  return { root, workspace, published, trace, commit, git, run };
}
const change = { repo, branch: "runvo/example", check: "./verify.sh" };
const cases: {
  name: string;
  inputs: Record<string, Value>;
  work: string[];
  approve?: boolean;
  provider?: "github" | "gitlab";
  neverPass?: boolean;
  trigger?: "github" | "schedule";
}[] = [
  { name: "Hello", inputs: { who: "Ada" }, work: ["greet"] },
  { name: "Checks side by side", inputs: {}, work: ["files", "disk", "done"] },
  {
    name: "Build a feature",
    inputs: { ...change, task: "Add an introduction" },
    work: [
      "base",
      "plan",
      "build",
      "correctness",
      "maintainability",
      "fix",
      "check",
      "patch",
      "pull_request",
    ],
  },
  {
    name: "Fix a failing check",
    inputs: change,
    work: [
      "base",
      "check",
      "check-fix-1",
      "check-2",
      "check-fix-2",
      "check-3",
      "patch",
      "pull_request",
    ],
  },
  {
    name: "Fix a failing check",
    inputs: change,
    work: ["base", "check", "check-fix-1", "check-2", "check-fix-2", "check-3", "check-result"],
    neverPass: true,
  },
  {
    name: "Review a pull request",
    inputs: { pr_url: `${repo}/pull/12` },
    work: ["address", "github_diff", "behavior", "maintenance", "join", "github_comment"],
    approve: true,
    provider: "github",
  },
  {
    name: "Review a pull request",
    inputs: { pr_url: `${repo}/pull/12` },
    work: ["address", "github_diff", "behavior", "maintenance", "join", "github_comment"],
    approve: true,
    provider: "github",
    trigger: "github",
  },
  {
    name: "Review a pull request",
    inputs: { pr_url: `https://${gitlabHost}/group/repo/-/merge_requests/12` },
    work: [
      "address",
      "gitlab_diff",
      "behavior",
      "maintenance",
      "join",
      "comment_text",
      "gitlab_comment",
    ],
    approve: true,
    provider: "gitlab",
  },
  {
    name: "Review a pull request",
    inputs: { pr_url: `${repo}/pull/12` },
    work: ["address", "github_diff", "behavior", "maintenance", "join"],
    approve: false,
    provider: "github",
  },
  {
    name: "Release notes",
    inputs: { repo, tag: "v2" },
    work: ["commits", "base", "notes", "publish"],
    approve: true,
  },
  {
    name: "Release notes",
    inputs: { repo, tag: "v2" },
    work: ["commits", "base", "notes"],
    approve: false,
  },
  {
    name: "Research, plan, review, learn",
    inputs: { topic: "Testing" },
    work: ["sources", "plan", "critique", "learn"],
  },
  { name: "Look for improvements every week", inputs: {}, work: ["ideas"], trigger: "schedule" },
];

for (const scenario of cases) {
  const { name, inputs, work, approve, provider, neverPass, trigger } = scenario;
  test(`run ${name}: ${trigger ?? "manual"}${provider ? ` (${provider})` : ""}${approve === undefined ? "" : approve ? ", approved" : ", rejected"}${neverPass ? ", still failing" : ""}`, async () => {
    const fixture = scripts();
    const { commit } = fixture;
    const no = "No. Add a test for empty input.";
    const learning = work.find((step) => step === "learn" || step === "ideas");
    const question = "Ready to complete the suggestion?";
    const prompts = new Map<string, string>();
    const vault = fakeVault();
    const world = makeWorld(
      () => "never",
      undefined,
      vault,
      (heard, step) => {
        prompts.set(step, heard.join("\n"));
        if (step === "build" || (step === "check-fix-2" && !neverPass))
          writeFileSync(join(fixture.workspace, "result.txt"), "fixed");
        if (step === learning && heard.length === 1) return { asks: [question] };
        return {
          says:
            step === "correctness"
              ? no
              : step.includes("-fix-")
                ? JSON.stringify({ fixed: true, why: "Fixed the cause." })
                : `from ${step}`,
        };
      },
    );
    const app = world.live();
    addOwner(world);
    const { agents, connections, inbox, pipelines, projects, starts, triggers } = app.services;
    const project = take(
      await projects["project.save"](who, { name: "Examples" }, request("project")),
    ).id;
    if (inputs.repo)
      world.store.change((tx) =>
        tx.table("settings").add({ id: trustedReposKey(project), value: [repo] }),
      );
    take(
      await agents["agent.save_model_list"](
        who,
        { name: "available", levels: [[{ agent: "claude", model: "offered" }]] },
        request("list"),
      ),
    );
    if (name === "Release notes") {
      take(
        await connections["secret.save"](
          who,
          { project, name: "GITHUB_TOKEN", value: "fixture".repeat(2) },
          request("release setup"),
        ),
      );
    }
    for (const tool of provider === "gitlab" ? (["glab"] as const) : (["gh"] as const)) {
      const login = id<"login">().parse(
        tool === "gh"
          ? "01900000-0000-7000-8000-000000000010"
          : "01900000-0000-7000-8000-000000000011",
      );
      world.logins.current.set(login, tool);
      world.store.change((tx) =>
        tx.table("tool_logins").add({
          id: login,
          tool,
          name: tool,
          enabled: true,
          folder: tool,
          revision: 1,
          account: "octocat",
          accountId: "123",
          projects: [project],
          defaults: [project],
          ...(provider === "gitlab" && tool === "glab" && { host: gitlabHost }),
        }),
      );
    }
    if (name === "Build a feature")
      expect(
        take(pipelineText.read(examples({ agent: "claude" }, "public", () => false)[0]?.yaml ?? ""))
          .inputs?.check,
      ).toEqual({ type: "string", required: true });
    const options = take(
      await pipelines["pipeline.examples"](who, { project }, request("list examples")),
    );
    const example = options.find((item) => item.name === name);
    if (!example) throw new Error(`Missing example ${name}`);
    expect(
      example.needs.filter(({ kind }) => kind !== "connection").every(({ missing }) => !missing),
    ).toBe(true);
    const parsed = take(pipelineText.read(example.yaml));
    for (const item of parsed.steps) {
      for (const step of "parallel" in item ? item.parallel : [item]) {
        if (step.type === "approval") continue;
        expect(step.timeout).toBeDefined();
        if (step.type === "agent") {
          expect(step).toMatchObject({
            pick_from: "available",
            max_tool_calls: expect.any(Number),
          });
          expect(step.agent).toBeUndefined();
          expect(step.model).toBeUndefined();
        }
        if (step.tools?.length || step.secrets?.length) {
          expect(step).toMatchObject({ type: "script", workspace: "none" });
          expect(step.env).toBeDefined();
        }
      }
    }
    expect(
      take(
        await pipelines["pipeline.check"](who, { project, yaml: example.yaml }, request("check")),
      ),
    ).toEqual({ problems: [] });
    const saved = take(
      await pipelines["pipeline.save"](who, { project, yaml: example.yaml }, request("save")),
    );
    expect(world.store.read((tx) => tx.table("triggers").find())).toEqual([]);
    world.boot(app);

    function finishScripts() {
      for (const { spec, facts } of world.runner.executions.values()) {
        if (facts.state !== "running" || spec.kind === "agent") continue;
        const step = spec.owner.split("/").at(-1) ?? "";
        if (spec.kind === "source_check")
          world.runner.say(spec.execution, JSON.stringify({ commit, onBranch: true }));
        if (spec.kind === "account_check") world.runner.say(spec.execution, "123\toctocat");
        if (spec.kind !== "script" || !spec.script) {
          world.runner.end(spec.execution, { success: true });
          continue;
        }
        const result = fixture.run(
          spec.script,
          { ...spec.env, ...Object.fromEntries(spec.secrets.map(({ as, value }) => [as, value])) },
          spec.files.from === "none",
        );
        world.runner.end(spec.execution, result);
      }
    }

    async function fromTrigger() {
      const settings =
        trigger === "schedule"
          ? { name: "Weekly improvements", cron: "0 9 * * 1", timeZone: "UTC" }
          : {
              name: "Review a pull request",
              repository: "owner/repo",
              connection: "github",
              filter: { kinds: ["pr"], actions: ["opened"] },
              paths: { pr_url: "pr.url" },
            };
      if (trigger === "github")
        take(
          await connections["connection.save"](
            who,
            {
              kind: "github",
              name: "github",
              settings: { address: "https://github.com", token: "fixture".repeat(2) },
            },
            request("connection"),
          ),
        );
      if (!trigger) throw new Error("Missing trigger kind");
      const stored = take(
        await triggers["trigger.save"](
          who,
          { pipeline: saved.id, kind: trigger, on: false, settings },
          request("trigger"),
        ),
      );
      expect(stored.on).toBe(false);
      const head = { ref: "feature", sha: commit, repo: { id: 73 } };
      const user = { id: 11, login: "owner", type: "User" };
      const title = "Add a feature";
      const date = "2027-01-01T00:00:00Z";
      const pull = {
        id: 222,
        number: 12,
        node_id: "PullNode",
        html_url: inputs.pr_url,
        title,
        body: null,
        user,
        updated_at: date,
        head,
      };
      const body = new TextEncoder().encode(
        JSON.stringify({
          action: "opened",
          number: 12,
          repository: { id: 73, html_url: repo, full_name: "owner/repo" },
          sender: user,
          pull_request: pull,
        }),
      );
      const headers = { "x-github-event": "pull_request", "x-github-delivery": "example-delivery" };
      if (trigger === "github") {
        const answers = new Map<string, object>([
          ["/repos/owner/repo", { id: 73 }],
          ["/repos/owner/repo/pulls/12", pull],
          ["/user", { id: 99 }],
          ["/repos/owner/repo/collaborators/owner/permission", { user, permission: "admin" }],
          [
            "/graphql",
            {
              data: {
                subject: {
                  title,
                  author: { login: "owner", databaseId: 11 },
                  timelineItems: { nodes: [] },
                },
              },
            },
          ],
        ]);
        const fakeFetch = async (address: Parameters<typeof fetch>[0]) => {
          const path = new URL(String(address)).pathname;
          const answer = answers.get(path);
          if (!answer) throw new Error(`Unexpected request ${path}`);
          return Response.json(answer);
        };
        spyOn(globalThis, "fetch").mockImplementation(
          Object.assign(fakeFetch, { preconnect: fetch.preconnect }),
        );
      }
      take(await triggers["trigger.switch"](who, { id: stored.id, on: true }, request("enable")));
      if (trigger === "schedule") {
        world.clock.pass(Date.UTC(2027, 0, 4, 9) - world.clock.now());
      } else {
        expect(
          await triggers.repository(
            "github",
            stored.id,
            headers,
            body,
            (value) => value === stored.credential,
          ),
        ).toBeDefined();
      }
      const runs = () => world.store.read((tx) => tx.table("runs").find({ pipeline: saved.id }));
      if (!(await world.pass(300, () => runs().length > 0, finishScripts))) {
        throw new Error(
          world.store.read((tx) =>
            tx
              .table("start_requests")
              .find()
              .map(({ reason, problem, state }) => problem ?? reason ?? state)
              .join(", "),
          ),
        );
      }
      expect(runs()[0]?.by).toMatchObject({
        service: trigger === "schedule" ? "schedule" : "trigger",
        id: stored.id,
      });
      return runs()[0]?.id;
    }

    async function manualStart() {
      const started = take(
        await starts["start.now"](who, { pipeline: saved.id, inputs }, request("run")),
      );
      if (!started.checking) return started.run;
      const check = started.checking;
      expect(
        await world.pass(
          300,
          () =>
            world.store.read((tx) => tx.table("start_requests").get(check)?.state) === "started",
          finishScripts,
        ),
      ).toBe(true);
      return take(await starts["start.get"](who, { id: check }, request("get start"))).run;
    }

    const run = trigger ? await fromTrigger() : await manualStart();
    if (!run) throw new Error("No run");
    const facts = () => world.facts(run);
    const launched = () =>
      [...world.runner.executions.values()].filter(
        ({ spec }) => spec.run === run && (spec.kind === "script" || spec.kind === "agent"),
      );
    if (learning) {
      expect(
        await world.pass(
          350,
          () =>
            facts().attempts.some(
              ({ step, state }) => step === learning && state === "waiting_input",
            ),
          finishScripts,
        ),
      ).toBe(true);
      const spec = launched().find(({ spec }) => spec.owner.endsWith(`/${learning}`))?.spec;
      const shim = spec && world.runner.shims.get(spec.execution);
      if (!shim) throw new Error("The learning step did not start");
      expect(spec.files.from).toBe("none");
      const call = id<"knowledge">().parse("01900000-0000-7000-8000-000000000020");
      if (learning === "ideas") {
        expect(prompts.get(learning)).toContain("kind: idea");
        const result = world.store.change((tx) => {
          const execution = tx.table("executions").get(spec.execution);
          const row = tx.table("runs").get(run);
          const attempt = row?.facts.attempts.find(({ id }) => id === execution?.attempt);
          if (!execution || !row || !attempt) throw new Error("The idea step is missing");
          return knowledgeCall(
            tx,
            world.clock,
            {
              id: "a".repeat(64),
              tool: "remember",
              args: {
                kind: "idea",
                title: "Smaller checks",
                applies_when: "Slow runs",
                body: "Run the short checks first.",
              },
            },
            execution,
            row,
            attempt,
            () => false,
          );
        });
        expect(result.sent).toBe(true);
        expect(
          world.store.read((tx) => tx.table("knowledge_items").find({ project_id: project })),
        ).toEqual([expect.objectContaining({ kind: "idea", state: "suggested" })]);
      } else {
        shim.emit({
          is: "remember",
          call,
          delivery: call,
          text: {
            title: "Smaller checks",
            appliesWhen: "Slow runs",
            body: "Run the short checks first.",
          },
        });
        expect(
          await world.pass(
            100,
            () =>
              world.store.read((tx) => tx.table("knowledge_items").get(call)?.state) ===
              "suggested",
            finishScripts,
          ),
        ).toBe(true);
      }
      take(
        await inbox["inbox.answer"](
          who,
          { id: askIdOf(question), text: "Finish" },
          request("finish suggestion"),
        ),
      );
    }
    if (approve !== undefined) {
      expect(
        await world.pass(
          350,
          () =>
            facts().state === "waiting" &&
            facts().attempts.some(
              ({ step, state }) => step === "approve" && state === "waiting_input",
            ),
          finishScripts,
        ),
      ).toBe(true);
      expect(launched().some(({ spec }) => /\/(publish|.*_comment)$/.test(spec.owner))).toBe(false);
      const ask = world.store.read((tx) => tx.table("asks").find({ run, state: "open" })[0]);
      if (!ask) throw new Error("No approval");
      expect(ask.parts?.results[0]?.value).toBe(provider ? "from join" : "from notes");
      take(
        await inbox["inbox.approve"](
          who,
          { id: ask.id, basis: ask.basis, approve },
          request("decision"),
        ),
      );
    }
    expect(
      await world.pass(
        400,
        () => facts().state === (approve === false || neverPass ? "failed" : "succeeded"),
        finishScripts,
      ),
    ).toBe(true);
    expect(
      launched()
        .map(({ spec }) => spec.owner.split("/").at(-1))
        .sort(),
    ).toEqual([...work].sort());
    if (name === "Build a feature") expect(prompts.get("fix")).toContain(no);
    if (provider) {
      expect(prompts.get("behavior")).toContain("The repository diff");
      expect(prompts.get("maintenance")).toContain("The repository diff");
      expect(prompts.get("join")).toContain("from behavior from maintenance");
    }
    if (provider === "gitlab")
      expect(
        launched().find(({ spec }) => spec.owner.endsWith("/address"))?.spec.env.GITLAB_HOST,
      ).toBe(gitlabHost);
    if (name === "Release notes") {
      expect(existsSync(fixture.published)).toBe(approve === true);
      if (approve)
        expect(JSON.parse(readFileSync(fixture.published, "utf8"))).toEqual({
          tag_name: "v2",
          target_commitish: commit,
          body: "from notes",
        });
      expect(prompts.get("notes")).toContain("Add a feature");
    }
    for (const { spec } of launched()) {
      if (spec.tools.length || spec.secrets.length) expect(spec.files.from).toBe("none");
      if (spec.owner.endsWith("_comment")) expect(spec.env.TEXT).toBe("from join");
      if (spec.owner.endsWith("/publish")) expect(spec.env.TEXT).toBe("from notes");
      if (spec.owner.endsWith("/pull_request"))
        expect(
          fixture
            .git("--git-dir", join(fixture.root, "origin.git"), "show", "runvo/example:result.txt")
            .toString(),
        ).toBe("fixed");
    }
  });
}

test("each connection that a copy uses is named on its own, and only the absent one is missing", async () => {
  const world = makeWorld(() => "never", undefined, fakeVault());
  const { connections, pipelines, projects } = world.live().services;
  addOwner(world);
  const project = take(
    await projects["project.save"](who, { name: "Examples" }, request("project")),
  ).id;
  for (const [tool, last] of [
    ["gh", "0"],
    ["glab", "1"],
  ] as const) {
    const login = id<"login">().parse(`01900000-0000-7000-8000-00000000001${last}`);
    world.logins.current.set(login, tool);
    world.store.change((tx) =>
      tx.table("tool_logins").add({
        id: login,
        tool,
        name: tool,
        enabled: true,
        folder: tool,
        revision: 1,
        account: "octocat",
        accountId: "123",
        projects: [project],
        defaults: [project],
      }),
    );
  }
  const needed = async (name: string) =>
    take(await pipelines["pipeline.examples"](who, { project }, request("examples")))
      .find((item) => item.name === name)
      ?.needs.filter(({ kind }) => kind === "connection");

  const missing = (name: string, missing = true) => ({
    kind: "connection" as const,
    name,
    missing,
  });
  expect(await needed("Build a feature")).toEqual([]);
  expect(await needed("Review a pull request")).toEqual([missing("GitHub"), missing("GitLab")]);
  take(
    await connections["connection.save"](
      who,
      {
        kind: "github",
        name: "github",
        settings: { address: "https://github.com", token: "fixture".repeat(2) },
      },
      request("connection"),
    ),
  );
  expect(await needed("Build a feature")).toEqual([missing("GitHub", false)]);
  expect(await needed("Fix a failing check")).toEqual([missing("GitHub", false)]);
  expect(await needed("Review a pull request")).toEqual([
    missing("GitHub", false),
    missing("GitLab"),
  ]);
});

test("without model lists a copy uses the first signed-in CLI and leaves model choice to it", async () => {
  const world = makeWorld();
  const { projects, pipelines } = world.live().services;
  const project = take(
    await projects["project.save"](who, { name: "Examples" }, request("project")),
  ).id;
  const options = take(await pipelines["pipeline.examples"](who, { project }, request("examples")));
  const example = options.find(({ name }) => name === "Build a feature");
  expect(example?.needs[0]?.missing).toBe(false);
  const compiled = take(pipelineText.compile(take(pipelineText.read(example?.yaml ?? ""))));
  for (const { step } of compiled.steps) {
    if (step.type !== "agent") continue;
    expect(step.agent).toBe("claude");
    expect(step.model).toBeUndefined();
    expect(step.pick_from).toBeUndefined();
  }
});

test("a CLI key can list the examples without seeing an installation's choices", async () => {
  const world = makeWorld();
  const { projects, pipelines } = world.live().services;
  const project = take(
    await projects["project.save"](who, { name: "Examples" }, request("project")),
  ).id;
  const cli: Caller = {
    ...who,
    entry: "cli",
    key: { id: "read", name: "Read", may: "read", projects: [project] },
  };
  const generic = take(await pipelines["pipeline.examples"](cli, {}, request("examples")));
  expect(
    take(await pipelines["pipeline.examples"](cli, { project }, request("examples with project"))),
  ).toEqual(generic);
});

test("review scripts pass a provider's address and exact comment to its CLI", () => {
  const yaml = examples({ agent: "claude" }, "public", () => false).find(
    ({ name }) => name === "Review a pull request",
  )?.yaml;
  const { steps } = take(pipelineText.compile(take(pipelineText.read(yaml ?? ""))));
  const root = mkdtempSync(join(tmpdir(), "runvo-example-"));
  try {
    const output = join(root, "output");
    writeFileSync(join(root, "node"), '#!/bin/sh\nexec "$RUNVO_TEST_BUN" "$@"\n', { mode: 0o700 });
    const tool = '#!/bin/sh\nprintf "%s\\n" "$0" "$@"\n';
    for (const command of ["gh", "glab"]) writeFileSync(join(root, command), tool, { mode: 0o700 });
    function run(step: string, env: Record<string, string>, success = true) {
      const found = steps.find(({ step: s }) => s.id === step)?.step;
      if (found?.type !== "script") throw new Error(`Missing script ${step}`);
      const answer = Bun.spawnSync(["sh", "-c", found.run], {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_HOST: "github.com",
          GITLAB_HOST: "gitlab.com",
          ...env,
          PATH: `${root}:${process.env.PATH}`,
          RUNVO_OUTPUT: output,
          RUNVO_TEST_BUN: process.execPath,
        },
      });
      expect(answer.exitCode === 0).toBe(success);
      return success
        ? readFileSync(output, "utf8")
        : answer.stderr.toString() + answer.stdout.toString();
    }
    const text = 'The check should handle "$HOME" and `git status`.\nOne finding.';
    const ghRepo = "github.com/team/repo";
    const glRepo = "https://gitlab.com/team/subgroup/repo";
    expect(JSON.parse(run("address", { URL: `https://${ghRepo}/pull/37` }))).toEqual({
      provider: "github",
      repo: ghRepo,
      number: "37",
    });
    expect(JSON.parse(run("address", { URL: `${glRepo}/-/merge_requests/42` }))).toEqual({
      provider: "gitlab",
      repo: glRepo,
      number: "42",
    });
    const customRepo = "https://gitlab.example.org:8443/team/repo";
    expect(
      JSON.parse(
        run("address", {
          URL: `${customRepo}/-/merge_requests/42`,
          GITLAB_HOST: "gitlab.example.org:8443",
        }),
      ),
    ).toEqual({ provider: "gitlab", repo: customRepo, number: "42" });
    expect(
      run("address", { URL: "https://github.com.example.org/team/repo/pull/37" }, false),
    ).toContain("Enter a pull request address");
    expect(run("github_diff", { REPO: ghRepo, NUMBER: "37" }).trimEnd().split("\n")).toEqual([
      join(root, "gh"),
      "pr",
      "diff",
      "37",
      "-R",
      ghRepo,
    ]);
    expect(run("gitlab_diff", { REPO: glRepo, NUMBER: "42" }).trimEnd().split("\n")).toEqual([
      join(root, "glab"),
      "mr",
      "diff",
      "42",
      "-R",
      glRepo,
      "--color=never",
    ]);
    expect(run("github_comment", { REPO: ghRepo, NUMBER: "37", TEXT: text })).toBe(
      `${join(root, "gh")}\npr\ncomment\n37\n-R\n${ghRepo}\n--body\n${text}\n`,
    );
    expect(run("gitlab_comment", { REPO: glRepo, NUMBER: "42", TEXT: text })).toBe(
      `${join(root, "glab")}\nmr\nnote\n42\n-R\n${glRepo}\n--message\n${text}\n`,
    );
    const approved = run("comment_text", {
      PROVIDER: "gitlab",
      TEXT: "Review text\n/src/app.ts:12\n  /merge",
    });
    expect(approved).toBe("Review text\n\\/src/app.ts:12\n  \\/merge");
    expect(run("gitlab_comment", { REPO: glRepo, NUMBER: "42", TEXT: approved })).toEndWith(
      approved + "\n",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function exampleScript(name: string, step: string) {
  const copy = examples({ agent: "claude" }, "public", () => false).find(
    (example) => example.name === name,
  );
  const parsed = take(pipelineText.read(copy?.yaml ?? ""));
  const found = parsed.steps.find((item) => item.id === step);
  if (!found || !("type" in found) || found.type !== "script")
    throw new Error(`Missing script ${step}`);
  return found.run;
}

test("change scripts validate the repository and base branch before agents can start", () => {
  const fixture = scripts();
  for (const name of ["Build a feature", "Fix a failing check", "Release notes"]) {
    const base = exampleScript(name, "base");
    const env = { BRANCH: "runvo/example", TARGET: "main" };
    for (const REPO of ["https://gitlab.com/owner/repo", repo + "/", repo + "\ninvalid"]) {
      expect(fixture.run(base, { ...env, REPO })).toMatchObject({
        success: false,
        log: expect.stringContaining("Enter a GitHub.com repository address"),
      });
    }
    expect(fixture.run(base, { ...env, REPO: repo })).toMatchObject({
      success: true,
      output: fixture.commit + "\n",
    });
  }
  expect(
    fixture.run(exampleScript("Build a feature", "base"), {
      REPO: repo,
      BRANCH: "runvo/example",
      TARGET: "--bad",
    }),
  ).toMatchObject({
    success: false,
    log: expect.stringContaining("Enter a base branch name"),
  });
});

test("a pull request can retry its push and keep non-UTF-8 bytes intact", () => {
  const fixture = scripts();
  const BRANCH = "runvo/example";
  const bytes = Uint8Array.of(0xe9, 10);
  writeFileSync(join(fixture.workspace, "latin.txt"), bytes);
  const patch = fixture.run(exampleScript("Build a feature", "patch"), { BASE: fixture.commit });
  expect(patch.success).toBe(true);
  const env = {
    REPO: repo,
    BRANCH,
    TARGET: "main",
    BASE: fixture.commit,
    PATCH: JSON.parse(patch.output).patch,
  };
  const script = exampleScript("Build a feature", "pull_request");
  const fail = join(fixture.root, "fail");
  const pr = join(fixture.root, "pr");
  writeFileSync(fail, "");
  expect(fixture.run(script, env, true).success).toBe(false);
  const remote = ["--git-dir", join(fixture.root, "origin.git")];
  expect(fixture.git(...remote, "show", `${BRANCH}:latin.txt`)).toEqual(Buffer.from(bytes));
  expect(existsSync(pr)).toBe(false);
  rmSync(fail);
  expect(fixture.run(script, env, true)).toMatchObject({
    success: true,
    output: repo + "/pull/12\n",
  });
  writeFileSync(fail, "");
  expect(fixture.run(script, env, true)).toMatchObject({
    success: true,
    output: repo + "/pull/12\n",
  });
  expect(readFileSync(fixture.trace, "utf8").match(/built-in: git push/g)).toEqual([
    "built-in: git push",
  ]);
});

test("release notes stop when the current commit is already tagged", () => {
  const fixture = scripts();
  const script = exampleScript("Release notes", "commits");
  expect(fixture.run(script, {})).toMatchObject({
    success: true,
    output: expect.stringContaining("Add a feature"),
  });
  fixture.git("tag", "v2");
  expect(fixture.run(script, {})).toMatchObject({
    success: false,
    log: expect.stringContaining("There are no commits since the last tag."),
  });
});

test("Try to break it takes a local start command and address and gates its result on Playwright", () => {
  const example = examples({ agent: "claude" }, "public", () => false).find(
    ({ name }) => name === "Try to break it",
  );
  const parsed = take(pipelineText.read(example?.yaml ?? ""));
  expect(
    take(
      pipelineText.inputs(parsed, { repo, start: "npm run dev", address: "http://localhost:3000" }),
    ),
  ).toMatchObject({ start: "npm run dev", address: "http://localhost:3000" });
  expect(take(pipelineText.compile(parsed)).steps.map(({ step }) => step.id)).toEqual([
    "browser-walk",
    "browser-proof",
    "browser-result",
  ]);
  const browser = exampleScript("Try to break it", "browser-proof");
  expect(browser).toContain('await page.getByRole("button"');
  expect(browser).toContain("await page.screenshot(");
  expect(browser).not.toContain("bun run try");
});
