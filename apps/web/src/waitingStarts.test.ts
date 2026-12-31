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

const cases = [
  "another tab",
  "a reload",
  "a restart in another tab",
  "the project page",
  "a long check",
  "a late start response",
  "a late restart response",
] as const;

const findings = {
  T1: "A stopped start is shown after reload with an ahead device clock",
  T2: "Starts in the same second have different visible times",
  T3: "A long waiting name fits on Home",
  T4: "A start shows feedback beside the button on a short screen",
  T5: "A long waiting name and the limit reason fit on the run page",
  T6: "A stopped start is shown in both tabs when the device clock is ahead",
  T7: "Stopping one start shows who stopped it and leaves the other waiting",
  T8: "A long waiting name fits on the project page",
  T9: "Stopping a start moves keyboard focus to the waiting list",
  T10: "Stop buttons name the pipeline and distinguish starts",
  T11: "A stopped start stays visible for its remaining server lifetime",
  T12: "A restart names its source run and only links from other pages",
} as const;

test.each([
  ...cases.map((place) => ({
    title: `a waiting start is visible during a lost reply in ${place}`,
    place,
  })),
  ...Object.entries(findings).map(([place, title]) => ({ title: `${place} ${title}`, place })),
])(
  "$title",
  async ({ place }) => {
    const wraps = ["T3", "T5", "T8"].includes(place);
    const two = ["T2", "T7", "T9", "T10"].includes(place);
    const skew = ["T1", "T6", "T7", "T11"].includes(place);
    const name = wraps
      ? "SnowdropTrailPreviewForNorthernOrchardWinterPrintEditionAndAccessibleLargePrintMaps"
      : "Build";
    const phone = { width: 390, height: 560 };
    const serverTime = Date.now() - (skew ? 2 * 86400_000 : 0);
    const committed = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const polled = Promise.withResolvers<void>();
    const listeners = new Set<ReadableStreamDefaultController<string>>();
    const lateReply = place.startsWith("a late");
    const restarting =
      place === "a restart in another tab" ||
      place === "a late restart response" ||
      place === "T5" ||
      place === "T12";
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
              name,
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
            return ok(
              state === "started"
                ? { state, run }
                : state === "stopped"
                  ? { state: "refused", stoppedBy: "Owner" }
                  : { state: "checking", reason },
            );
          case "/api/start.stop": {
            const { input } = await request.json();
            stopped = input.id;
            state = "stopped";
            tell();
            return ok(null);
          }
          case "/api/start.waiting": {
            const input = JSON.parse(url.searchParams.get("input") ?? "{}");
            if (restarting && place !== "T12" && input.restartOf !== original)
              return ok({ items: [] });
            if (fromProject && input.project !== project && input.pipeline !== pipeline)
              return ok({ items: [] });
            const first = {
              id: "saved-start",
              project,
              pipeline,
              name,
              startedBy: "Owner",
              ...(restarting && { restartOf: original, restartAt: 123_000 }),
              at: 1101,
              since: 1101,
              reason,
            };
            return ok({
              serverTime,
              items: [
                ...(state === "waiting" ? [first] : []),
                ...(two && (state === "waiting" || state === "stopped")
                  ? [
                      {
                        ...first,
                        id: "other-start",
                        ...(place !== "T10" && { at: 1202, since: 1202 }),
                      },
                    ]
                  : []),
              ],
              recent:
                state === "started"
                  ? [{ id: "saved-start", name: "Build", run, expiresAt: serverTime + 300_000 }]
                  : state === "stopped"
                    ? [
                        {
                          id: "saved-start",
                          name: "Build",
                          stoppedBy: "Owner",
                          expiresAt: serverTime + 300_000,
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
      const context = await browser.newContext(wraps || place === "T4" ? { viewport: phone } : {});
      const page = await context.newPage();
      const other =
        place === "a reload" || longCheck || lateReply || place === "T4" || place === "T11"
          ? page
          : await context.newPage();
      if (longCheck || lateReply || place === "T11") await page.clock.install();
      const address = new URL(restarting ? `/runs/${original}` : path, server.url).href;
      await page.goto(address);
      if (other !== page) {
        const otherPath =
          place === "T3"
            ? "/"
            : fromProject || place === "T8" || place === "T12"
              ? `/projects/${project}`
              : undefined;
        await other.goto(otherPath ? new URL(otherPath, server.url).href : address);
        if (!otherPath) await other.getByRole("button", { name: label }).waitFor();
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
      if (place === "a reload" || place === "T1") await page.reload();
      if (place === "T4") {
        reply.resolve();
        await pageExpect(
          page.getByRole("status").filter({ hasText: "Checking the code" }),
        ).toBeInViewport({ timeout: 2000 });
        await pageExpect(page.getByRole("button", { name: label })).toBeEnabled();
        return;
      }
      const waiting = other.getByRole("region", { name: "Starts waiting" });
      const rows = waiting.getByRole("listitem").filter({ hasText: reason });
      await pageExpect(rows).toHaveCount(two ? 2 : 1, { timeout: 3000 });
      await pageExpect(rows.first().getByText(reason, { exact: true })).toBeVisible();
      const stop = rows.first().getByRole("button", { name: /^Stop( |$)/ });
      await pageExpect(stop).toBeVisible();
      if (wraps) {
        await rows.first().scrollIntoViewIfNeeded();
        const card = await waiting.boundingBox();
        const text = await rows.first().getByText(reason, { exact: true }).boundingBox();
        const title = await rows.first().getByText(name, { exact: !restarting }).boundingBox();
        for (const detail of [text, title]) {
          expect(detail).not.toBeNull();
          expect(detail?.x).toBeGreaterThanOrEqual(card?.x ?? 0);
          expect((detail?.x ?? 0) + (detail?.width ?? Infinity)).toBeLessThanOrEqual(phone.width);
          expect((detail?.x ?? 0) + (detail?.width ?? Infinity)).toBeLessThanOrEqual(
            (card?.x ?? 0) + (card?.width ?? 0),
          );
        }
        return;
      }
      if (place === "T2") {
        const times = await rows.locator("time").allTextContents();
        expect(times).toHaveLength(2);
        expect(times[0]).not.toBe(times[1]);
        return;
      }
      if (place === "T10") {
        await pageExpect(stop).toHaveAccessibleName(/^Stop Build .+/);
        const firstName = await stop.getAttribute("aria-label");
        await pageExpect(
          rows.last().getByRole("button", { name: /^Stop Build / }),
        ).not.toHaveAccessibleName(firstName ?? "");
        return;
      }
      if (place === "T12") {
        const restart = page.getByRole("region", { name: "Starts waiting" });
        await pageExpect(restart.getByText("Restart of this run")).toBeVisible();
        await pageExpect(restart.getByRole("link")).toHaveCount(0);
        await pageExpect(waiting.getByRole("link", { name: /^Run from .+/ })).toHaveAttribute(
          "href",
          `/runs/${original}`,
        );
        return;
      }
      if (skew || place === "T9") {
        await stop.focus();
        await other.keyboard.press("Enter");
        if (place === "T9") {
          await pageExpect(waiting.getByRole("heading")).toBeFocused();
          await pageExpect(rows).toHaveCount(1);
        }
        if (skew) {
          await pageExpect(other.getByText("Stopped by Owner.")).toBeVisible();
          await pageExpect(page.getByText("Stopped by Owner.")).toBeVisible();
          if (place === "T7") {
            await other.reload();
            await pageExpect(other.getByText("Stopped by Owner.")).toBeVisible();
            await pageExpect(other.getByText(reason, { exact: true })).toHaveCount(1);
          }
          if (place === "T11") {
            await page.clock.fastForward(295_000);
            await pageExpect(page.getByText("Stopped by Owner.")).toBeVisible();
            await page.clock.fastForward(6000);
            await pageExpect(page.getByText("Stopped by Owner.")).toHaveCount(0);
          }
        }
        expect(stopped).toBe("saved-start");
        return;
      }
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
