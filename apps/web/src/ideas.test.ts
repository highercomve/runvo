import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { inputs, type Operations } from "@runvo/api";
import { type Idea, id, type MemoryDetail } from "@runvo/core";
import { fakeClock } from "@runvo/fakes";

const project = id<"project">().parse("01900000-0000-7000-8000-000000000100");
const pipeline = id<"pipeline">().parse("01900000-0000-7000-8000-000000000101");
const run = id<"run">().parse("01900000-0000-7000-8000-000000000102");
const entry = id<"knowledge">().parse("01900000-0000-7000-8000-000000000103");
const owner = id<"user">().parse("01900000-0000-7000-8000-000000000104");
const other = id<"knowledge">().parse("01900000-0000-7000-8000-000000000105");

test.each([360, 1400])(
  "Ideas can be reviewed and built with the keyboard at %i px",
  async (width) => {
    const browser = await chromium.launch();
    const clock = fakeClock();
    const scope = width === 360 ? project : null;
    const knowledge = scope ? `/projects/${scope}/knowledge` : "/agents/knowledge";
    const ideas = scope ? `/projects/${scope}/ideas` : "/agents/ideas";
    const started: Operations["knowledge.idea_start"]["in"][] = [];
    const streams = new Set<ReadableStreamDefaultController<string>>();
    let number = 0;
    let finished = false;
    const long = width === 360;
    const polled = Promise.withResolvers<void>();
    let item: Idea = {
      id: entry,
      project: scope,
      kind: "idea",
      column: "suggested",
      state: "suggested",
      version: 1,
      title: "Cache packages",
      body: "Keep the package cache.",
      appliesWhen: "When building",
      suggestionReason: "Every run downloads the same packages.",
      runs: [],
    };
    let answers: MemoryDetail["ideaAnswers"] = [];
    const out = (value: unknown) => Response.json({ ok: true, value });
    function changed(what: "knowledge" | "triggers" = "knowledge") {
      number++;
      for (const send of streams)
        send.enqueue(`id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what })}\n\n`);
    }
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url);
        switch (url.pathname) {
          case "/api/live": {
            let controller: ReadableStreamDefaultController<string>;
            const stream = new ReadableStream<string>({
              start(send) {
                controller = send;
                streams.add(send);
                send.enqueue(
                  `id: ${number}\ndata: ${JSON.stringify({ number, is: "start_over" })}\n\n`,
                );
              },
              cancel() {
                streams.delete(controller);
              },
            });
            return new Response(stream.pipeThrough(new TextEncoderStream()), {
              headers: { "content-type": "text/event-stream" },
            });
          }
          case "/api/system.status":
            return out({
              version: "0.1.0",
              api: 1,
              needsSetUp: false,
              signedIn: true,
              problems: [],
              recoveryConfirmed: true,
            });
          case "/api/person.me":
            return out({ id: owner, name: "Sam", entry: "app", csrf: "fixture" });
          case "/api/project.list":
            return out([{ id: project, name: "Site", running: 0, asks: 0, paused: false }]);
          case "/api/knowledge.search":
            return out({ items: [], topics: [] });
          case "/api/knowledge.ideas":
            expect(
              inputs["knowledge.ideas"].parse(JSON.parse(url.searchParams.get("input") ?? "{}")),
            ).toEqual({ project: scope });
            return out([item]);
          case "/api/knowledge.get":
            return out({
              ...item,
              sources: [
                {
                  id: "source",
                  kind: "link",
                  ref: "https://example.com/cache",
                  seenAt: clock.now(),
                },
              ],
              links: [],
              uses: [],
              decisions: [],
              versions: [],
              ideaAnswers: answers,
            });
          case "/api/knowledge.decide": {
            const decision = item.id === other ? "reject" : "approve";
            expect(inputs["knowledge.decide"].parse((await request.json()).input)).toEqual({
              items: [{ id: item.id, version: 1 }],
              decision,
            });
            item =
              decision === "approve"
                ? { ...item, state: "in_use", column: "approved" }
                : { ...item, state: "rejected", column: "rejected" };
            changed();
            return out(null);
          }
          case "/api/pipeline.list":
            expect(
              inputs["pipeline.list"].parse(JSON.parse(url.searchParams.get("input") ?? "{}")),
            ).toEqual({ project });
            return out({
              items: [
                { id: pipeline, project, name: "Build", version: 1, images: [], savedInputs: [] },
              ],
            });
          case "/api/pipeline.get":
            return out({
              id: pipeline,
              project,
              version: 1,
              yaml: "version: 1\nname: Build\ninputs: {title: {type: string}, text: {type: string}}\nsteps: [{id: build, type: script, image: 'alpine:3', run: echo}]",
            });
          case "/api/start.waiting":
            return out({
              items: [],
              recent: finished
                ? [
                    {
                      id: "idea-check",
                      name: "Build",
                      project,
                      pipeline,
                      at: Date.now(),
                      run,
                      expiresAt: Date.now() + 300_000,
                    },
                  ]
                : [],
            });
          case "/api/start.get":
            polled.resolve();
            return out(finished ? { state: "started", run } : { state: "checking" });
          case "/api/knowledge.idea_start": {
            const input = inputs["knowledge.idea_start"].parse((await request.json()).input);
            if (input.confirmWaiting === false)
              return Response.json(
                {
                  ok: false,
                  problems: [
                    { code: "matching_start", text: "A start with the same inputs is waiting." },
                  ],
                },
                { status: 409 },
              );
            started.push(input);
            item = {
              ...item,
              column: "building",
              runs: [
                {
                  id: run,
                  state: "running",
                  removed: true,
                  changes: [
                    { url: "https://github.com/runvo/runvo/pull/5", merged: true },
                    { url: "javascript:alert(1)", merged: false },
                  ],
                },
              ],
            };
            changed();
            return out(long ? { checking: "idea-check" } : { run });
          }
          case "/api/knowledge.idea_done": {
            const { done } = inputs["knowledge.idea_done"].parse((await request.json()).input);
            item = {
              ...item,
              column: done ? "done" : "building",
              doneAt: done ? clock.now() : undefined,
            };
            changed();
            return out(null);
          }
          case "/api/knowledge.idea_compare": {
            const query = inputs["knowledge.idea_compare"].parse(
              JSON.parse(url.searchParams.get("input") ?? "{}"),
            );
            expect(query).toEqual({ id: entry, pipeline, days: 7 });
            return out({
              before: { runs: 4, succeeded: 3, medianMs: 120_000, neededPerson: 2 },
              after: { runs: 5, succeeded: 5, medianMs: 90_000, neededPerson: 1 },
              enough: false,
              comparedMs: 2 * 86_400_000,
            });
          }
          case "/api/knowledge.idea_answer": {
            const { verdict, sentence } = inputs["knowledge.idea_answer"].parse(
              (await request.json()).input,
            );
            answers = [{ id: clock.newId(), version: 1, verdict, sentence, at: clock.now() }];
            changed();
            return out(null);
          }
          case "/api/notification.status":
            return out({ enabled: false, standby: false });
          case "/api/inbox.list":
            return out({ items: [] });
          case "/api/pipeline.proposals":
            return out({ items: [], openCount: 0 });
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
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      page.setDefaultTimeout(8000);
      await page.goto(new URL(knowledge, server.url).href);
      await page.getByRole("button", { name: "Ideas", exact: true }).press("Enter");
      await page.getByRole("heading", { name: "Ideas", exact: true }).waitFor();
      const headings = page
        .getByRole("region", { name: "Ideas board" })
        .getByRole("heading", { level: 2 });
      await headings.last().waitFor();
      expect(await headings.allTextContents()).toEqual([
        "Suggested",
        "Approved",
        "Being built",
        "Done",
        "Rejected",
      ]);
      const first = await headings.first().boundingBox();
      const last = await headings.last().boundingBox();
      expect(width === 360 ? first?.x === last?.x : first?.y === last?.y).toBe(true);
      await page
        .getByRole("region", { name: "Suggested" })
        .getByRole("button", { name: "Cache packages" })
        .press("Enter");
      const detail = page.getByRole("region", { name: "Idea details" });
      await detail.getByText("Suggested because Every run downloads the same packages.").waitFor();
      expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Cache packages");
      await detail.getByRole("link", { name: "https://example.com/cache" }).waitFor();
      await detail.getByRole("button", { name: "Approve", exact: true }).press("Enter");
      await page
        .getByRole("region", { name: "Approved" })
        .getByRole("button", { name: "Cache packages" })
        .waitFor();
      await detail.locator("h2:focus").waitFor();
      await detail.getByRole("button", { name: "Start a pipeline with this" }).press("Enter");
      if (!scope) await detail.getByLabel("Project", { exact: true }).selectOption(project);
      await detail.getByLabel("Pipeline", { exact: true }).selectOption(pipeline);
      await detail.getByRole("button", { name: "Start run", exact: true }).waitFor();
      expect(await detail.getByLabel(/^title\b/).inputValue()).toBe("Cache packages");
      expect(await detail.getByLabel(/^text\b/).inputValue()).toBe("Keep the package cache.");
      await detail.getByLabel(/^title\b/).fill("Build with cache");
      expect(started).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      if (long) await page.clock.install();
      const warning = page.waitForEvent("dialog");
      const tap = detail.getByRole("button", { name: "Start run", exact: true }).press("Enter");
      const dialog = await warning;
      expect(dialog.message()).toContain("same inputs");
      await dialog.accept();
      await tap;
      if (long) {
        await polled.promise;
        await page.clock.fastForward(31_000);
        finished = true;
        changed("triggers");
        await page.clock.fastForward(2_000);
        const link = detail.getByRole("link", { name: "Open run" });
        await link.waitFor({ timeout: 3000 });
        expect(await link.getAttribute("href")).toBe(`/runs/${run}`);
        expect(new URL(page.url()).pathname).toBe(ideas);
      } else await page.waitForURL(`**/runs/${run}`);
      expect(started).toEqual([
        {
          id: entry,
          pipeline,
          version: 1,
          confirmWaiting: true,
          inputs: { title: "Build with cache", text: "Keep the package cache." },
        },
      ]);

      await page.goto(new URL(`${ideas}?idea=${entry}`, server.url).href);
      await detail.getByText("This run was removed.").waitFor();
      await detail.getByText(/The connected request was merged/).waitFor();
      expect(await detail.locator('a[href^="javascript:"]').count()).toBe(0);
      await detail.getByRole("button", { name: "Mark done" }).press("Enter");
      const impact = detail.getByRole("region", { name: "Did it help?" });
      await impact.waitFor();
      await detail.locator("h2:focus").waitFor();
      if (!scope) await impact.getByLabel("Project", { exact: true }).selectOption(project);
      await impact.getByLabel("Pipeline", { exact: true }).selectOption(pipeline);
      await impact.getByText(/Too few runs/).waitFor();
      await impact.getByText(/Both sides cover the time elapsed/).waitFor();
      expect(await impact.getByRole("row", { name: /Succeeded/ }).innerText()).toContain("75%");
      await impact.getByLabel("Your answer").selectOption("not_sure");
      await impact.getByLabel("One sentence").fill("We need some more runs.");
      await impact.getByRole("button", { name: "Save answer" }).press("Enter");
      await detail.getByText(/Not sure.*We need some more runs/).waitFor();
      await detail.getByRole("button", { name: "Take back Done" }).press("Enter");
      await page
        .getByRole("region", { name: "Being built" })
        .getByRole("button", { name: "Cache packages" })
        .waitFor();
      await detail.getByRole("button", { name: "Mark done" }).waitFor();
      await detail.locator("h2:focus").waitFor();
      await detail.getByRole("button", { name: "Close" }).press("Enter");
      expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Cache packages");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

      item = {
        ...item,
        id: other,
        title: "Move the cache",
        state: "suggested",
        column: "suggested",
        runs: [],
      };
      changed();
      await page
        .getByRole("region", { name: "Suggested" })
        .getByRole("button", { name: item.title })
        .press("Enter");
      await detail.getByRole("button", { name: "Reject", exact: true }).press("Enter");
      await detail.getByRole("button", { name: "Reject idea" }).press("Enter");
      await page
        .getByRole("region", { name: "Rejected" })
        .getByRole("button", { name: item.title })
        .waitFor();
      await detail.locator("h2:focus").waitFor();
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
);
