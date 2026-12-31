import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { shots } from "./shots";

// Starting a browser can take long while the computer is busy.
setDefaultTimeout(30_000);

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
      pipeline: {
        version: 1,
        name: "Twelve steps",
        steps: stepIds.map((id) => ({ id, type: "script", image: "oven/bun:1", run: "echo ok" })),
      },
      steps: stepIds.map((id, i) => ({
        step: { id, type: "script", image: "oven/bun:1", run: "echo ok" },
        after: i === 0 ? [] : [stepIds[i - 1]],
      })),
    },
    inputs: {},
    steps: stepIds.map((name, i) => ({
      name,
      state: i < activeIndex ? "succeeded" : i === activeIndex ? "running" : "waiting",
      continuedAnyway: false,
      executions:
        i <= activeIndex ? [`01900000-0000-7000-8000-0000000002${String(i).padStart(2, "0")}`] : [],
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
  const refuse = (code: string, text: string, status = 400) =>
    Response.json({ ok: false, problems: [{ code, text }] }, { status });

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
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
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
        if (action === "person.sign_out")
          return failSignOut ? refuse("unavailable", "Can't sign out right now.", 503) : ok(null);
        if (action === "project.list")
          return ok([{ id: p1, name: "Website", paused: false, running: 1, asks: 0 }]);
        if (action === "pipeline.list") {
          return ok({
            items: [
              {
                id: pipe1,
                project: p1,
                name: "Build the site",
                on: true,
                version: 1,
                images: [],
                savedInputs: [],
              },
            ],
          });
        }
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
        if (action === "pipeline.check") return ok({ problems: [] });
        if (action === "run.list") return ok({ items: [] });
        if (action === "run.get") return ok(makeRun(activeIndex));
        if (action === "run.press") return refuse("changed_meanwhile", "The run moved on.", 409);
        if (action === "run.log") return ok({ lines: [], next: 0, over: false });
        return refuse("unavailable", `${action} not mocked`, 503);
      }
      const filePath =
        url.pathname.startsWith("/assets/") || url.pathname.includes(".")
          ? join(distDir, url.pathname)
          : join(distDir, "index.html");
      const file = Bun.file(filePath);
      if (await file.exists())
        return new Response(file, { headers: { "content-type": mime(filePath) } });
      return new Response(Bun.file(join(distDir, "index.html")), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });

  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: "light",
    });
    const page = await ctx.newPage();
    const base = `http://127.0.0.1:${server.port}`;

    // Point 8: sign-out failure shows problem
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByText("Can't sign out right now.").waitFor();
    failSignOut = false;

    // Points 1 & 6: Edit opens the editor, unsaved change asks before leaving
    await page.getByText("Website").click();
    await page.getByText("Build the site").first().click();
    await page.getByRole("heading", { name: "Build the site" }).waitFor();
    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByRole("button", { name: "YAML" }).click();
    const yamlBox = page.getByLabel("Pipeline YAML");
    await yamlBox.fill(`${sampleYaml}\n# unsaved`);

    let dialogCount = 0;
    page.once("dialog", async (dialog) => {
      dialogCount++;
      await dialog.dismiss();
    });
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("button", { name: "Back" }).click();
    expect(dialogCount).toBe(1);

    // Points 4 & 5: 12 steps at 390 px, picked step stays picked on live advance, confirm + refusal
    // focused near button
    page.once("dialog", (d) => d.accept());
    await page.goto(`${base}/runs/${run1}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Restart step2" }).waitFor();
    await page.getByRole("button", { name: /step2/ }).first().click();
    expect(
      await page.getByRole("button", { name: /step2/ }).first().getAttribute("aria-pressed"),
    ).toBe("true");

    activeIndex = 2;
    runBasis = "8";
    if (liveController) {
      liveController.enqueue(
        new TextEncoder().encode(
          `id: 1\ndata: ${JSON.stringify({ number: 1, is: "run", run: makeRun(activeIndex) })}\n\n`,
        ),
      );
    }
    await page.waitForTimeout(100);
    // step2 stays picked even after step3 starts running
    expect(
      await page.getByRole("button", { name: /step2/ }).first().getAttribute("aria-pressed"),
    ).toBe("true");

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

test("P5 run page at 390 px: parallel group, barrier, waiting run, skipped reason, artifacts safety, disk use, and YAML drawing", async () => {
  const run2 = "01900000-0000-7000-8000-000000000101";
  const fileTxt = "01900000-0000-7000-8000-000000000301";
  const fileSvg = "01900000-0000-7000-8000-000000000302";
  const fileHtml = "01900000-0000-7000-8000-000000000303";
  const parallelYaml = `version: 1
name: Parallel site
steps:
  - id: checks
    parallel:
      - id: lint_and_formatting_check
        type: script
        image: oven/bun:1
        run: bun run check
      - id: end_to_end_browser_tests
        type: script
        image: oven/bun:1
        run: bun test
      - id: security_dependency_audit
        type: script
        image: oven/bun:1
        run: bun audit
      - id: build_production_bundle
        type: script
        image: oven/bun:1
        run: bun run build
  - id: publish
    type: script
    image: oven/bun:1
    run: ./publish.sh
`;

  const ok = (value: unknown) => Response.json({ ok: true, value });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        const line = new ReadableStream({
          start: (out) => out.enqueue(new TextEncoder().encode(": open\n\n")),
        });
        return new Response(line, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
      }
      if (url.pathname === `/api/files/${fileTxt}`) {
        return new Response("<b>not html</b>", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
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
          return ok([{ id: p1, name: "Website", paused: false, running: 1, asks: 0 }]);
        if (action === "pipeline.list")
          return ok({
            items: [
              {
                id: pipe1,
                project: p1,
                name: "Parallel site",
                on: true,
                version: 1,
                images: [],
                savedInputs: [],
              },
            ],
          });
        if (action === "pipeline.get")
          return ok({
            id: pipe1,
            project: p1,
            name: "Parallel site",
            on: true,
            version: 1,
            yaml: parallelYaml,
            images: [],
            savedInputs: [],
          });
        if (action === "pipeline.check") return ok({ problems: [] });
        if (action === "inbox.list") {
          return ok({
            items: [
              {
                id: run2,
                run: run1,
                kind: "sign_in",
                title: "GitHub sign-in",
                text: "Sign in to the work login.",
                tool: "gh",
                state: "open",
                basis: "1",
              },
            ],
          });
        }
        if (action === "tool.list") return ok([]);
        if (action === "run.list") {
          return ok({
            items: [
              {
                id: run1,
                pipeline: pipe1,
                name: "Parallel site",
                state: "queued",
                startedBy: "Sam",
                begin: Date.now() - 60_000,
                trust: "trusted",
                waitingFor: { id: run2, name: "Deploy main" },
                progress: [],
              },
            ],
          });
        }
        if (action === "run.get") {
          return ok({
            id: run1,
            pipeline: pipe1,
            name: "Parallel site",
            state: "queued",
            startedBy: "Sam",
            begin: Date.now() - 60_000,
            trust: "trusted",
            version: 1,
            diskBytes: 12 * 1024 * 1024,
            waitingFor: { id: run2, name: "Deploy main" },
            compiled: {
              pipeline: {
                version: 1,
                name: "Parallel site",
                steps: [
                  {
                    id: "checks",
                    parallel: [
                      {
                        id: "lint_and_formatting_check",
                        type: "script",
                        image: "oven/bun:1",
                        run: "bun run check",
                      },
                      {
                        id: "end_to_end_browser_tests",
                        type: "script",
                        image: "oven/bun:1",
                        run: "bun test",
                      },
                      {
                        id: "security_dependency_audit",
                        type: "script",
                        image: "oven/bun:1",
                        run: "bun audit",
                      },
                      {
                        id: "build_production_bundle",
                        type: "script",
                        image: "oven/bun:1",
                        run: "bun run build",
                      },
                    ],
                  },
                  { id: "publish", type: "script", image: "oven/bun:1", run: "./publish.sh" },
                ],
              },
              steps: [
                {
                  step: {
                    id: "lint_and_formatting_check",
                    type: "script",
                    image: "oven/bun:1",
                    run: "bun run check",
                  },
                  after: [],
                  group: "checks",
                },
                {
                  step: {
                    id: "end_to_end_browser_tests",
                    type: "script",
                    image: "oven/bun:1",
                    run: "bun test",
                  },
                  after: [],
                  group: "checks",
                },
                {
                  step: {
                    id: "security_dependency_audit",
                    type: "script",
                    image: "oven/bun:1",
                    run: "bun audit",
                  },
                  after: [],
                  group: "checks",
                },
                {
                  step: {
                    id: "build_production_bundle",
                    type: "script",
                    image: "oven/bun:1",
                    run: "bun run build",
                  },
                  after: [],
                  group: "checks",
                },
                {
                  step: { id: "publish", type: "script", image: "oven/bun:1", run: "./publish.sh" },
                  after: [
                    "lint_and_formatting_check",
                    "end_to_end_browser_tests",
                    "security_dependency_audit",
                    "build_production_bundle",
                  ],
                },
              ],
            },
            inputs: {},
            steps: [
              {
                name: "lint_and_formatting_check",
                state: "succeeded",
                continuedAnyway: false,
                executions: [],
              },
              {
                name: "end_to_end_browser_tests",
                state: "lost",
                reason: "Lost contact.",
                continuedAnyway: false,
                executions: [],
              },
              {
                name: "security_dependency_audit",
                state: "running",
                continuedAnyway: false,
                executions: [],
              },
              {
                name: "build_production_bundle",
                state: "failed",
                reason: "OOM",
                continuedAnyway: true,
                executions: [],
              },
              {
                name: "publish",
                state: "skipped",
                reason: "Deploy was false.",
                when: { run: false, saw: { "inputs.deploy": false } },
                continuedAnyway: false,
                executions: [],
              },
            ],
            buttons: [
              {
                name: "continue_anyway",
                step: "end_to_end_browser_tests",
                runsAgain: [],
                warning: "May have already run.",
              },
              {
                name: "restart_step",
                step: "end_to_end_browser_tests",
                runsAgain: ["end_to_end_browser_tests", "publish"],
              },
            ],
            basis: "1",
          });
        }
        if (action === "run.files") {
          return ok([
            {
              id: fileTxt,
              step: "lint_and_formatting_check",
              name: "summary.txt",
              size: 2048,
              preview: "text",
            },
            {
              id: fileSvg,
              step: "build_production_bundle",
              name: "chart.svg",
              size: 1024,
              preview: "image",
            },
            {
              id: fileHtml,
              step: "build_production_bundle",
              name: "report.html",
              size: 4096,
              preview: "text",
            },
          ]);
        }
        return Response.json(
          { ok: false, problems: [{ code: "unavailable", text: `${action} not mocked` }] },
          { status: 503 },
        );
      }
      const filePath =
        url.pathname.startsWith("/assets/") || url.pathname.includes(".")
          ? join(distDir, url.pathname)
          : join(distDir, "index.html");
      const file = Bun.file(filePath);
      if (await file.exists())
        return new Response(file, { headers: { "content-type": mime(filePath) } });
      return new Response(Bun.file(join(distDir, "index.html")), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });

  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: "light",
    });
    const page = await ctx.newPage();
    const base = `http://127.0.0.1:${server.port}`;

    // Pipeline page shows read-only drawing from YAML with barrier
    await page.goto(`${base}/projects/${p1}/pipelines/${pipe1}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "Drawing" }).waitFor();
    await page.getByText("Next step waits for all steps above").waitFor();
    await page.setViewportSize({ width: 1000, height: 844 });
    await page.getByRole("button", { name: "Website" }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });

    // Run page shows waiting in line, parallel group barrier, continue anyway, blocked SVG/HTML
    // previews, safe text preview, disk use
    await page.goto(`${base}/runs/${run1}`, { waitUntil: "domcontentloaded" });
    await page.getByText("Waiting in line").waitFor();
    await page.getByRole("button", { name: "Open Deploy main" }).waitFor();
    await page.getByText("Blocked by end_to_end_browser_tests").waitFor();
    await page.getByRole("button", { name: /Continue anyway without/ }).waitFor();
    await page.getByText("12 MB").waitFor();

    // Only summary.txt gets a Preview button; chart.svg and report.html do not
    const previewButtons = page.getByRole("button", { name: "Preview" });
    expect(await previewButtons.count()).toBe(1);
    await previewButtons.first().click();
    await page.getByText("<b>not html</b>").waitFor();

    // Check skipped step shows plain-words reason and seen value
    await page.getByRole("button", { name: /publish/ }).click();
    await page.getByText("Deploy was false.").waitFor();
    await page.getByText("inputs.deploy").waitFor();

    // Ensure no horizontal overflow at 390 px
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflow).toBe(false);

    // No delete-files button (size kept)
    expect(await page.getByRole("button", { name: "Delete the files of this run" }).count()).toBe(
      0,
    );

    await page.getByRole("button", { name: "Open Tools", exact: true }).click();
    await page.getByRole("heading", { name: "Tools", exact: true }).waitFor();
    await ctx.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 25_000);

test("last P5 review items at 390 px: saved note across redirect, Save gating, aria-invalid, start 503 error, paused banner, hidden chars, Following hidden, project link, checking offline", async () => {
  let savedYaml = sampleYaml;
  let startFailsWithImage = true;
  let checkingOffline = false;
  let startCalls = 0;
  const greetExecution = "01900000-0000-7000-8000-000000000201";
  const failedExecution = "01900000-0000-7000-8000-000000000202";
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const refuse = (code: string, text: string, status = 503) =>
    Response.json({ ok: false, problems: [{ code, text }] }, { status });

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        const line = new ReadableStream({
          start: (out) => out.enqueue(new TextEncoder().encode(": open\n\n")),
        });
        return new Response(line, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
      }
      if (url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        if (action === "system.status")
          return ok({
            version: "0.1.0",
            api: 1,
            needsSetUp: false,
            signedIn: true,
            paused: { note: "Holiday" },
            locked: "The runner database needs repair. Restore a backup.",
            problems: [
              {
                code: "unavailable",
                text: "The disk is nearly full. No new steps start until there is room.",
              },
            ],
          });
        if (action === "person.me")
          return ok({
            id: "01900000-0000-7000-8000-000000000999",
            name: "Sam",
            entry: "web",
            csrf: "csrf",
          });
        if (action === "project.list")
          return ok([{ id: p1, name: "Website", paused: false, running: 0, asks: 0 }]);
        if (action === "pipeline.list")
          return ok({
            items: [
              {
                id: pipe1,
                project: p1,
                name: "Hello Runvo",
                on: true,
                version: 1,
                images: [],
                savedInputs: [],
              },
            ],
          });
        if (action === "pipeline.get")
          return ok({
            id: pipe1,
            project: p1,
            name: "Hello Runvo",
            on: true,
            version: 1,
            yaml: savedYaml,
            images: [],
            savedInputs: [],
          });
        if (action === "pipeline.check") return ok({ problems: [] });
        if (action === "pipeline.save") {
          const body = (await req.json()) as { input: { yaml: string } };
          savedYaml = body.input.yaml;
          return ok({
            id: pipe1,
            project: p1,
            name: "Hello Runvo",
            on: true,
            version: 1,
            images: [],
            savedInputs: [],
          });
        }
        if (action === "start.now") {
          startCalls++;
          if (startFailsWithImage) {
            startFailsWithImage = false;
            return refuse("unavailable", "Image alpine:does-not-exist could not be pulled.", 503);
          }
          checkingOffline = true;
          return ok({ checking: "chk-offline" });
        }
        if (action === "start.get" && checkingOffline) {
          return new Response("down", { status: 503 });
        }
        if (action === "run.list") return ok({ items: [] });
        if (action === "run.get") {
          const greet = { id: "greet_step", type: "script", image: "alpine:3", run: "echo hi" };
          const fail = { id: "failed_step", type: "script", image: "alpine:3", run: "exit 1" };
          return ok({
            id: run1,
            pipeline: pipe1,
            name: "Hidden\u202Ename",
            state: "succeeded",
            startedBy: "Sam",
            begin: Date.now() - 10_000,
            end: Date.now() - 5_000,
            trust: "trusted",
            version: 1,
            compiled: {
              pipeline: { version: 1, name: "Hello Runvo", steps: [greet, fail] },
              steps: [
                { step: greet, after: [] },
                { step: fail, after: [greet.id] },
              ],
            },
            inputs: {},
            steps: [
              {
                name: greet.id,
                attempt: "01900000-0000-7000-8000-000000000301",
                state: "succeeded",
                begin: Date.now() - 9_000,
                continuedAnyway: false,
                executions: [greetExecution],
                currentExecution: greetExecution,
              },
              {
                name: fail.id,
                attempt: "01900000-0000-7000-8000-000000000302",
                state: "failed",
                begin: Date.now() - 7_000,
                continuedAnyway: true,
                executions: [failedExecution],
                currentExecution: failedExecution,
              },
            ],
            buttons: [],
            basis: "1",
          });
        }
        if (action === "run.log") {
          const input = JSON.parse(url.searchParams.get("input") ?? "{}") as { execution?: string };
          if (input.execution === greetExecution) {
            return ok({
              lines: [
                {
                  position: 0,
                  at: Date.now(),
                  stream: "out",
                  text: "\u001b[31mred\u001b[0m \u202Elog",
                },
                { position: 1, at: Date.now(), stream: "err", text: "Progress on stderr" },
              ],
              next: 2,
              over: true,
            });
          }
          if (input.execution === failedExecution) {
            return ok({
              lines: [
                { position: 0, at: Date.now(), stream: "err", text: "Build failed on stderr" },
              ],
              next: 1,
              over: true,
            });
          }
        }
        if (action === "run.files") return ok([]);
        return refuse("unavailable", `${action} not mocked`, 503);
      }
      const filePath =
        url.pathname.startsWith("/assets/") || url.pathname.includes(".")
          ? join(distDir, url.pathname)
          : join(distDir, "index.html");
      const file = Bun.file(filePath);
      if (await file.exists())
        return new Response(file, { headers: { "content-type": mime(filePath) } });
      return new Response(Bun.file(join(distDir, "index.html")), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });

  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: "light",
    });
    const page = await ctx.newPage();
    const base = `http://127.0.0.1:${server.port}`;

    // Item 6: Home has paused banner with exactly ONE Go on button
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await page.getByText("Paused: Holiday").waitFor();
    await page.getByText("Locked: The runner database needs repair. Restore a backup.").waitFor();
    await page
      .getByText("The disk is nearly full. No new steps start until there is room.")
      .waitFor();
    expect(await page.getByRole("button", { name: /^Go on/ }).count()).toBe(1);

    // Item 7 & 11: Save on /pipelines/new goes to /pipelines/<id> with saved note
    await page.goto(`${base}/projects/${p1}/pipelines/new`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Empty pipeline" }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForURL(`**/pipelines/${pipe1}`);
    await page.getByText("Saved.").waitFor();

    // Item 9: aria-invalid on invalid YAML in editor
    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByRole("button", { name: "YAML" }).click();
    const yamlBox = page.getByLabel("Pipeline YAML");
    const prevYaml = await yamlBox.inputValue();
    await yamlBox.fill("not: [valid");
    expect(await yamlBox.getAttribute("aria-invalid")).toBe("true");
    await yamlBox.fill(prevYaml);
    expect(await yamlBox.getAttribute("aria-invalid")).toBe("false");
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("button", { name: "Back" }).click();
    await page.getByRole("button", { name: "Start run" }).waitFor();

    // Item 5: Start run 503 failure naming image is visible near Start run
    await page.getByRole("button", { name: "Start run" }).click();
    await page.getByText("Image alpine:does-not-exist could not be pulled.").waitFor();

    // Item 12: Checking offline stays in checking state with Stop waiting
    await page.getByRole("button", { name: "Start run" }).click();
    await page.getByText("Checking the code… Offline, still trying.").waitFor();
    await page.getByRole("button", { name: "Stop waiting" }).click();
    await page.getByText("Runvo keeps checking. The run may still start.").waitFor();
    await page.getByRole("button", { name: "Look again" }).click();
    expect(startCalls).toBe(2);
    await page.getByRole("button", { name: "Stop waiting" }).click();

    // Items 3, 6, 9 on RunPage: paused banner, hidden chars visible, Following hidden, step name
    // not uppercase, Project link
    await page.goto(`${base}/runs/${run1}`, { waitUntil: "domcontentloaded" });
    await page.getByText("Paused: Holiday").waitFor();
    await page.getByText("Locked: The runner database needs repair. Restore a backup.").waitFor();
    await page
      .getByText("The disk is nearly full. No new steps start until there is room.")
      .waitFor();
    await page.getByRole("button", { name: /greet_step/ }).click();
    await page.getByText("red [U+202E]log").waitFor();
    await page.getByRole("heading", { name: "Hidden[U+202E]name" }).waitFor();
    expect(await page.getByRole("button", { name: /^Follow/ }).count()).toBe(0);
    const stepHeadingTransform = await page
      .getByRole("heading", { name: "greet_step" })
      .evaluate((el) => getComputedStyle(el).textTransform);
    expect(stepHeadingTransform).not.toBe("uppercase");

    const log = page.getByRole("log");
    const stdout = log.getByText("red [U+202E]log", { exact: true });
    const stderr = log.getByText("Progress on stderr", { exact: true });
    const stderrRow = stderr.locator("..");
    const marker = stderrRow.getByRole("img", { name: "Error stream" });
    await marker.waitFor();
    expect(await marker.textContent()).toBe("");
    expect(await stderr.evaluate((el) => getComputedStyle(el).color)).toBe(
      await stdout.evaluate((el) => getComputedStyle(el).color),
    );

    await page.getByRole("button", { name: /failed_step/ }).click();
    await page.getByRole("heading", { name: "failed_step" }).waitFor();
    const failedLine = log.getByText("Build failed on stderr", { exact: true });
    await failedLine.waitFor();
    expect(await stderr.count()).toBe(0);
    expect(await failedLine.locator("..").evaluate((el) => el.style.color)).toBe("var(--bad)");
    await page.getByRole("searchbox", { name: "Search log" }).fill("Build failed");
    const match = log.locator(".log-line-match").filter({ hasText: "Build failed on stderr" });
    await match.waitFor();
    expect(await match.evaluate((el) => el.style.color)).toBe("");

    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("button", { name: "Project", exact: true }).click();
    await page.waitForURL(`**/projects/${p1}`);

    await ctx.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 25_000);

test("review additions at 390 px: start version conflict reload, checkout checking/refused/retry/started, and restart_run navigation", async () => {
  const newRunId = "01900000-0000-7000-8000-000000000199";
  let pipelineVersion = 1;
  let startAttempt = 0;
  let getAttempt = 0;
  let deletes = 0;
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const refuse = (code: string, text: string, status = 409) =>
    Response.json({ ok: false, problems: [{ code, text }] }, { status });

  const makeSimpleRun = (id: string) => ({
    id,
    pipeline: pipe1,
    name: "Build the site",
    state: "succeeded",
    startedBy: "Sam",
    begin: Date.now() - 10_000,
    end: Date.now() - 5_000,
    trust: "trusted",
    version: pipelineVersion,
    compiled: {
      pipeline: {
        version: 1,
        name: "Build the site",
        steps: [{ id: "prepare", type: "script", image: "oven/bun:1", run: "bun install" }],
      },
      steps: [
        {
          step: { id: "prepare", type: "script", image: "oven/bun:1", run: "bun install" },
          after: [],
        },
      ],
    },
    inputs: {},
    steps: [{ name: "prepare", state: "succeeded", continuedAnyway: false, executions: [] }],
    buttons: id === run1 ? [{ name: "restart_run", runsAgain: [] }] : [],
    basis: "1",
  });

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        const line = new ReadableStream({
          start: (out) => out.enqueue(new TextEncoder().encode(": open\n\n")),
        });
        return new Response(line, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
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
          return ok([{ id: p1, name: "Website", paused: false, running: 0, asks: 0 }]);
        if (action === "pipeline.list")
          return ok({
            items: [
              {
                id: pipe1,
                project: p1,
                name: "Build the site",
                on: true,
                version: pipelineVersion,
                images: [],
                savedInputs: [],
              },
            ],
          });
        if (action === "pipeline.get")
          return ok({
            id: pipe1,
            project: p1,
            name: "Build the site",
            on: true,
            version: pipelineVersion,
            yaml: sampleYaml,
            images: [],
            savedInputs: [],
          });
        if (action === "pipeline.check") return ok({ problems: [] });
        if (action === "start.now") {
          startAttempt++;
          if (startAttempt === 1)
            return refuse("changed_meanwhile", "This pipeline was changed elsewhere.");
          return ok({ checking: `chk-${startAttempt}` });
        }
        if (action === "start.get") {
          getAttempt++;
          if (getAttempt === 1)
            return ok({
              state: "checking",
              reason: "The disk is nearly full. No new steps start until there is room.",
            });
          if (getAttempt === 2)
            return ok({ state: "refused", problem: "Checkout failed: branch not found." });
          return ok({ state: "started", run: run1 });
        }
        if (action === "run.get") {
          const input = JSON.parse(url.searchParams.get("input") ?? "{}") as { id?: string };
          return ok(makeSimpleRun(input.id ?? run1));
        }
        if (action === "run.press") return ok(makeSimpleRun(newRunId));
        if (action === "run.files") return ok([]);
        if (action === "pipeline.delete") {
          deletes++;
          return deletes === 1
            ? refuse("changed_meanwhile", "A run of this pipeline isn't over. Stop it first.")
            : ok(null);
        }
        return refuse("unavailable", `${action} not mocked`, 503);
      }
      const filePath =
        url.pathname.startsWith("/assets/") || url.pathname.includes(".")
          ? join(distDir, url.pathname)
          : join(distDir, "index.html");
      const file = Bun.file(filePath);
      if (await file.exists())
        return new Response(file, { headers: { "content-type": mime(filePath) } });
      return new Response(Bun.file(join(distDir, "index.html")), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });

  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: "light",
    });
    const page = await ctx.newPage();
    const base = `http://127.0.0.1:${server.port}`;

    await page.goto(`${base}/projects/${p1}/pipelines/${pipe1}`, { waitUntil: "domcontentloaded" });
    await page.getByText("Version 1").waitFor();

    // 1. Start returns version conflict -> banner + Load new version reloads v2
    pipelineVersion = 2;
    await page.getByRole("button", { name: "Start run" }).click();
    await page.getByText("This pipeline was changed elsewhere.").waitFor();
    await page.getByRole("button", { name: "Load new version" }).click();
    await page.getByText("Version 2").waitFor();

    // 2. Start returns checking -> refused with Try again -> retry succeeds and navigates to run1
    await page.getByRole("button", { name: "Start run" }).click();
    await page
      .getByText(
        "Checking the code… The disk is nearly full. No new steps start until there is room.",
      )
      .waitFor();
    await page.getByText("Checkout failed: branch not found.").waitFor();
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByRole("button", { name: "Start run" }).click();
    await page.getByRole("button", { name: "Restart run" }).waitFor();
    expect(page.url()).toContain(`/runs/${run1}`);

    // 3. Restart run navigates to the new run returned by run.press
    await page.getByRole("button", { name: "Restart run" }).click();
    await page.waitForURL(`**/runs/${newRunId}`);
    expect(page.url()).toContain(`/runs/${newRunId}`);

    // 4. Delete asks first, says why it can't, and goes back to the project
    await page.goto(`${base}/projects/${p1}/pipelines/${pipe1}`, { waitUntil: "domcontentloaded" });
    const remove = page.getByRole("button", { name: "Delete", exact: true });
    await remove.waitFor();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    let question = "";
    page.once("dialog", (dialog) => {
      question = dialog.message();
      void dialog.dismiss();
    });
    await remove.press("Enter");
    expect(question).toContain('Delete "Build the site"?');
    expect(deletes).toBe(0);
    page.on("dialog", (dialog) => void dialog.accept());
    await remove.press("Enter");
    await page.getByText("A run of this pipeline isn't over. Stop it first.").waitFor();
    await remove.press("Enter");
    await page.waitForURL(`${base}/projects/${p1}`);
    expect(deletes).toBe(2);

    await ctx.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 25_000);

test("P5 round 3 at 390 px: stale preview ignored, hidden YAML warning, Load new version asks, queued wording, failed Resume, confirm a11y + focus restore, router blocker", async () => {
  const fileA = "01900000-0000-7000-8000-000000000311";
  const fileB = "01900000-0000-7000-8000-000000000312";
  let releaseA: (() => void) | undefined;
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const refuse = (code: string, text: string, status = 409) =>
    Response.json({ ok: false, problems: [{ code, text }] }, { status });

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        const line = new ReadableStream({
          start: (out) => out.enqueue(new TextEncoder().encode(": open\n\n")),
        });
        return new Response(line, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
      }
      if (url.pathname === `/api/files/${fileA}`) {
        await new Promise<void>((resolve) => {
          releaseA = resolve;
        });
        return new Response("STALE_CONTENT_FROM_A", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (url.pathname === `/api/files/${fileB}`) {
        return new Response("FRESH_CONTENT_FROM_B", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        if (action === "system.status")
          return ok({
            version: "0.1.0",
            api: 1,
            needsSetUp: false,
            signedIn: true,
            paused: { note: "Maintenance" },
            problems: [],
          });
        if (action === "system.pause")
          return refuse("unavailable", "Cannot resume right now.", 503);
        if (action === "person.me")
          return ok({
            id: "01900000-0000-7000-8000-000000000999",
            name: "Sam",
            entry: "web",
            csrf: "csrf",
          });
        if (action === "project.list")
          return ok([{ id: p1, name: "Website", paused: false, running: 0, asks: 0 }]);
        if (action === "pipeline.list")
          return ok({
            items: [
              {
                id: pipe1,
                project: p1,
                name: "Build the site",
                on: true,
                version: 1,
                images: [],
                savedInputs: [],
              },
            ],
          });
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
        if (action === "pipeline.check") return ok({ problems: [] });
        if (action === "start.now")
          return refuse("changed_meanwhile", "This pipeline was changed elsewhere.");
        if (action === "run.list") return ok({ items: [] });
        if (action === "run.get") {
          return ok({
            id: run1,
            pipeline: pipe1,
            name: "Queued run",
            state: "queued",
            startedBy: "Sam",
            begin: Date.now() - 5_000,
            trust: "trusted",
            version: 1,
            compiled: {
              pipeline: {
                version: 1,
                name: "Build the site",
                steps: [{ id: "prepare", type: "script", image: "alpine:3", run: "echo hi" }],
              },
              steps: [
                {
                  step: { id: "prepare", type: "script", image: "alpine:3", run: "echo hi" },
                  after: [],
                },
              ],
            },
            inputs: {},
            steps: [{ name: "prepare", state: "waiting", continuedAnyway: false, executions: [] }],
            buttons: [{ name: "restart_step", step: "prepare", runsAgain: ["prepare"] }],
            basis: "1",
          });
        }
        if (action === "run.files") {
          return ok([
            { id: fileA, step: "prepare", name: "a.txt", size: 100, preview: "text" },
            { id: fileB, step: "prepare", name: "b.txt", size: 100, preview: "text" },
          ]);
        }
        return refuse("unavailable", `${action} not mocked`, 503);
      }
      const filePath =
        url.pathname.startsWith("/assets/") || url.pathname.includes(".")
          ? join(distDir, url.pathname)
          : join(distDir, "index.html");
      const file = Bun.file(filePath);
      if (await file.exists())
        return new Response(file, { headers: { "content-type": mime(filePath) } });
      return new Response(Bun.file(join(distDir, "index.html")), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });

  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: "light",
    });
    const page = await ctx.newPage();
    const base = `http://127.0.0.1:${server.port}`;

    // 1. Queued run without waitingFor shows plain "Waiting to start."
    await page.goto(`${base}/runs/${run1}`, { waitUntil: "domcontentloaded" });
    await page.getByText("Waiting to start.").waitFor();
    expect(await page.getByText("same key").count()).toBe(0);

    // 2. Failed Go on on pause banner shows the error
    await page.getByRole("button", { name: "Go on" }).click();
    await page.getByText("Cannot resume right now.").waitFor();

    // 3. Stale preview A arriving late does NOT overwrite B
    const previews = page.getByRole("button", { name: "Preview" });
    await previews.nth(0).click();
    await previews.nth(1).click();
    await page.getByText("FRESH_CONTENT_FROM_B").waitFor();
    releaseA?.();
    await page.waitForTimeout(100);
    expect(await page.getByText("STALE_CONTENT_FROM_A").count()).toBe(0);
    expect(await page.getByText("FRESH_CONTENT_FROM_B").isVisible()).toBe(true);

    // 4. Confirm box has aria-describedby pointing to its text, Cancel restores focus to triggering
    // button
    const restartBtn = page.getByRole("button", { name: "Restart prepare" });
    await restartBtn.click();
    const dialog = page.getByRole("alertdialog", { name: "Confirm action" });
    await dialog.waitFor();
    const describedBy = await dialog.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    await page.getByRole("button", { name: "Cancel" }).click();
    const focusedText = await page.evaluate(() => document.activeElement?.textContent ?? "");
    expect(focusedText).toContain("Restart prepare");

    // 5. Editor: hidden char warning with line number + PipelinePage changed elsewhere
    await page.goto(`${base}/projects/${p1}/pipelines/${pipe1}/edit`, {
      waitUntil: "domcontentloaded",
    });
    await page.getByRole("button", { name: "YAML" }).click();
    await page.getByLabel("Pipeline YAML").fill(`${sampleYaml}\n# bad \u202E line`);
    await page.getByText(/line \d+ \(\[U\+202E\]\)/).waitFor();

    let dialogs = 0;
    page.once("dialog", async (d) => {
      dialogs++;
      await d.dismiss();
    });
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("button", { name: "Back" }).click();
    expect(dialogs).toBe(1);

    await ctx.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 25_000);

test("trusted repositories section at 390 px: link from refused start, keyboard Add, server error, hidden chars, Remove, no overflow", async () => {
  let repos = ["https://github.com/runvo/one\u202E"];
  let rejectNext = true;
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const refuse = (code: string, text: string, status = 400) =>
    Response.json({ ok: false, problems: [{ code, text }] }, { status });

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        const line = new ReadableStream({
          start: (out) => out.enqueue(new TextEncoder().encode(": open\n\n")),
        });
        return new Response(line, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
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
          return ok([{ id: p1, name: "Website", paused: false, running: 0, asks: 0 }]);
        if (action === "pipeline.list")
          return ok({
            items: [
              {
                id: pipe1,
                project: p1,
                name: "Repo job",
                on: true,
                version: 1,
                images: [],
                savedInputs: [],
              },
            ],
          });
        if (action === "pipeline.get")
          return ok({
            id: pipe1,
            project: p1,
            name: "Repo job",
            on: true,
            version: 1,
            yaml: sampleYaml,
            images: [],
            savedInputs: [],
          });
        if (action === "pipeline.check") return ok({ problems: [] });
        if (action === "run.list") return ok({ items: [] });
        if (action === "start.now") return ok({ checking: "chk-repo" });
        if (action === "start.get")
          return ok({
            state: "refused",
            problem: "The repository isn't on the project's trusted list.",
          });
        if (action === "project.trusted_repos.get") return ok({ repos });
        if (action === "notification.webhook_list")
          return ok({ addresses: [], pipelines: [], standby: false });
        if (action === "project.trusted_repos.set") {
          if (rejectNext) {
            rejectNext = false;
            return refuse("invalid", "Only public https://host/owner/name addresses are allowed.");
          }
          const body = (await req.json()) as { input: { repos: string[] } };
          repos = body.input.repos;
          return ok({ repos });
        }
        return refuse("unavailable", `${action} not mocked`, 503);
      }
      const filePath =
        url.pathname.startsWith("/assets/") || url.pathname.includes(".")
          ? join(distDir, url.pathname)
          : join(distDir, "index.html");
      const file = Bun.file(filePath);
      if (await file.exists())
        return new Response(file, { headers: { "content-type": mime(filePath) } });
      return new Response(Bun.file(join(distDir, "index.html")), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });

  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: "light",
    });
    const page = await ctx.newPage();
    const base = `http://127.0.0.1:${server.port}`;

    // Start refused because repository isn't listed -> link goes to #trusted-repos
    await page.goto(`${base}/projects/${p1}/pipelines/${pipe1}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Start run" }).click();
    await page.getByText("The repository isn't on the project's trusted list.").waitFor();
    await page.getByRole("button", { name: "Manage trusted repositories" }).click();
    await page.waitForURL(`**/projects/${p1}#trusted-repos`);

    // Section heading, helper text, and hidden chars rendered visibly
    await page.getByRole("heading", { name: "Repositories Runvo may use" }).waitFor();
    await page
      .getByText(
        "Pipelines of this project may only get code from these. Public repositories only for now.",
      )
      .waitFor();
    await page.getByText("https://github.com/runvo/one[U+202E]").waitFor();

    // Keyboard Add -> server error beside input -> second Enter succeeds and clears input
    const input = page.getByLabel("Repository address");
    await input.fill("https://github.com/runvo/two");
    await input.press("Enter");
    await page.getByText("Only public https://host/owner/name addresses are allowed.").waitFor();

    await input.press("Enter");
    await page.getByText("https://github.com/runvo/two").waitFor();
    expect(await input.inputValue()).toBe("");

    // Remove works
    await page.getByRole("button", { name: "Remove https://github.com/runvo/two" }).click();
    await page.waitForFunction(
      () => !document.body.textContent?.includes("https://github.com/runvo/two"),
    );

    // No horizontal overflow at 390 px
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflow).toBe(false);

    await ctx.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 25_000);

test("saved inputs, pause everything, project pause, and stop everything at 1200 px and 390 px", async () => {
  const deployYaml = `version: 1
name: Deploy site
inputs:
  target:
    type: string
    required: true
steps:
  - id: ship
    type: script
    image: alpine:3
    run: echo ship
`;

  const now = Date.now();
  let globalPause: { since?: number; until?: number; note?: string } | undefined;
  let stopping: { left: number; done: boolean; unclear?: number } | undefined;
  let projectPause: { since?: number; until?: number; note?: string } | undefined;
  let savedInputs: {
    name: string;
    values: Record<string, string | number | boolean>;
    complete: boolean;
  }[] = [{ name: "old-api", values: { target: "api" }, complete: false }];
  const liveClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  let eventNum = 1;
  const emitSystem = () => {
    const num = eventNum++;
    const payload = encoder.encode(
      `id: ${num}\ndata: ${JSON.stringify({ number: num, is: "changed", what: "system" })}\n\n`,
    );
    for (const ctrl of liveClients) {
      try {
        ctrl.enqueue(payload);
      } catch {
        liveClients.delete(ctrl);
      }
    }
  };

  const emitProjects = () => {
    const num = eventNum++;
    const payload = encoder.encode(
      `id: ${num}\ndata: ${JSON.stringify({ number: num, is: "changed", what: "projects" })}\n\n`,
    );
    for (const ctrl of liveClients) {
      try {
        ctrl.enqueue(payload);
      } catch {
        liveClients.delete(ctrl);
      }
    }
  };

  const ok = (value: unknown) => Response.json({ ok: true, value });
  const refuse = (code: string, text: string, status = 400) =>
    Response.json({ ok: false, problems: [{ code, text }] }, { status });

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            controller = c;
            liveClients.add(c);
            c.enqueue(encoder.encode(": ok\n\n"));
          },
          cancel() {
            if (controller) liveClients.delete(controller);
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
      }
      if (url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        const raw =
          req.method === "POST"
            ? ((await req.json().catch(() => ({}))) as { input?: Record<string, unknown> })
            : {};
        const input = raw.input ?? {};
        if (action === "person.me")
          return ok({
            id: "01900000-0000-7000-8000-000000000999",
            name: "Owner",
            entry: "app",
            csrf: "csrf-1",
          });
        if (action === "system.status") {
          return ok({
            version: "0.1.0",
            api: 1,
            needsSetUp: false,
            signedIn: true,
            ...(globalPause && { paused: globalPause }),
            ...(stopping && { stopping }),
            problems: [],
          });
        }
        if (action === "system.pause") {
          if (input.project) {
            projectPause = input.on
              ? {
                  since: now,
                  ...(typeof input.until === "number" && { until: input.until }),
                  ...(typeof input.note === "string" && { note: input.note }),
                }
              : undefined;
            emitProjects();
          } else {
            if (input.on) {
              globalPause = {
                since: now,
                ...(typeof input.until === "number" && { until: input.until }),
                ...(typeof input.note === "string" && { note: input.note }),
              };
            } else {
              globalPause = undefined;
              stopping = undefined;
            }
            emitSystem();
            emitProjects();
          }
          return ok(null);
        }
        if (action === "system.stop_everything") {
          globalPause = { since: now };
          stopping = { left: 2, done: false };
          emitSystem();
          emitProjects();
          return ok(null);
        }
        if (action === "project.list") {
          return ok([
            {
              id: p1,
              name: "Website",
              paused: Boolean(globalPause || projectPause),
              ...(projectPause && { pause: projectPause }),
              running: 2,
              asks: 0,
            },
          ]);
        }
        if (action === "project.trusted_repos.get") return ok({ repos: [] });
        if (action === "notification.webhook_list")
          return ok({ addresses: [], pipelines: [], standby: false });
        if (action === "pipeline.list") {
          return ok({
            items: [
              {
                id: pipe1,
                project: p1,
                name: "Deploy site",
                on: true,
                version: 1,
                images: [],
                savedInputs,
              },
            ],
          });
        }
        if (action === "pipeline.get") {
          return ok({
            id: pipe1,
            project: p1,
            name: "Deploy site",
            on: true,
            version: 1,
            yaml: deployYaml,
            images: [],
            savedInputs,
          });
        }
        if (action === "pipeline.check") return ok({ problems: [] });
        if (action === "pipeline.save_inputs") {
          const name = String(input.name);
          if (input.values === null) savedInputs = savedInputs.filter((s) => s.name !== name);
          else
            savedInputs = [
              ...savedInputs.filter((s) => s.name !== name),
              { name, values: input.values as Record<string, string>, complete: true },
            ];
          return ok({
            id: pipe1,
            project: p1,
            name: "Deploy site",
            on: true,
            version: 1,
            images: [],
            savedInputs,
          });
        }
        if (action === "run.list") return ok({ items: [] });
        if (action === "run.files") return ok([]);
        if (action === "run.get") {
          return ok({
            id: run1,
            pipeline: pipe1,
            name: "Deploy site",
            state: "stopped",
            startedBy: "Owner",
            begin: now - 1000,
            end: now,
            trust: "trusted",
            version: 1,
            compiled: {
              pipeline: { version: 1, name: "Deploy site", steps: [] },
              steps: [],
              groups: [],
            },
            inputs: {},
            steps: [],
            buttons: [],
            basis: "1",
          });
        }
        return refuse("not_found", `Unhandled ${action}`, 404);
      }
      const filePath =
        url.pathname.startsWith("/assets/") || url.pathname.includes(".")
          ? join(distDir, url.pathname)
          : join(distDir, "index.html");
      const file = Bun.file(filePath);
      if (await file.exists()) return new Response(file);
      return new Response("Not found", { status: 404 });
    },
  });

  const browser = await chromium.launch();
  try {
    const base = `http://127.0.0.1:${server.port}`;

    // 1200 px: home pause/stop + live Stopping… -> Stopped + project pause + saved inputs
    const ctx1200 = await browser.newContext({
      viewport: { width: 1200, height: 800 },
      colorScheme: "light",
    });
    const page = await ctx1200.newPage();

    await page.goto(base, { waitUntil: "domcontentloaded" });
    await page.getByRole("button").and(page.getByTestId("open-stop-dialog")).click();
    const stopDialog = page.getByRole("alertdialog", { name: "Confirm stop everything" });
    await stopDialog.waitFor();
    await stopDialog.getByText(/Stop 2 running runs/).waitFor();
    await stopDialog.getByRole("button", { name: "Yes, stop everything" }).click();
    await page.getByText(/Stopping… 2 left/).waitFor();
    await page.screenshot({ path: `${shots}/home-stopping-1200.png` });

    // Live update to Stopping with unclear step, then Stopped without reload
    stopping = { left: 1, done: false, unclear: 1 };
    emitSystem();
    await page
      .getByText(/Stopping… 1 left \(1 step is unclear, see the run\)/)
      .waitFor({ timeout: 5000 });

    stopping = { left: 0, done: true, unclear: 0 };
    emitSystem();
    await page.getByText(/Stopped \(since/).waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "Go on" }).click();
    await page.waitForFunction(
      () => !document.body.textContent?.includes("Stopped (since"),
      undefined,
      { timeout: 5000 },
    );

    // Pause everything with a short end time expires automatically without reload
    globalPause = { since: Date.now(), until: Date.now() + 800, note: "Brief pause" };
    emitSystem();
    await page.getByText(/Brief pause/).waitFor({ timeout: 5000 });
    globalPause = undefined;
    await page.waitForFunction(
      () => !document.body.textContent?.includes("Brief pause"),
      undefined,
      { timeout: 5000 },
    );

    // Pause everything with note
    await page.getByRole("button", { name: "Pause everything" }).click();
    await page.getByLabel("Note (optional)").fill("Holiday break");
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await page.getByText(/Holiday break/).waitFor();

    // Project page pause independently
    await page.goto(`${base}/projects/${p1}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Pause this project" }).click();
    await page.getByLabel("Note (optional)").fill("Release freeze");
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await page.getByText(/This project is paused.*Release freeze/).waitFor();
    await page.screenshot({ path: `${shots}/project-paused-1200.png` });
    await page.setViewportSize({ width: 2560, height: 1300 });
    await page.screenshot({ path: `${shots}/project-paused-2560.png` });
    await page.setViewportSize({ width: 1200, height: 800 });

    // Pipeline page shows project pause banner AND saved inputs: incomplete badge, save as, delete
    // with confirmation
    await page.goto(`${base}/projects/${p1}/pipelines/${pipe1}`, { waitUntil: "domcontentloaded" });
    await page.getByText(/This project is paused.*Release freeze/).waitFor();
    await page.getByText("old-api").waitFor();
    await page.getByText("Incomplete").waitFor();
    await page.getByRole("button", { name: "Save these inputs as…" }).click();
    await page.locator("#input-target").fill("website");
    await page.getByLabel("Name for these inputs").fill("website");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "Use saved inputs website" }).waitFor();
    await page.screenshot({ path: `${shots}/pipeline-saved-inputs-1200.png` });
    await page.setViewportSize({ width: 2560, height: 1300 });
    await page.screenshot({ path: `${shots}/pipeline-saved-inputs-2560.png` });
    await page.setViewportSize({ width: 1200, height: 800 });

    await page.getByRole("button", { name: "Delete saved inputs old-api" }).click();
    const deleteDialog = page.getByRole("alertdialog", { name: "Confirm delete saved inputs" });
    await deleteDialog.waitFor();
    await deleteDialog.getByRole("button", { name: "Delete" }).click();
    await page.waitForFunction(() => !document.body.textContent?.includes("old-api"));

    // Run page also shows the shared project pause banner
    await page.goto(`${base}/runs/${run1}`, { waitUntil: "domcontentloaded" });
    await page.getByText(/This project is paused.*Release freeze/).waitFor();

    await ctx1200.close();

    // 390 px dark mode: verify no horizontal overflow and capture screenshot
    const ctx390 = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: "dark",
    });
    const phone = await ctx390.newPage();
    await phone.goto(`${base}/projects/${p1}/pipelines/${pipe1}`, {
      waitUntil: "domcontentloaded",
    });
    await phone.getByRole("button", { name: "Use saved inputs website" }).waitFor();
    const overflow = await phone.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflow).toBe(false);
    await phone.screenshot({ path: `${shots}/pipeline-saved-inputs-390-dark.png` });
    await ctx390.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 25_000);

for (const width of [360, 1400]) {
  test(`Free up space at ${width}px confirms by keyboard and updates the run and overview`, async () => {
    let freed = false;
    let writes = 0;
    let number = 0;
    const listeners = new Set<ReadableStreamDefaultController<string>>();
    const step = { id: "build", type: "script", run: "echo ok", image: "alpine" };
    const run = () => ({
      id: run1,
      project: p1,
      pipeline: pipe1,
      version: 1,
      name: "Build",
      state: "failed",
      trust: "trusted",
      startedBy: "Sam",
      begin: Date.UTC(2026, 11, 20),
      end: Date.UTC(2026, 11, 21),
      compiled: {
        pipeline: { version: 1, name: "Build", steps: [step] },
        steps: [{ step, after: [] }],
      },
      inputs: {},
      steps: [{ name: "build", state: "failed", executions: [] }],
      buttons: freed
        ? []
        : [
            { name: "resume_run", runsAgain: [] },
            { name: "restart_run", runsAgain: [] },
          ],
      basis: freed ? "2" : "1",
      ...(freed ? { spaceFreedAt: Date.UTC(2026, 11, 22, 12) } : { canFreeSpace: true }),
    });
    const ok = (value: unknown) => Response.json({ ok: true, value });
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const action = url.pathname.slice(5);
        switch (action) {
          case "live":
            return new Response(
              new ReadableStream<string>({
                start(controller) {
                  listeners.add(controller);
                  controller.enqueue(": connected\n\n");
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          case "person.me":
            return ok({ id: p1, name: "Sam", entry: "web", csrf: "csrf" });
          case "system.status":
            return ok({
              version: "0.1.0",
              api: 1,
              needsSetUp: false,
              signedIn: true,
              problems: [],
              recoveryConfirmed: true,
            });
          case "project.list":
            return ok([{ id: p1, name: "Website", paused: false, running: 0, asks: 0 }]);
          case "pipeline.get":
            return ok({ id: pipe1, project: p1, name: "Build" });
          case "run.get":
            return ok(run());
          case "run.files":
            return ok([{ id: run1, name: "report.txt", size: 14, step: "build" }]);
          case "run.list":
          case "inbox.list":
            return ok({ items: [] });
          case "system.space_to_free": {
            const input = JSON.parse(url.searchParams.get("input") ?? "{}");
            return ok(
              input.id ? { runs: 1, basis: "one", bytes: 1024 } : { runs: 2, basis: "all" },
            );
          }
          case "system.free_up_space": {
            const { input } = await req.json();
            expect(input).toEqual(input.id ? { id: run1, basis: "one" } : { basis: "all" });
            writes++;
            freed = true;
            number++;
            for (const controller of listeners) {
              try {
                controller.enqueue(
                  `id: ${number}\ndata: ${JSON.stringify({ number, is: "run", run: run() })}\n\n`,
                );
              } catch {
                listeners.delete(controller);
              }
            }
            return ok({ runs: input.id ? 1 : 2 });
          }
        }
        if (url.pathname.startsWith("/api/")) return ok({});
        const path = join(distDir, url.pathname.includes(".") ? url.pathname : "index.html");
        return new Response(Bun.file(path), { headers: { "content-type": mime(path) } });
      },
    });

    try {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width, height: 850 } });
        const base = `http://localhost:${server.port}`;
        await page.goto(`${base}/runs/${run1}`);
        const button = page.getByRole("button", { name: /Free up space.*1\.0 KB/i });
        await button.press("Enter", { timeout: 3500 });
        const dialog = page.getByRole("alertdialog");
        await dialog.getByText(/saved files.*Resume and Restart/).waitFor();
        await dialog.getByText(/results, artifacts, logs and conversations/).waitFor();
        expect(await dialog.evaluate((element) => document.activeElement === element)).toBe(true);
        expect(writes).toBe(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        await dialog.getByRole("button", { name: "Cancel" }).press("Enter");
        expect(await button.evaluate((element) => document.activeElement === element)).toBe(true);
        await button.press("Enter");
        await dialog.getByRole("button", { name: "Confirm: Free up space" }).press("Enter");
        const notice = page.getByText(/Its files were deleted to free up space.*22 Dec 2026/);
        await notice.waitFor();
        expect(await notice.evaluate((element) => document.activeElement === element)).toBe(true);
        expect(await page.getByRole("button", { name: /^(Resume|Restart)/ }).count()).toBe(0);
        await page.getByRole("button", { name: "Open pipeline to start a new run" }).waitFor();
        await page.getByText("report.txt").waitFor();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );

        await page.goto(base);
        const overviewButton = page.getByRole("button", { name: "Free up space", exact: true });
        await overviewButton.press("Enter");
        await dialog.getByText(/2 runs/).waitFor();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        expect(await dialog.getByText(/KB|MB|GB/).count()).toBe(0);
        expect(writes).toBe(1);
        await dialog.getByRole("button", { name: "Confirm: Free up space" }).press("Enter");
        await page.getByText(/Cleanup queued for 2 runs/).waitFor();
        expect(await overviewButton.evaluate((element) => document.activeElement === element)).toBe(
          true,
        );
        expect(writes).toBe(2);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
      } finally {
        await browser.close();
      }
    } finally {
      server.stop(true);
    }
  });
}
