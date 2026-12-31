import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { chromium, type Page } from "@playwright/test";
import {
  type SetupChoices,
  type SetupSave,
  type SetupState,
  setupChoices,
  setupEndings,
  setupPipelines,
} from "@runvo/api";
import { id } from "@runvo/core";

setDefaultTimeout(30_000);

const project = id<"project">().parse("01900000-0000-7000-8000-000000000001");
const pipeline = id<"pipeline">().parse("01900000-0000-7000-8000-000000000010");
const validator = id<"pipeline">().parse("01900000-0000-7000-8000-000000000012");
const fixer = id<"pipeline">().parse("01900000-0000-7000-8000-000000000013");
const fixTrigger = id<"trigger">().parse("01900000-0000-7000-8000-000000000014");
const trigger = id<"trigger">().parse("01900000-0000-7000-8000-000000000011");
const path = `/projects/${project}/setup`;
const repository = "https://github.com/team/site";
const address = `https://hooks.example/hooks/${trigger}`;
const waitingForAddress = {
  state: "manual" as const,
  events: ["pull_request"],
  reason: "Give Runvo a public HTTPS webhook address. Set RUNVO_HOOKS_ADDRESS.",
};
const dist = join(import.meta.dir, "../dist");

async function withSetup(
  initial: {
    existing?: boolean;
    missingConnection?: boolean;
    privateRepository?: boolean;
    width?: number;
    dark?: boolean;
    screening?: Promise<void>;
  },
  run: (
    page: Page,
    fixture: {
      origin: string;
      calls: string[];
      submitted: SetupChoices[];
      completeWebhook(): void;
    },
  ) => Promise<void>,
) {
  let made = Boolean(initial.existing || initial.missingConnection);
  let saved = false;
  const submitted: SetupChoices[] = [];
  let settings: SetupChoices = { validationTrigger: true, fixTrigger: true };
  const ids = { build: pipeline, validate: validator, fix: fixer };
  let trusted = made && !initial.privateRepository;
  let connected = !initial.missingConnection;
  let finalHook = false;
  let stream: ReadableStreamDefaultController<string> | undefined;
  let number = 0;
  const calls: string[] = [];
  const tell = (what: string) => {
    const n = ++number;
    stream?.enqueue(`id: ${n}\ndata: ${JSON.stringify({ number: n, is: "changed", what })}\n\n`);
  };

  const current = () =>
    ({
      choices: {
        ...(trusted && { repository }),
        ...(connected && { connection: "GitHub" }),
        credentials: { kind: "secret", name: "GITHUB_TOKEN" },
        baseBranch: "main",
        image: "node:24",
        modelList: "building",
        pipelines: ["build", "validate", "fix"],
        ...settings,
        notifications: { browser: ["failed"], telegram: [], ...settings.notifications },
      },
      options: {
        repositories: trusted ? [repository] : [],
        connections: connected ? [{ name: "GitHub", address: "https://github.com" }] : [],
        credentials: [{ kind: "secret", name: "GITHUB_TOKEN" }],
        modelLists: ["building"],
        endings: setupEndings,
      },
      needs: [
        {
          part: "connection",
          ready: connected,
          detail: "Add an active GitHub connection for this repository.",
          where: "Settings",
        },
        {
          part: "credentials",
          ready: trusted,
          detail: "Choose the GitHub owner’s writing credential.",
          where: "Settings",
        },
      ],
      notificationsConfigured: Boolean(initial.existing || settings.notifications),
      pipelines: Object.fromEntries(
        setupPipelines
          .filter(
            (role) =>
              (saved || initial.existing) && (settings.pipelines ?? setupPipelines).includes(role),
          )
          .map((role) => [
            role,
            { id: ids[role], on: true, edited: role === "build" && Boolean(initial.existing) },
          ]),
      ),
      triggers:
        saved || initial.existing
          ? {
              validationTrigger: {
                id: trigger,
                on: Boolean(settings.validationTrigger),
                settings: {},
              },
              fixTrigger: { id: fixTrigger, on: Boolean(settings.fixTrigger), settings: {} },
            }
          : {},
      ...((saved || initial.existing) &&
        settings.validationTrigger && {
          webhook: initial.existing
            ? waitingForAddress
            : finalHook
              ? {
                  state: "manual",
                  address,
                  events: ["pull_request"],
                  reason: "The GitHub connection needs Webhooks write permission.",
                }
              : { state: "pending", address, events: ["pull_request"] },
        }),
      provider: "GitHub pull requests. GitLab merge requests are not supported.",
    }) satisfies SetupState;

  const report = (input: SetupChoices): SetupSave => {
    const choices = { ...current().choices, ...input };
    const parts = choices.pipelines ?? [];
    const verified = Boolean(
      choices.repository && (trusted || (!initial.privateRepository && connected)),
    );
    const validationOn = Boolean(choices.validationTrigger && parts.includes("validate"));
    const fixOn = Boolean(
      choices.fixTrigger && parts.includes("fix") && parts.includes("validate"),
    );
    const status = saved || initial.existing ? "unchanged" : "made";
    const changes: SetupSave["changes"] = [
      verified
        ? { part: "repository", status: trusted ? "unchanged" : "made" }
        : {
            part: "repository",
            status: "skipped",
            reason: "GitHub did not verify the repository.",
          },
      ...setupPipelines.map((part): SetupSave["changes"][number] => {
        if (!parts.includes(part)) return { part, status: "skipped", reason: "Left out of setup." };
        if (!verified)
          return {
            part,
            status: "skipped",
            reason: "Verify a GitHub repository first.",
            field: "repository",
          };
        if (part === "build" && initial.existing)
          return {
            part,
            status: "skipped",
            id: pipeline,
            reason: "This pipeline was edited by hand.",
          };
        return { part, status, id: ids[part] };
      }),
      { part: "validationTrigger", status: validationOn && verified ? status : "skipped" },
      { part: "fixTrigger", status: fixOn && verified ? status : "skipped" },
      { part: "browser", status: input.notifications?.browser ? "made" : "unchanged" },
      {
        part: "webhook",
        status: !validationOn || !verified || initial.existing ? "skipped" : status,
      },
    ];
    const webhook = current().webhook ?? { state: "pending" as const, events: ["pull_request"] };
    return {
      choices,
      changes,
      pipelines: Object.fromEntries(
        parts.map((part) => [
          part,
          {
            yaml: part === "build" ? "name: Proposed builder" : `name: ${part}`,
            ...(part === "build" && initial.existing && { existingYaml: "name: My builder" }),
          },
        ]),
      ),
      triggers: [
        { part: "validationTrigger", pipeline: "validate", on: validationOn, settings: {} },
        {
          part: "fixTrigger",
          pipeline: "fix",
          on: fixOn,
          settings: {},
          sourcePipeline: "validate",
        },
      ],
      permissions: ["GitHub connection: Webhooks write"],
      ...(validationOn && verified && { webhook }),
    };
  };

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/live") {
        return new Response(
          new ReadableStream<string>({
            start(controller) {
              stream = controller;
              controller.enqueue(": ready\n\n");
            },
            cancel() {
              stream = undefined;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (pathname.startsWith("/api/")) {
        const action = pathname.slice(5);
        calls.push(action);
        const ok = (value: unknown) => Response.json({ ok: true, value });
        const row = { id: project, name: "Website", paused: false, running: 0, asks: 0 };
        switch (action) {
          case "system.status":
            return ok({
              version: "0.1.0",
              api: 1,
              signedIn: true,
              recoveryConfirmed: true,
              problems: [],
            });
          case "system.settings":
            return ok({});
          case "person.me":
            return ok({ id: project, name: "Sam", entry: "app", csrf: "csrf" });
          case "project.list":
            return ok(made ? [row] : []);
          case "project.save":
            made = true;
            tell("projects");
            return ok(row);
          case "project.setup":
            return ok(current());
          case "project.trusted_repos.get":
            return ok({ repos: trusted ? [repository] : [] });
          case "project.trusted_repos.set":
            trusted = true;
            tell("projects");
            return ok({ repos: [repository] });
          case "notification.webhook_list":
            return ok({ addresses: [], pipelines: [], standby: false });
          case "project.setup_look":
            if (!trusted)
              return Response.json(
                {
                  ok: false,
                  problems: [
                    {
                      code: "not_allowed",
                      text: "Add this GitHub repository to the trusted list first.",
                    },
                  ],
                },
                { status: 403 },
              );
            return ok({ install: "npm ci", checks: [{ name: "test", command: "npm test" }] });
          case "project.setup_preview": {
            const { input } = await request.json();
            if (input.draftCommands) await initial.screening;
            return ok(report(setupChoices.parse(input.choices)));
          }
          case "project.setup_save": {
            const choices = setupChoices.parse((await request.json()).input.choices);
            submitted.push(choices);
            const result = report(choices);
            if (
              result.changes.some(
                ({ part, status }) => part === "repository" && status !== "skipped",
              )
            ) {
              trusted = true;
              saved = true;
              settings = { ...settings, ...choices };
              if (result.webhook && !initial.existing) result.webhook = current().webhook;
            }
            tell("pipelines");
            tell("triggers");
            return ok(result);
          }
          case "agent.list":
          case "secret.list":
            return ok([]);
          case "agent.model_lists":
            return ok([
              {
                name: "building",
                levels: [
                  [
                    { agent: "claude", model: "sonnet" },
                    { agent: "codex", model: "gpt" },
                  ],
                ],
              },
            ]);
          case "connection.save":
            connected = true;
            tell("connections");
            return ok({});
          case "connection.list":
            return ok([]);
          default:
            return ok({ items: [] });
        }
      }
      const file = Bun.file(join(dist, pathname));
      if (pathname !== "/" && (await file.exists())) return new Response(file);
      return new Response(Bun.file(join(dist, "index.html")));
    },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: initial.width ?? 1400, height: 850 },
      colorScheme: initial.dark ? "dark" : "light",
    });
    page.setDefaultTimeout(6000);
    await run(page, {
      origin: server.url.origin,
      calls,
      submitted,
      completeWebhook() {
        finalHook = true;
        tell("triggers");
      },
    });
  } finally {
    await browser.close();
    server.stop(true);
  }
}

function chooseStep(page: Page, name: string) {
  return page
    .getByRole("navigation", { name: "Setup steps" })
    .getByRole("button", { name: new RegExp(name) });
}

test("a new project goes through all six steps and follows a pending webhook", async () => {
  await withSetup({}, async (page, { origin, calls, submitted, completeWebhook }) => {
    await page.goto(origin);
    await page.getByLabel("First project name").fill("Website");
    await page.getByRole("button", { name: "Create project", exact: true }).click();
    await page.waitForURL(`**${path}`, { timeout: 5000 });
    await page.getByRole("heading", { name: "Set up Website" }).waitFor();
    await page.getByLabel("Repository address", { exact: true }).fill(repository);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    expect(
      await page
        .getByRole("switch", { name: "Merge by itself when everything is proved" })
        .isChecked(),
    ).toBe(false);
    await page.getByRole("switch", { name: "Let agents try the app before a merge" }).click();
    await page.getByLabel("Command to start the app").fill("npm run serve");
    await page.getByLabel("App address inside the step").fill("http://localhost:4173");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    expect(calls).not.toContain("project.setup_look");
    const list = page.getByRole("navigation", { name: "Setup steps" });
    expect(await list.getByRole("button").allTextContents()).toEqual([
      "RepositoryDone",
      "WorkDone",
      "ChecksNow",
      "ModelsDone",
      "NotificationsTo do",
      "SummaryTo do",
    ]);
    // It fades in.
    await page.waitForFunction(() => {
      const [now, other] = ['[aria-current="step"]', ":not([aria-current])"].map((which) =>
        document.querySelector(`nav[aria-label="Setup steps"] button${which}`),
      );
      return (
        now &&
        other &&
        getComputedStyle(now).backgroundColor !== getComputedStyle(other).backgroundColor
      );
    });
    await page.getByRole("button", { name: "Trust this repository and look" }).click();
    await page.getByRole("button", { name: "Look at the repository" }).waitFor();
    await page.getByText("Runvo could not tell which image to use.").waitFor();
    await page.getByLabel("Image", { exact: true }).fill("node:24");
    await page.getByLabel("Check 1 name").fill("unit-tests");
    await page.getByRole("button", { name: "Add a check" }).click();
    await page.getByLabel("Check 2 command").fill("npm run lint");
    await page.getByRole("button", { name: "Remove check 2" }).click();
    expect(await page.getByLabel("Check 1 name").inputValue()).toBe("unit-tests");
    expect(await page.getByLabel("Install command").inputValue()).toBe("npm ci");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByText("sonnet", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByRole("group", { name: "This browser" }).getByText("Failed").click();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByRole("heading", { name: "Permissions" }).waitFor();
    expect(await page.getByText("Webhook pending", { exact: true }).count()).toBe(0);
    await page.getByRole("button", { name: "Set up", exact: true }).click();
    await page.getByRole("button", { name: "Set up again", exact: true }).waitFor();
    await page.getByText("Webhook pending", { exact: true }).waitFor();
    expect(submitted[0]).toMatchObject({
      browserTry: true,
      browserStart: "npm run serve",
      browserAddress: "http://localhost:4173",
      notifications: { browser: [] },
      checks: [{ name: "unit-tests", command: "npm test" }],
    });
    expect(
      await page.getByRole("link", { name: "Start checks on pull requests" }).getAttribute("href"),
    ).toContain(`#trigger-${trigger}`);
    await page.getByRole("link", { name: "Check pull requests", exact: true }).waitFor();
    await page.getByRole("link", { name: "Fix what the check found", exact: true }).waitFor();
    expect(
      await page
        .getByRole("link", { name: "Start fixes after a failed check" })
        .getAttribute("href"),
    ).toContain(`#trigger-${fixTrigger}`);
    await page.reload();
    await page.getByText("Webhook pending", { exact: true }).waitFor();
    completeWebhook();
    await page.getByText("Set up the webhook by hand", { exact: true }).waitFor();
    await page.getByText(address, { exact: true }).waitFor();
    await page.getByText("Pull requests", { exact: true }).waitFor();
    await page
      .getByText("The GitHub connection needs Webhooks write permission.", { exact: true })
      .waitFor();
    expect(
      await page.getByRole("link", { name: "Make a webhook secret in Runvo" }).getAttribute("href"),
    ).toContain(`#trigger-${trigger}`);
  });
});

test("skip, visit settings and return, reload, and use the step list by keyboard at 360px", async () => {
  await withSetup({ missingConnection: true, width: 360, dark: true }, async (page, { origin }) => {
    await page.goto(origin + path);
    const branch = page.getByLabel("Base branch");
    await branch.fill("release/stable", { timeout: 5000 });
    const skip = page.getByRole("button", { name: "Skip for now" });
    await skip.focus();
    await page.keyboard.press("Enter");
    expect(await page.locator(":focus").textContent()).toBe("What should Runvo do?");
    await chooseStep(page, "Repository").focus();
    await page.keyboard.press("Enter");
    expect(await page.locator(":focus").textContent()).toBe("Which repository?");
    await page.getByRole("link", { name: "Add a GitHub connection" }).click();
    await page.locator("#connection-name").fill("GitHub");
    await page.locator("#connection-token").fill("fixture");
    await page.getByRole("button", { name: "Save connection" }).click();
    await page.getByText("Connection saved.", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Back to project setup" }).click();
    await page.reload();
    expect(await branch.inputValue()).toBe("release/stable");
    expect(await page.getByLabel("GitHub connection", { exact: true }).inputValue()).toBe("GitHub");
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain("fixture");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  });
});

test("commands survive a link, leaving and a reload, also while the server still looks at them", async () => {
  let release: (() => void) | undefined;
  const screening = new Promise<void>((resolve) => {
    release = resolve;
  });
  await withSetup({ existing: true, screening }, async (page, { origin }) => {
    const install = page.getByLabel("Install command");
    const command = page.getByLabel("Check 1 command");
    const kept = async () => {
      expect(await install.inputValue()).toBe("NODE_AUTH_TOKEN=$NPM_TOKEN npm ci");
      expect(await command.inputValue()).toBe("pytest tests/token tests/api");
    };
    await page.goto(origin + path);
    await chooseStep(page, "Checks").click();
    await install.fill("NODE_AUTH_TOKEN=$NPM_TOKEN npm ci");
    await page.getByRole("button", { name: "Add a check" }).click();
    await page.getByLabel("Check 1 name").fill("unit");
    await command.fill("pytest tests/token tests/api");
    const roundTrips = async () => {
      await page.reload();
      await kept();
      await chooseStep(page, "Models").click();
      await page.getByRole("link", { name: "Change or make a model list" }).click();
      await page.getByRole("link", { name: "Back to project setup" }).click();
      await chooseStep(page, "Checks").click();
      await kept();
      await page.getByRole("link", { name: "Back to project" }).click();
      await page.getByRole("link", { name: "Set up", exact: true }).click();
      await kept();
    };
    await roundTrips();
    release?.();
    await roundTrips();
    expect(await page.getByRole("alert").count()).toBe(0);
  });
});

test("the full proposed text and hand-edited pipeline are shown together", async () => {
  await withSetup({ existing: true, width: 360 }, async (page, { origin, submitted }) => {
    await page.goto(origin + path);
    await chooseStep(page, "Summary").click({ timeout: 5000 });
    await page.getByText("This pipeline was edited by hand.", { exact: true }).waitFor();
    await page.getByText("Show pipeline text · Build features", { exact: true }).click();
    await page.getByText("name: My builder", { exact: true }).waitFor();
    await page.getByText("name: Proposed builder", { exact: true }).waitFor();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await page.getByText("Waiting for a public webhook address", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Set up", exact: true }).click();
    await page.getByRole("link", { name: "Build features" }).waitFor();
    await page.getByText("Everything is unchanged.", { exact: true }).waitFor();
    expect(submitted).toEqual([{}]);
    await page.getByRole("button", { name: "Set up again", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector("button[disabled].btn-primary"));
    expect(submitted).toEqual([{}, {}]);
    await page.getByText("This pipeline was edited by hand.", { exact: true }).waitFor();
  });
});

test("an unverified address survives a partial save and reload", async () => {
  await withSetup(
    { privateRepository: true, missingConnection: true },
    async (page, { origin, submitted }) => {
      await page.goto(origin + path);
      const input = page.getByLabel("Repository address", { exact: true });
      await input.fill(repository);
      await chooseStep(page, "Summary").click();
      await page
        .getByRole("alert")
        .getByText("GitHub did not verify the repository.", { exact: true })
        .waitFor();
      await chooseStep(page, "Summary").click();
      await page.getByRole("button", { name: "Set up", exact: true }).click();
      await page.getByRole("button", { name: "Set up again", exact: true }).waitFor();
      expect(submitted).toEqual([{ repository }]);
      await chooseStep(page, "Repository").click();
      await page.reload();
      expect(await input.inputValue()).toBe(repository);
    },
  );
});

test("an invalid setup URL shows a project message", async () => {
  await withSetup({}, async (page, { origin }) => {
    await page.goto(origin + "/projects/invalid/setup");
    await page.getByText("There is no such project.", { exact: true }).waitFor();
  });
});
