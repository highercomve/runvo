import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";

test("GitLab setup and held deliveries work with the keyboard at phone and desktop widths", async () => {
  const [project, pipeline, trigger, run, credential] = Array.from({ length: 5 }, () =>
    crypto.randomUUID(),
  );
  const address = `https://hooks.example/hooks/${trigger}`;
  let settings: Record<string, unknown> | undefined;
  let released: unknown;
  const host = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const ok = (value: unknown) => Response.json({ ok: true, value });
      switch (url.pathname) {
        case "/api/system.status":
          return ok({ version: "0.1.0", api: 1, needsSetUp: false, signedIn: true, problems: [] });
        case "/api/person.me":
          return ok({ id: project, name: "Owner", entry: "app", csrf: "csrf" });
        case "/api/project.list":
          return ok([{ id: project, name: "Project", paused: false, running: 0, asks: 0 }]);
        case "/api/pipeline.get":
          return ok({
            id: pipeline,
            project,
            name: "Build",
            on: true,
            version: 1,
            images: [],
            savedInputs: [],
            yaml: `version: 1
name: Build
inputs:
  pull_request: {type: number, required: true}
steps:
  - id: build
    type: script
    image: alpine:3
    run: echo build
`,
          });
        case "/api/pipeline.check":
          return ok({ problems: [] });
        case "/api/connection.list":
          return ok([
            { id: trigger, name: "GitLab work", kind: "gitlab", state: "works", usedBy: [] },
          ]);
        case "/api/trigger.save": {
          const body: { input: { kind: string; settings: Record<string, unknown> } } =
            await request.json();
          expect(body.input.kind).toBe("gitlab");
          const { rotate, ...saved } = body.input.settings;
          settings = saved;
          return ok({
            id: trigger,
            pipeline,
            kind: "gitlab",
            on: true,
            settings,
            credential: rotate ? "the-second-token" : credential,
            address,
            connected: false,
          });
        }
        case "/api/trigger.list":
          return ok({
            items:
              JSON.parse(url.searchParams.get("input") ?? "{}").kind === "gitlab" && settings
                ? [
                    {
                      id: trigger,
                      pipeline,
                      kind: "gitlab",
                      on: true,
                      address,
                      settings,
                      connected: true,
                      calls: [
                        {
                          id: "started",
                          at: Date.now(),
                          event: "Merge request opened",
                          state: "started",
                          run,
                        },
                        {
                          id: "fork",
                          at: Date.now(),
                          event: "Merge request opened",
                          state: "held",
                          reason: "This merge request is from a fork.",
                        },
                        {
                          id: "api-error",
                          at: Date.now(),
                          event: "Comment created",
                          state: "held",
                          canStart: true,
                          reason: "GitLab did not verify the merge request’s commit.",
                        },
                      ],
                    },
                  ]
                : [],
          });
        case "/api/start.release": {
          const body: { input: unknown } = await request.json();
          released = body.input;
          return ok(null);
        }
        case "/api/inbox.list":
          return ok({ items: [] });
        default:
          if (url.pathname.startsWith("/api")) return ok({});
          return new Response(
            Bun.file(
              join(
                import.meta.dir,
                "../dist",
                url.pathname.includes(".") ? url.pathname : "index.html",
              ),
            ),
          );
      }
    },
  });
  const browser = await chromium.launch();
  try {
    for (const width of [360, 1400]) {
      settings = undefined;
      released = undefined;
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(5000);
      await page.goto(`http://127.0.0.1:${host.port}/projects/${project}/pipelines/${pipeline}`, {
        waitUntil: "domcontentloaded",
      });
      const section = page.getByRole("region", { name: "GitLab" });
      await section.getByRole("button", { name: "Add GitLab trigger" }).press("Enter");
      await section.getByLabel("Name", { exact: true }).fill("Build a merge request");
      await section.getByLabel("Project path").fill("group/nested/project");
      await section.getByLabel("GitLab connection").selectOption("GitLab work");
      await section.getByRole("checkbox", { name: "Issues", exact: true }).press("Space");
      await section.getByRole("checkbox", { name: "Comments", exact: true }).press("Space");
      for (const name of ["opened", "updated", "created"])
        expect(await section.getByRole("checkbox", { name, exact: true }).isChecked()).toBe(true);
      for (const name of ["closed", "edited"])
        expect(await section.getByRole("checkbox", { name, exact: true }).isChecked()).toBe(false);
      await section.getByRole("checkbox", { name: "Merge requests", exact: true }).press("Space");
      await section.getByRole("checkbox", { name: "Issues", exact: true }).press("Space");
      expect(await section.getByRole("checkbox", { name: "opened", exact: true }).count()).toBe(0);
      await section.getByLabel("pull_request").selectOption("pr.number");
      await section.getByRole("button", { name: "Save GitLab trigger" }).press("Enter");
      const setup = section.getByRole("status");
      await setup.getByText(address, { exact: true }).waitFor();
      expect(await setup.locator("strong").allTextContents()).toEqual([
        "URL",
        "Secret token",
        "Trigger",
        "SSL verification",
      ]);
      await setup.getByText("Tick Comments, Confidential comments.", { exact: false }).waitFor();
      expect(settings).toMatchObject({
        repository: "group/nested/project",
        filter: { kinds: ["comment"], actions: ["created"] },
        paths: { pull_request: "pr.number" },
      });
      expect(await section.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      await setup.getByRole("button", { name: "Done" }).press("Enter");
      expect(await section.getByText(credential ?? "", { exact: true }).count()).toBe(0);
      await page.reload({ waitUntil: "domcontentloaded" });
      await section.getByText("Connected · group/nested/project").waitFor();
      const events = section.getByRole("list", { name: "Recent GitLab events" });
      expect(await events.getByRole("link", { name: "View run" }).getAttribute("href")).toBe(
        `/runs/${run}`,
      );
      const fork = events
        .getByRole("listitem")
        .filter({ hasText: "This merge request is from a fork." });
      expect(await fork.getByRole("button", { name: "Try again" }).count()).toBe(0);
      await fork.getByRole("button", { name: "Discard held call" }).waitFor();
      const retried = page.waitForResponse((response) =>
        response.url().endsWith("/api/start.release"),
      );
      await events.getByRole("button", { name: "Try again" }).press("Enter");
      await retried;
      expect(released).toEqual({ ids: ["api-error"], start: true });
      await section.getByRole("button", { name: "Make new secret" }).press("Enter");
      await section.getByRole("status").getByText("the-second-token", { exact: true }).waitFor();
      await page.close();
    }
  } finally {
    await browser.close();
    host.stop(true);
  }
}, 20_000);
