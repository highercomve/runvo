import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";

// Starting a browser can take long while the computer is busy.
setDefaultTimeout(30_000);

const distDir = join(import.meta.dir, "../dist");
const saveShots = Boolean(process.env.SAVE_SCHEDULE_SHOTS);
const p1 = "01900000-0000-7000-8000-000000000001";
const pipe1 = "01900000-0000-7000-8000-000000000010";
const pipe2 = "01900000-0000-7000-8000-000000000020";
const sourceRun = "01900000-0000-7000-8000-000000000120";
const childRun = "01900000-0000-7000-8000-000000000121";
const runTrigger = "01900000-0000-7000-8000-000000000223";
const trig1 = "01900000-0000-7000-8000-000000000111";

const sampleYaml = `version: 1
name: Build the site
inputs:
  title: { type: string, required: true }
  count: { type: number, required: true }
  ready: { type: boolean, required: true }
steps:
  - id: prepare
    type: script
    image: oven/bun:1
    run: echo ok
`;

const mime = (path: string) => {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  return "application/octet-stream";
};

test("Schedules, Web calls and run triggers work on phone and wide screens", async () => {
  const shotDir = saveShots ? join(tmpdir(), "runvo-schedules-shots") : undefined;
  if (shotDir) mkdirSync(shotDir, { recursive: true });
  let triggers: Record<string, unknown>[] = [
    {
      id: trig1,
      pipeline: pipe1,
      kind: "schedule",
      on: true,
      settings: {
        name: "Morning build",
        cron: "0 9 * * *",
        timeZone: "UTC",
        missed: "skip",
        overlap: "skip",
      },
      nextAt: Date.parse("2026-12-28T09:00:00Z"),
      lastResult: {
        at: Date.parse("2026-12-27T09:00:00Z"),
        outcome: "skipped",
        reason: "Skipped 09:00: Runvo was paused.",
      },
    },
  ];
  const hook = "01900000-0000-7000-8000-000000000112";
  const addr = `http://localhost:8082/hooks/${hook}`;
  const firstHook = "01900000-0000-7000-8000-000000000113";
  triggers.push({
    id: firstHook,
    pipeline: pipe1,
    kind: "http",
    on: true,
    settings: { name: "First web call", proof: "bearer" },
  });
  triggers.push({
    id: hook,
    pipeline: pipe1,
    kind: "http",
    on: true,
    address: addr,
    settings: {
      name: "Build by API",
      proof: "bearer",
      outside: true,
      paths: { title: "issue.title", count: "issue.count" },
    },
    calls: [
      {
        id: "held",
        at: Date.now(),
        state: "held",
        reason: "The text includes content from a stranger.",
        inputs: { title: "Outside issue" },
      },
      { id: "started", at: Date.now(), state: "started", run: trig1 },
    ],
  });
  const projectPaused = true;
  let sourceName = "Publish pull request";
  let liveController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let eventSeq = 0;
  const enc = new TextEncoder();
  const pushChanged = (what: string) => {
    if (!liveController) return;
    const payload = JSON.stringify({ number: ++eventSeq, is: "changed", what });
    liveController.enqueue(enc.encode(`id: ${eventSeq}\ndata: ${payload}\n\n`));
  };

  const server = Bun.serve({
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            liveController = controller;
            controller.enqueue(enc.encode(": keepalive\n\n"));
          },
          cancel() {
            liveController = undefined;
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
      }
      if (url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        const rawBody =
          req.method === "POST"
            ? ((await req.json().catch(() => ({}))) as { input?: Record<string, unknown> })
            : {};
        const body: Record<string, unknown> =
          rawBody.input ?? JSON.parse(url.searchParams.get("input") ?? "{}");
        const ok = (value: unknown) => Response.json({ ok: true, value });
        if (action === "system.status")
          return ok({ version: "0.1.0", api: 1, needsSetUp: false, signedIn: true, problems: [] });
        if (action === "person.me")
          return ok({ id: p1, name: "Owner", entry: "app", csrf: "csrf-1" });
        if (action === "project.list")
          return ok([{ id: p1, name: "Website", paused: projectPaused, running: 0, asks: 0 }]);
        if (action === "pipeline.get")
          return ok({
            id: pipe1,
            project: p1,
            name: "Build the site",
            on: true,
            version: 1,
            yaml: sampleYaml,
            images: [],
            savedInputs: [],
          });
        if (action === "pipeline.list")
          return ok({
            items: [{ id: pipe2, project: p1, name: sourceName, on: true, version: 1 }],
          });
        if (action === "run.get") {
          const source = body.id === sourceRun;
          return ok({
            id: body.id,
            project: p1,
            pipeline: source ? pipe2 : pipe1,
            name: source ? "Publish pull request" : "Build the site",
            version: 1,
            trust: "trusted",
            state: "succeeded",
            startedBy: "Owner",
            begin: 1,
            end: 2,
            compiled: { pipeline: { steps: [] }, steps: [] },
            steps: [],
            progress: [],
            inputs: {},
            buttons: [],
            basis: "test",
            ...(source ? { startedRuns: [childRun] } : { follows: sourceRun }),
          });
        }
        if (action === "run.files") return ok([]);
        if (action === "pipeline.check") return ok({ problems: [] });
        if (action === "trigger.list") {
          if (!body.kind) return ok({ items: triggers });
          if (body.kind !== "http")
            return ok({ items: triggers.filter((item) => item.kind === body.kind) });
          if (body.next === firstHook)
            return ok({ items: triggers.filter((item) => item.id === hook) });
          return ok({
            items: triggers.filter((item) => item.id === firstHook),
            ...(triggers.some((item) => item.id === hook) && { next: firstHook }),
          });
        }
        if (action === "trigger.save") {
          const before = triggers.find(({ id }) => id === body.id);
          const item = {
            ...before,
            id:
              body.id ??
              (body.kind === "run" ? runTrigger : "01900000-0000-7000-8000-000000000222"),
            pipeline: pipe1,
            kind: body.kind,
            on: body.on ?? before?.on ?? true,
            settings: body.settings ?? {},
            ...(body.kind === "run" && {
              runStarts: [
                {
                  id: "follow-started",
                  at: Date.now(),
                  state: "started",
                  follows: sourceRun,
                  run: childRun,
                },
                {
                  id: "follow-refused",
                  at: Date.now(),
                  state: "refused",
                  follows: sourceRun,
                  reason: 'No value was available for input "count".',
                },
              ],
            }),
          };
          triggers = body.id
            ? triggers.map((t) => (t.id === body.id ? item : t))
            : [...triggers, item];
          pushChanged("triggers");
          return ok(item);
        }
        if (action === "trigger.switch") {
          triggers = triggers.map((t) => (t.id === body.id ? { ...t, on: body.on } : t));
          pushChanged("triggers");
          return ok(triggers.find((t) => t.id === body.id));
        }
        if (action === "start.release") {
          triggers = triggers.map((t) =>
            t.id === hook
              ? {
                  ...t,
                  calls: [{ id: "held", at: Date.now(), state: "refused", reason: "Discarded." }],
                }
              : t,
          );
          pushChanged("triggers");
          return ok(null);
        }
        if (action === "trigger.delete") {
          triggers = triggers.filter((t) => t.id !== body.id);
          pushChanged("triggers");
          return ok(null);
        }
        if (action === "inbox.list") return ok({ items: [] });
        return ok({});
      }
      const filePath =
        url.pathname === "/" || !url.pathname.includes(".")
          ? join(distDir, "index.html")
          : join(distDir, url.pathname);
      const file = Bun.file(filePath);
      if (!(await file.exists())) return new Response("Not found", { status: 404 });
      return new Response(file, { headers: { "content-type": mime(filePath) } });
    },
  });

  const browser = await chromium.launch();
  try {
    for (const [width, scheme] of [
      [1200, "light"],
      [1200, "dark"],
      [390, "light"],
    ] as const) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: scheme });
      page.setDefaultTimeout(5000);
      await page.goto(`http://127.0.0.1:${server.port}/projects/${p1}/pipelines/${pipe1}`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByRole("region", { name: "Schedules" }).waitFor();
      await page.getByText("Morning build").waitFor();
      await page.getByText("Skipped 09:00: Runvo was paused.").waitFor();
      await page
        .getByText(
          "This project is paused. Schedules start nothing, and skip these times, until you go on.",
        )
        .waitFor();
      if (width === 390) {
        const box = await page
          .getByRole("region", { name: "Schedules" })
          .locator("label")
          .filter({ hasText: "On" })
          .first()
          .boundingBox();
        expect(box?.height).toBeGreaterThanOrEqual(44);
      }
      if (shotDir)
        await page.screenshot({
          path: join(shotDir, `schedules-${width}-${scheme}.png`),
          fullPage: true,
        });
      await page.close();
    }

    for (const width of [360, 1400]) {
      const tab = await browser.newPage({ viewport: { width, height: 900 } });
      tab.setDefaultTimeout(5000);
      await tab.goto(`http://127.0.0.1:${server.port}/projects/${p1}/pipelines/${pipe1}`, {
        waitUntil: "domcontentloaded",
      });
      const hooks = tab.getByRole("region", { name: "Web calls" });
      await hooks.getByRole("button", { name: "More web calls" }).click();
      await hooks.getByText(addr, { exact: true }).waitFor();
      await hooks.getByText("curl example").click();
      const command = hooks.getByText("RUNVO_WEB_TOKEN", { exact: false });
      await command.waitFor();
      expect(await command.textContent()).toContain(
        `{"issue":{"title":"Example","count":1},"ready":true}`,
      );
      await hooks.getByText("Outside issue", { exact: false }).waitFor();
      expect(await hooks.getByRole("link", { name: "View run" }).getAttribute("href")).toBe(
        `/runs/${trig1}`,
      );
      expect(await hooks.getByRole("button", { name: "Start held call" }).count()).toBe(0);
      expect(await hooks.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      if (width === 360)
        expect(
          (await hooks.getByRole("button", { name: "Discard held call" }).boundingBox())?.height,
        ).toBeGreaterThanOrEqual(44);
      await hooks.getByRole("button", { name: "Add web call" }).click();
      expect(await hooks.getByLabel("Brings outside content").isChecked()).toBe(true);
      await hooks.getByRole("button", { name: "Cancel" }).click();
      if (width === 1400) {
        await hooks.getByRole("button", { name: "Discard held call" }).click();
        await hooks.getByText("Discarded.").waitFor();
        const card = hooks
          .locator("div.rounded-lg.border")
          .filter({ hasText: "Build by API" })
          .first();
        await card.getByRole("button", { name: "Edit" }).click();
        await hooks.getByLabel("Switch Build by API off").click();
        await hooks.getByLabel("Switch Build by API on").waitFor();
        await hooks.getByRole("button", { name: "Save web call" }).click();
        await hooks.getByRole("form", { name: "Web call settings" }).waitFor({ state: "detached" });
        expect(triggers.find(({ id }) => id === hook)?.on).toBe(false);
        const savedCard = hooks
          .locator("div.rounded-lg.border")
          .filter({ hasText: "Build by API" })
          .first();
        await savedCard.getByRole("button", { name: "Delete" }).click();
        await hooks
          .getByRole("alertdialog", { name: "Confirm delete web call" })
          .getByRole("button", { name: "Delete" })
          .click();
        await hooks.getByText(addr, { exact: true }).waitFor({ state: "detached" });
      }
      await tab.close();
    }

    for (const width of [360, 1400]) {
      const tab = await browser.newPage({ viewport: { width, height: 900 } });
      tab.setDefaultTimeout(5000);
      await tab.goto(`http://127.0.0.1:${server.port}/projects/${p1}/pipelines/${pipe1}`);
      const section = tab.locator('section[aria-label="After another pipeline"]');
      await section.waitFor();
      expect(await section.count()).toBe(1);
      if (width === 360) {
        await section.getByRole("button", { name: "Add run trigger" }).click();
        await section.getByRole("option", { name: sourceName }).waitFor({ state: "attached" });
        sourceName = "Open pull request";
        pushChanged("pipelines");
        await section.getByRole("option", { name: sourceName }).waitFor({ state: "attached" });
        await section.getByLabel("Source pipeline").selectOption(pipe2);
        expect(
          await section.getByLabel("count (number)").locator("option[value=default]").count(),
        ).toBe(0);
        await section.getByLabel("title source field").fill("id");
        await section.getByLabel("ready (boolean)").selectOption("fixed");
        expect(await section.getByRole("checkbox", { name: "Succeeded" }).isChecked()).toBe(true);
        await section.getByRole("checkbox", { name: "Failed" }).check();
        await section.getByLabel("count (number)").selectOption("run");
        await section.getByLabel("count source field").fill("steps.pr.output.number");
        await section.getByRole("button", { name: "Save run trigger" }).click();
        expect(
          (await section.getByRole("button", { name: "Edit" }).boundingBox())?.height,
        ).toBeGreaterThanOrEqual(44);
        expect(triggers.find(({ id }) => id === runTrigger)?.settings).toEqual({
          source: pipe2,
          endings: ["succeeded", "failed"],
          inputs: {
            title: { from: "id" },
            count: { from: "steps.pr.output.number" },
            ready: false,
          },
        });
      } else {
        await section.getByRole("button", { name: "Edit" }).click();
        expect(await section.getByLabel("count source field").inputValue()).toBe(
          "steps.pr.output.number",
        );
        await section.getByLabel(`Switch ${sourceName} off`).click();
        await section.getByLabel(`Switch ${sourceName} on`).waitFor();
        await section.getByRole("button", { name: "Save run trigger" }).click();
        await section
          .getByRole("form", { name: "Run trigger settings" })
          .waitFor({ state: "detached" });
        expect(triggers.find(({ id }) => id === runTrigger)?.on).toBe(false);
      }
      await section.getByText('No value was available for input "count".').waitFor();
      expect(await section.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(
        await section.getByRole("link", { name: "Source run" }).first().getAttribute("href"),
      ).toBe(`/runs/${sourceRun}`);
      await section.getByRole("link", { name: "View run" }).click();
      await tab.getByRole("link", { name: "Follows source run" }).click();
      expect(
        await tab.getByRole("link", { name: "Started run", exact: true }).getAttribute("href"),
      ).toBe(`/runs/${childRun}`);
      await tab.close();
    }

    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    page.setDefaultTimeout(5000);
    await page.goto(
      `http://127.0.0.1:${server.port}/projects/${p1}/pipelines/${pipe1}#trigger-${trig1}`,
      { waitUntil: "domcontentloaded" },
    );
    await page.waitForFunction((id) => document.activeElement?.id === id, `trigger-${trig1}`);
    await page.getByRole("button", { name: "Add schedule" }).click();
    await page.getByLabel("Name (optional)").fill("Nightly sync");
    await page.getByText("Next 3 times").waitFor();
    await page.getByRole("button", { name: "Advanced" }).click();
    await page.getByLabel("Cron expression").fill("30 2 * * *");
    await page.locator("#schedule-input-title").fill("Nightly build");
    await page.locator("#schedule-input-count").fill("1");
    await page.locator("#schedule-input-ready").check();
    await page.getByRole("button", { name: "Save schedule" }).click();
    await page.getByText("Nightly sync").waitFor();
    if (shotDir)
      await page.screenshot({ path: join(shotDir, "schedules-after-add.png"), fullPage: true });

    // Confirm delete dialog
    const nightlyCard = page
      .locator("section[aria-label='Schedules'] div.rounded-lg.border")
      .filter({ hasText: "Nightly sync" })
      .first();
    await nightlyCard.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("alertdialog", { name: "Confirm delete schedule" }).waitFor();
    await page
      .getByRole("alertdialog", { name: "Confirm delete schedule" })
      .getByRole("button", { name: "Delete" })
      .click();
    await page.getByText("Nightly sync").waitFor({ state: "detached" });
    expect(await page.getByText("Nightly sync").count()).toBe(0);
    await page.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 30_000);
