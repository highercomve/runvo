import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium, expect as pageExpect } from "@playwright/test";

const project = "01900000-0000-7000-8000-000000000001";
const pipeline = "01900000-0000-7000-8000-000000000002";
const run = "01900000-0000-7000-8000-000000000003";
const path = `/projects/${project}/pipelines/${pipeline}`;
const reason = "GitHub’s request limit is reached. Runvo tries again by itself.";
const yaml =
  "version: 1\nname: Build\nsteps:\n  - { id: build, type: script, image: alpine:3, run: echo build }";

test.each([
  "another tab",
  "a reload",
  "a restart in another tab",
  "the project page",
  "a long check",
  "a late start response",
  "a late restart response",
])(
  "a waiting start is visible during a lost reply in %s",
  async (place) => {
    const committed = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const polled = Promise.withResolvers<void>();
    const listeners = new Set<ReadableStreamDefaultController<string>>();
    const lateReply = place.startsWith("a late");
    const restarting = place === "a restart in another tab" || place === "a late restart response";
    const fromProject = place === "the project page";
    const longCheck = place === "a long check";
    const label = restarting ? "Restart run" : "Start run";
    const original = "01900000-0000-7000-8000-000000000004";
    let state: "empty" | "waiting" | "started" | "stopped" = "empty";
    let stopped: unknown;
    let starts = 0;
    let number = 0;
    const tell = () => {
      const event = { number: ++number, is: "changed", what: "triggers" };
      for (const listener of listeners) listener.enqueue(`data: ${JSON.stringify(event)}\n\n`);
    };
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const ok = (value: unknown) => Response.json({ ok: true, value });
        switch (url.pathname) {
          case "/api/system.status":
            return ok({ api: 1, needsSetUp: false, signedIn: true, problems: [] });
          case "/api/person.me":
            return ok({ id: project, name: "Owner", entry: "app", csrf: "test" });
          case "/api/project.list":
            return ok([{ id: project, name: "Project", running: 0, asks: 0 }]);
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
          case "/api/run.get": {
            const step = { id: "build", type: "script", image: "alpine:3", run: "echo build" };
            return ok({
              id: original,
              project,
              pipeline,
              name: "Build",
              version: 1,
              state: "succeeded",
              trust: "trusted",
              startedBy: "Owner",
              begin: 1,
              end: 2,
              basis: "1",
              compiled: {
                pipeline: { name: "Build", version: 1, steps: [step] },
                steps: [{ step, after: [] }],
              },
              inputs: {},
              steps: [],
              buttons: [{ name: "restart_run", runsAgain: [] }],
            });
          }
          case "/api/run.files":
            return ok([]);
          case "/api/project.setup":
            return Response.json({
              ok: false,
              problems: [{ code: "unavailable", text: "Unavailable." }],
            });
          case "/api/project.trusted_repos.get":
            return ok({ repos: [] });
          case "/api/notification.webhook_list":
            return ok({ pipelines: [], addresses: [] });
          case "/api/run.press":
          case "/api/start.now": {
            const { input } = await request.json();
            if (state === "waiting" && input.confirmWaiting === false)
              return Response.json(
                {
                  ok: false,
                  problems: [
                    { code: "matching_start", text: "A start with the same inputs is waiting." },
                  ],
                },
                { status: 409 },
              );
            starts++;
            if (!lateReply) {
              state = "waiting";
              tell();
            }
            committed.resolve();
            await reply.promise;
            return ok(
              lateReply ? (restarting ? { id: run } : { run }) : { checking: "saved-start" },
            );
          }
          case "/api/start.get":
            polled.resolve();
            return ok(state === "started" ? { state, run } : { state: "checking", reason });
          case "/api/start.stop": {
            const { input } = await request.json();
            stopped = input.id;
            state = "stopped";
            tell();
            return ok(null);
          }
          case "/api/start.waiting": {
            const input = JSON.parse(url.searchParams.get("input") ?? "{}");
            if (restarting && input.restartOf !== original) return ok({ items: [] });
            if (fromProject && input.project !== project && input.pipeline !== pipeline)
              return ok({ items: [] });
            return ok({
              items:
                state === "waiting"
                  ? [
                      {
                        id: "saved-start",
                        project,
                        pipeline,
                        name: "Build",
                        startedBy: "Owner",
                        ...(restarting && { restartOf: original }),
                        at: 1000,
                        since: 2000,
                        reason,
                      },
                    ]
                  : [],
              recent:
                state === "started"
                  ? [{ id: "saved-start", name: "Build", run, expiresAt: Date.now() + 300_000 }]
                  : state === "stopped"
                    ? [
                        {
                          id: "saved-start",
                          name: "Build",
                          stoppedBy: "Owner",
                          expiresAt: Date.now() + 300_000,
                        },
                      ]
                    : [],
            });
          }
          case "/api/live": {
            let line: ReadableStreamDefaultController<string>;
            return new Response(
              new ReadableStream<string>({
                start(controller) {
                  line = controller;
                  listeners.add(line);
                  controller.enqueue(": ready\n\n");
                },
                cancel() {
                  listeners.delete(line);
                },
              }).pipeThrough(new TextEncoderStream()),
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          default: {
            if (url.pathname.startsWith("/api/")) return ok({ items: [] });
            const file = url.pathname.startsWith("/assets/") ? url.pathname : "index.html";
            return new Response(Bun.file(join(import.meta.dir, "../dist", file)));
          }
        }
      },
    });
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const other = place === "a reload" || longCheck || lateReply ? page : await context.newPage();
      if (longCheck || lateReply) await page.clock.install();
      const address = new URL(restarting ? `/runs/${original}` : path, server.url).href;
      await page.goto(address);
      if (other !== page) {
        await other.goto(fromProject ? new URL(`/projects/${project}`, server.url).href : address);
        if (!fromProject) await other.getByRole("button", { name: label }).waitFor();
        await pageExpect.poll(() => listeners.size).toBeGreaterThanOrEqual(2);
      }
      await page.getByRole("button", { name: label }).click();
      await committed.promise;
      if (lateReply) {
        await page.clock.fastForward(31_000);
        reply.resolve();
        await pageExpect(page.getByRole("link", { name: "Open run" })).toHaveAttribute(
          "href",
          `/runs/${run}`,
        );
        await pageExpect(page).toHaveURL(address);
        return;
      }
      if (place === "a reload") await page.reload();
      await pageExpect(other.getByText(reason, { exact: true })).toBeVisible({ timeout: 3000 });
      const stop = other.getByRole("button", { name: "Stop", exact: true });
      await pageExpect(stop).toBeVisible();
      if (longCheck) {
        reply.resolve();
        await polled.promise;
        await page.clock.fastForward(31_000);
        state = "started";
        tell();
        const settled = page.waitForResponse((res) => res.url().includes("/api/start.get"));
        await page.clock.fastForward(2000);
        await settled;
        await pageExpect(page.getByRole("link", { name: "Open run" })).toBeVisible();
        await pageExpect(page).toHaveURL(address);
        await page.clock.fastForward(300_000);
        await pageExpect(page.getByRole("heading", { name: "Recent starts" })).toHaveCount(0);
        return;
      }
      if (fromProject) {
        await stop.click();
        await pageExpect(other.getByText("Stopped by Owner.")).toBeVisible();
        await pageExpect(page.getByText("Stopped by Owner.")).toBeVisible();
        await pageExpect(other.getByText(reason, { exact: true })).toHaveCount(0);
        expect(stopped).toBe("saved-start");
        return;
      }
      const warning = other.waitForEvent("dialog");
      const tap = other.getByRole("button", { name: label }).click();
      const dialog = await warning;
      expect(dialog.message()).toContain("same inputs");
      if (restarting) await dialog.accept();
      else await dialog.dismiss();
      await tap;
      await pageExpect.poll(() => starts).toBe(restarting ? 2 : 1);

      state = "started";
      tell();
      await pageExpect(other.getByRole("link", { name: "Open run" })).toHaveAttribute(
        "href",
        `/runs/${run}`,
      );
      await pageExpect(other.getByText(reason, { exact: true })).toHaveCount(0);
      await pageExpect(other).toHaveURL(address);
      reply.resolve();
      if (other === page) await pageExpect(page).toHaveURL(address);
    } finally {
      reply.resolve();
      await browser.close();
      server.stop(true);
    }
  },
  15_000,
);
