import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";

// Starting a browser can take long while the computer is busy.
setDefaultTimeout(30_000);

const dist = join(import.meta.dir, "../dist");
const project = "01900000-0000-7000-8000-000000000001";
const pipeline = "01900000-0000-7000-8000-000000000010";
const run = "01900000-0000-7000-8000-000000000100";
const ask = "01900000-0000-7000-8000-000000000200";
const longMessage = `Go on? ${"x".repeat(300)}`;

test("approval can be opened from home and decided at desktop and phone sizes", async () => {
  let decided = false;
  let live: ReadableStreamDefaultController<Uint8Array> | undefined;
  let sentLive = false;
  let lastRun: Record<string, unknown> | undefined;
  let sent: { id?: string; basis?: string; approve?: boolean; comment?: string } = {};
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/live") {
        let opened: ReadableStreamDefaultController<Uint8Array> | undefined;
        return new Response(
          new ReadableStream({
            start(controller) {
              opened = controller;
              live = controller;
              controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
            },
            cancel() {
              if (live === opened) live = undefined;
            },
          }),
          { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } },
        );
      }
      if (url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        if (action === "system.status")
          return ok({ version: "0.1.0", api: 1, needsSetUp: false, signedIn: true, problems: [] });
        if (action === "person.me")
          return ok({
            id: "01900000-0000-7000-8000-000000000999",
            name: "Sam",
            entry: "web",
            csrf: "csrf",
          });
        if (action === "project.list")
          return ok([
            {
              id: project,
              name: "Website",
              paused: false,
              running: decided ? 0 : 1,
              asks: decided ? 0 : 1,
            },
          ]);
        if (action === "run.list") {
          const state = decided ? "succeeded" : "waiting";
          if (JSON.parse(url.searchParams.get("input") ?? "{}").state !== state)
            return ok({ items: [] });
          return ok({
            items: [
              {
                id: run,
                project,
                pipeline,
                name: "Release",
                state,
                startedBy: "Sam",
                begin: 1000,
                trust: "trusted",
                progress: [
                  {
                    name: "approval",
                    state: decided ? "succeeded" : "waiting_input",
                    ...(!decided && {
                      begin: 1000,
                      ask: { id: ask, text: longMessage, since: 1000 },
                    }),
                  },
                ],
              },
            ],
          });
        }
        if (action === "inbox.list")
          return ok({
            items: decided
              ? []
              : [
                  {
                    id: ask,
                    run,
                    step: "approval",
                    kind: "approval",
                    title: "approval",
                    text: longMessage,
                    basis: "shown-hash",
                  },
                ],
          });
        if (action === "run.get") {
          const value = {
            id: run,
            pipeline,
            name: "Release",
            state: decided ? "succeeded" : "waiting",
            startedBy: "Sam",
            begin: 1000,
            trust: "trusted",
            version: 1,
            compiled: {
              pipeline: {
                version: 1,
                name: "Release",
                steps: [{ id: "approval", type: "approval", message: "Go on?" }],
              },
              steps: [{ step: { id: "approval", type: "approval", message: "Go on?" }, after: [] }],
            },
            inputs: {},
            basis: "1",
            buttons: [],
            steps: [
              {
                name: "approval",
                state: decided ? "succeeded" : "waiting_input",
                continuedAnyway: false,
                executions: [],
                approval: {
                  id: ask,
                  message: "Go on?",
                  shortened: true,
                  shown: [{ name: "files", value: "Release chan" }],
                  facts: [{ name: "Started by", value: "Sam" }],
                  basis: "shown-hash",
                  ...(decided && { answer: "approved", by: "Sam", at: 2000, comment: "Ready" }),
                },
              },
            ],
          };
          lastRun = value;
          return ok(value);
        }
        if (action === "inbox.get")
          return ok({
            message: "Go on?",
            shown: [{ name: "files", value: "Release changes and rm -rf" }],
          });
        if (action === "inbox.approve") {
          const body = (await request.json()) as { input?: typeof sent };
          sent = body.input ?? {};
          decided = true;
          if (lastRun && live) {
            const updated = structuredClone(lastRun);
            updated.state = "succeeded";
            const steps = updated.steps as { state: string; approval: Record<string, unknown> }[];
            if (steps[0]) {
              steps[0].state = "succeeded";
              steps[0].approval.answer = "approved";
              steps[0].approval.by = "Sam";
              steps[0].approval.at = 2000;
              steps[0].approval.comment = "Ready";
            }
            live.enqueue(
              new TextEncoder().encode(
                `id: 1\ndata: ${JSON.stringify({ number: 1, is: "run", run: updated })}\n\n`,
              ),
            );
            sentLive = true;
          }
          return ok(null);
        }
        if (action === "run.files") return ok([]);
        if (action === "pipeline.get")
          return ok({
            id: pipeline,
            project,
            name: "Release",
            on: true,
            version: 1,
            yaml: "",
            images: [],
            savedInputs: [],
          });
        return ok({ items: [] });
      }
      const path = url.pathname.startsWith("/assets/")
        ? join(dist, url.pathname)
        : join(dist, "index.html");
      const file = Bun.file(path);
      return new Response(file, {
        headers: {
          "content-type": path.endsWith(".js")
            ? "application/javascript"
            : path.endsWith(".css")
              ? "text/css"
              : "text/html; charset=utf-8",
        },
      });
    },
  });
  const browser = await chromium.launch();
  try {
    for (const [width, colorScheme] of [
      [1200, "light"],
      [390, "dark"],
    ] as const) {
      decided = false;
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(`http://127.0.0.1:${server.port}`, { waitUntil: "domcontentloaded" });
      await page.getByRole("heading", { name: "Waiting for you" }).waitFor();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await page.getByRole("button", { name: /^Review: Release/ }).click();
      await page.getByRole("button", { name: "Approve" }).waitFor();
      for (let i = 0; i < 50 && !live; i++) await Bun.sleep(100);
      expect(live).toBeDefined();
      await page.getByRole("button", { name: "Show everything" }).click();
      await page.getByText("Release changes and rm -rf").waitFor();
      await page.getByLabel("Comment (optional)").fill("Ready");
      const answered = page.waitForResponse((response) =>
        response.url().endsWith("/api/inbox.approve"),
      );
      await page.getByRole("button", { name: "Approve" }).click();
      await answered;
      expect(sent).toMatchObject({ id: ask, basis: "shown-hash", approve: true, comment: "Ready" });
      expect(lastRun).toBeDefined();
      expect(live).toBeDefined();
      expect(sentLive).toBe(true);
      await page.getByText("Approved by Sam").waitFor();
      expect(
        await page
          .getByRole("status")
          .filter({ hasText: "approval: approved." })
          .evaluate((element) => element === document.activeElement),
      ).toBe(true);
      await context.close();
    }
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 25_000);
