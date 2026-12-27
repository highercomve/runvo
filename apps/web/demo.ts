import { join } from "node:path";
import { chromium } from "@playwright/test";

const distDir = join(import.meta.dir, "dist");
const outDir = process.env.OUT_DIR ?? join(import.meta.dir, "screenshots");
await Bun.$`mkdir -p ${outDir}`;

const p1 = "01900000-0000-7000-8000-000000000001";
const p2 = "01900000-0000-7000-8000-000000000002";
const pipe1 = "01900000-0000-7000-8000-000000000010";
const run1 = "01900000-0000-7000-8000-000000000100";
const exec1 = "01900000-0000-7000-8000-000000000201";
const exec2 = "01900000-0000-7000-8000-000000000202";

let needsSetUp = true;
let signedIn = false;
let paused = false;

const sampleYaml = `version: 1
name: Build the site
inputs:
  branch:
    type: string
    required: true
    default: main
  retries:
    type: number
    default: 2
  deploy:
    type: boolean
    default: false
steps:
  - id: prepare
    type: script
    image: oven/bun:1
    run: bun install
  - id: test
    type: script
    image: oven/bun:1
    run: bun test
  - id: publish
    type: script
    image: oven/bun:1
    run: ./publish.sh
`;

let runState = {
  id: run1,
  pipeline: pipe1,
  name: "Build the site",
  state: "running",
  startedBy: "Sam",
  begin: Date.now() - 120_000,
  trust: "trusted",
  version: 3,
  compiled: {
    pipeline: {
      version: 1,
      name: "Build the site",
      steps: [
        { id: "prepare", type: "script", image: "oven/bun:1", run: "bun install" },
        { id: "test", type: "script", image: "oven/bun:1", run: "bun test" },
        { id: "publish", type: "script", image: "oven/bun:1", run: "./publish.sh" },
      ],
    },
    steps: [
      { step: { id: "prepare", type: "script", image: "oven/bun:1", run: "bun install" }, after: [] },
      { step: { id: "test", type: "script", image: "oven/bun:1", run: "bun test" }, after: ["prepare"] },
      { step: { id: "publish", type: "script", image: "oven/bun:1", run: "./publish.sh" }, after: ["test"] },
    ],
  },
  inputs: { branch: "main", retries: 2, deploy: false },
  steps: [
    { name: "prepare", state: "succeeded", continuedAnyway: false, executions: [exec1] },
    { name: "test", state: "lost", reason: "Runner restarted before exit code arrived.", continuedAnyway: false, executions: [exec2] },
    { name: "publish", state: "waiting", continuedAnyway: false, executions: [] },
  ],
  buttons: [
    { name: "stop_run", runsAgain: [] },
    { name: "restart_step", step: "prepare", runsAgain: ["prepare", "test"] },
    { name: "continue_anyway", step: "test", runsAgain: [], warning: "Only continue if you checked that test finished its work." },
    { name: "restart_step", step: "test", runsAgain: ["test"] },
  ],
  basis: "7",
};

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

const ok = (value: unknown) => Response.json({ ok: true, value });
const refuse = (code: string, text: string, status = 400) => Response.json({ ok: false, problems: [{ code, text }] }, { status });

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/live") {
      // Stays open, as the real one does.
      const line = new ReadableStream({ start: (out) => out.enqueue(new TextEncoder().encode(": open\n\n")) });
      return new Response(line, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
      });
    }
    if (url.pathname.startsWith("/api/")) {
      const action = url.pathname.slice(5);
      const rawInput = req.method === "GET" ? JSON.parse(url.searchParams.get("input") ?? "{}") : (((await req.json()) as { input?: Record<string, unknown> }).input ?? {});

      if (action === "system.status") {
        return ok({
          version: "0.1.0",
          api: 1,
          needsSetUp,
          signedIn,
          ...(paused ? { paused: { note: "Paused by owner" } } : {}),
          problems: [],
        });
      }
      if (action === "person.me") {
        if (!signedIn) return refuse("signed_out", "Sign in first.", 401);
        return ok({ id: "01900000-0000-7000-8000-000000000999", name: "Sam", entry: "web", csrf: "demo-csrf" });
      }
      if (action === "person.set_up") {
        needsSetUp = false;
        return ok(null);
      }
      if (action === "person.sign_in") {
        if (rawInput.password === "wrong") return refuse("not_allowed", "That password isn't right.", 403);
        signedIn = true;
        return ok(null);
      }
      if (action === "person.sign_out") {
        signedIn = false;
        return ok(null);
      }
      if (action === "project.list") {
        return ok([
          { id: p1, name: "Website", paused: false, running: 1, asks: 2 },
          { id: p2, name: "Docs & Guides", paused: true, running: 0, asks: 0 },
        ]);
      }
      if (action === "system.pause") {
        paused = Boolean(rawInput.on);
        return ok(null);
      }
      if (action === "pipeline.list") {
        return ok({
          items: [
            {
              id: pipe1,
              project: p1,
              name: "Build the site",
              on: true,
              version: 3,
              lastRun: { id: run1, pipeline: pipe1, name: "Build the site", state: "running", startedBy: "Sam", begin: Date.now() - 120_000, trust: "trusted" },
              images: [{ name: "oven/bun:1", state: "ready" }],
              savedInputs: [{ name: "release", values: { branch: "release", retries: 3, deploy: true }, complete: true }],
            },
          ],
        });
      }
      if (action === "pipeline.get") {
        return ok({
          id: pipe1,
          project: p1,
          name: "Build the site",
          on: true,
          version: 3,
          yaml: sampleYaml,
          images: [{ name: "oven/bun:1", state: "ready" }],
          savedInputs: [{ name: "release", values: { branch: "release", retries: 3, deploy: true }, complete: true }],
        });
      }
      if (action === "pipeline.check") return ok({ problems: [] });
      if (action === "start.now") return ok({ run: run1 });
      if (action === "run.list") {
        return ok({
          items: [{ id: run1, pipeline: pipe1, name: "Build the site", state: runState.state, startedBy: "Sam", begin: runState.begin, trust: "trusted" }],
        });
      }
      if (action === "run.get") return ok(runState);
      if (action === "run.press") {
        runState = { ...runState, basis: String(Number(runState.basis) + 1) };
        return ok(runState);
      }
      if (action === "run.log") {
        const lines = Array.from({ length: 550 }, (_, i) => ({
          position: i,
          at: Date.now() - (550 - i) * 1000,
          stream: (i % 17 === 0 ? "err" : "out") as "out" | "err",
          text: i === 548 ? "Warning: connection lost before exit status" : `step output line ${i + 1}`,
        }));
        const from = Number(rawInput.from ?? 0);
        const start = from < 0 ? Math.max(0, lines.length + from) : from;
        const end = Math.min(lines.length, start + 500);
        return ok({ lines: lines.slice(start, end), next: end, over: false });
      }
      return refuse("unavailable", `${action} not mocked`, 503);
    }

    const filePath = url.pathname.startsWith("/assets/") || url.pathname.includes(".") ? join(distDir, url.pathname) : join(distDir, "index.html");
    const file = Bun.file(filePath);
    if (await file.exists()) return new Response(file, { headers: { "content-type": mime(filePath) } });
    return new Response(Bun.file(join(distDir, "index.html")), { headers: { "content-type": "text/html; charset=utf-8" } });
  },
});

const baseUrl = `http://127.0.0.1:${server.port}`;
const browser = await chromium.launch();

try {
  // 1. 390px light: setup -> home -> pipeline -> run
  const mobileLightCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "light" });
  const m = await mobileLightCtx.newPage();
  await m.goto(baseUrl, { waitUntil: "networkidle" });
  await m.getByLabel("Setup code").waitFor();
  await m.screenshot({ path: join(outDir, "setup-390-light.png"), fullPage: true });

  await m.getByLabel("Setup code").fill("123456");
  await m.getByLabel("Your name").fill("Sam");
  await m.getByLabel(/Password/).fill("a-very-strong-password");
  await m.getByRole("button", { name: "Create owner account" }).click();
  await m.getByRole("heading", { name: "Projects" }).waitFor();
  await m.screenshot({ path: join(outDir, "home-390-light.png"), fullPage: true });

  await m.getByText("Website").click();
  await m.getByText("Build the site").first().click();
  await m.getByRole("heading", { name: "Build the site" }).waitFor();
  await m.screenshot({ path: join(outDir, "pipeline-390-light.png"), fullPage: true });

  await m.getByRole("button", { name: "Start run" }).click();
  await m.getByRole("button", { name: "Continue anyway without test" }).waitFor();
  await m.screenshot({ path: join(outDir, "run-390-light.png"), fullPage: true });

  await m.getByRole("button", { name: "prepare" }).click();
  await m.getByRole("button", { name: "Restart prepare" }).click();
  await m.getByRole("alertdialog", { name: "Confirm action" }).waitFor();
  await m.screenshot({ path: join(outDir, "run-confirm-390-light.png"), fullPage: true });
  await mobileLightCtx.close();

  // 2. 390px dark
  signedIn = false;
  needsSetUp = false;
  const mobileDarkCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark" });
  const md = await mobileDarkCtx.newPage();
  await md.goto(baseUrl, { waitUntil: "networkidle" });
  await md.getByLabel("Password").fill("a-very-strong-password");
  await md.getByLabel("Password").press("Enter");
  await md.getByRole("heading", { name: "Projects" }).waitFor();
  await md.screenshot({ path: join(outDir, "home-390-dark.png"), fullPage: true });

  await md.getByText("Website").click();
  await md.getByText("Build the site").first().click();
  await md.getByRole("heading", { name: "Build the site" }).waitFor();
  await md.getByRole("button", { name: "Start run" }).click();
  await md.getByRole("button", { name: "Continue anyway without test" }).waitFor();
  await md.screenshot({ path: join(outDir, "run-390-dark.png"), fullPage: true });
  await mobileDarkCtx.close();

  // 3. 1280px dark
  signedIn = false;
  const desktopDarkCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
  const d = await desktopDarkCtx.newPage();
  await d.goto(baseUrl, { waitUntil: "networkidle" });
  await d.getByLabel("Password").fill("a-very-strong-password");
  await d.getByLabel("Password").press("Enter");
  await d.getByRole("heading", { name: "Projects" }).waitFor();
  await d.getByText("Website").click();
  await d.getByText("Build the site").first().click();
  await d.getByRole("heading", { name: "Build the site" }).waitFor();
  await d.screenshot({ path: join(outDir, "pipeline-1280-dark.png"), fullPage: true });

  await d.getByRole("button", { name: "Start run" }).click();
  await d.getByRole("button", { name: "Continue anyway without test" }).waitFor();
  await d.screenshot({ path: join(outDir, "run-1280-dark.png"), fullPage: true });
  await desktopDarkCtx.close();

  console.log("Demo screenshots saved to:", outDir);
} finally {
  await browser.close();
  server.stop(true);
}
