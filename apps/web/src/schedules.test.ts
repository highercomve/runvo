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
const trig1 = "01900000-0000-7000-8000-000000000111";

const sampleYaml = `version: 1
name: Build the site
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

test("schedules section works at 1200 px and 390 px", async () => {
  const shotDir = saveShots ? join(tmpdir(), "runvo-schedules-shots") : undefined;
  if (shotDir) mkdirSync(shotDir, { recursive: true });
  let triggers: Record<string, unknown>[] = [
    {
      id: trig1,
      pipeline: pipe1,
      kind: "schedule",
      on: true,
      settings: { name: "Morning build", cron: "0 9 * * *", timeZone: "UTC", missed: "skip", overlap: "skip" },
      nextAt: Date.parse("2026-12-28T09:00:00Z"),
      lastResult: { at: Date.parse("2026-12-27T09:00:00Z"), outcome: "skipped", reason: "Skipped 09:00: Runvo was paused." },
    },
  ];
  const projectPaused = true;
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
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
      }
      if (url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        const rawBody = req.method === "POST" ? ((await req.json().catch(() => ({}))) as { input?: Record<string, unknown> }) : {};
        const body = rawBody.input ?? {};
        const ok = (value: unknown) => Response.json({ ok: true, value });
        if (action === "system.status") return ok({ version: "0.1.0", api: 1, needsSetUp: false, signedIn: true, problems: [] });
        if (action === "person.me") return ok({ id: p1, name: "Owner", entry: "app", csrf: "csrf-1" });
        if (action === "project.list") return ok([{ id: p1, name: "Website", paused: projectPaused, running: 0, asks: 0 }]);
        if (action === "pipeline.get") return ok({ id: pipe1, project: p1, name: "Build the site", on: true, version: 1, yaml: sampleYaml, images: [], savedInputs: [] });
        if (action === "pipeline.check") return ok({ problems: [] });
        if (action === "trigger.list") return ok({ items: triggers });
        if (action === "trigger.save") {
          const item = { id: body.id ?? "01900000-0000-7000-8000-000000000222", pipeline: pipe1, kind: "schedule", on: body.on ?? true, settings: body.settings ?? {} };
          triggers = body.id ? triggers.map((t) => (t.id === body.id ? item : t)) : [...triggers, item];
          pushChanged("triggers");
          return ok(item);
        }
        if (action === "trigger.switch") {
          triggers = triggers.map((t) => (t.id === body.id ? { ...t, on: body.on } : t));
          pushChanged("triggers");
          return ok(triggers.find((t) => t.id === body.id));
        }
        if (action === "trigger.delete") {
          triggers = triggers.filter((t) => t.id !== body.id);
          pushChanged("triggers");
          return ok(null);
        }
        if (action === "inbox.list") return ok({ items: [] });
        return ok({});
      }
      const filePath = url.pathname === "/" || !url.pathname.includes(".") ? join(distDir, "index.html") : join(distDir, url.pathname);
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
      await page.goto(`http://127.0.0.1:${server.port}/projects/${p1}/pipelines/${pipe1}`, { waitUntil: "domcontentloaded" });
      await page.getByRole("region", { name: "Schedules" }).waitFor();
      await page.getByText("Morning build").waitFor();
      await page.getByText("Skipped 09:00: Runvo was paused.").waitFor();
      await page.getByText("This project is paused. Schedules start nothing, and skip these times, until you go on.").waitFor();
      if (width === 390) {
        const box = await page.getByRole("region", { name: "Schedules" }).locator("label").filter({ hasText: "On" }).first().boundingBox();
        expect(box?.height).toBeGreaterThanOrEqual(44);
      }
      if (shotDir) await page.screenshot({ path: join(shotDir, `schedules-${width}-${scheme}.png`), fullPage: true });
      await page.close();
    }

    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    page.setDefaultTimeout(5000);
    await page.goto(`http://127.0.0.1:${server.port}/projects/${p1}/pipelines/${pipe1}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Add schedule" }).click();
    await page.getByLabel("Name (optional)").fill("Nightly sync");
    await page.getByText("Next 3 times").waitFor();
    await page.getByRole("button", { name: "Advanced" }).click();
    await page.getByLabel("Cron expression").fill("30 2 * * *");
    await page.getByRole("button", { name: "Save schedule" }).click();
    await page.getByText("Nightly sync").waitFor();
    if (shotDir) await page.screenshot({ path: join(shotDir, "schedules-after-add.png"), fullPage: true });

    // Confirm delete dialog
    const nightlyCard = page.locator("section[aria-label='Schedules'] div.rounded-lg.border").filter({ hasText: "Nightly sync" }).first();
    await nightlyCard.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("alertdialog", { name: "Confirm delete schedule" }).waitFor();
    await page.getByRole("alertdialog", { name: "Confirm delete schedule" }).getByRole("button", { name: "Delete" }).click();
    await page.getByText("Nightly sync").waitFor({ state: "detached" });
    expect(await page.getByText("Nightly sync").count()).toBe(0);
    await page.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 30_000);
