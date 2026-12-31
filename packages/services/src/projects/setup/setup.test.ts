import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  type Caller,
  id,
  pipelineText,
  type Result,
  type RunId,
  type RunTriggerEnding,
  refuse,
  type WebhookMessage,
} from "@runvo/core";
import {
  fakeAgents,
  fakeBackend,
  fakeClock,
  fakeFiles,
  fakeLogs,
  fakeStore,
  fakeVault,
} from "@runvo/fakes";
import type { Push, Tx } from "@runvo/ports";
import { makeServices } from "../../index";
import { sendPush } from "../../notifications";
import { sendWebhook } from "../../notifications/webhooks";
import { saveRun } from "../../runs/ending";
import { addOwner, LOGIN, makeWorld, request, who } from "../../runs/world.test";
import { suggestSetup } from "./look";
import { pipelineYaml, recipeOf, repositoryOf } from "./pipelines";
import { syncHook } from "./webhook";

test("a project exposes setup and a preview without saving", async () => {
  const ports = {
    store: fakeStore(),
    clock: fakeClock(),
    agents: fakeAgents,
    backend: fakeBackend(),
    files: fakeFiles(),
    logs: fakeLogs(),
  };
  addOwner(ports);
  const { projects } = makeServices(ports);
  const project = await projects["project.save"](who, { name: "Site" }, request("site"));
  if (!project.ok) throw Error("Project could not be saved.");
  expect(
    await projects["project.setup"](who, { project: project.value.id }, request("read")),
  ).toMatchObject({ ok: true });
  const before = ports.store.everything();
  expect(
    await projects["project.setup_preview"](
      who,
      { project: project.value.id, choices: {} },
      request("preview"),
    ),
  ).toMatchObject({ ok: true });
  expect(ports.store.everything()).toEqual(before);
});

test("pipeline drafts compile and use the chosen repository and protected paths", () => {
  const repo = repositoryOf("https://github.com/Example/Site");
  if (!repo.ok) throw Error("Repository could not be parsed.");
  const recipe = recipeOf({
    baseBranch: "release/current",
    protectedPaths: ["ops/release.yml"],
    checks: [{ name: "unit", command: "make test" }],
    image: "gcc:14",
    modelList: "reviewers",
    credentials: { kind: "secret", name: "REPO_WRITER" },
  });
  for (const role of ["build", "validate", "fix"] as const) {
    const yaml = pipelineYaml(role, repo.value, recipe);
    const parsed = pipelineText.read(yaml);
    expect(parsed).toMatchObject({
      ok: true,
      value: { workspace: { repo: "https://github.com/example/site", ref: "release/current" } },
    });
    expect(yaml).toContain("ops/release.yml");
    expect(yaml).toContain("LAWS.md");
    expect(yaml).toContain("make test");
    const steps = take(parsed).steps.flatMap((item) =>
      "parallel" in item ? item.parallel : [item],
    );
    for (const id of ["install", "check-unit"])
      expect(steps.find((step) => step.id === id)).toMatchObject({ image: "gcc:14" });
    expect(
      steps.find(
        (step) => step.id === { build: "plan", validate: "requirements", fix: "repair" }[role],
      ),
    ).toMatchObject({ pick_from: "reviewers" });
    expect(
      steps.find(
        (step) => step.id === { build: "pull_request", validate: "verdict", fix: "update" }[role],
      ),
    ).toMatchObject({
      secrets: ["REPO_WRITER"],
      run: expect.stringContaining("$REPO_WRITER"),
    });
  }
});

test("inspection suggestions come from the root markers and declared scripts", () => {
  expect(suggestSetup(["package.json", "pnpm-lock.yaml"], { scripts: { test: "vitest" } })).toEqual(
    {
      image: "node:24",
      install: "corepack pnpm install --frozen-lockfile",
      checks: [{ name: "test", command: "corepack pnpm test" }],
    },
  );
  expect(
    suggestSetup(["package.json", "yarn.lock", ".yarnrc.yml"], { scripts: { test: "vitest" } }),
  ).toMatchObject({
    install: "corepack yarn install --immutable",
    checks: [{ command: "corepack yarn test" }],
  });
  for (const { names, target } of [
    { names: ["requirements.txt", "pytest.ini"], target: ".git/runvo-python" },
    { names: ["go.mod"], target: ".git/runvo-go" },
    { names: ["Cargo.toml"], target: ".git/runvo-cargo" },
    { names: ["build.zig"], target: ".git/runvo-python" },
    { names: ["Gemfile", ".rspec"], target: ".git/runvo-bundle" },
  ]) {
    const suggestion = suggestSetup(names, undefined);
    expect(suggestion.install).toContain(target);
    expect(suggestion.checks?.[0]?.command).toContain(target);
  }
  expect(suggestSetup(["random"], undefined)).toEqual({});
  expect(suggestSetup(["bun.lock"], { scripts: { test: "vitest" } })).toEqual({
    image: "oven/bun:1",
    install: "bun install --frozen-lockfile",
    checks: [{ name: "test", command: "bun run test" }],
  });
  expect(
    suggestSetup(["package.json", "package-lock.json"], { scripts: { test: "vitest" } }),
  ).toEqual({
    image: "node:24",
    install: "npm ci",
    checks: [{ name: "test", command: "npm test" }],
  });
  expect(suggestSetup(["composer.json", "phpunit.xml"], undefined)).toEqual({
    image: "composer:2",
    install: "composer install",
    checks: [{ name: "test", command: "vendor/bin/phpunit" }],
  });
  for (const [names, test] of [
    [
      ["requirements.txt", "pytest.ini"],
      'PYTHONPATH="$PWD/.git/runvo-python${PYTHONPATH:+:$PYTHONPATH}" python -m pytest',
    ],
    [["go.mod"], 'GOPATH="$PWD/.git/runvo-go" go test ./...'],
    [["Cargo.toml"], 'CARGO_HOME="$PWD/.git/runvo-cargo" cargo test'],
    [["build.zig"], 'PYTHONPATH="$PWD/.git/runvo-python" python -m ziglang build test'],
    [["Gemfile", ".rspec"], 'BUNDLE_PATH="$PWD/.git/runvo-bundle" bundle exec rspec'],
  ] as const) {
    expect(suggestSetup([...names], undefined).checks).toEqual([{ name: "test", command: test }]);
  }
  expect(suggestSetup(["deno.json"], undefined)).toMatchObject({
    install: "deno install",
    checks: [{ name: "test", command: "deno test" }],
  });
  expect(suggestSetup(["Makefile"], undefined).checks).toEqual([
    { name: "build", command: "make" },
  ]);
  expect(suggestSetup(["pom.xml"], undefined)).toEqual({
    image: "maven:3-eclipse-temurin-21",
    install: 'mvn -Dmaven.repo.local="$PWD/.git/runvo-maven" dependency:go-offline',
    checks: [{ name: "test", command: 'mvn -Dmaven.repo.local="$PWD/.git/runvo-maven" test' }],
  });
  expect(suggestSetup(["build.gradle"], undefined).checks).toEqual([
    { name: "test", command: "gradle test" },
  ]);
  expect(suggestSetup(["build.gradle.kts", "gradlew"], undefined).checks).toEqual([
    { name: "test", command: "./gradlew test" },
  ]);
  // Each of these was looked up on Docker Hub. Look a new one up too: denoland/deno has no tag "2".
  const markers = [
    "bun.lock",
    "deno.json",
    "package.json",
    "pytest.ini",
    "go.mod",
    "Cargo.toml",
    "build.zig",
    "composer.json",
    "Gemfile",
    "pom.xml",
    "build.gradle",
    "Makefile",
  ];
  expect([...new Set(markers.map((name) => suggestSetup([name], undefined).image))]).toEqual([
    "oven/bun:1",
    "denoland/deno:debian",
    "node:24",
    "python:3.13",
    "golang:1",
    "rust:1",
    "composer:2",
    "ruby:3",
    "maven:3-eclipse-temurin-21",
    "gradle:8-jdk21",
    "gcc:14",
  ]);
});

async function projectFixture() {
  const ports = {
    store: fakeStore(),
    clock: fakeClock(),
    agents: { ...fakeAgents, list: () => [...fakeAgents.list(), "agy"] },
    backend: fakeBackend(),
    files: fakeFiles(),
    logs: fakeLogs(),
    vault: fakeVault(),
    publicHooksAddress: () => "https://hooks.example",
  };
  addOwner(ports);
  const services = makeServices(ports);
  const project = take(
    await services.projects["project.save"](who, { name: "Site" }, request("site")),
  ).id;
  const other = take(
    await services.projects["project.save"](who, { name: "Other site" }, request("other")),
  ).id;
  await services.connections["connection.save"](
    who,
    {
      kind: "github",
      name: "GitHub",
      settings: { address: "https://github.com", token: ports.clock.secret() },
    },
    request("connection"),
  );
  await services.connections["secret.save"](
    who,
    { project, name: "GITHUB_TOKEN", value: ports.clock.secret() },
    request("secret"),
  );
  take(
    await services.agents["agent.save_model_list"](
      who,
      {
        name: "building",
        levels: [
          [
            { agent: "claude", model: "opus" },
            { agent: "codex", model: "gpt" },
            { agent: "agy", model: "gemini" },
          ],
        ],
      },
      request("models"),
    ),
  );
  const choices = {
    ownerAccountId: 17,
    repository: "https://github.com/Owner/Example",
    checks: [{ name: "unit", command: "npm test" }],
  };
  return { ports, services, project, choices, other };
}

function take<T>(answer: Result<T>): T {
  if (!answer.ok) throw Error(answer.problems.map(({ text }) => text).join("\n"));
  return answer.value;
}

afterEach(() => mock.restore());

function mockGithub(perform: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(perform, { preconnect: fetch.preconnect }),
  );
}

test("preview and save agree, and repeating save keeps the pipeline versions, trigger, job and proof", async () => {
  const {
    ports: { store },
    services: { projects, pipelines },
    project,
    choices,
  } = await projectFixture();
  const get = mockGithub(async () => Response.json({ id: 17, type: "User" }));
  const before = store.everything();
  const proposed = take(
    await projects["project.setup_preview"](who, { project, choices }, request("preview")),
  );
  expect(store.everything()).toEqual(before);
  expect(proposed.permissions).toContain(
    "Pipeline GitHub credential: Contents and Pull requests write",
  );
  expect(proposed.permissions).toContain(
    "GitHub connection: Webhooks write to install the webhook",
  );
  expect(Object.keys(proposed.pipelines)).toEqual(["build", "validate", "fix"]);
  expect(proposed.triggers).toHaveLength(2);
  const parse = spyOn(pipelineText, "read");
  const saved = take(
    await projects["project.setup_save"](who, { project, choices }, request("save")),
  );
  expect(parse).toHaveBeenCalledTimes(3);
  parse.mockRestore();
  const storedFix = store.read((tx) => tx.table("triggers").find({ kind: "run" })[0]);
  expect(proposed.triggers.find(({ part }) => part === "fixTrigger")?.sourcePipeline).toBe(
    "validate",
  );
  const validator = store.read(
    (tx) => tx.table("pipelines").find({ project, name: "Validate a pull request" })[0],
  );
  expect(validator).toBeDefined();
  expect(storedFix?.settings).toEqual({
    ...proposed.triggers.find(({ part }) => part === "fixTrigger")?.settings,
    source: validator?.id,
  });
  expect(saved).toEqual(proposed);
  expect(saved.changes.filter(({ status }) => status === "made").map(({ part }) => part)).toEqual(
    expect.arrayContaining([
      "repository",
      "build",
      "validate",
      "fix",
      "validationTrigger",
      "fixTrigger",
    ]),
  );
  const current = take(await projects["project.setup"](who, { project }, request("read")));
  expect(current.webhook).toMatchObject({
    state: "pending",
    address: expect.stringContaining("https://hooks.example/hooks/"),
    events: ["pull_request"],
  });
  const first = store.everything();
  const repeated = take(
    await projects["project.setup_save"](who, { project, choices }, request("again")),
  );
  expect(
    repeated.changes
      .filter(({ part }) => part !== "webhook")
      .every(({ status }) => status === "unchanged"),
  ).toBe(true);
  expect(store.everything()).toEqual(first);
  expect(get).toHaveBeenCalledTimes(4);
  expect(
    store.read((tx) =>
      tx
        .table("audit")
        .find({ action: "project.setup_save" })
        .map(({ about }) => about),
    ),
  ).toContain(`${project} build made`);

  const build = current.pipelines.build;
  if (!build) throw Error("The builder was not saved.");
  const text = take(await pipelines["pipeline.get"](who, { id: build.id }, request("yaml")));
  take(
    await pipelines["pipeline.save"](
      who,
      {
        project,
        id: build.id,
        basedOn: text.version,
        yaml: text.yaml.replace("name: Build a feature", "name: Edited by owner"),
      },
      request("edit"),
    ),
  );
  const revised = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { ...choices, install: "npm ci" } },
      request("updated"),
    ),
  );
  expect(revised.changes.find(({ part }) => part === "build")).toMatchObject({
    status: "skipped",
    reason: expect.stringContaining("edited by hand"),
  });
  expect(revised.pipelines.build).toMatchObject({
    yaml: expect.stringContaining("npm ci"),
    existingYaml: expect.stringContaining("Edited by owner"),
  });
  expect(take(await pipelines["pipeline.get"](who, { id: build.id }, request("yaml"))).name).toBe(
    "Edited by owner",
  );
  expect(
    take(await projects["project.setup"](who, { project }, request("fresh"))).pipelines.build,
  ).toMatchObject({ edited: true });
});

test("inspection reads only an approved repository, on request, once for each file", async () => {
  const {
    project,
    choices,
    services: { projects },
  } = await projectFixture();
  const requests: string[] = [];
  mockGithub(async (url) => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    if (path.endsWith("/contents/package.json"))
      return Response.json({ scripts: { test: "vitest" } });
    if (path.endsWith("/contents"))
      return Response.json([
        { type: "file", name: "package.json" },
        { type: "file", name: "yarn.lock" },
        { type: "dir", name: "src" },
      ]);
    return Response.json({ id: 17, type: "User" });
  });
  const input = { project, repository: choices.repository };
  expect(await projects["project.setup_look"](who, input, request("unlisted"))).toMatchObject({
    ok: false,
  });
  expect(requests).toEqual([]);
  take(
    await projects["project.setup_save"](
      who,
      { project, choices: { ...choices, pipelines: [] } },
      request("trust"),
    ),
  );
  expect(requests).toEqual(["/repos/owner/example"]);
  expect(take(await projects["project.setup_look"](who, input, request("inspect")))).toMatchObject({
    image: "node:24",
    install: "yarn install --frozen-lockfile",
    checks: [{ name: "test", command: "yarn test" }],
  });
  expect(requests).toEqual([
    "/repos/owner/example",
    "/repos/owner/example",
    "/repos/owner/example/contents",
    "/repos/owner/example/contents/package.json",
  ]);
});

test("project-scoped read keys can read and preview, and only an owner session can save", async () => {
  const {
    services: { door },
    project,
    other,
    choices,
  } = await projectFixture();
  const caller: Caller = {
    ...who,
    entry: "cli",
    key: { id: "reader", name: "reader", may: "read", projects: [project] },
  };
  const key = { caller, listener: "local" as const, address: "local" };
  const owner = { caller: who, listener: "local" as const, address: "local" };
  const get = mockGithub(async () => Response.json({ id: 17, type: "User" }));
  expect(await door.handle(key, "project.setup", { project })).toMatchObject({ ok: true });
  expect(await door.handle(key, "project.setup", { project: other })).toMatchObject({ ok: false });
  const preview = await door.handle(key, "project.setup_preview", { project, choices });
  expect(preview).toMatchObject({ ok: true });
  expect(
    await door.handle(key, "project.setup_preview", {
      project,
      choices: {},
      draftCommands: ["npm test"],
    }),
  ).toMatchObject({ ok: false });
  expect(get.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    "/repos/owner/example",
    "/user",
  ]);
  expect(
    await door.handle(key, "project.setup_save", { project, choices }, request("key")),
  ).toMatchObject({ ok: false });
  expect(
    await door.handle(owner, "project.setup_save", { project, choices }, request("no session")),
  ).toMatchObject({ ok: false });
  const saved = await door.handle(
    { ...owner, session: "app-session" },
    "project.setup_save",
    { project, choices },
    request("session"),
  );
  expect(saved).toMatchObject({ ok: true });
  expect(preview).toEqual(saved);
  get.mockClear();
  const known = await door.handle(key, "project.setup_preview", { project, choices });
  expect(known).toMatchObject({ ok: true });
  expect(get).not.toHaveBeenCalled();
});

test("Enterprise preview and save verify the repository without sending the writing secret from setup", async () => {
  const {
    ports,
    services: { connections, projects },
    project,
    choices,
  } = await projectFixture();
  const origin = "https://github.example";
  const connected = { name: "Enterprise", address: origin };
  take(
    await connections["connection.save"](
      who,
      {
        kind: "github",
        name: connected.name,
        settings: { address: connected.address, token: ports.clock.secret() },
      },
      request("enterprise connection"),
    ),
  );
  const lookups: string[] = [];
  mockGithub(async (url) => {
    lookups.push(String(url));
    return Response.json({ id: 17, type: "User" });
  });
  const input = {
    project,
    choices: { ...choices, repository: origin + "/owner/example", connection: connected.name },
  };
  const key: Caller = {
    ...who,
    entry: "cli",
    key: { id: "reader", name: "reader", may: "read", projects: [project] },
  };
  const before = ports.store.everything();
  const preview = take(
    await projects["project.setup_preview"](key, input, request("enterprise preview")),
  );
  expect(ports.store.everything()).toEqual(before);
  const saved = take(await projects["project.setup_save"](who, input, request("enterprise save")));
  expect(saved).toEqual(preview);
  expect(saved.changes.find(({ part }) => part === "validate")?.status).toBe("made");
  expect(saved.pipelines.validate?.yaml).toContain(origin + "/api/v3/user");
  expect(lookups).toEqual(Array(2).fill(origin + "/api/v3/repos/owner/example"));
});

test("the job sets the GitHub hook secret, reconciles a retry, and reports missing permission without returning the secret", async () => {
  const {
    services: { projects, triggers },
    ports,
    project,
    choices,
  } = await projectFixture();
  const hooks: {
    active: boolean;
    id: number;
    config: Record<string, unknown>;
    events: string[];
  }[] = [];
  let canWrite = false;
  let loseReply = true;
  mockGithub(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (!path.includes("/hooks")) return Response.json({ id: 17, type: "User" });
    if (!init?.method || init.method === "GET") return Response.json(hooks);
    if (!canWrite) return new Response(null, { status: 403 });
    const payload = JSON.parse(String(init.body));
    if (init.method === "POST") {
      hooks.push({ id: 1, active: true, config: payload.config, events: payload.events });
      if (loseReply) {
        loseReply = false;
        throw Error("GitHub created the hook but the reply was lost.");
      }
    } else if (init.method === "PATCH") {
      const hook = hooks[0];
      if (hook)
        hooks[0] = { id: hook.id, active: true, config: payload.config, events: payload.events };
    }
    return Response.json({ id: 1 });
  });
  take(await projects["project.setup_save"](who, { project, choices }, request("save")));
  const trigger = ports.store.read((tx) => tx.table("triggers").find({ kind: "github" })[0]);
  if (!trigger?.httpProof) throw Error("The validation hook was not saved.");
  const proof = ports.vault.open(trigger.httpProof.sealed, trigger.id, trigger.httpProof.version);
  const task = {
    done: (work?: (tx: Tx) => void) => {
      if (work) ports.store.change(work);
    },
    again: () => {
      throw Error("Unexpected retry.");
    },
  };
  await syncHook(ports, trigger.id, task, 1);
  const manual = take(await projects["project.setup"](who, { project }, request("manual")));
  expect(manual.webhook).toMatchObject({
    state: "manual",
    address: `https://hooks.example/hooks/${trigger.id}`,
    reason: expect.stringContaining("Webhooks write"),
    events: ["pull_request"],
  });
  expect(JSON.stringify(manual).includes(proof)).toBe(false);
  expect(manual.webhook?.reason).toContain("Make new secret");
  canWrite = true;
  const again = mock(() => {});
  await syncHook(ports, trigger.id, { ...task, again }, 2);
  expect(again).toHaveBeenCalledTimes(1);
  await syncHook(ports, trigger.id, task, 3);
  await syncHook(ports, trigger.id, task, 4);
  expect(hooks.length).toBe(1);
  expect(hooks[0]?.config.secret === proof).toBe(true);
  expect(hooks[0]?.events).toEqual(["pull_request"]);
  expect(
    take(await projects["project.setup"](who, { project }, request("connected"))).webhook?.state,
  ).toBe("connected");
  // Consume the completed job so the next save must enqueue a fresh reconciliation.
  ports.store.change((tx) => {
    for (;;) {
      const job = tx.jobs.take(ports.clock.now(), 30);
      if (!job) break;
      tx.jobs.done(job.id, job.lease);
    }
  });
  hooks.length = 0;
  take(
    await projects["project.setup_save"](
      who,
      { project, choices: {} },
      request("repair deleted hook"),
    ),
  );
  expect(
    ports.store
      .everything()
      .jobs.some(({ job }) => job.do === "setup_webhook" && job.trigger === trigger.id),
  ).toBe(true);
  await syncHook(ports, trigger.id, task, 1);
  expect(hooks).toHaveLength(1);

  canWrite = false;
  await syncHook(ports, trigger.id, task, 1);
  const ping = async (delivery: string, secret: string) =>
    triggers.repository(
      "github",
      trigger.id,
      { "x-github-event": "ping", "x-github-delivery": delivery },
      new TextEncoder().encode(JSON.stringify({ repository: { full_name: "Owner/Example" } })),
      (value) => value === secret,
    );
  const rotated = take(
    await triggers["trigger.save"](
      who,
      {
        id: trigger.id,
        pipeline: trigger.pipeline,
        kind: "github",
        on: true,
        settings: { ...trigger.settings, rotate: true },
      },
      request("rotate"),
    ),
  );
  if (!rotated.credential) throw Error("Expected a new signing secret.");
  expect(await ping("3862332101400000001", proof)).toBeUndefined();
  expect(await ping("3862332101400000002", rotated.credential)).toBeDefined();
  expect(
    take(await projects["project.setup"](who, { project }, request("manual connected"))).webhook
      ?.state,
  ).toBe("connected");
  take(
    await projects["project.setup_save"](
      who,
      { project, choices: {} },
      request("manual reconcile"),
    ),
  );
  await syncHook(ports, trigger.id, task, 1);
  expect(
    take(await projects["project.setup"](who, { project }, request("still connected"))).webhook
      ?.state,
  ).toBe("connected");
});

test("saving setup leads to the webhook at GitHub without anybody's help", async () => {
  const { services, project, choices } = await projectFixture();
  const made: string[] = [];
  mockGithub(async (url, init) => {
    if (!new URL(String(url)).pathname.includes("/hooks"))
      return Response.json({ id: 17, type: "User" });
    if (init?.method !== "POST") return Response.json([]);
    made.push(JSON.parse(String(init.body)).config.url);
    return Response.json({ id: 1 });
  });
  take(await services.projects["project.setup_save"](who, { project, choices }, request("save")));
  const loop = services.runs.work();
  for (let i = 0; i < 100 && !made.length; i += 1) await Bun.sleep(10);
  await loop.stop();
  const { webhook } = take(
    await services.projects["project.setup"](who, { project }, request("read")),
  );
  expect(webhook?.address).toStartWith("https://hooks.example/hooks/");
  expect(made).toEqual([String(webhook?.address)]);
});

test.each(["build", "validate", "fix"] as const)(
  "a left-out pipeline is not made and says why: %s",
  async (left) => {
    const {
      services: { projects },
      project,
      choices,
    } = await projectFixture();
    mockGithub(async () => Response.json({ id: 17, type: "User" }));
    const pipelines = (["build", "validate", "fix"] as const).filter((role) => role !== left);
    const saved = take(
      await projects["project.setup_save"](
        who,
        { project, choices: { ...choices, pipelines } },
        request("save"),
      ),
    );
    expect(saved.changes.find(({ part }) => part === left)).toMatchObject({
      status: "skipped",
      reason: "Left out of setup.",
    });
    const now = take(await projects["project.setup"](who, { project }, request("read")));
    expect(Object.keys(now.pipelines).sort()).toEqual([...pipelines].sort());
  },
);

test("the saved validation trigger starts new commits, delivers a selected failure notice and refuses forks", async () => {
  const { ports, services, project, choices } = await projectFixture();
  const { store, clock, vault, backend } = ports;
  const { pipelines, projects, starts, triggers } = services;
  const author = { id: 1, login: "author", type: "User" };
  const viewer = { id: 2, login: "viewer", type: "User" };
  let githubHead = "1".repeat(40);
  let source = 17;
  mockGithub(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/permission")) return Response.json({ user: author, permission: "write" });
    if (path === "/user") return Response.json({ ...viewer, id: 17 });
    if (path === "/graphql")
      return Response.json({
        data: {
          subject: {
            title: "The feature",
            body: "",
            author: { databaseId: author.id, login: author.login, __typename: "User" },
            lastEditedAt: null,
            editor: null,
            timelineItems: { nodes: [] },
          },
        },
      });
    if (path.endsWith("/pulls/42"))
      return Response.json({
        head: { ref: "feature", sha: githubHead, repo: { id: source } },
        base: { ref: "main" },
      });
    return Response.json({ id: 17, type: "User" });
  });
  const user = "user" in who.actor ? who.actor.user : undefined;
  if (!user) throw Error("No owner.");
  store.change((tx) => {
    tx.table("settings").add({
      id: "push_vapid",
      value: { publicKey: "test browser key", sealed: vault.seal(clock.secret(), "push_vapid", 1) },
    });
    tx.table("push_subscriptions").add({
      id: "browser",
      user,
      device: "browser",
      session: "session",
      endpoint: "https://push.example/device",
      p256dh: clock.secret(),
      auth: clock.secret(),
    });
  });
  const { notifications } = take(
    await projects["project.setup"](who, { project }, request("defaults")),
  ).choices;
  take(
    await projects["project.setup_save"](
      who,
      { project, choices: { ...choices, notifications } },
      request("save"),
    ),
  );
  const hook = store.read((tx) => tx.table("triggers").find({ project, kind: "github" })[0]);
  if (!hook) throw Error("No validation trigger was saved.");
  let trigger = hook.id;

  async function send(action: string, commit: string, delivery: string) {
    const body = {
      action,
      sender: author,
      repository: {
        id: 17,
        full_name: "Owner/Example",
        html_url: "https://github.com/Owner/Example",
      },
      pull_request: {
        id: 42,
        number: 42,
        node_id: "PR_42",
        user: author,
        title: "The feature",
        body: null,
        html_url: "https://github.com/Owner/Example/pull/42",
        updated_at: new Date(clock.now()).toISOString(),
        head: { ref: "feature", sha: commit, repo: { id: source } },
      },
    };
    const receipt = await triggers.repository(
      "github",
      trigger,
      { "x-github-event": "pull_request", "x-github-delivery": delivery },
      new TextEncoder().encode(JSON.stringify(body)),
      () => true,
    );
    if (!receipt) throw Error("No receipt for the pull request.");
    await triggers.dispatchGitHub(receipt);
    return store.read((tx) => tx.table("start_requests").get(receipt));
  }

  const setBranch = async (baseBranch: string) =>
    take(
      await triggers["trigger.save"](
        who,
        {
          id: trigger,
          pipeline: hook.pipeline,
          kind: "github",
          on: true,
          settings: { ...hook.settings, filter: { ...Object(hook.settings.filter), baseBranch } },
        },
        request("edit filter"),
      ),
    );
  await setBranch("release");
  const current = take(await projects["project.setup"](who, { project }, request("read filter")));
  expect(current).toMatchObject({
    choices: { baseBranch: "main" },
    triggers: {
      validationTrigger: { id: trigger, settings: { filter: { baseBranch: "release" } } },
    },
  });
  expect(current.needs.find(({ part }) => part === "validationTrigger")).toMatchObject({
    ready: false,
    detail: expect.stringContaining("main"),
  });
  expect(await send("opened", githubHead, "3862332101400000000")).toMatchObject({
    state: "skipped",
    problem: expect.stringContaining("another branch"),
  });
  await setBranch("main");
  const opened = await send("opened", githubHead, "3862332101400000001");
  expect(opened).toMatchObject({
    state: "checking",
    ref: githubHead,
    inputs: { pull_request: 42, commit: githubHead, event_body: "" },
  });
  const next = "2".repeat(40);
  take(await pipelines["pipeline.delete"](who, { id: hook.pipeline }, request("delete validator")));
  const restore = { project, choices: { validationTrigger: true, fixTrigger: true } };
  const preview = take(
    await projects["project.setup_preview"](who, restore, request("preview replacement")),
  );
  const saved = take(
    await projects["project.setup_save"](who, restore, request("replace validator")),
  );
  expect(saved).toEqual(preview);
  expect(saved.changes.find(({ part }) => part === "fixTrigger")?.status).toBe("changed");
  expect(
    take(
      await projects["project.setup_save"](who, restore, request("repeat replacement")),
    ).changes.find(({ part }) => part === "fixTrigger")?.status,
  ).toBe("unchanged");
  const replacement = store.read((tx) =>
    tx
      .table("triggers")
      .find({ project, kind: "github" })
      .find(({ pipeline }) => pipeline !== hook.pipeline),
  );
  if (!replacement) throw Error("No replacement validation trigger.");
  trigger = replacement.id;
  const pushed = await send("synchronize", next, "3862332101400000002");
  expect(pushed).toMatchObject({ state: "checking", ref: next, inputs: { commit: next } });
  if (!pushed) throw Error("No validation start was saved.");
  githubHead = next;
  const launch = backend.launch;
  backend.launch = async (spec) => {
    const answer = await launch(spec);
    if (spec.kind === "source_check")
      backend.say(spec.execution, JSON.stringify({ commit: next, onBranch: true }));
    if (spec.kind === "source_check" || spec.kind === "checkout")
      backend.end(spec.execution, { success: true });
    return answer;
  };
  const start = () => store.read((tx) => tx.table("start_requests").get(pushed.id));
  for (let tick = 0; tick < 10 && start()?.state === "checking"; tick++) {
    await starts.check(pushed.id);
    clock.pass(1000);
  }
  expect(start()).toMatchObject({ state: "started", commit: next });
  const failed = start()?.run;
  if (!failed) throw Error("No validation run started.");
  store.change((tx) => {
    const row = tx.table("runs").get(failed);
    if (!row || !row.facts.attempts.some(({ step }) => step === "fetch"))
      throw Error("No validation fetch was started.");
    const attempts = row.facts.attempts.map((attempt) =>
      attempt.step === "fetch"
        ? {
            ...attempt,
            state: "succeeded" as const,
            output: JSON.stringify({ head: next, body: "" }),
          }
        : attempt,
    );
    saveRun(tx, clock, row, { ...row, state: "failed", facts: { ...row.facts, attempts } });
  });
  expect(store.read((tx) => tx.table("start_requests").find({ follows: failed }))).toEqual([
    expect.objectContaining({
      state: "pending",
      inputs: { pull_request: 42, commit: next, validated: true, validation_body: "" },
    }),
  ]);
  const batch = store.read((tx) => tx.table("push_batches").find({ user })[0]);
  expect(batch?.pending).toEqual([{ ended: failed, ending: "failed" }]);
  if (!batch) throw Error("No browser notification was queued.");
  const push: Push = {
    makeKey: () => ({ publicKey: "test browser key", privateKey: clock.secret() }),
    valid: () => true,
    send: mock(async () => "sent" as const),
  };
  await sendPush({ ...ports, push }, batch.id, {
    done: (work) => {
      if (work) store.change(work);
    },
    again: (_, work) => {
      if (work) store.change(work);
    },
  });
  expect(push.send).toHaveBeenCalledTimes(1);
  expect(push.send).toHaveBeenCalledWith(
    expect.objectContaining({ endpoint: "https://push.example/device" }),
    expect.objectContaining({ body: "Run failed", path: `/runs/${failed}` }),
    expect.anything(),
    expect.any(Number),
  );
  source = 71;
  expect(await send("opened", next, "3862332101400000003")).toMatchObject({
    state: "refused",
    problem: expect.stringContaining("forks"),
  });
});

test.each(["succeeded", "failed"] as const)(
  "project notifications honor the %s selection",
  async (choice) => {
    const {
      ports: { store, clock },
      services,
      project,
    } = await projectFixture();
    const user = "user" in who.actor ? who.actor.user : undefined;
    if (!user) throw Error("The owner is missing.");
    store.change((tx) => {
      tx.table("push_subscriptions").add({
        id: "browser",
        user,
        device: "browser",
        session: "session",
        endpoint: "https://push.example/device",
        p256dh: clock.secret(),
        auth: clock.secret(),
      });
      tx.table("telegram_bot").add({
        id: "telegram",
        generation: "bot",
        on: true,
        account: { id: "owner", name: "Owner", user },
        projects: "all",
        notices: [],
      });
    });
    take(
      await services.projects["project.setup_save"](
        who,
        {
          project,
          choices: {
            pipelines: [],
            notifications: { telegram: [choice], browser: [choice] },
          },
        },
        request("notifications"),
      ),
    );
    const target = take(
      await services.pipelines["pipeline.save"](
        who,
        {
          project,
          yaml: "version: 1\nname: Test notifications\nsteps:\n  - { id: check, type: script, image: alpine:3, run: ':' }",
        },
        request("pipeline"),
      ),
    );
    const start = async (name: string) => {
      const run = take(
        await services.starts["start.now"](who, { pipeline: target.id, inputs: {} }, request(name)),
      ).run;
      if (!run) throw Error("No run was started.");
      return run;
    };
    const failed = await start("failed");
    const success = await start("success");
    const missing = await start("missing");
    store.change((tx) => {
      for (const [run, state] of [
        [failed, "failed"],
        [success, "succeeded"],
        [missing, "failed"],
      ] as const) {
        const row = tx.table("runs").get(run);
        if (!row) throw Error("No run was saved.");
        const attempts = row.facts.attempts.map((attempt) => ({
          ...attempt,
          state,
          ...(run === missing && {
            couldntCheck: true as const,
            reason: "The browser is missing.",
          }),
        }));
        saveRun(tx, clock, row, { ...row, state, facts: { ...row.facts, attempts } });
      }
    });
    const setup = take(
      await services.projects["project.setup"](who, { project }, request("notifications state")),
    );
    for (const channel of ["browser", "telegram"])
      expect(setup.needs.find(({ part }) => part === channel)?.ready).toBe(true);
    const notices = store.read((tx) => ({
      browser: tx.table("push_batches").find(),
      telegram: tx.table("telegram_messages").find(),
    }));
    const endings: { run: RunId; state: RunTriggerEnding }[] =
      choice === "succeeded"
        ? [{ run: success, state: "succeeded" }]
        : [
            { run: failed, state: "failed" },
            { run: missing, state: "couldnt_check" },
          ];
    expect(notices.browser.flatMap(({ pending }) => pending)).toEqual(
      endings.map(({ run, state }) => ({ ended: run, ending: state })),
    );
    expect(notices.telegram.flatMap(({ items }) => items)).toEqual(
      endings.map((ending) => expect.objectContaining(ending)),
    );
  },
);

test("an error saving a trigger rolls back the pipelines, trusted list, choices and audit", async () => {
  const {
    ports: { store },
    services,
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  const before = store.everything();
  const original = services.triggers.saveRepositoryIn;
  services.triggers.saveRepositoryIn = () =>
    refuse("changed_meanwhile", "The GitHub trigger changed.");
  try {
    expect(
      await services.projects["project.setup_save"](
        who,
        { project, choices },
        request("cannot save"),
      ),
    ).toMatchObject({ ok: false });
  } finally {
    services.triggers.saveRepositoryIn = original;
  }
  expect(store.everything()).toEqual(before);
});

test.each(["validate", "fix"] as const)(
  "preview and save both reject an unmapped required input on an edited %s pipeline",
  async (role) => {
    const {
      ports: { store },
      services: { projects, pipelines },
      project,
      choices,
    } = await projectFixture();
    mockGithub(async () => Response.json({ id: 17, type: "User" }));
    take(
      await projects["project.setup_save"](
        who,
        { project, choices: { ...choices, validationTrigger: false, fixTrigger: false } },
        request("initial"),
      ),
    );
    const current = take(await projects["project.setup"](who, { project }, request("read")))
      .pipelines[role];
    if (!current) throw Error("Missing pipeline.");
    const head = take(await pipelines["pipeline.get"](who, { id: current.id }, request("head")));
    const yaml = head.yaml.replace(
      "inputs:\n",
      "inputs:\n  extra: { type: string, required: true }\n",
    );
    expect(yaml).not.toBe(head.yaml);
    take(
      await pipelines["pipeline.save"](
        who,
        { project, id: current.id, basedOn: head.version, yaml },
        request("add input"),
      ),
    );
    const before = store.everything();
    const input = { project, choices: { validationTrigger: true, fixTrigger: true, merge: true } };
    const preview = await projects["project.setup_preview"](who, input, request("preview"));
    const saved = await projects["project.setup_save"](who, input, request("save"));
    expect(saved).toMatchObject({
      ok: false,
      problems: [{ text: 'Choose a value or source field for input "extra".' }],
    });
    expect(preview).toEqual(saved);
    expect(store.everything()).toEqual(before);
  },
);

test("setup inherits omitted notification defaults and keeps explicitly saved defaults", async () => {
  const {
    ports: { store },
    services: { projects },
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  const declined = take(
    await projects["project.setup_save"](
      who,
      {
        project,
        choices: {
          ...choices,
          pipelines: ["validate", "fix"],
          validationTrigger: false,
          fixTrigger: false,
        },
      },
      request("decline"),
    ),
  );
  for (const part of ["build", "validationTrigger", "fixTrigger"]) {
    expect(declined.changes.find((change) => change.part === part)).toMatchObject({
      status: "skipped",
      reason: "Left out of setup.",
    });
  }
  store.change((tx) =>
    tx.table("telegram_bot").add({
      id: "telegram",
      generation: "bot",
      on: true,
      projects: "all",
      notices: ["succeeded"],
    }),
  );
  const current = take(await projects["project.setup"](who, { project }, request("current")));
  expect(current.choices).toMatchObject({
    validationTrigger: false,
    fixTrigger: false,
    notifications: { telegram: ["succeeded"] },
  });
  expect(
    store.read((tx) =>
      tx
        .table("settings")
        .find()
        .filter((row) => row.id.startsWith("project_notifications:")),
    ),
  ).toEqual([]);
  take(await projects["project.setup_save"](who, { project, choices: {} }, request("repeat")));
  expect(store.read((tx) => tx.table("triggers").find({ project }))).toEqual([]);
  const notices = { project, choices: { notifications: current.choices.notifications } };
  const saved = take(
    await projects["project.setup_save"](who, notices, request("explicit notices")),
  );
  expect(saved.changes.find(({ part }) => part === "telegram")?.status).toBe("made");
  expect(saved.changes.find(({ part }) => part === "browser")?.status).toBe("made");
  store.change((tx) => {
    const table = tx.table("telegram_bot");
    const bot = table.get("telegram");
    if (!bot) throw Error("No Telegram settings.");
    table.replace(bot, { ...bot, notices: ["failed"] });
  });
  expect(
    take(await projects["project.setup"](who, { project }, request("new default"))).choices
      .notifications,
  ).toEqual({ telegram: ["succeeded"], browser: ["failed", "waiting"] });
  const repeated = take(
    await projects["project.setup_save"](who, notices, request("repeat explicit notices")),
  );
  expect(
    repeated.changes
      .filter(({ part }) => part === "telegram" || part === "browser")
      .map(({ status }) => status),
  ).toEqual(["unchanged", "unchanged"]);
});

test("a change to one channel leaves the other following its default", async () => {
  const {
    ports: { store },
    services: { projects },
    project,
  } = await projectFixture();
  const user = "user" in who.actor ? who.actor.user : undefined;
  if (!user) throw Error("The owner is missing.");
  store.change((tx) =>
    tx.table("telegram_bot").add({
      id: "telegram",
      generation: "bot",
      on: true,
      account: { id: "owner", name: "Owner", user },
      projects: "all",
      notices: ["succeeded"],
    }),
  );
  const saved = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { pipelines: [], notifications: { browser: ["stopped"] } } },
      request("browser"),
    ),
  );
  expect(saved.changes).toContainEqual(
    expect.objectContaining({ part: "browser", status: "made" }),
  );
  expect(saved.changes).toContainEqual(
    expect.objectContaining({ part: "telegram", status: "unchanged" }),
  );
  store.change((tx) => {
    const bot = tx.table("telegram_bot").get("telegram");
    if (bot) tx.table("telegram_bot").replace(bot, { ...bot, notices: ["failed"] });
  });
  expect(
    take(await projects["project.setup"](who, { project }, request("read"))).choices.notifications,
  ).toEqual({ telegram: ["failed"], browser: ["stopped"] });
});

test("saved pipelines aren't ready once their writing credential is switched off", async () => {
  const { ports, services, project, choices } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  take(await services.projects["project.setup_save"](who, { project, choices }, request("save")));
  const pipelines = async () =>
    take(await services.projects["project.setup"](who, { project }, request("read"))).needs.filter(
      ({ part }) => part === "build" || part === "validate" || part === "fix",
    );
  expect((await pipelines()).map(({ ready }) => ready)).toEqual([true, true, true]);
  ports.store.change((tx) => {
    const secret = tx.table("secrets").find({ name: "GITHUB_TOKEN" })[0];
    if (!secret) throw Error("The secret is missing.");
    tx.table("secrets").replace(secret, { ...secret, on: false });
  });
  for (const need of await pipelines())
    expect(need).toMatchObject({
      ready: false,
      detail: expect.stringContaining("writing credential"),
      where: expect.stringContaining("Connections and secrets"),
    });
});

test.each(["build", "validate", "fix"] as const)(
  "setup reports the saved %s pipeline's own repository, connection and missing secrets",
  async (role) => {
    const {
      services: { projects, pipelines, starts },
      project,
      choices,
    } = await projectFixture();
    mockGithub(async () => Response.json({ id: 17, type: "User" }));
    take(await projects["project.setup_save"](who, { project, choices }, request("save")));
    const read = async () =>
      take(await projects["project.setup"](who, { project }, request("state")));
    const initial = await read();
    const current = initial.pipelines[role];
    if (!current) throw Error("Expected a saved pipeline.");
    const head = take(await pipelines["pipeline.get"](who, { id: current.id }, request("head")));
    const repository = "https://github.com/team/elsewhere";
    const choice = recipeOf({
      ...initial.choices,
      connection: "Other checkout",
      credentials: { kind: "secret", name: "OTHER_WRITER" },
    });
    const yaml = pipelineYaml(role, take(repositoryOf(repository)), choice).replace(
      /( {2}- id: install\n {4}type: script\n)/,
      "$1    secrets: [PACKAGE_KEY]\n",
    );
    take(
      await pipelines["pipeline.save"](
        who,
        { project, id: current.id, basedOn: head.version, yaml },
        request("edit"),
      ),
    );
    const state = await read();
    expect(state.pipelines[role]).toMatchObject({
      edited: true,
      repository,
      connection: "Other checkout",
      choices: { credentials: { name: "OTHER_WRITER" } },
    });
    const need = state.needs.find(({ part }) => part === role);
    expect(need?.ready).toBe(false);
    for (const item of [repository, "Other checkout", "OTHER_WRITER", "PACKAGE_KEY"])
      expect(need?.detail).toContain(item);
    for (const destination of ["Repositories Runvo may use", "Connections and secrets"])
      expect(need?.where).toContain(destination);
    expect(
      state.needs
        .filter(({ part }) => ["build", "validate", "fix"].includes(part) && part !== role)
        .map(({ ready }) => ready),
    ).toEqual([true, true]);
    const start = await starts["start.now"](
      who,
      { pipeline: current.id, inputs: {} },
      request("try to start"),
    );
    expect(start).toMatchObject({
      ok: false,
      problems: [
        expect.objectContaining({ text: expect.stringMatching(/OTHER_WRITER|PACKAGE_KEY/) }),
      ],
    });
  },
);

test("setup waits to create a trigger for a hand-edited fixer until its own secret is available", async () => {
  const {
    ports,
    services: { connections, pipelines, projects },
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  const save = async (fixTrigger: boolean) =>
    take(
      await projects["project.setup_save"](
        who,
        { project, choices: { ...choices, fixTrigger } },
        request("save"),
      ),
    );
  await save(false);
  const fixer = take(await projects["project.setup"](who, { project }, request("state"))).pipelines
    .fix?.id;
  if (!fixer) throw Error("Expected the saved fixer.");
  const head = take(await pipelines["pipeline.get"](who, { id: fixer }, request("fixer")));
  const yaml = head.yaml
    .replaceAll('secrets: ["GITHUB_TOKEN"]', 'secrets: ["OTHER_WRITER"]')
    .replaceAll("      :\n", '      export GITHUB_TOKEN="$OTHER_WRITER"\n');
  take(
    await pipelines["pipeline.save"](
      who,
      { project, id: fixer, basedOn: head.version, yaml },
      request("edit"),
    ),
  );
  const preview = take(
    await projects["project.setup_preview"](
      who,
      { project, choices: { ...choices, fixTrigger: true } },
      request("preview"),
    ),
  );
  const pending = await save(true);
  for (const result of [preview, pending]) {
    expect(result.changes.find(({ part }) => part === "fixTrigger")).toMatchObject({
      status: "skipped",
      reason: expect.stringContaining("OTHER_WRITER"),
    });
  }
  take(
    await connections["secret.save"](
      who,
      { project, name: "OTHER_WRITER", value: ports.clock.secret() },
      request("writer"),
    ),
  );
  expect((await save(true)).changes.find(({ part }) => part === "fixTrigger")?.status).toBe("made");
});

test("builder edits leave the other pipelines on the selected base and accepting a proposal resumes setup updates", async () => {
  const {
    services: { pipelines, projects },
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  take(await projects["project.setup_save"](who, { project, choices }, request("save")));
  const initial = take(await projects["project.setup"](who, { project }, request("initial")));
  const builder = initial.pipelines.build;
  if (!builder) throw Error("Expected the builder.");
  const old = take(await pipelines["pipeline.get"](who, { id: builder.id }, request("old")));
  const ownEdit = old.yaml.replace('ref: "main"', 'ref: "develop"');
  const edited = take(
    await pipelines["pipeline.save"](
      who,
      { project, id: builder.id, basedOn: old.version, yaml: ownEdit },
      request("edit"),
    ),
  );
  const current = take(await projects["project.setup"](who, { project }, request("current")));
  expect(current.choices.baseBranch).toBe("main");
  expect(current.pipelines.build).toMatchObject({
    baseBranch: "develop",
    repository: "https://github.com/owner/example",
    connection: "GitHub",
  });
  const saved = take(
    await projects["project.setup_save"](who, { project, choices: {} }, request("save again")),
  );
  expect(saved.changes.find(({ part }) => part === "validate")?.status).toBe("unchanged");
  expect(saved.changes.find(({ part }) => part === "validationTrigger")?.status).toBe("unchanged");
  const proposed = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { install: "npm install" } },
      request("propose install"),
    ),
  );
  const proposal = proposed.pipelines.build?.yaml;
  expect(proposal).toContain("npm install");
  if (!proposal) throw Error("Expected a proposal.");
  take(
    await pipelines["pipeline.save"](
      who,
      { project, id: builder.id, basedOn: edited.version, yaml: proposal },
      request("accept proposal"),
    ),
  );
  expect(
    take(await projects["project.setup"](who, { project }, request("accepted"))).pipelines.build
      ?.edited,
  ).toBe(false);
  const updated = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { install: "npm ci" } },
      request("install"),
    ),
  );
  expect(updated.changes.find(({ part }) => part === "build")?.status).toBe("changed");
  const latest = take(await pipelines["pipeline.get"](who, { id: builder.id }, request("latest")));
  take(
    await pipelines["pipeline.save"](
      who,
      {
        project,
        id: builder.id,
        basedOn: latest.version,
        yaml: "# Keep the builder here\n" + latest.yaml,
      },
      request("keep builder"),
    ),
  );
  const newRepository = "https://github.com/owner/replacement";
  const movedSave = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { repository: newRepository, ownerAccountId: 17 } },
      request("move target"),
    ),
  );
  expect(movedSave.changes.find(({ part }) => part === "webhook")?.status).toBe("changed");
  const moved = take(await projects["project.setup"](who, { project }, request("moved")));
  expect(moved.webhook).toMatchObject({ state: "pending", address: expect.any(String) });
  expect(moved.webhook?.address).not.toBe(initial.webhook?.address);
  expect(moved.choices.repository).toBe(newRepository);
  expect(moved.pipelines.build?.repository).toBe("https://github.com/owner/example");
  expect(moved.pipelines.validate?.repository).toBe(newRepository);
  const repeated = take(
    await projects["project.setup_save"](who, { project, choices: {} }, request("repeat move")),
  );
  expect(repeated.changes.find(({ part }) => part === "validationTrigger")?.status).toBe(
    "unchanged",
  );
});

test("setup finds a hand-made trigger, preserves its filters, and reconciles the webhook after a YAML comment edit", async () => {
  const {
    ports: { store },
    services: { pipelines, projects, triggers },
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  const initial = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { ...choices, validationTrigger: false } },
      request("save"),
    ),
  );
  const validator = take(await projects["project.setup"](who, { project }, request("current")))
    .pipelines.validate;
  const draft = initial.triggers.find(({ part }) => part === "validationTrigger");
  if (!validator || !draft) throw Error("Expected validation setup.");
  const filter = {
    kinds: ["pr"],
    actions: ["opened", "reopened", "updated"],
    sameRepository: true,
    baseBranch: "main",
    labels: ["ready"],
  };
  const custom = {
    ...draft.settings,
    name: "Check ready pull requests",
    filter,
    holdAfterMinutes: 5,
  };
  const trigger = take(
    await triggers["trigger.save"](
      who,
      { pipeline: validator.id, kind: "github", on: true, settings: custom },
      request("custom"),
    ),
  );
  const second = take(
    await triggers["trigger.save"](
      who,
      {
        pipeline: validator.id,
        kind: "github",
        on: true,
        settings: { ...custom, name: "Duplicate" },
      },
      request("duplicate"),
    ),
  );
  const ambiguous = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { validationTrigger: true } },
      request("ambiguous"),
    ),
  );
  expect(ambiguous.changes.find(({ part }) => part === "validationTrigger")).toMatchObject({
    status: "skipped",
    reason: expect.stringContaining("More than one"),
  });
  take(await triggers["trigger.delete"](who, { id: second.id }, request("remove duplicate")));
  const yaml = take(await pipelines["pipeline.get"](who, { id: validator.id }, request("yaml")));
  take(
    await pipelines["pipeline.save"](
      who,
      { project, id: validator.id, basedOn: yaml.version, yaml: "# Owner comment\n" + yaml.yaml },
      request("edit"),
    ),
  );
  const saved = take(
    await projects["project.setup_save"](who, { project, choices: {} }, request("reconcile")),
  );
  expect(saved.changes.find(({ part }) => part === "validate")?.status).toBe("skipped");
  expect(saved.changes.find(({ part }) => part === "validationTrigger")).toMatchObject({
    id: trigger.id,
    status: "unchanged",
  });
  expect(saved.webhook?.state).toBe("pending");
  expect(store.read((tx) => tx.table("triggers").get(trigger.id)?.settings)).toEqual(custom);
  expect(
    store
      .everything()
      .jobs.some(({ job }) => job.do === "setup_webhook" && job.trigger === trigger.id),
  ).toBe(true);
});

test("validation uses each maker's first level and setup checks the writing account for organisation repositories", async () => {
  const {
    services: { agents, projects },
    project,
    choices,
  } = await projectFixture();
  take(
    await agents["agent.save_model_list"](
      who,
      {
        name: "reviewers",
        levels: [
          [
            { agent: "claude", model: "opus" },
            { agent: "codex", model: "gpt" },
            { agent: "agy", model: "gemini" },
          ],
          [{ agent: "claude", model: "haiku" }],
        ],
      },
      request("models"),
    ),
  );
  let account = 18;
  mockGithub(async (url) =>
    new URL(String(url)).pathname === "/user"
      ? Response.json({ id: account, type: "User" })
      : Response.json({ id: 17, owner: { id: 40, type: "Organization" } }),
  );
  const pick = { ...choices, ownerAccountId: undefined, modelList: "reviewers" };
  const unconfigured = take(
    await projects["project.setup_preview"](
      who,
      { project, choices: pick },
      request("owner missing"),
    ),
  );
  expect(unconfigured.changes.find(({ part }) => part === "credentials")).toMatchObject({
    status: "skipped",
    reason: expect.stringContaining("organisation"),
  });
  const mismatch = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { ...pick, ownerAccountId: 17 } },
      request("other account"),
    ),
  );
  expect(mismatch.changes.find(({ part }) => part === "fix")?.status).toBe("skipped");
  account = 17;
  const matched = take(
    await projects["project.setup_save"](who, { project, choices: {} }, request("correct account")),
  );
  expect(matched.changes.find(({ part }) => part === "fix")?.status).toBe("made");
  expect(matched.pipelines.validate?.yaml).toContain('model: "opus"');
  expect(matched.pipelines.validate?.yaml).not.toContain('model: "haiku"');
});

test("setup reports each live prerequisite and rejects GitLab for these pipelines", async () => {
  const {
    services: { projects },
    ports,
    project,
    choices,
    other,
  } = await projectFixture();
  const get = mockGithub(async () => Response.json({ id: 17, type: "User" }));
  const read = async () =>
    take(await projects["project.setup"](who, { project }, request("state")));
  const initial = await read();
  expect(initial.provider).toContain("GitLab merge requests are not supported");
  expect(initial.needs.map(({ part, ready }) => [part, ready])).toEqual([
    ["repository", false],
    ["connection", true],
    ["credentials", false],
    ["models", true],
    ["build", false],
    ["validate", false],
    ["fix", false],
    ["validationTrigger", false],
    ["fixTrigger", false],
    ["idea", false],
    ["telegram", false],
    ["browser", false],
    ["webhook", false],
  ]);
  for (const { detail, where } of initial.needs) {
    expect(detail.trim().length).toBeGreaterThan(0);
    expect(where).toContain(" → ");
  }
  for (const role of ["build", "validate", "fix"] as const) {
    expect(initial.needs.find(({ part }) => part === role)?.detail).toContain(
      "GitHub owner account ID",
    );
    expect(initial.needs.find(({ part }) => part === role)?.detail).toContain("writing credential");
  }
  expect(initial.needs.find(({ part }) => part === "credentials")?.where).toContain(
    "Settings → Connections and secrets",
  );
  expect(initial.needs.find(({ part }) => part === "credentials")?.where).toContain(
    "Agents → Tools",
  );
  for (const channel of ["telegram", "browser"] as const)
    expect(initial.needs.find(({ part }) => part === channel)?.where).toBe(
      "Settings → Notifications",
    );
  expect(initial.needs.find(({ part }) => part === "validationTrigger")?.where).toBe(
    "Project → Validate a pull request → GitHub",
  );
  expect(initial.needs.find(({ part }) => part === "fixTrigger")?.where).toBe(
    "Project → Fix a pull request → After another pipeline",
  );
  expect(
    await projects["project.setup_look"](
      who,
      { project: other, repository: "https://gitlab.com/team/widget" },
      request("GitLab"),
    ),
  ).toMatchObject({
    ok: false,
    problems: [{ text: expect.stringContaining("GitLab merge requests are not supported") }],
  });
  expect(get).not.toHaveBeenCalled();
  ports.store.change((tx) =>
    tx.table("tool_logins").add({
      id: id<"login">().parse(ports.clock.newId()),
      revision: 1,
      tool: "gh",
      name: "Writer",
      enabled: true,
      folder: "writer",
      accountId: "17",
      projects: [project],
      defaults: [project],
    }),
  );
  const saved = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { ...choices, credentials: { kind: "login", name: "Writer" } } },
      request("login"),
    ),
  );
  expect(saved.pipelines.validate?.yaml).toContain('tools: [{ use: gh, login: "Writer" }]');
  const configured = await read();
  expect(configured.options.credentials).toContainEqual({ kind: "login", name: "Writer" });
  expect(configured.options.credentials).toContainEqual({ kind: "login" });
  expect(configured.needs.filter(({ ready }) => ready).map(({ part }) => part)).toEqual([
    "repository",
    "connection",
    "credentials",
    "models",
    "build",
    "validate",
    "fix",
    "validationTrigger",
    "fixTrigger",
    "idea",
  ]);
  expect(get.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    "/repos/owner/example",
  ]);
  ports.store.change((tx) => {
    const table = tx.table("tool_logins");
    const writer = table.find({ name: "Writer" })[0];
    if (!writer) throw Error("No configured writer.");
    table.replace(writer, { ...writer, enabled: false });
  });
  const disabled = await read();
  for (const role of ["build", "validate", "fix"]) {
    expect(disabled.needs.find(({ part }) => part === role)).toMatchObject({
      ready: false,
      detail: expect.stringContaining("Writer"),
      where: expect.stringContaining("Agents → Tools"),
    });
  }
});

test("one maker can build, two can check each other, and a third settles if there is one", async () => {
  const {
    services: { agents, projects },
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  const one = [{ agent: "claude", model: "opus" }];
  const two = [...one, { agent: "codex", model: "gpt" }];
  const list = async (levels: (typeof one)[], basedOn?: number) =>
    take(
      await agents["agent.save_model_list"](
        who,
        { name: "building", levels, basedOn },
        request("models"),
      ),
    );
  await list([one], 1);
  const save = async () =>
    take(await projects["project.setup_save"](who, { project, choices }, request("save")));
  const initial = await save();
  expect(initial.changes.find(({ part }) => part === "build")).toMatchObject({ status: "made" });
  expect(initial.pipelines.build?.yaml).not.toContain("other_maker_than");
  expect(initial.changes.find(({ part }) => part === "validate")).toMatchObject({
    status: "skipped",
    reason: expect.stringContaining("two different makers"),
  });
  const state = take(await projects["project.setup"](who, { project }, request("state")));
  expect(state.needs.find(({ part }) => part === "models")).toMatchObject({
    ready: false,
    detail: expect.stringContaining("two different makers"),
  });
  expect(state.needs.find(({ part }) => part === "validate")).toMatchObject({
    ready: false,
    detail: expect.stringContaining("two different makers"),
    where: "Agents → Model lists",
  });
  await list([two], 2);
  const partial = await save();
  expect(partial.changes.find(({ part }) => part === "build")).toMatchObject({ status: "changed" });
  expect(partial.pipelines.build?.yaml.match(/other_maker_than: build/g)).toHaveLength(3);
  expect(partial.changes.find(({ part }) => part === "validate")).toMatchObject({ status: "made" });
  expect(partial.pipelines.validate?.yaml).toMatch(
    /id: settle\n\s+type: agent\n\s+agent: "claude"/,
  );
  await list([two, [{ agent: "agy", model: "gemini" }]], 3);
  const finished = await save();
  expect(finished.changes.find(({ part }) => part === "validate")).toMatchObject({
    status: "changed",
  });
  const yaml = finished.pipelines.validate?.yaml;
  expect(yaml).toMatch(/id: first\n\s+type: agent\n\s+agent: "claude"/);
  expect(yaml).toMatch(/id: second\n\s+type: agent\n\s+agent: "codex"/);
  expect(yaml).toMatch(/id: settle\n\s+type: agent\n\s+agent: "agy"/);
});

test("the sole maker builds and hears each council review in a fresh conversation", async () => {
  const voices: { step: string; heard: string[] }[] = [];
  const vault = fakeVault();
  const commit = "1".repeat(40);
  const world = makeWorld(
    () => ({ success: true, output: commit }),
    (runner) => ({
      async launch(spec) {
        const answer = await runner.launch(spec);
        if (spec.kind === "source_check")
          world.runner.say(spec.execution, JSON.stringify({ commit, onBranch: true }));
        if (spec.kind === "source_check" || spec.kind === "checkout")
          world.runner.end(spec.execution, { success: true });
        return answer;
      },
    }),
    vault,
    (heard, step) => {
      voices.push({ step, heard });
      return { says: "Checked." };
    },
  );
  addOwner(world);
  world.store.change((tx) => {
    const logins = tx.table("logins");
    const login = logins.get(LOGIN);
    if (!login) throw Error("No Claude login.");
    logins.replace(login, {
      ...login,
      usage: { at: world.clock.now(), windows: [{ name: "Week", used: 0, counts: "all" }] },
    });
  });
  const program = world.live();
  const { agents, connections, projects, starts } = program.services;
  const project = take(
    await projects["project.save"](who, { name: "Widget" }, request("project")),
  ).id;
  take(
    await connections["secret.save"](
      who,
      { project, name: "GITHUB_TOKEN", value: world.clock.secret() },
      request("secret"),
    ),
  );
  take(
    await agents["agent.save_model_list"](
      who,
      { name: "building", levels: [[{ agent: "claude", model: "opus" }]] },
      request("models"),
    ),
  );
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  const choices = {
    repository: "https://github.com/team/widget",
    ownerAccountId: 17,
    pipelines: ["build" as const],
  };
  take(await projects["project.setup_save"](who, { project, choices }, request("setup")));
  const build = take(await projects["project.setup"](who, { project }, request("state"))).pipelines
    .build;
  if (!build) throw Error("Missing builder.");
  const start = take(
    await starts["start.now"](
      who,
      {
        pipeline: build.id,
        inputs: { branch: "widget", title: "Widget", task: "Build the widget" },
      },
      request("run"),
    ),
  );
  if (!start.checking) throw Error("The builder must check out the repository.");
  const checking = start.checking;
  const started = () => world.store.read((tx) => tx.table("start_requests").get(checking)?.run);
  expect(
    await world.pass(
      30,
      () => !!started(),
      () => (started() ? undefined : starts.check(checking)),
    ),
  ).toBe(true);
  const run = started();
  if (!run) throw Error("No build started.");
  world.boot(program);
  expect(await world.pass(200, () => world.facts(run).state === "succeeded")).toBe(true);
  const council = voices.filter(({ step }) =>
    ["correctness", "security", "simplicity"].includes(step),
  );
  expect(council.map(({ step }) => step).sort()).toEqual(["correctness", "security", "simplicity"]);
  for (const { heard } of council)
    expect(heard).toEqual([expect.stringContaining("Review the uncommitted change")]);
  const maker = [...world.runner.executions.values()].filter(
    ({ spec }) =>
      spec.kind === "agent" && /\/(build|correctness|security|simplicity)$/.test(spec.owner),
  );
  expect(maker).toHaveLength(4);
  for (const { spec } of maker) {
    expect(spec.agent?.agent).toBe("claude");
    expect(spec.files.goOnWith).toBeUndefined();
  }
});

test("an explicit council keeps its preferred makers and excludes whichever maker built the feature", async () => {
  const {
    services: { projects },
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  const saved = take(
    await projects["project.setup_save"](
      who,
      {
        project,
        choices: {
          ...choices,
          buildReviewers: [{ agent: "claude" }, { agent: "codex" }, { agent: "agy" }],
        },
      },
      request("council"),
    ),
  );
  expect(saved.changes.find(({ part }) => part === "build")).toMatchObject({ status: "made" });
  const build = saved.pipelines.build;
  if (!build) throw Error("Missing builder.");
  const parsed = take(pipelineText.read(build.yaml));
  const council = parsed.steps.find(({ id }) => id === "council");
  if (!council || !("parallel" in council)) throw Error("Missing council.");
  for (const [index, preferred] of ["claude", "codex", "agy"].entries()) {
    const step = council.parallel[index];
    if (step?.type !== "agent" || !Array.isArray(step.pick_from))
      throw Error("Missing council model list.");
    expect(step.other_maker_than).toBe("build");
    expect(step.pick_from[0]?.map(({ agent }) => agent)).toEqual([preferred]);
    expect(new Set(step.pick_from.flat().map(({ agent }) => agent))).toEqual(
      new Set(["claude", "codex", "agy"]),
    );
  }
  expect(
    take(
      await projects["project.setup_save"](who, { project, choices }, request("again")),
    ).changes.find(({ part }) => part === "build")?.status,
  ).toBe("unchanged");
});

test("setup names missing validation actions and the repository a retargeted trigger needs", async () => {
  const {
    ports: { store },
    services: { projects, triggers },
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  take(await projects["project.setup_save"](who, { project, choices }, request("save")));
  const trigger = store.read((tx) => tx.table("triggers").find({ project, kind: "github" })[0]);
  if (!trigger) throw Error("Missing validation trigger.");
  const read = async () =>
    take(await projects["project.setup"](who, { project }, request("state")));

  const edit = async (settings: Record<string, unknown>) =>
    take(
      await triggers["trigger.save"](
        who,
        { id: trigger.id, pipeline: trigger.pipeline, kind: "github", settings },
        request("edit"),
      ),
    );
  const need = async () => (await read()).needs.find(({ part }) => part === "validationTrigger");
  await edit({
    ...trigger.settings,
    filter: { ...Object(trigger.settings.filter), actions: ["opened"] },
  });
  expect(await need()).toMatchObject({ ready: false, detail: expect.stringContaining("updated") });
  expect((await need())?.detail).not.toContain("Runs for opened");
  await edit({ ...trigger.settings, repository: "owner/elsewhere" });
  expect((await read()).triggers.validationTrigger?.settings.repository).toBe("owner/elsewhere");
  expect(await need()).toMatchObject({
    ready: false,
    detail: expect.stringContaining("owner/example"),
  });
  await edit({
    ...trigger.settings,
    paths: { ...Object(trigger.settings.paths), commit: "pr.title" },
  });
  expect(await need()).toMatchObject({ ready: false, detail: expect.stringContaining("commit") });
});

test("setup identifies what a manually changed follow-on trigger needs", async () => {
  const {
    ports: { store },
    services: { projects, triggers },
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  take(await projects["project.setup_save"](who, { project, choices }, request("save")));
  const trigger = store.read((tx) => tx.table("triggers").find({ project, kind: "run" })[0]);
  const read = async () =>
    take(await projects["project.setup"](who, { project }, request("state")));
  const build = (await read()).pipelines.build;
  if (!trigger || !build) throw Error("Missing setup.");
  const edit = async (settings: Record<string, unknown>) =>
    take(
      await triggers["trigger.save"](
        who,
        { id: trigger.id, pipeline: trigger.pipeline, kind: "run", settings },
        request("edit"),
      ),
    );
  const need = async () => (await read()).needs.find(({ part }) => part === "fixTrigger");
  await edit({ ...trigger.settings, source: build.id });
  expect(await need()).toMatchObject({
    ready: false,
    detail: expect.stringContaining("validation pipeline as the source"),
  });
  await edit({ ...trigger.settings, endings: ["succeeded"] });
  expect(await need()).toMatchObject({
    ready: false,
    detail: expect.stringContaining("Add failed"),
  });
  await edit({
    ...trigger.settings,
    inputs: { ...Object(trigger.settings.inputs), validated: false },
  });
  expect(await need()).toMatchObject({
    ready: false,
    detail: expect.stringContaining("validated"),
  });
});

test("setup reads independent choices from a hand-edited fixer", async () => {
  const {
    services: { projects, pipelines },
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  take(
    await projects["project.setup_save"](
      who,
      { project, choices: { ...choices, install: "npm ci" } },
      request("save"),
    ),
  );
  const read = async () =>
    take(await projects["project.setup"](who, { project }, request("state")));
  const fixer = (await read()).pipelines.fix;
  if (!fixer) throw Error("Missing fixer.");
  const head = take(await pipelines["pipeline.get"](who, { id: fixer.id }, request("head")));
  take(
    await pipelines["pipeline.save"](
      who,
      {
        project,
        id: fixer.id,
        basedOn: head.version,
        yaml: head.yaml.replace("npm ci", "npm install"),
      },
      request("edit"),
    ),
  );
  expect(await read()).toMatchObject({
    choices: { install: "npm ci" },
    pipelines: {
      build: { choices: { install: "npm ci" } },
      validate: { choices: { install: "npm ci" } },
      fix: { edited: true, choices: { install: "npm install" } },
    },
  });
});

test("setup reads hand edits and removed triggers from the live records", async () => {
  const {
    services: { projects, pipelines, triggers },
    ports,
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  take(await projects["project.setup_save"](who, { project, choices }, request("save")));
  const read = async () =>
    take(await projects["project.setup"](who, { project }, request("state")));
  const validator = (await read()).pipelines.validate;
  if (!validator) throw Error("Missing validator.");
  const before = take(await pipelines["pipeline.get"](who, { id: validator.id }, request("yaml")));
  const yaml = before.yaml
    .replace(/(id: install\n {4}type: script\n {4}image: )"node:24"/, '$1"node:22"')
    .replace('MERGE_ENABLED: "false"', 'MERGE_ENABLED: "true"');
  take(
    await pipelines["pipeline.save"](
      who,
      { id: validator.id, project, basedOn: before.version, yaml },
      request("edit"),
    ),
  );
  const rows = ports.store.read((tx) => tx.table("triggers").find({ project }));
  for (const row of rows)
    take(await triggers["trigger.delete"](who, { id: row.id }, request("delete")));
  expect((await read()).choices).toMatchObject({
    image: "node:22",
    merge: true,
    validationTrigger: false,
    fixTrigger: false,
  });
  const afterEdit = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { notifications: { telegram: [], browser: [] } } },
      request("notifications"),
    ),
  );
  for (const role of ["build", "fix"])
    expect(afterEdit.changes.find(({ part }) => part === role)?.status).toBe("unchanged");
  expect(
    ports.store.read((tx) =>
      tx
        .table("triggers")
        .find({ project })
        .filter(({ removedAt }) => removedAt === undefined),
    ),
  ).toEqual([]);
  const setup = ports.store.read(
    (tx) => tx.table("settings").get(`project_setup:${project}`)?.value,
  );
  expect(JSON.stringify(setup)).not.toContain('"choices"');
  expect(JSON.stringify(setup)).not.toContain('"baseBranch"');
});

test("saving only notifications preserves hand-edited validation actions and fixer endings", async () => {
  const {
    services: { projects, triggers },
    ports,
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  take(await projects["project.setup_save"](who, { project, choices }, request("save")));
  const rows = () => ports.store.read((tx) => tx.table("triggers").find({ project }));
  for (const row of rows()) {
    const settings =
      row.kind === "run"
        ? { ...row.settings, endings: ["failed", "unclear"] }
        : {
            ...row.settings,
            filter: { ...Object(row.settings.filter), actions: ["opened", "updated"] },
          };
    take(
      await triggers["trigger.save"](
        who,
        { id: row.id, pipeline: row.pipeline, kind: row.kind, settings, on: true },
        request("edit"),
      ),
    );
  }
  const before = rows();
  const result = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { notifications: { telegram: [], browser: [] } } },
      request("notifications"),
    ),
  );
  expect(
    result.changes
      .filter(({ part }) => part === "validationTrigger" || part === "fixTrigger")
      .map(({ status }) => status),
  ).toEqual(["unchanged", "unchanged"]);
  expect(rows()).toEqual(before);
});

test("setup preserves a hand-edited validator even when the edited choice can be read back", async () => {
  const {
    services: { pipelines, projects },
    project,
    choices,
  } = await projectFixture();
  mockGithub(async () => Response.json({ id: 17, type: "User" }));
  const input = { project, choices: { ...choices, merge: true } };
  take(await projects["project.setup_save"](who, input, request("save")));
  const read = async () =>
    take(await projects["project.setup"](who, { project }, request("state")));
  const validator = (await read()).pipelines.validate;
  if (!validator) throw Error("No validator was saved.");
  const get = async () =>
    take(await pipelines["pipeline.get"](who, { id: validator.id }, request("yaml")));
  const before = await get();
  const yaml = before.yaml.replace('MERGE_ENABLED: "true"', 'MERGE_ENABLED: "false"');
  take(
    await pipelines["pipeline.save"](
      who,
      { id: validator.id, project, basedOn: before.version, yaml },
      request("edit"),
    ),
  );
  const saved = take(await projects["project.setup_save"](who, input, request("save again")));
  expect(saved.changes.find(({ part }) => part === "validate")).toMatchObject({
    status: "skipped",
    reason: expect.stringContaining("edited by hand"),
  });
  expect(saved.pipelines.validate).toEqual({ yaml: before.yaml, existingYaml: yaml });
  expect((await get()).yaml).toBe(yaml);
  expect(await read()).toMatchObject({
    choices: { merge: false },
    pipelines: { validate: { edited: true } },
  });
});

test("switching model lists can reset the validator's reviewers and clearing the owner rechecks account ownership", async () => {
  const {
    ports,
    services: { projects, agents, connections },
    project,
    choices,
  } = await projectFixture();
  mockGithub(async (url) =>
    new URL(String(url)).pathname === "/user"
      ? Response.json({ id: 17, type: "User" })
      : Response.json({ id: 17, owner: { id: 40, type: "Organization" } }),
  );
  take(await projects["project.setup_save"](who, { project, choices }, request("first")));
  take(
    await agents["agent.save_model_list"](
      who,
      {
        name: "cheap",
        levels: [
          [
            { agent: "claude", model: "haiku" },
            { agent: "codex", model: "mini" },
          ],
        ],
      },
      request("models"),
    ),
  );
  const preview = take(
    await projects["project.setup_preview"](
      who,
      { project, choices: { modelList: "cheap", validationReviewers: null } },
      request("preview"),
    ),
  );
  expect(preview.pipelines.validate?.yaml).toContain('model: "haiku"');
  expect(preview.pipelines.validate?.yaml).toContain('model: "mini"');
  expect(preview.pipelines.validate?.yaml).not.toContain('model: "opus"');
  const cleared = take(
    await projects["project.setup_preview"](
      who,
      { project, choices: { ownerAccountId: null } },
      request("clear"),
    ),
  );
  expect(cleared.changes.find(({ part }) => part === "credentials")?.status).toBe("skipped");

  const savedValue = ports.clock.secret();
  take(
    await connections["secret.save"](
      who,
      { project, name: "EXAMPLE", value: savedValue },
      request("secret"),
    ),
  );
  take(
    await projects["project.setup_preview"](
      who,
      { project, choices: {}, draftCommands: ["npm test"] },
      request("screen"),
    ),
  );
  const screened = await projects["project.setup_preview"](
    who,
    { project, choices: {}, draftCommands: ["npm test", `npm run example ${savedValue}`] },
    request("screen-secret"),
  );
  expect(screened).toMatchObject({
    ok: false,
    problems: [{ code: "invalid", at: { field: "draftCommands.1" } }],
  });
  ports.publicHooksAddress = () => "http://localhost:8082";
  const waiting = take(
    await projects["project.setup"](who, { project }, request("no-public-address")),
  ).webhook;
  expect(waiting).toMatchObject({
    state: "manual",
    reason: expect.stringContaining("RUNVO_HOOKS_ADDRESS"),
  });
  expect(waiting?.address).toBeUndefined();
  const disabled = take(
    await projects["project.setup_save"](
      who,
      { project, choices: { validationTrigger: false } },
      request("disable"),
    ),
  );
  expect(disabled.webhook).toBeUndefined();
  expect(
    take(await projects["project.setup"](who, { project }, request("state"))).webhook,
  ).toBeUndefined();
  expect(ports.store.read((tx) => tx.table("triggers").find({ kind: "github" })[0]?.on)).toBe(
    false,
  );
});

test("unavailable reasons are masked in the run list and in webhook deliveries", async () => {
  const { ports, services, project } = await projectFixture();
  const { store, clock, vault } = ports;
  const tokenText = ["sk-ant-", "placeholder-for-redaction"].join("");
  const reason = `The registry rejected ${tokenText}.`;
  store.change((tx) => {
    const table = tx.table("projects");
    const row = table.get(project);
    if (!row) throw Error("Missing project.");
    table.replace(row, {
      ...row,
      webhooks: [
        {
          id: "address",
          revision: 1,
          name: "Run endings",
          on: true,
          waits: false,
          host: "example.org",
          lastFour: "path",
          ownNetwork: false,
          sign: false,
          sealed: vault.seal("https://example.org/path", "address", 1),
          endings: ["couldnt_check"],
          pipelines: "all",
        },
      ],
    });
  });
  const pipeline = take(
    await services.pipelines["pipeline.save"](
      who,
      {
        project,
        yaml: "version: 1\nname: Mask unavailable\nsteps:\n  - { id: check, type: script, image: alpine:3, run: ':' }",
      },
      request("pipeline"),
    ),
  );
  const { run } = take(
    await services.starts["start.now"](who, { pipeline: pipeline.id, inputs: {} }, request("run")),
  );
  if (!run) throw Error("Missing run.");
  store.change((tx) => {
    const row = tx.table("runs").get(run);
    if (!row) throw Error("Missing run.");
    const attempts = row.facts.attempts.map((attempt) => ({
      ...attempt,
      state: "failed" as const,
      couldntCheck: true as const,
      reason,
    }));
    saveRun(tx, clock, row, { ...row, state: "failed", facts: { ...row.facts, attempts } });
  });
  const list = take(await services.runs["run.list"](who, { project }, request("list")));
  const delivery = store.everything().jobs.find(({ job }) => job.do === "webhook")?.job;
  if (delivery?.do !== "webhook") throw Error("Missing webhook delivery.");
  const sent: WebhookMessage[] = [];
  await sendWebhook(
    {
      ...ports,
      webhooks: {
        async valid() {
          return true;
        },
        async send(_url, _network, message) {
          sent.push(message);
          return 200;
        },
      },
    },
    delivery,
    {
      done: (work) => {
        if (work) store.change(work);
      },
      again: () => {},
    },
  );
  expect([list.items[0]?.progress[0], sent[0]]).toEqual([
    expect.objectContaining({ reason: "The registry rejected ***" }),
    expect.objectContaining({ reason: "The registry rejected ***" }),
  ]);
});
