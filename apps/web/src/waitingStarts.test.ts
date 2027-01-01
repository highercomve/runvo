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

const regressionTitles = {
  T1: "Home distinguishes waiting starts of two pipelines with the same name",
  T2: "Home shows when each stopped start was requested",
  T3: "A long list of starts leaves room for the rest of Home",
  T4: "A stop result is visible above the waiting rows and names the original time",
  T6: "Project distinguishes waiting starts of two pipelines with the same name",
  T7: "A surviving start keeps its displayed time across a stop and reload",
  T8: "Focus returns to the list when another tab stops the focused start",
  T9: "Pipeline shows when each stopped start was requested",
} as const;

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
  ...Object.entries(findings).map(([place, title]) => ({
    title: `${place === "T11" || place === "T12" ? "" : "Earlier "}${place} ${title}`,
    place,
  })),
  ...Object.entries(regressionTitles).map(([id, title]) => ({
    title: `${id} ${title}`,
    place: `new ${id}`,
  })),
  { title: "T8 Focus stays on a Stop while Stop everything fences it", place: "T8 fence" },
])(
  "$title",
  async ({ place }) => {
    const duplicates = ["new T1", "new T6"].includes(place);
    const crowded = ["new T3", "new T4"].includes(place);
    const recentTimes = ["new T2", "new T9"].includes(place);
    const fence = place === "T8 fence";
    const remoteStop = ["new T7", "new T8"].includes(place) || fence;
    const onHome = ["new T1", "new T2", "new T3"].includes(place) || fence;
    const otherPipeline = "01900000-0000-7000-8000-000000000007";
    const wraps = ["T3", "T5", "T8"].includes(place);
    const two = ["T2", "T7", "T9", "T10", "new T7", "new T8"].includes(place) || duplicates;
    const skew = ["T1", "T6", "T7", "T11"].includes(place);
    const name =
      wraps || place === "new T3"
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
    let stopping = false;
    const fenced = Promise.withResolvers<void>();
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
          case "/api/system.stop_everything":
            stopping = true;
            tell();
            void fenced.promise.then(() => {
              state = "stopped";
              tell();
            });
            return ok(null);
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
                ...(state === "waiting" ? [{ ...first, ...(stopping && { stopping: true }) }] : []),
                ...(crowded && ["waiting", "stopped"].includes(state)
                  ? Array.from({ length: stopped === "extra-7" ? 0 : 8 }, (_, i) => ({
                      ...first,
                      id: `extra-${i}`,
                      at: 10_000 + i * 1000,
                      since: 10_000 + i * 1000,
                    }))
                  : []),
                ...(two && (state === "waiting" || state === "stopped")
                  ? [
                      {
                        ...first,
                        id: "other-start",
                        ...(duplicates
                          ? { pipeline: otherPipeline }
                          : place !== "T10" && { at: 1202, since: 1202 }),
                      },
                    ]
                  : []),
              ],
              recent:
                state === "started"
                  ? [
                      {
                        id: "saved-start",
                        name: "Build",
                        project,
                        pipeline,
                        at: first.at,
                        run,
                        expiresAt: serverTime + 300_000,
                      },
                    ]
                  : state === "stopped"
                    ? [
                        {
                          id: "saved-start",
                          name: "Build",
                          at: first.at,
                          project,
                          pipeline,
                          stoppedBy: "Owner",
                          expiresAt: serverTime + 300_000,
                        },
                        ...(recentTimes
                          ? [
                              {
                                id: "earlier",
                                name: "Build",
                                at: 502,
                                project,
                                pipeline,
                                stoppedBy: "Owner",
                                expiresAt: serverTime + 300_000,
                              },
                            ]
                          : []),
                      ]
                    : place === "new T3"
                      ? Array.from({ length: 5 }, (_, i) => ({
                          id: `recent-${i}`,
                          name,
                          at: 100 + i,
                          project,
                          pipeline,
                          stoppedBy: "Owner",
                          expiresAt: serverTime + 300_000,
                        }))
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
      const context = await browser.newContext(
        wraps || place === "T4" || place === "new T3" ? { viewport: phone } : {},
      );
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
          place === "T3" || onHome
            ? "/"
            : fromProject || place === "T8" || place === "T12" || place === "new T6"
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
      if (place === "new T3") {
        await pageExpect(waiting).toBeVisible();
        expect((await waiting.boundingBox())?.height).toBeLessThan(phone.height);
        await pageExpect(rows).toHaveCount(1);
        await waiting.getByRole("button", { name: "Show all 9 waiting starts" }).click();
        await pageExpect(rows).toHaveCount(9);
        await waiting.getByRole("button", { name: "Show fewer waiting starts" }).click();
        await pageExpect(rows).toHaveCount(1);
        await waiting.getByRole("button", { name: "Show all 5 recent starts" }).click();
        await pageExpect(waiting.getByText("Stopped by Owner.")).toHaveCount(5);
        // Another tab stops the start: the focused button goes away, the focus doesn't.
        const toggle = page.getByRole("button", { name: "Show all 9 waiting starts" });
        await toggle.focus();
        await waiting.getByRole("button", { name: "Show all 9 waiting starts" }).click();
        await pageExpect(rows).toHaveCount(9);
        const moved = await rows
          .last()
          .getByRole("button", { name: /^Stop / })
          .evaluate((button: HTMLElement) => {
            button.scrollIntoView({ block: "center" });
            button.focus();
            const before = button.getBoundingClientRect().top;
            button.click();
            return button.getBoundingClientRect().top - before;
          });
        expect(moved).toBe(0);
        await pageExpect(toggle).toHaveCount(0);
        await pageExpect(page.getByRole("heading", { name: "Recent starts" })).toBeFocused();
        return;
      }
      if (place === "new T4") {
        const first = rows.first();
        const time = await first.locator("time").textContent();
        await first.getByRole("button", { name: /^Stop / }).click();
        const notice = waiting.getByText("Stopped by Owner.");
        await pageExpect(notice).toBeInViewport();
        await pageExpect(
          waiting.getByRole("listitem").filter({ hasText: "Stopped by Owner." }).locator("time"),
        ).toHaveText(time ?? "");
        return;
      }
      if (recentTimes) {
        await rows
          .first()
          .getByRole("button", { name: /^Stop / })
          .click();
        const recent = other.getByRole("region", { name: "Recent starts" });
        await pageExpect(recent.locator("time")).toHaveCount(2);
        const times = await recent
          .locator("time")
          .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("datetime")));
        expect(times).toEqual([1101, 502].map((at) => new Date(at).toISOString()));
        expect(new Set(await recent.locator("time").allTextContents()).size).toBe(2);
        return;
      }
      await pageExpect(rows).toHaveCount(two ? 2 : 1, { timeout: 3000 });
      if (duplicates) {
        const labels = await rows
          .getByRole("button", { name: /^Stop / })
          .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")));
        expect(new Set(labels).size).toBe(2);
        await pageExpect(rows.first().getByRole("link", { name: /Build/ })).toHaveAttribute(
          "href",
          path,
        );
        await pageExpect(rows.last().getByRole("link", { name: /Build/ })).toHaveAttribute(
          "href",
          `/projects/${project}/pipelines/${otherPipeline}`,
        );
        return;
      }
      if (remoteStop) {
        const first = page.getByRole("button", { name: /^Stop Build / }).first();
        const time = await rows.last().locator("time").textContent();
        await first.focus();
        await pageExpect(first).toBeFocused();
        if (fence) {
          await other.getByRole("button", { name: "Stop everything", exact: true }).click();
          await other.getByRole("button", { name: "Yes, stop everything" }).click();
          await pageExpect(first).toBeDisabled();
          await pageExpect(first).toBeFocused();
          fenced.resolve();
          await pageExpect(page.getByRole("heading", { name: "Recent starts" })).toBeFocused();
          return;
        } else {
          await other
            .getByRole("button", { name: /^Stop Build / })
            .first()
            .click();
        }
        if (place === "new T8") {
          await pageExpect(page.getByRole("heading", { name: "Starts waiting" })).toBeFocused();
          await page.keyboard.press("Tab");
          await pageExpect(page.getByRole("button", { name: /^Stop Build / })).toBeFocused();
        } else {
          await page.reload();
          const card = page.getByRole("region", { name: "Starts waiting" });
          const survivor = card.getByRole("listitem").filter({ hasText: reason });
          await pageExpect(survivor.locator("time")).toHaveText(time ?? "");
          await pageExpect(card.getByText("Stopped by Owner.")).toBeVisible();
          await pageExpect(card.locator('time[datetime="1970-01-01T00:00:01.101Z"]')).toBeVisible();
        }
        return;
      }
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
          await pageExpect(waiting.getByRole("heading", { name: "Starts waiting" })).toBeFocused();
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
