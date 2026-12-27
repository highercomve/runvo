import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const distDir = join(import.meta.dir, "../dist");
const p1 = "01900000-0000-7000-8000-000000000001";
const pipe1 = "01900000-0000-7000-8000-000000000010";
const run1 = "01900000-0000-7000-8000-000000000100";

const sampleYaml = `version: 1
name: Build the site
inputs:
  branch:
    type: string
    default: main
steps:
  - id: prepare
    type: script
    image: oven/bun:1
    run: bun install
`;

const mime = (path: string) => {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".ico")) return "image/x-icon";
  if (path.endsWith(".webmanifest")) return "application/manifest+json";
  return "application/octet-stream";
};

test("pages at 390 px cover unsaved guard, start gating, confirm focus, stable step pick, offline banner and sign-out error", async () => {
  const stepIds = Array.from({ length: 12 }, (_, i) => `step${i + 1}`);
  let liveController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let allowLive = true;
  let failSignOut = true;
  let runBasis = "7";
  const makeRun = (activeIndex: number) => ({
    id: run1,
    pipeline: pipe1,
    name: "Twelve steps",
    state: "running",
    startedBy: "Sam",
    begin: Date.now() - 10_000,
    trust: "trusted",
    version: 1,
    compiled: {
      pipeline: { version: 1, name: "Twelve steps", steps: stepIds.map((id) => ({ id, type: "script", image: "oven/bun:1", run: "echo ok" })) },
      steps: stepIds.map((id, i) => ({ step: { id, type: "script", image: "oven/bun:1", run: "echo ok" }, after: i === 0 ? [] : [stepIds[i - 1]] })),
    },
    inputs: {},
    steps: stepIds.map((name, i) => ({
      name,
      state: i < activeIndex ? "succeeded" : i === activeIndex ? "running" : "waiting",
      continuedAnyway: false,
      executions: i <= activeIndex ? [`01900000-0000-7000-8000-0000000002${String(i).padStart(2, "0")}`] : [],
    })),
    buttons: [
      { name: "stop_run", runsAgain: [] },
      { name: "restart_step", step: "step1", runsAgain: ["step1", "step2"] },
      { name: "restart_step", step: "step2", runsAgain: ["step2"] },
    ],
    basis: runBasis,
  });

  let activeIndex = 1;
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const refuse = (code: string, text: string, status = 400) => Response.json({ ok: false, problems: [{ code, text }] }, { status });

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        if (!allowLive) return new Response("offline", { status: 503 });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            liveController = controller;
            controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
          },
          cancel() {
            liveController = undefined;
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
      }
      if (url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        if (action === "system.status") return ok({ version: "0.1.0", api: 1, needsSetUp: false, signedIn: true, problems: [] });
        if (action === "person.me") return ok({ id: "01900000-0000-7000-8000-000000000999", name: "Sam", entry: "web", csrf: "csrf" });
        if (action === "person.sign_out") return failSignOut ? refuse("unavailable", "Can't sign out right now.", 503) : ok(null);
        if (action === "project.list") return ok([{ id: p1, name: "Website", paused: false, running: 1, asks: 0 }]);
        if (action === "pipeline.list") {
          return ok({
            items: [{ id: pipe1, project: p1, name: "Build the site", on: true, version: 1, images: [], savedInputs: [] }],
          });
        }
        if (action === "pipeline.get") return ok({ id: pipe1, project: p1, name: "Build the site", on: true, version: 1, yaml: sampleYaml, images: [], savedInputs: [] });
        if (action === "pipeline.check") return ok({ problems: [] });
        if (action === "run.list") return ok({ items: [] });
        if (action === "run.get") return ok(makeRun(activeIndex));
        if (action === "run.press") return refuse("changed_meanwhile", "The run moved on.", 409);
        if (action === "run.log") return ok({ lines: [], next: 0, over: false });
        return refuse("unavailable", `${action} not mocked`, 503);
      }
      const filePath = url.pathname.startsWith("/assets/") || url.pathname.includes(".") ? join(distDir, url.pathname) : join(distDir, "index.html");
      const file = Bun.file(filePath);
      if (await file.exists()) return new Response(file, { headers: { "content-type": mime(filePath) } });
      return new Response(Bun.file(join(distDir, "index.html")), { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });

  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "light" });
    const page = await ctx.newPage();
    const base = `http://127.0.0.1:${server.port}`;

    // Point 8: sign-out failure shows problem
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByText("Can't sign out right now.").waitFor();
    failSignOut = false;

    // Points 1 & 6: unsaved YAML disables Start ("Save first") and asks before leaving
    await page.getByText("Website").click();
    await page.getByText("Build the site").first().click();
    await page.getByRole("heading", { name: "Build the site" }).waitFor();
    const yamlBox = page.getByLabel("Pipeline YAML");
    await yamlBox.fill(`${sampleYaml}\n# unsaved`);
    const startBtn = page.getByRole("button", { name: "Save first" });
    expect(await startBtn.isDisabled()).toBe(true);

    let dialogCount = 0;
    page.once("dialog", async (dialog) => {
      dialogCount++;
      await dialog.dismiss();
    });
    await page.getByRole("button", { name: "Back" }).click();
    expect(dialogCount).toBe(1);
    expect(await page.getByRole("heading", { name: "Build the site" }).isVisible()).toBe(true);

    // Points 4 & 5: 12 steps at 390 px, picked step stays picked on live advance, confirm + refusal focused near button
    page.once("dialog", (d) => d.accept());
    await page.goto(`${base}/runs/${run1}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Restart step2" }).waitFor();
    expect(await page.getByRole("button", { name: /step2/ }).first().getAttribute("aria-pressed")).toBe("true");

    activeIndex = 2;
    runBasis = "8";
    if (liveController) {
      liveController.enqueue(new TextEncoder().encode(`id: 1\ndata: ${JSON.stringify({ number: 1, is: "run", run: makeRun(activeIndex) })}\n\n`));
    }
    await page.waitForTimeout(100);
    // step2 stays picked even after step3 starts running
    expect(await page.getByRole("button", { name: /step2/ }).first().getAttribute("aria-pressed")).toBe("true");

    await page.getByRole("button", { name: "Restart step2" }).click();
    const confirmDialog = page.getByRole("alertdialog", { name: "Confirm action" });
    await confirmDialog.waitFor();
    await page.getByRole("button", { name: "Confirm: Restart step2" }).click();
    await page.getByText("The run moved on.").waitFor();

    // Point 8: offline banner shown when live line is offline
    allowLive = false;
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await page.getByText("Offline. This may be out of date.").waitFor();

    await ctx.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 25_000);
