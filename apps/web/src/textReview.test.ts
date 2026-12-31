import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";

test.each([false, true])(
  "the trigger links to a keyboard-accessible Inbox review at 360 and 1400 px (outside: %s)",
  async (outside) => {
    const project = "01900000-0000-7000-8000-000000000001";
    const pipeline = "01900000-0000-7000-8000-000000000002";
    const trigger = "01900000-0000-7000-8000-000000000003";
    const id = `github:${trigger}:${"a".repeat(64)}`;
    const item = {
      id,
      pipeline: "Build",
      event: "Comment created · PR #7",
      ...(outside && { outside: true }),
    };
    const outsideRun = "01900000-0000-7000-8000-0000000000ee";
    const startLabel = outside ? "Run it" : "I wrote this. Start it";
    const original = "https://github.com/team/repo/pull/7#issuecomment-12";
    const text = `<b>Plain text</b> ${"x".repeat(900)}\u202E\u001B[31m end`;
    const yaml =
      "version: 1\nname: Build\nsteps:\n  - { id: build, type: script, image: alpine:3, run: echo build }";
    let loads = 0;
    let taps = 0;
    let discarded = 0;
    let answered = false;
    let checking = true;
    let showChecking = true;
    let blocked = false;
    let refresh = Promise.withResolvers<void>();
    let eventNumber = 0;
    const live = new Set<ReadableStreamDefaultController<Uint8Array>>();
    const encoder = new TextEncoder();
    const finishCheck = () => {
      checking = false;
      const number = ++eventNumber;
      for (const controller of live)
        controller.enqueue(
          encoder.encode(
            `id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what: "triggers" })}\n\n`,
          ),
        );
    };
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const ok = (value: unknown) => Response.json({ ok: true, value });
        switch (url.pathname) {
          case "/api/system.status":
            return ok({
              version: "0.1.0",
              api: 1,
              needsSetUp: false,
              signedIn: true,
              problems: [],
            });
          case "/api/person.me":
            return ok({ id: project, name: "Owner", entry: "app", csrf: "test" });
          case "/api/project.list":
            return ok([{ id: project, name: "Project", running: 0, asks: 0 }]);
          case "/api/run.files":
            return ok([]);
          case "/api/run.get":
            return ok({
              id: outsideRun,
              pipeline,
              name: "Build",
              state: "succeeded",
              startedBy: "GitHub",
              begin: 1,
              end: 2,
              trust: "untrusted",
              outsideReason: "This pull request is from a fork.",
              version: 1,
              compiled: {
                pipeline: {
                  version: 1,
                  name: "Build",
                  steps: [{ id: "build", type: "script", image: "alpine:3", run: "echo build" }],
                },
                steps: [
                  {
                    step: { id: "build", type: "script", image: "alpine:3", run: "echo build" },
                    after: [],
                  },
                ],
              },
              inputs: {},
              steps: [
                { name: "build", state: "succeeded", continuedAnyway: false, executions: [] },
              ],
              buttons: [],
              basis: "1",
            });
          case "/api/pipeline.get":
            return ok({
              id: pipeline,
              project,
              name: "Build",
              on: true,
              version: 1,
              yaml,
              images: [],
              savedInputs: [],
            });
          case "/api/trigger.list": {
            const input = JSON.parse(url.searchParams.get("input") ?? "{}");
            return ok({
              items:
                input.kind === "github"
                  ? [
                      {
                        id: trigger,
                        pipeline,
                        kind: "github",
                        on: true,
                        connected: true,
                        settings: {
                          name: "GitHub",
                          repository: "team/repo",
                          connection: "github",
                          filter: {},
                          paths: {},
                        },
                        calls: [
                          {
                            id,
                            at: Date.UTC(2026, 11, 28),
                            event: item.event,
                            state: "held",
                            textReview: true,
                          },
                        ],
                      },
                    ]
                  : [],
            });
          }
          case "/api/inbox.list":
            return ok({
              items: [],
              ...(outside && { outsideOverflow: 2 }),
              textReviews: answered
                ? []
                : [
                    {
                      ...item,
                      ...(checking ? (showChecking ? { checking: true } : {}) : { checkRound: 1 }),
                    },
                  ],
            });
          case "/api/trigger.text_review":
            loads++;
            if (taps === 1) await refresh.promise;
            return ok({
              ...item,
              pipelineVersion: 1,
              ...(outside && {
                fork: true,
                inputs: { TITLE: text },
                hosts: { build: ["example.org"], check: [] },
              }),
              original,
              repository: "https://github.com/team/repo",
              ...(loads === 1
                ? { reason: "Runvo is checking the repository.", checking: true, texts: [] }
                : loads === 2
                  ? { reason: "Runvo could not reach GitHub. Try again.", texts: [] }
                  : {
                      ...(blocked
                        ? { blocked: 'Step "deploy" uses secrets.' }
                        : { basis: taps === 0 ? "first" : "second" }),
                      texts: [
                        {
                          name: "comment",
                          value: taps === 0 ? text : "Changed comment",
                          author: "alice (#1)",
                          editor: "bob (#2)",
                        },
                      ],
                    }),
            });
          case "/api/trigger.decide_text": {
            const data = await request.json();
            if (data.input.basis === undefined) {
              discarded++;
              answered = true;
              return ok(null);
            }
            taps++;
            if (taps === 1 && data.input.basis === "first") {
              return Response.json(
                {
                  ok: false,
                  problems: [
                    { code: "changed_meanwhile", text: "The event changed. Read it again." },
                  ],
                },
                { status: 409 },
              );
            }
            if (data.input.basis !== "second")
              return Response.json(
                { ok: false, problems: [{ code: "invalid", text: "Wrong version." }] },
                { status: 400 },
              );
            answered = true;
            return ok(null);
          }
          case "/api/live": {
            let line: ReadableStreamDefaultController<Uint8Array>;
            return new Response(
              new ReadableStream({
                start(controller) {
                  line = controller;
                  live.add(controller);
                  controller.enqueue(encoder.encode(": ready\n\n"));
                },
                cancel() {
                  live.delete(line);
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          default:
            if (url.pathname.startsWith("/api/")) return ok({ items: [] });
            return new Response(
              Bun.file(
                join(
                  import.meta.dir,
                  "../dist",
                  url.pathname.startsWith("/assets/") ? url.pathname : "index.html",
                ),
              ),
            );
        }
      },
    });
    const browser = await chromium.launch();
    try {
      for (const width of [360, 1400]) {
        loads = 0;
        taps = 0;
        discarded = 0;
        answered = false;
        blocked = false;
        checking = true;
        showChecking = width === 1400;
        refresh = Promise.withResolvers<void>();
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        await page.goto(
          `http://127.0.0.1:${server.port}/projects/${project}/pipelines/${pipeline}`,
        );
        await page.getByRole("button", { name: "Inbox 1" }).waitFor();
        const link = page.getByRole("link", { name: "Answer in the Inbox" });
        await link.waitFor();
        expect(loads).toBe(0);
        await link.press("Enter");
        const card = page.getByRole("region", { name: item.event });
        await card.getByText("Runvo is checking the repository.").waitFor();
        expect(await card.getByRole("button", { name: "Try again" }).count()).toBe(0);
        finishCheck();
        await card.getByText("Runvo could not reach GitHub. Try again.").waitFor();
        expect(await card.evaluate((node) => document.activeElement === node)).toBe(true);
        await card.getByRole("button", { name: "Try again" }).press("Enter");
        if (outside) {
          await card.getByRole("heading", { name: "From outside" }).waitFor();
          await card.getByText("From a fork").waitFor();
          await card.getByText("example.org").waitFor();
          await card.getByText("TITLE", { exact: true }).waitFor();
        } else await card.getByText("I wrote this, or have read it. Start it?").waitFor();
        expect(await card.locator("pre").textContent()).toBe(
          text.replace("\u202E", "[U+202E]").replace("\u001B", "[U+001B]"),
        );
        expect(await card.locator("pre b").count()).toBe(0);
        expect(await card.getByRole("link", { name: "Open original" }).getAttribute("href")).toBe(
          original,
        );
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        const start = card.getByRole("button", { name: startLabel });
        await start.press("Enter");
        await card.getByText("Loading event…").waitFor();
        expect(await card.getByRole("button", { name: "Try again" }).isDisabled()).toBe(true);
        refresh.resolve();
        await card.getByText("Changed comment").waitFor();
        await card.getByText("Written by alice (#1). Last edited by bob (#2).").waitFor();
        expect(taps).toBe(1);
        await start.press("Enter");
        await page.getByRole("status").getByText("Event sent to start.").waitFor();
        expect(taps).toBe(2);

        answered = false;
        blocked = outside;
        await page.reload();
        if (outside) {
          await card.getByText('Step "deploy" uses secrets.').waitFor();
          expect(await card.getByRole("button").allTextContents()).toEqual(["Discard"]);
        } else await card.getByRole("button", { name: startLabel }).waitFor();
        await card.getByRole("button", { name: "Discard" }).press("Enter");
        await page.getByRole("status").getByText("Event discarded.").waitFor();
        expect([taps, discarded, await card.count()]).toEqual([2, 1, 0]);
        expect(await page.getByText("2 more outside events are held.").count()).toBe(
          outside ? 1 : 0,
        );
        if (outside) {
          await page.goto(`http://127.0.0.1:${server.port}/runs/${outsideRun}`);

          await page.getByText("· From outside").waitFor();
          await page.getByText("This pull request is from a fork.").waitFor();
        }
        await page.close();
      }
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  25_000,
);
