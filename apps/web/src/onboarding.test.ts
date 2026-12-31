import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import type { Operations } from "@runvo/api";
import { shots } from "./shots";

// Starting a browser can take long while the computer is busy.
setDefaultTimeout(30_000);

const distDir = join(import.meta.dir, "../dist");
const p1 = "01900000-0000-7000-8000-000000000001";
const pipe1 = "01900000-0000-7000-8000-000000000010";
const run1 = "01900000-0000-7000-8000-000000000100";

const helloYaml = `version: 1
name: Hello
inputs:
  who:
    type: string
    default: world
steps:
  - id: greet
    type: script
    image: alpine:3.22
    env:
      WHO: \${{ inputs.who }}
    run: echo "Hello $WHO"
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

function startMockServer(initial?: {
  needsSetUp?: boolean;
  standby?: boolean;
  paused?: boolean;
  locked?: string;
}) {
  const needsSetUp = initial?.needsSetUp ?? false;
  let recoveryConfirmed = false;
  let onboardingHidden = false;
  const projects: { id: string; name: string; paused: boolean; running: number; asks: number }[] =
    [];
  const pipelines: {
    id: string;
    project: string;
    name: string;
    on: boolean;
    version: number;
    images: [];
    savedInputs: [];
  }[] = [];
  const runs: {
    id: string;
    pipeline: string;
    name: string;
    state: string;
    startedBy: string;
    begin: number;
    trust: string;
    progress: [];
  }[] = [];
  const key = "RVK1-TEST-ONLY-KEY";
  let pipelineSaves = 0;
  let runStarts = 0;
  let liveController: ReadableStreamDefaultController<Uint8Array> | undefined;

  const notify = (what: string) => {
    if (!liveController) return;
    liveController.enqueue(
      new TextEncoder().encode(
        `id: ${Date.now()}\ndata: ${JSON.stringify({ number: 1, is: "changed", what })}\n\n`,
      ),
    );
  };

  const ok = (value: unknown) => Response.json({ ok: true, value });

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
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
        const body =
          req.method === "POST"
            ? ((await req.json()) as { input?: Record<string, unknown> })
            : undefined;
        const queryInput = url.searchParams.get("input");
        const input =
          body?.input ?? (queryInput ? (JSON.parse(queryInput) as Record<string, unknown>) : {});

        if (action === "system.status") {
          return ok({
            version: "0.1.0",
            api: 1,
            needsSetUp,
            signedIn: !needsSetUp,
            recoveryConfirmed,
            problems: [],
            ...(initial?.standby && { standby: { originals: ["orig-1"] } }),
            ...(initial?.paused && { paused: { note: "Maintenance" } }),
            ...(initial?.locked && { locked: initial.locked }),
          });
        }
        if (action === "system.settings")
          return ok(onboardingHidden ? { onboardingHidden: true } : {});
        if (action === "system.save_settings") {
          onboardingHidden = input.onboardingHidden === true;
          notify("system");
          return ok(null);
        }
        if (action === "system.recovery_make") return ok({ key });
        if (action === "system.recovery_confirm") {
          recoveryConfirmed = input.key === key;
          notify("system");
          return ok(null);
        }
        if (action === "person.me")
          return ok({
            id: "01900000-0000-7000-8000-000000000999",
            name: "Sam",
            entry: "app",
            csrf: "csrf",
          });
        if (action === "inbox.list") return ok({ items: [] });
        if (action === "project.list") return ok(projects);
        if (action === "project.save") {
          const row = {
            id: p1,
            name: String(input.name ?? "Demo"),
            paused: false,
            running: 0,
            asks: 0,
          };
          projects.push(row);
          notify("projects");
          return ok(row);
        }
        if (action === "pipeline.list") return ok({ items: pipelines });
        if (action === "pipeline.examples")
          return ok([
            {
              name: "Hello",
              about: "One script step that prints a line.",
              group: "Start small",
              needs: [],
              yaml: helloYaml,
            },
          ] satisfies Operations["pipeline.examples"]["out"]);
        if (action === "pipeline.save") {
          pipelineSaves++;
          const row = {
            id: pipe1,
            project: p1,
            name: "Hello",
            on: true,
            version: 1,
            images: [] as [],
            savedInputs: [] as [],
          };
          pipelines.push(row);
          notify("pipelines");
          return ok(row);
        }
        if (action === "run.list") {
          const state = input.state;
          const items = state ? runs.filter((r) => r.state === state) : runs;
          return ok({ items });
        }
        if (action === "start.now") {
          runStarts++;
          const run = {
            id: run1,
            pipeline: pipe1,
            name: "Hello",
            state: "running",
            startedBy: "Sam",
            begin: Date.now() - 1000,
            trust: "trusted",
            progress: [] as [],
          };
          runs.push(run);
          return ok({ run: run1 });
        }
        if (action === "run.get") {
          return ok({
            id: run1,
            pipeline: pipe1,
            name: "Hello",
            state: "running",
            startedBy: "Sam",
            begin: Date.now() - 1000,
            trust: "trusted",
            version: 1,
            compiled: {
              pipeline: {
                version: 1,
                name: "Hello",
                steps: [
                  { id: "greet", type: "script", image: "alpine:3.22", run: 'echo "Hello $WHO"' },
                ],
              },
              steps: [
                {
                  step: {
                    id: "greet",
                    type: "script",
                    image: "alpine:3.22",
                    run: 'echo "Hello $WHO"',
                  },
                  after: [],
                },
              ],
            },
            inputs: { who: "world" },
            steps: [{ name: "greet", state: "running", continuedAnyway: false, executions: [] }],
            buttons: [{ name: "stop_run", runsAgain: [] }],
            basis: "1",
          });
        }
        return Response.json(
          { ok: false, problems: [{ code: "unavailable", text: `Not mocked: ${action}` }] },
          { status: 503 },
        );
      }
      const filePath = join(distDir, url.pathname === "/" ? "index.html" : url.pathname);
      const file = Bun.file(filePath);
      if (await file.exists())
        return new Response(file, { headers: { "content-type": mime(filePath) } });
      return new Response(Bun.file(join(distDir, "index.html")), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });

  return { server, counts: () => ({ pipelineSaves, runStarts }) };
}

for (const width of [1200, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`onboarding flow works end to end at ${width}px (${colorScheme})`, async () => {
      const { server, counts } = startMockServer();
      const browser = await chromium.launch();
      try {
        const context = await browser.newContext({ viewport: { width, height: 860 }, colorScheme });
        const page = await context.newPage();
        await page.goto(`http://127.0.0.1:${server.port}/`);

        // Step 1: Getting started is shown with all 3 steps in order.
        await page.getByRole("heading", { name: "Getting started" }).waitFor();
        await page.getByText("0 of 3 done").waitFor();
        await page.screenshot({
          path: join(shots, `onboarding-${width}-${colorScheme}-1-initial.png`),
          fullPage: true,
        });

        // Hide and re-show.
        await page.getByRole("button", { name: "Hide getting started" }).click();
        await page.getByRole("button", { name: "Show getting started" }).waitFor();
        await page
          .getByRole("button", { name: "Save a recovery key to protect your secrets." })
          .waitFor();
        await page.getByRole("button", { name: "Show getting started" }).click();
        await page.getByRole("heading", { name: "Getting started" }).waitFor();

        // Save recovery key.
        await page.getByRole("button", { name: "Save recovery key" }).click();
        await page.getByLabel("Your password").fill("test-only-password");
        await page.getByRole("button", { name: "Make a new recovery key" }).click();
        await page.getByLabel("Type the key again to confirm").fill("RVK1-TEST-ONLY-KEY");
        await page.getByRole("button", { name: "Confirm key" }).click();
        await page.getByText("Recovery key saved.").waitFor();
        await page.getByRole("button", { name: "Runvo home" }).click();
        await page.getByText("1 of 3 done").waitFor();

        // Create the first project, then return from its setup.
        await page.getByLabel("First project name").fill("My first project");
        await page.getByRole("button", { name: "Create project" }).click();
        await page.waitForURL(`**/projects/${p1}/setup`);
        await page.getByRole("button", { name: "Runvo home" }).click();
        await page.getByText("2 of 3 done").waitFor();
        await page.waitForTimeout(200);
        await page.screenshot({
          path: join(shots, `onboarding-${width}-${colorScheme}-2-project-done.png`),
          fullPage: true,
        });

        // Run example opens the run page, creating Hello pipeline and run once.
        await page.getByRole("button", { name: "Run example" }).click();
        await page.waitForURL(`**/runs/${run1}`);
        await page.getByRole("heading", { name: "Hello" }).waitFor();
        expect(counts()).toEqual({ pipelineSaves: 1, runStarts: 1 });
        await page.screenshot({
          path: join(shots, `onboarding-${width}-${colorScheme}-3-run.png`),
          fullPage: true,
        });
      } finally {
        await browser.close();
        server.stop(true);
      }
    });
  }
}

test("setup page tells first-time users where to find the code and how long it lasts", async () => {
  const { server } = startMockServer({ needsSetUp: true });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 1200, height: 860 },
      colorScheme: "light",
    });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.port}/`);
    await page.getByText("./start logs server").waitFor();
    await page.getByText("15 minutes").waitFor();
    await page.screenshot({ path: join(shots, "onboarding-setup-1200-light.png"), fullPage: true });
  } finally {
    await browser.close();
    server.stop(true);
  }
});

test("getting started list is hidden in standby, paused, and locked states", async () => {
  for (const mode of [{ standby: true }, { paused: true }, { locked: "Mismatch" }]) {
    const { server } = startMockServer(mode);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 860 } });
      await page.goto(`http://127.0.0.1:${server.port}/`);
      await page.getByRole("heading", { name: "Projects" }).waitFor();
      expect(await page.getByRole("heading", { name: "Getting started" }).count()).toBe(0);
    } finally {
      await browser.close();
      server.stop(true);
    }
  }
});
