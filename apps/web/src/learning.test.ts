import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { inputs } from "@runvo/api";
import { id, type LearningView } from "@runvo/core";

const project = id<"project">().parse("01900000-0000-7000-8000-000000000110");
const execution = id<"execution">().parse("01900000-0000-7000-8000-000000000111");
const run = id<"run">().parse("01900000-0000-7000-8000-000000000112");
const owner = id<"user">().parse("01900000-0000-7000-8000-000000000113");
const at = Date.UTC(2027, 0, 1, 14);

const suggestions = ["Use the cache", "Use isolated tests"].map((title, index) => ({
  id: id<"knowledge">().parse(`01900000-0000-7000-8000-00000000011${index + 4}`),
  title,
}));

test.each([360, 1400])(
  "learning settings, log and one Inbox bundle at %i px with the keyboard",
  async (width) => {
    const browser = await chromium.launch();
    const streams = new Set<ReadableStreamDefaultController<string>>();
    let number = 0;
    const changed = () => {
      number++;
      for (const stream of streams)
        stream.enqueue(
          `id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what: "knowledge" })}\n\n`,
        );
    };
    const learning: LearningView = {
      defaultList: "Review",
      settings: { on: false, choice: { kind: "default" }, time: "09:00", zone: "UTC" },
    };
    const reply = (value: unknown) => Response.json({ ok: true, value });
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url);
        switch (url.pathname) {
          case "/api/live": {
            let line: ReadableStreamDefaultController<string>;
            return new Response(
              new ReadableStream<string>({
                start(controller) {
                  line = controller;
                  streams.add(controller);
                  controller.enqueue(
                    `id: ${number}\ndata: ${JSON.stringify({ number, is: "start_over" })}\n\n`,
                  );
                },
                cancel() {
                  streams.delete(line);
                },
              }).pipeThrough(new TextEncoderStream()),
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          case "/api/system.status":
            return reply({
              version: "0.1.0",
              api: 1,
              needsSetUp: false,
              signedIn: true,
              problems: [],
              recoveryConfirmed: true,
            });
          case "/api/person.me":
            return reply({ id: owner, name: "Owner", entry: "app", csrf: "fixture" });
          case "/api/project.list":
            return reply([{ id: project, name: "Site", running: 0, asks: 0, paused: false }]);
          case "/api/inbox.list":
            return reply({ items: [] });
          case "/api/pipeline.proposals":
            return reply({ items: [], openCount: 0 });
          case "/api/notification.status":
            return reply({ enabled: false, standby: false });
          case "/api/agent.list":
          case "/api/agent.saved":
            return reply([]);
          case "/api/agent.model_lists":
            return reply(
              ["Zulu", "Review"].map((name) => ({
                name,
                version: 1,
                levels: [[{ agent: "claude", model: "best" }]],
              })),
            );
          case "/api/knowledge.learning":
            return reply(learning);
          case "/api/knowledge.learning_save": {
            const change = inputs["knowledge.learning_save"].parse((await request.json()).input);
            expect(change.project).toBe(project);
            learning.settings = change.settings;
            changed();
            return reply(null);
          }
          case "/api/knowledge.learning_start":
            expect(inputs["knowledge.learning_start"].parse((await request.json()).input)).toEqual({
              project,
            });
            learning.last = { id: execution, at, state: "done", runs: 2, suggestions };
            changed();
            return reply(null);
          case "/api/knowledge.learning_log":
            return reply({
              result: learning.last,
              zone: learning.settings.zone,
              log: [
                { position: 0, at, stream: "out", text: "Reading ", lineEnd: false },
                { position: 1, at, stream: "out", text: "the evidence." },
              ],
            });
          case "/api/knowledge.search": {
            const query = inputs["knowledge.search"].parse(
              JSON.parse(url.searchParams.get("input") ?? "{}"),
            );
            return reply({
              topics: [],
              items:
                query.state === "suggested" && learning.last
                  ? suggestions.map((entry) => ({
                      ...entry,
                      project,
                      version: 1,
                      kind: "lesson",
                      state: "suggested",
                      body: "Do this for every build.",
                      appliesWhen: "When building.",
                      learning: { id: execution, runs: 2 },
                      sources: [{ kind: "run", ref: run }],
                    }))
                  : [],
            });
          }
        }
        if (url.pathname.startsWith("/api/")) return new Response(null, { status: 404 });
        const file = Bun.file(
          join(
            import.meta.dir,
            "../dist",
            url.pathname.startsWith("/assets/") ? url.pathname : "index.html",
          ),
        );
        return new Response(file, { headers: { "content-type": file.type } });
      },
    });
    try {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        locale: "en-US",
        timezoneId: "UTC",
      });
      page.setDefaultTimeout(8000);
      const fits = () =>
        page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      await page.goto(new URL(`/projects/${project}/knowledge`, server.url).href);
      const card = page.getByRole("region", { name: "Learn from runs" });
      const toggle = card.getByRole("checkbox", { name: "Enable daily learning" });
      expect(await toggle.isChecked()).toBe(false);
      const now = card.getByRole("button", { name: "Learn now" });
      expect(await now.isEnabled()).toBe(false);
      await toggle.press("Space");
      const learner = card.getByRole("combobox", { name: "Learner" });
      await learner
        .getByRole("option", { name: "Default model list (Review)" })
        .waitFor({ state: "attached" });
      await learner.press("End");
      await card.getByLabel("Time zone").fill("America/New_York");
      await card.getByLabel("Time of day").fill("09:15");
      await card.getByRole("button", { name: "Save learning settings" }).press("Enter");
      await now.and(page.locator(":enabled")).waitFor();
      await now.press("Enter");
      await card.getByText("Read 2 runs.").waitFor();
      expect(learning.settings).toMatchObject({
        on: true,
        time: "09:15",
        zone: "America/New_York",
        choice: { kind: "list", name: "Review" },
      });
      const finish = new Intl.DateTimeFormat("en-US", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: learning.settings.zone,
      }).format(at);
      await card.getByText(`${finish} · Finished learning`).waitFor();
      await card.getByText("Use the cache", { exact: true }).waitFor();
      expect(await fits()).toBe(true);
      await card.getByRole("button", { name: "Open learning log" }).press("Enter");
      await page.getByRole("heading", { name: "Learning log" }).waitFor();
      await page
        .getByRole("list", { name: "Log lines", exact: true })
        .getByRole("listitem")
        .getByText("Reading the evidence.", { exact: true })
        .waitFor();
      await page.getByText(`${finish} · Finished learning`).waitFor();
      expect(await fits()).toBe(true);
      await page.goto(new URL("/inbox", server.url).href);
      const bundle = page.getByRole("region", { name: "From learning" });
      await bundle.getByText("Read 2 runs in Project Site.").waitFor();
      expect(await bundle.getByRole("article").count()).toBe(2);
      await bundle.getByText("Read 2 runs in Project Site.").waitFor();
      expect(await bundle.getByRole("button", { name: /Open run/ }).count()).toBe(2);
      expect(await fits()).toBe(true);
      learning.lastRun = learning.last;
      learning.lastRunAt = at;
      learning.last = {
        at: at + 24 * 3_600_000,
        state: "skipped",
        runs: 0,
        suggestions: [],
        reason: "There are no new trusted runs or reviews to read.",
      };
      await page.goto(new URL(`/projects/${project}/knowledge`, server.url).href);
      await card.getByText(`Last learning run ${finish}`, { exact: true }).waitFor();
      await card
        .getByText("There are no new trusted runs or reviews to read.", { exact: true })
        .waitFor();
      expect(await card.getByText("Read 2 runs.", { exact: true }).count()).toBe(1);
      expect(
        await card
          .getByRole("list", { name: "Suggestions" })
          .getByRole("listitem")
          .allTextContents(),
      ).toEqual(suggestions.map(({ title }) => title));
      expect(await toggle.isChecked()).toBe(true);
      await toggle.press("Space");
      const save = card.getByRole("button", { name: "Save learning settings" });
      const saved = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/knowledge.learning_save",
      );
      await save.press("Enter");
      expect((await saved).ok()).toBe(true);
      await page.reload();
      await toggle.waitFor();
      expect(await toggle.isChecked()).toBe(false);
      expect(await now.isEnabled()).toBe(false);
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  30_000,
);
