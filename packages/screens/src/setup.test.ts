import { expect, test } from "bun:test";
import { type SetupSave, type SetupState, setupEndings } from "@runvo/api";
import { ok, refuse } from "@runvo/core";
import { fakeClient, sampleId } from "@runvo/fakes";
import type { Device } from "./interfaces";
import { openSetup, setupWork } from "./setup";

const project = sampleId<"project">(1);
const repository = "https://github.com/team/site";

const inventory: SetupState = {
  choices: { repository, baseBranch: "main", image: "node:24" },
  options: {
    repositories: [repository],
    connections: [],
    credentials: [],
    modelLists: [],
    endings: setupEndings,
  },
  needs: [],
  pipelines: {},
  triggers: {},
  provider: "GitHub pull requests.",
};

const answer: SetupSave = {
  choices: {},
  changes: [{ part: "build", status: "unchanged" }],
  pipelines: {},
  triggers: [],
  permissions: [],
};

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("a skipped step and unfinished checks survive reopening, and inspection only runs on request", async () => {
  let draft: string | undefined;
  const keep = {
    get: () => draft,
    set: (value: string) => {
      draft = value;
    },
  };
  const client = fakeClient({
    "project.setup": () => ok(inventory),
    "agent.model_lists": () => ok([]),
    "project.setup_look": () => ok({ checks: [{ name: "test", command: "npm test" }] }),
    "project.setup_preview": () => ok(answer),
  });
  const screen = openSetup(client, project, keep);
  await tick();
  screen.skip();
  await screen.go("checks");
  expect(client.asked.some(({ action }) => action === "project.setup_look")).toBe(false);
  await screen.look();
  expect(screen.now().choices).toMatchObject({
    image: "",
    install: "",
    checks: [{ name: "test", command: "npm test" }],
  });
  screen.edit({ checks: [{ name: "", command: "npm test" }] });
  await tick();
  screen.close();

  const reopened = openSetup(client, project, keep);
  await tick();
  expect(reopened.now().step).toBe("checks");
  expect(reopened.now().steps.find(({ id }) => id === "repository")?.state).toBe("Missing");
  expect(reopened.now().choices.checks).toEqual([{ name: "", command: "npm test" }]);
  reopened.close();
});

test("preview and save leave inherited choices alone and return errors to their step", async () => {
  let rejectSave = true;
  const credential = { kind: "login" as const };
  const current: SetupState = {
    ...inventory,
    choices: { ...inventory.choices, credentials: credential, connection: "GitHub" },
    options: {
      ...inventory.options,
      credentials: [credential],
      connections: [{ name: "GitHub", address: "https://github.com" }],
    },
    needs: [
      { part: "credentials", ready: true, detail: "Writing is available.", where: "Settings" },
    ],
  };
  const client = fakeClient({
    "project.setup": () => ok(current),
    "agent.model_lists": () => ok([]),
    "project.setup_preview": () => ok(answer),
    "project.setup_save": () =>
      rejectSave
        ? refuse("invalid", "Enter a base branch such as main or release/stable.", {
            field: "baseBranch",
          })
        : ok(answer),
  });
  const screen = openSetup(client, project);
  await tick();
  await screen.go("summary");
  expect(screen.now().preview?.changes).toEqual(answer.changes);
  expect(client.asked.find(({ action }) => action === "project.setup_preview")?.input).toEqual({
    project,
    choices: {},
  });
  await screen.save();
  expect(screen.now().step).toBe("repository");
  expect(screen.now().problems).toEqual(["Enter a base branch such as main or release/stable."]);
  rejectSave = false;
  await screen.go("summary");
  await screen.save();
  expect(screen.now().saved?.changes).toEqual(answer.changes);
  expect(screen.now().steps.find(({ id }) => id === "repository")?.state).toBe("Done");
  await screen.go("repository");
  expect(screen.now().problems).toEqual([]);
  screen.close();
});

test("a partial save keeps an unverified address and setup can be retried without an edit", async () => {
  let stored: string | undefined;
  const privateRepo = "https://github.com/team/private";
  const client = fakeClient({
    "project.setup": () => ok(inventory),
    "agent.model_lists": () => ok([]),
    "project.setup_preview": () => ok(answer),
    "project.setup_save": ({ choices }) =>
      ok({
        ...answer,
        choices: { ...choices, pipelines: ["build"] },
        changes: [
          {
            part: "repository",
            status: "skipped",
            reason: "GitHub did not verify the repository.",
          },
        ],
      }),
  });
  const keep = {
    get: () => stored,
    set: (value: string) => {
      stored = value;
    },
  };
  const screen = openSetup(client, project, keep);
  await tick();
  screen.edit({ repository: privateRepo });
  await screen.go("summary");
  await screen.save();
  expect(screen.now().step).toBe("repository");
  expect(screen.now().problems).toContain("GitHub did not verify the repository.");
  expect(screen.now().choices.repository).toBe(privateRepo);
  await screen.go("summary");
  await screen.save();
  expect(
    client.asked.filter(({ action }) => action === "project.setup_save").map(({ input }) => input),
  ).toEqual([
    { project, choices: { repository: privateRepo } },
    { project, choices: { repository: privateRepo } },
  ]);
  screen.close();
  const reopened = openSetup(client, project, keep);
  await tick();
  expect(reopened.now().choices.repository).toBe(privateRepo);
  reopened.close();
});

test("a reopened summary follows its existing webhook and hides a disabled webhook", async () => {
  const pending = {
    state: "pending" as const,
    address: "https://hooks.example/hooks/validation",
    events: ["pull_request"],
  };
  let live: SetupState = {
    ...inventory,
    triggers: { validationTrigger: { id: sampleId(5), on: true, settings: {} } },
    webhook: pending,
  };
  const client = fakeClient({
    "project.setup": () => ok(live),
    "agent.model_lists": () => ok([]),
    "project.setup_preview": () =>
      ok({
        ...answer,
        changes: [{ part: "validationTrigger", status: "unchanged" }],
        webhook: pending,
      }),
    "project.setup_save": () =>
      ok({ ...answer, changes: [{ part: "webhook", status: "skipped" }] }),
  });
  const keep = { get: () => JSON.stringify({ step: "summary" }), set() {} };
  const screen = openSetup(client, project, keep);
  await tick();
  expect(screen.now().webhook?.state).toBe("pending");
  live = { ...live, webhook: { ...pending, state: "connected" } };
  client.tell({ is: "changed", number: 1, what: "triggers" });
  expect(screen.now().webhook?.state).toBe("connected");
  live = { ...live, triggers: { validationTrigger: { id: sampleId(5), on: false, settings: {} } } };
  client.tell({ is: "changed", number: 2, what: "triggers" });
  expect(screen.now().webhook).toBeUndefined();
  await screen.save();
  expect(screen.now().webhook).toBeUndefined();
  expect(screen.now().unchanged).toBe(true);
  screen.close();
});

test("repository and model edits keep explicit choices and route plain validation messages", async () => {
  const current: SetupState = {
    ...inventory,
    choices: {
      ...inventory.choices,
      connection: "Second",
      ownerAccountId: 42,
      modelList: "building",
      validationReviewers: [
        { agent: "claude", model: "opus" },
        { agent: "codex", model: "gpt" },
      ],
    },
    options: {
      ...inventory.options,
      connections: ["First", "Second"].map((name) => ({ name, address: "https://github.com" })),
    },
  };
  const client = fakeClient({
    "project.setup": () => ok(current),
    "agent.model_lists": () => ok([]),
    "project.setup_preview": () => ok(answer),
  });
  const screen = openSetup(client, project);
  await tick();
  screen.edit({ repository: "" });
  await screen.go("summary");
  expect(screen.now().problems).toEqual(["Enter a GitHub repository address."]);
  screen.edit({ repository });
  expect(screen.now().choices.connection).toBe("Second");
  screen.edit({ ownerAccountId: null, modelList: "cheap", image: "" });
  expect(screen.now().choices.ownerAccountId).toBeNull();
  await screen.go("summary");
  expect(screen.now().problems).toEqual(["Enter an image to use for the checks."]);
  screen.edit({ image: "node:24", commitName: "" });
  await screen.go("summary");
  expect(screen.now().problems).toEqual(["Enter a name for commits."]);
  screen.edit({ commitName: "Runvo" });
  await screen.go("summary");
  expect(client.asked.at(-1)?.input).toEqual({
    project,
    choices: {
      ownerAccountId: null,
      modelList: "cheap",
      validationReviewers: null,
      commitName: "Runvo",
    },
  });
  screen.close();
});

test("writing readiness uses the server, and setup submits only screened commands to draft storage", async () => {
  let stored = "";
  const local = 'curl -H "Authorization: Bearer $SERVICE_TOKEN" https://example.org/check';
  const rejected = "npm run private-example";
  const credentials = { kind: "login" as const };
  const current: SetupState = {
    ...inventory,
    choices: { ...inventory.choices, connection: "GitHub", credentials, pipelines: ["fix"] },
    options: {
      ...inventory.options,
      credentials: [credentials],
      connections: [{ name: "GitHub", address: "https://github.com" }],
    },
    needs: [
      {
        part: "credentials",
        ready: false,
        detail: "Choose a credential for the owner account.",
        where: "Settings",
      },
    ],
    notificationsConfigured: true,
  };
  const client = fakeClient({
    "project.setup": () => ok(current),
    "agent.model_lists": () => ok([]),
    "project.setup_preview": ({ draftCommands }) =>
      draftCommands?.includes(rejected)
        ? refuse("invalid", "Use credential names in setup choices.")
        : ok(answer),
  });
  const screen = openSetup(client, project, {
    get: () => stored,
    set: (value) => {
      stored = value;
    },
  });
  await tick();
  expect(screen.now().credentials).toContainEqual(credentials);
  expect(screen.now().needs.some(({ detail }) => detail.includes("owner account"))).toBe(true);
  expect(screen.now().steps.find(({ id }) => id === "notifications")?.state).toBe("Done");
  screen.edit({ install: local, fixTrigger: true });
  expect(screen.now().choices.fixTrigger).toBeUndefined();
  screen.edit({ install: local });
  await tick();
  expect(JSON.parse(stored)).toMatchObject({ edits: { install: local } });
  screen.edit({ install: rejected });
  await tick();
  expect(stored).not.toContain(rejected);
  expect(screen.now().choices.install).toBe(rejected);
  screen.edit({
    checks: Array.from({ length: 12 }, (_, i) => ({ name: `check-${i}`, command: local })),
  });
  screen.addCheck("checks");
  expect(screen.now().choices.checks).toHaveLength(12);
  screen.close();
});

test("setup shows whether push is enabled on the current device", async () => {
  const client = fakeClient({
    "project.setup": () =>
      ok({
        ...inventory,
        needs: [
          {
            part: "browser",
            ready: true,
            detail: "Browser notifications are enabled.",
            where: "Settings",
          },
        ],
      }),
    "agent.model_lists": () => ok([]),
    "notification.status": ({ device }) => ok({ enabled: device === sampleId(11), standby: false }),
  });
  for (const enabled of [true, false]) {
    const device: Device = {
      openLink() {},
      async saveFile() {},
      async copy() {},
      remember: { get: () => undefined, set() {} },
      push: {
        id: () => sampleId(enabled ? 11 : 12),
        blocked: () => undefined,
        subscribed: async () => true,
        askPermission: async () => true,
        subscribe: async () => ({
          endpoint: "https://fcm.googleapis.com/send",
          p256dh: "public",
          auth: "fixture",
        }),
        unsubscribe: async () => {},
      },
    };
    const screen = openSetup(client, project, undefined, device);
    await tick();
    await screen.go("notifications");
    expect(screen.now().browserEnabled).toBe(enabled);
    expect(screen.now().needs.some(({ label }) => label === "Enable this browser")).toBe(!enabled);
    screen.close();
  }
});

function draftStore() {
  let stored = "";
  return {
    get: () => stored,
    set(value: string) {
      stored = value;
    },
  };
}

test("each card names what its pipeline needs", () => {
  for (const { needs } of Object.values(setupWork)) expect(needs).toContain("writing credential");
  expect(setupWork.validate.needs).toContain("two different agents");
  expect(setupWork.validate.needs).toContain("GitHub connection");
});

test("commands that only mention secrets are kept with the draft", async () => {
  const commands = [
    "pytest tests/token tests/api",
    "npm run secret-scan && npm test",
    "NODE_AUTH_TOKEN=$NPM_TOKEN npm test",
    'NODE_AUTH_TOKEN="${NPM_TOKEN}" npm test',
    "npm run test:password -- --ci",
    "npm run test:token:unit",
    "curl http://localhost:3000/health?full=1",
    "git clone https://x-access-token:$TOKEN@github.com/team/site",
    "npm test",
  ];
  const keep = draftStore();
  const client = fakeClient({
    "project.setup": () => ok(inventory),
    "agent.model_lists": () => ok([]),
    "project.setup_preview": () => ok(answer),
  });
  const checks = commands.map((command, i) => ({ name: `check-${i}`, command }));
  for (const install of commands) {
    const screen = openSetup(client, project, keep);
    await tick();
    screen.edit({ install, checks, repository: "https://github.com/team/site#readme" });
    await tick();
    screen.close();
    const reopened = openSetup(client, project, keep);
    await tick();
    expect(reopened.now().choices).toMatchObject({
      install,
      checks,
      repository: "https://github.com/team/site#readme",
    });
    await reopened.go("checks");
    expect(reopened.now().problems).toEqual([]);
    reopened.close();
  }
});

test("a command with a secret is left out of the draft, and setup says so before it goes on", async () => {
  const secrets = [
    "TOKEN=hunter22 npm test",
    "deploy --token hunter22",
    "deploy --password='hunter22'",
    "npm config set //registry.npmjs.org/:_authToken hunter22",
    "curl https://sam:hunter22@example.org",
    "curl https://example.org/?key=hunter22",
    "curl -H 'X-Api-Key: hunter22' https://example.org",
    "curl -H 'X-Api-Key:hunter22' https://example.org",
    "curl -H 'Authorization: Basic hunter22' https://example.org",
    "npm run private hunter22",
  ];
  const client = fakeClient({
    "project.setup": () => ok(inventory),
    "agent.model_lists": () => ok([]),
    "project.setup_preview": ({ draftCommands }) => {
      const at = draftCommands?.findIndex((text) => text.includes("hunter22")) ?? -1;
      return at < 0
        ? ok(answer)
        : refuse("invalid", "Use credential names in setup choices.", {
            field: `draftCommands.${at}`,
          });
    },
  });
  for (const secret of secrets) {
    const keep = draftStore();
    const screen = openSetup(client, project, keep);
    await tick();
    screen.edit({
      install: secret,
      checks: [
        { name: "unit", command: "npm test" },
        { name: "deploy", command: secret },
      ],
    });
    // Only what the server alone can recognise waits for its answer.
    if (secret !== secrets.at(-1)) screen.leave();
    expect(keep.get()).not.toContain("hunter22");
    await tick();
    await tick();
    screen.close();
    expect(keep.get()).not.toContain("hunter22");

    const reopened = openSetup(client, project, keep);
    await tick();
    expect(reopened.now().choices.checks).toEqual([
      { name: "unit", command: "npm test" },
      { name: "deploy", command: "" },
    ]);
    expect(reopened.now().steps.find(({ id }) => id === "checks")?.state).toBe("Missing");
    await reopened.go("summary");
    expect(reopened.now().step).toBe("checks");
    expect(reopened.now().problems[0]).toContain("could not keep every command");
    await reopened.go("summary");
    expect(reopened.now().problems[0]).toContain("Give each check a command");
    reopened.close();
  }
});

test("leaving while the server still looks at a command keeps it, and the answer then decides", async () => {
  for (const secret of [false, true]) {
    const keep = draftStore();
    let release: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = fakeClient({
      "project.setup": () => ok(inventory),
      "agent.model_lists": () => ok([]),
      "project.setup_preview": () =>
        secret
          ? refuse("invalid", "Use credential names in setup choices.", {
              field: "draftCommands.0",
            })
          : ok(answer),
    });
    const call: typeof server.call = async (...asked) => {
      await waiting;
      return server.call(...asked);
    };
    const client = { ...server, call };
    const screen = openSetup(client, project, keep);
    await tick();
    screen.edit({ install: "make ready" });
    expect(keep.get()).not.toContain("make ready");
    screen.close();
    const reopened = openSetup(client, project, keep);
    await tick();
    expect(reopened.now().choices.install).toBe("make ready");
    expect(keep.get()).not.toContain("make ready");
    release?.();
    await tick();
    expect(keep.get().includes("make ready")).toBe(!secret);
    reopened.close();
    expect(keep.get().includes("make ready")).toBe(!secret);
  }
});

test("looking at a new repository puts it on the trusted list first, beside those that are there", async () => {
  const old = "https://github.com/team/old";
  let refuses = true;
  const client = fakeClient({
    "project.setup": () =>
      ok({ ...inventory, options: { ...inventory.options, repositories: [old] } }),
    "agent.model_lists": () => ok([]),
    "project.trusted_repos.get": () => ok({ repos: [old] }),
    "project.trusted_repos.set": () =>
      refuses ? refuse("invalid", "This address can't be used.") : ok({ repos: [old, repository] }),
    "project.setup_look": () => ok({ image: "oven/bun:1" }),
  });
  const screen = openSetup(client, project);
  await tick();
  expect(screen.now().trusted).toBe(false);
  await screen.look();
  expect(screen.now()).toMatchObject({ step: "checks", problems: ["This address can't be used."] });
  expect(client.asked.some(({ action }) => action === "project.setup_look")).toBe(false);
  refuses = false;
  await screen.look();
  expect(
    client.asked.findLast(({ action }) => action === "project.trusted_repos.set")?.input,
  ).toEqual({ project, repos: [old, repository] });
  expect(screen.now().choices.image).toBe("oven/bun:1");
  screen.close();
});

test("a step nobody opened is still to do, one that was skipped is missing", async () => {
  const screen = openSetup(
    fakeClient({ "project.setup": () => ok(inventory), "agent.model_lists": () => ok([]) }),
    project,
  );
  await tick();
  const states = () => screen.now().steps.map(({ state }) => state);
  expect(states()).toEqual(["Now", "To do", "To do", "To do", "To do", "To do"]);
  screen.skip();
  expect(states()).toEqual(["Missing", "Now", "To do", "To do", "To do", "To do"]);
  screen.close();
});
