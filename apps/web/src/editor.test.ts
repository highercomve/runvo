import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { type CDPSession, chromium, type Page } from "@playwright/test";
import type { Operations, SavedAgentView } from "@runvo/api";
import { id, type ModelList, pipelineText } from "@runvo/core";
import { shots } from "./shots";

// Starting a browser can take long while the computer is busy.
setDefaultTimeout(30_000);

const distDir = join(import.meta.dir, "../dist");
const p1 = id<"project">().parse("01900000-0000-7000-8000-000000000001");
const pipe1 = id<"pipeline">().parse("01900000-0000-7000-8000-000000000010");
const pipeNew = id<"pipeline">().parse("01900000-0000-7000-8000-000000000020");

const baseYaml = `version: 1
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

type SaveInput = { project?: string; id?: string; basedOn?: number; yaml?: string };

function startServer(opts?: {
  yaml?: string;
  saveHandler?: (input: SaveInput, index: number) => Response | Promise<Response>;
  modelLists?: ModelList[];
  examples?: Operations["pipeline.examples"]["out"];
  connections?: Operations["connection.list"]["out"];
}) {
  let savedYaml = opts?.yaml ?? baseYaml;
  let version = 1;
  const savedInputs: SaveInput[] = [];
  const triggerWrites: unknown[] = [];
  const agents: SavedAgentView[] = [];
  const agentWrites: Operations["agent.save"]["in"][] = [];
  const listWrites: Operations["agent.save_model_list"]["in"][] = [];
  const listDeletes: unknown[] = [];
  const usageRefreshes: unknown[] = [];
  const modelLists = opts?.modelLists ?? [];
  const updates: Operations["agent.update_pipelines"]["in"][] = [];
  const lines = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  let number = 0;
  function agentsChanged() {
    number++;
    const data = encoder.encode(
      `id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what: "agents" })}\n\n`,
    );
    for (const line of lines) line.enqueue(data);
  }
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const refuse = (code: string, text: string, status = 400) =>
    Response.json({ ok: false, problems: [{ code, text }] }, { status });

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        let line: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            line = controller;
            lines.add(line);
            line.enqueue(encoder.encode(": keepalive\n\n"));
          },
          cancel() {
            lines.delete(line);
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
      }
      if (url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        const raw = req.method === "POST" ? await req.text() : "";
        const parsed = raw ? (JSON.parse(raw) as { input?: Record<string, unknown> }) : {};
        const input = (parsed.input ?? {}) as SaveInput;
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
                version,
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
            version,
            yaml: savedYaml,
            images: [],
            savedInputs: [],
          });
        if (action === "agent.list")
          return ok([
            {
              login: pipeNew,
              agent: "claude",
              name: "Claude",
              state: "ready",
              slots: 1,
              working: 0,
              workingOn: [],
            },
            ...(opts?.modelLists
              ? [
                  {
                    login: pipe1,
                    agent: "codex",
                    name: "Codex",
                    state: "ready",
                    slots: 1,
                    working: 0,
                  },
                  {
                    login: p1,
                    agent: "other",
                    name: "Signed out CLI",
                    state: "signed_out",
                    slots: 1,
                    working: 0,
                  },
                ]
              : []),
          ]);
        const query: unknown = JSON.parse(url.searchParams.get("input") ?? "{}");
        const login =
          query && typeof query === "object" && "login" in query ? query.login : undefined;
        if (action === "agent.choices")
          return ok({
            models:
              login === pipe1
                ? [{ id: "gpt", name: "GPT" }]
                : [{ id: "offered-model", name: "Offered model", efforts: ["high"] }],
            at: 1,
          });
        if (action === "agent.usage")
          return ok({
            windows:
              login === pipeNew
                ? [
                    { name: "Session", used: 20, counts: "all" },
                    { name: "Model quota", used: 45, counts: ["offered"] },
                    { name: "Past window", used: 99, counts: "all", resetsAt: 1 },
                    { name: "Unrelated model", used: 88, counts: ["different"] },
                  ]
                : [],
            at: Date.now() - (2 * 86_400_000 + 3_600_000),
            checking: false,
            failed: false,
          });
        if (action === "agent.refresh_usage") {
          usageRefreshes.push(parsed.input);
          return ok(null);
        }
        if (action === "agent.model_lists") return ok(modelLists);
        if (action === "agent.save_model_list") {
          const write = parsed.input as Operations["agent.save_model_list"]["in"];
          listWrites.push(write);
          const previous = modelLists.find(({ name }) => name === write.name);
          if (previous)
            return refuse(
              "changed_meanwhile",
              "This model list changed meanwhile. Open it again.",
              409,
            );
          const created = {
            name: write.name,
            levels: write.levels,
            version: 1,
            ...(write.onLimit && { onLimit: write.onLimit }),
          };
          modelLists.push(created);
          agentsChanged();
          return ok(created);
        }
        if (action === "agent.delete_model_list") {
          listDeletes.push(parsed.input);
          const index = modelLists.findIndex(({ name }) => name === parsed.input?.name);
          if (modelLists[index]?.name === "building")
            return refuse("invalid", "A pipeline or saved agent still uses this model list.");
          if (index >= 0) modelLists.splice(index, 1);
          agentsChanged();
          return ok(null);
        }
        if (action === "agent.saved") return ok(agents);
        if (action === "agent.update_pipelines") {
          const update = parsed.input as Operations["agent.update_pipelines"]["in"];
          updates.push(update);
          return ok(
            update.pipelines.map(({ id }) => ({
              id,
              result:
                id === pipe1
                  ? { ok: true, value: {} }
                  : {
                      ok: false,
                      problems: [
                        {
                          code: "changed_meanwhile",
                          text: "Somebody saved this pipeline meanwhile. Load it again.",
                        },
                      ],
                    },
            })),
          );
        }
        if (action === "agent.archive" || action === "agent.delete") {
          const index = agents.findIndex((agent) => agent.name === parsed.input?.name);
          const agent = agents[index];
          if (!agent) return refuse("not_found", "There is no such saved agent.");
          if (action === "agent.archive") agent.archived = true;
          else agents.splice(index, 1);
          agentsChanged();
          return ok(null);
        }
        if (action === "agent.save") {
          const saved = parsed.input as Operations["agent.save"]["in"];
          agentWrites.push(saved);
          const existing = agents.find((agent) => agent.name === saved.name);
          const version = (existing?.versions[0]?.version ?? 0) + 1;
          const next = { version, purpose: saved.purpose, definition: saved.definition };
          if (existing) existing.versions.unshift(next);
          else agents.push({ name: saved.name, archived: false, versions: [next], pipelines: [] });
          return ok({ name: saved.name, version });
        }
        if (action === "tool.list")
          return ok([
            {
              id: pipeNew,
              tool: "gh",
              name: "work",
              projects: [p1],
              defaults: [p1],
              ready: true,
              enabled: true,
              checking: false,
            },
            {
              id: pipeNew,
              tool: "forge",
              name: "team",
              projects: [p1],
              defaults: [p1],
              ready: true,
              enabled: true,
              checking: false,
            },
          ]);
        if (action === "tool.definitions")
          return ok([
            {
              id: "probe",
              image: "example.org/probe:1",
              digest: `example.org/probe@sha256:${"a".repeat(64)}`,
              commands: ["probe"],
              hosts: [],
              enabled: true,
            },
            {
              id: "forge",
              image: "example.org/forge:1",
              digest: `example.org/forge@sha256:${"b".repeat(64)}`,
              commands: ["forge"],
              hosts: [],
              enabled: true,
              login: {
                command: ["forge", "login"],
                account: ["forge", "whoami"],
                location: { home: ".forge" },
                renews: false,
                hosts: [],
              },
            },
          ]);
        if (action === "pipeline.examples") return ok(opts?.examples ?? []);
        if (action === "connection.list") return ok(opts?.connections ?? []);
        if (action === "trigger.list") return ok({ items: [] });
        if (action === "trigger.save") {
          triggerWrites.push(parsed.input);
          return ok({ ...input, id: pipeNew });
        }
        if (action === "pipeline.check") return ok({ problems: [] });
        if (action === "pipeline.save") {
          savedInputs.push(input);
          if (opts?.saveHandler) return opts.saveHandler(input, savedInputs.length);
          if (typeof input.yaml === "string") savedYaml = input.yaml;
          version++;
          const id = input.id ?? pipeNew;
          return ok({
            id,
            project: p1,
            name: "Build the site",
            on: true,
            version,
            images: [],
            savedInputs: [],
          });
        }
        if (action === "run.list") return ok({ items: [] });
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

  return {
    server,
    base: `http://127.0.0.1:${server.port}`,
    savedInputs,
    agentWrites,
    agents,
    updates,
    listWrites,
    listDeletes,
    usageRefreshes,
    triggerWrites,
  };
}

async function mouseDrag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
}

async function touchDrag(
  cdp: CDPSession,
  from: { x: number; y: number },
  to: { x: number; y: number },
  id = 1,
) {
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: from.x, y: from.y, id }],
  });
  const steps = 10;
  for (let i = 1; i <= steps; i++) {
    const x = from.x + ((to.x - from.x) * i) / steps;
    const y = from.y + ((to.y - from.y) * i) / steps;
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y, id }],
    });
  }
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

test("Approval can be added and dragged at desktop and phone sizes", async () => {
  const { server, base } = startServer();
  const browser = await chromium.launch();
  try {
    for (const width of [2560, 1200, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme: width === 390 ? "dark" : "light",
        hasTouch: width === 390,
      });
      const page = await context.newPage();
      await page.goto(`${base}/projects/${p1}/pipelines/new`, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Empty pipeline" }).click();
      await page.locator('[data-step-card="first"]').waitFor();
      await page.locator('[data-ed-palette="approval"]').click();
      await page.locator('[data-step-card="approval"]').waitFor();
      expect(await page.getByLabel("Question").inputValue()).toBe("Go on?");
      const palette = await page.locator('[data-ed-palette="approval"]').boundingBox();
      const first = await page.locator('[data-step-card="first"]').boundingBox();
      if (!palette || !first) throw new Error("Missing approval drag targets");
      const from = { x: palette.x + palette.width / 2, y: palette.y + palette.height / 2 };
      const to = { x: first.x + first.width / 2, y: first.y + first.height + 16 };
      if (width === 390) await touchDrag(await context.newCDPSession(page), from, to);
      else await mouseDrag(page, from, to);
      await page.locator('[data-step-card="approval-2"]').waitFor();
      await page.screenshot({ path: `${shots}/editor-${width}.png` });
      await context.close();
    }
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 25_000);

test("1200 px mouse drag builds two steps and parallel group, checks saved YAML, remove/undo banner hides on edit", async () => {
  const { server, base, savedInputs } = startServer();
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: { width: 1200, height: 900 },
      colorScheme: "light",
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(`${base}/projects/${p1}/pipelines/new`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Empty pipeline" }).click();
    await page.locator('[data-step-card="first"]').waitFor();

    // untouched new pipeline can be saved, and leaving does NOT ask
    expect(await page.getByRole("button", { name: "Save", exact: true }).isEnabled()).toBe(true);
    let dialogs = 0;
    page.once("dialog", async (d) => {
      dialogs++;
      await d.dismiss();
    });
    await page.getByRole("button", { name: "Back" }).click();
    expect(dialogs).toBe(0);
    await page.goto(`${base}/projects/${p1}/pipelines/new`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Empty pipeline" }).click();
    await page.locator('[data-step-card="first"]').waitFor();

    // Drag Script palette to bottom gap (2nd step)
    const palBox = await page.locator('[data-ed-palette="script"]').boundingBox();
    const firstBox = await page.locator('[data-step-card="first"]').boundingBox();
    if (!palBox || !firstBox) throw new Error("Missing boxes");
    await mouseDrag(
      page,
      { x: palBox.x + palBox.width / 2, y: palBox.y + palBox.height / 2 },
      { x: firstBox.x + firstBox.width / 2, y: firstBox.y + firstBox.height + 16 },
    );
    await page.locator('[data-step-card="script"]').waitFor();

    // Drag Script palette beside "first" (parallel step)
    const palBox2 = await page.locator('[data-ed-palette="script"]').boundingBox();
    const firstBox2 = await page.locator('[data-step-card="first"]').boundingBox();
    if (!palBox2 || !firstBox2) throw new Error("Missing boxes");
    await mouseDrag(
      page,
      { x: palBox2.x + palBox2.width / 2, y: palBox2.y + palBox2.height / 2 },
      { x: firstBox2.x + firstBox2.width + 20, y: firstBox2.y + firstBox2.height / 2 },
    );
    await page.locator(".ed-grp").waitFor();
    // The new step lands where it was dropped: right of "first", also between two members.
    const order = () =>
      page
        .locator("[data-step-card]")
        .evaluateAll((cards) => cards.map((card) => card.getAttribute("data-step-card")));
    expect(await order()).toEqual(["first", "script-2", "script"]);
    const between = await page.locator('[data-step-card="first"]').boundingBox();
    if (!between) throw new Error("Missing boxes");
    await mouseDrag(
      page,
      { x: palBox2.x + palBox2.width / 2, y: palBox2.y + palBox2.height / 2 },
      { x: between.x + between.width + 20, y: between.y + between.height / 2 },
    );
    await page.locator('[data-step-card="script-3"]').waitFor();
    expect(await order()).toEqual(["first", "script-3", "script-2", "script"]);
    await page.getByRole("button", { name: "Undo", exact: true }).click();

    // Every member of a group has its own place
    await page.mouse.move(palBox2.x + palBox2.width / 2, palBox2.y + palBox2.height / 2);
    await page.mouse.down();
    await page.mouse.move(palBox2.x + palBox2.width / 2 + 12, palBox2.y + palBox2.height / 2 + 24, {
      steps: 4,
    });
    const besideTargets = await page.locator('[data-place-kind="beside"]').count();
    expect(besideTargets).toBe(3);
    // Escape cancels drag without changing steps
    await page.keyboard.press("Escape");
    await page.mouse.up();
    expect(await page.locator("[data-step-card]").count()).toBe(3);

    // Remove shows notice, and editing hides the notice immediately
    await page.getByRole("button", { name: "Remove script", exact: true }).click();
    await page.locator(".ed-msg").getByText("Removed script.").waitFor();
    await page.getByLabel("Name").fill("Changed pipeline");
    expect(await page.locator(".ed-msg").count()).toBe(0);

    // Removing the only step does NOT say "Removed"
    await page.getByRole("button", { name: "Remove script-2", exact: true }).click();
    await page.locator(".ed-msg").waitFor();
    await page.getByRole("button", { name: "Remove first", exact: true }).click();
    expect(await page.locator(".ed-msg").getByText("Removed first.").count()).toBe(0);
    await page.locator('[data-step-card="first"]').waitFor();
    // Next edit clears the refused-removal action problem
    await page.getByLabel("Name").fill("Changed pipeline");

    // Save and check body.input.yaml sent to server
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForURL(`**/pipelines/${pipeNew}`);
    expect(savedInputs[0]?.yaml).toContain("name: Changed pipeline");
    expect(savedInputs[0]?.yaml).toContain("id: first");

    await ctx.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 30_000);

test("390 px real touch drag by handle, second finger ignored, no sideways scroll", async () => {
  const { server, base, savedInputs } = startServer();
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      colorScheme: "light",
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    const cdp = await ctx.newCDPSession(page);
    await page.goto(`${base}/projects/${p1}/pipelines/new`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Empty pipeline" }).click();
    await page.locator('[data-step-card="first"]').waitFor();

    // Real touch drag Script palette to bottom gap
    const palBox = await page.locator('[data-ed-palette="script"]').boundingBox();
    const firstBox = await page.locator('[data-step-card="first"]').boundingBox();
    if (!palBox || !firstBox) throw new Error("Missing boxes");
    await touchDrag(
      cdp,
      { x: palBox.x + palBox.width / 2, y: palBox.y + palBox.height / 2 },
      { x: firstBox.x + firstBox.width / 2, y: firstBox.y + firstBox.height + 24 },
      1,
    );
    await page.locator('[data-step-card="script"]').waitFor();

    // Real touch drag of handle with a stray second finger (id=2) that must not end or move the
    // drag
    const handleBox = await page.locator('[data-step-card="script"] .ed-handle').boundingBox();
    const targetBox = await page.locator('[data-step-card="first"]').boundingBox();
    if (!handleBox || !targetBox) throw new Error("Missing handle or target box");
    const sx = handleBox.x + handleBox.width / 2;
    const sy = handleBox.y + handleBox.height / 2;
    const tx = targetBox.x + targetBox.width + 18;
    const ty = targetBox.y + targetBox.height / 2;
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: sx, y: sy, id: 1 }],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        { x: sx, y: sy - 20, id: 1 },
        { x: 200, y: 400, id: 2 },
      ],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [{ x: 200, y: 400, id: 2 }],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: tx, y: ty, id: 1 }],
    });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.locator(".ed-grp").waitFor();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow).toBe(false);

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForURL(`**/pipelines/${pipeNew}`);
    expect(savedInputs[0]?.yaml).toContain("parallel:");

    await ctx.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 30_000);

test("the owner says what the runs are called, and a renamed input stays in it", async () => {
  const { server, base, savedInputs } = startServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(5000);
    await page.goto(`${base}/projects/${p1}/pipelines/${pipe1}/edit`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator('[data-step-card="prepare"]').waitFor();
    await page.getByRole("button", { name: /Build the site/ }).click();
    await page.getByLabel("Runs are called").fill("On ${{ inputs.branch }}");
    await page.getByLabel("Input branch", { exact: true }).fill("place");
    await page.keyboard.press("Enter");
    await page.getByLabel("Input place", { exact: true }).waitFor();
    expect(await page.getByLabel("Runs are called").inputValue()).toBe("On ${{ inputs.place }}");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForURL(`**/pipelines/${pipe1}`);
    const saved = pipelineText.read(savedInputs[0]?.yaml ?? "");
    expect(saved).toMatchObject({
      ok: true,
      value: { title: "On ${{ inputs.place }}", inputs: { place: { default: "main" } } },
    });
  } finally {
    await browser.close();
    server.stop(true);
  }
});

test("typing during in-flight save keeps user in editor and next save updates the same pipeline", async () => {
  let releaseFirstSave = () => {};
  const firstSaveGate = new Promise<void>((resolve) => {
    releaseFirstSave = resolve;
  });
  let firstSaveArrived = () => {};
  const firstSaveStarted = new Promise<void>((resolve) => {
    firstSaveArrived = resolve;
  });
  const { server, base, savedInputs } = startServer({
    saveHandler: async (input, index) => {
      if (index === 1) {
        firstSaveArrived();
        await firstSaveGate;
      }
      return Response.json({
        ok: true,
        value: {
          id: input.id ?? pipeNew,
          project: p1,
          name: "Build",
          on: true,
          version: index,
          images: [],
          savedInputs: [],
        },
      });
    },
  });
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: { width: 1200, height: 900 },
      colorScheme: "light",
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(`${base}/projects/${p1}/pipelines/new`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Empty pipeline" }).click();
    await page.locator('[data-step-card="first"]').waitFor();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await firstSaveStarted;

    // Edit while save is running
    await page.getByLabel("Name").fill("Typed during save");
    releaseFirstSave();
    await page.waitForTimeout(150);

    // Must stay in editor (not navigate away), still dirty
    expect(page.url()).toContain("/pipelines/new");
    expect(await page.getByRole("button", { name: "Save", exact: true }).isEnabled()).toBe(true);

    // Second save must update the same pipeline id
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForURL(`**/pipelines/${pipeNew}`);
    expect(savedInputs.length).toBe(2);
    expect(savedInputs[1]?.id).toBe(pipeNew);
    expect(savedInputs[1]?.yaml).toContain("Typed during save");

    await ctx.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 30_000);

test("keyboard-only edit, focus after Delete, edit and empty every field kind, check sent YAML", async () => {
  const { server, base, savedInputs } = startServer();
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({
      viewport: { width: 1200, height: 900 },
      colorScheme: "light",
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(`${base}/projects/${p1}/pipelines/${pipe1}/edit`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator('[data-step-card="prepare"]').waitFor();

    // Add a step via keyboard and move it beside prepare
    await page.getByRole("button", { name: "Add a step at the end" }).focus();
    await page.keyboard.press("Enter");
    await page.locator('[data-step-card="script"]').waitFor();
    await page.getByRole("button", { name: "Move script to" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "Beside prepare (at the same time)" }).focus();
    await page.keyboard.press("Enter");
    await page.locator(".ed-grp").waitFor();

    // Delete by keyboard focuses remaining step
    await page.locator('[data-step-card="script"] .ed-card-main').focus();
    await page.keyboard.press("Delete");
    await page.locator(".ed-msg").getByText("Removed script.").waitFor();
    const focusedCard = await page.evaluate(
      () =>
        document.activeElement?.closest("[data-step-card]")?.getAttribute("data-step-card") ?? "",
    );
    expect(focusedCard).toBe("prepare");

    // Undo brings script back
    await page.keyboard.press("Control+z");
    await page.locator('[data-step-card="script"]').waitFor();

    // Edit fields of each kind, then empty one
    await page.getByRole("button", { name: /Build the site/ }).click();
    await page.getByLabel("Name").fill("Renamed");
    await page.getByLabel("Inputs").fill("topic");
    await page.locator(".ed-pn").getByRole("button", { name: "Add" }).first().click();
    await page.getByText("Concurrency").click();
    await page.getByLabel("Only one at a time for").fill("branch");
    await page.getByLabel("If already running").selectOption("skip");

    await page.locator('[data-step-card="script"] .ed-card-main').click();
    await page.getByLabel("Commands").fill("echo edited");
    await page.getByText("When it runs").click();
    await page.getByLabel("Try again").fill("2");
    await page.getByLabel("Try again").fill("");
    await page.getByLabel("Go on if this fails").check();
    await page.getByText("Tools and secrets").click();
    await page.getByLabel("Command-line tools · probe").selectOption("default");
    await page.getByText(/Files inherited from another step/).waitFor({ state: "hidden" });
    await page.getByLabel("Command-line tools · forge").selectOption("login:team");
    await page.getByText(/Files inherited from another step/).waitFor();
    await page.getByLabel("Command-line tools · gh").selectOption("default");
    await page.getByLabel("Command-line tools · gh").selectOption("login:work");
    await page.getByLabel("Command-line tools · glab").selectOption("default");
    await page.getByLabel("Secrets").fill("API_KEY");
    await page
      .locator(".ed-field")
      .filter({ has: page.getByLabel("Secrets") })
      .getByRole("button", { name: "Add" })
      .click();
    await page.getByLabel("Values", { exact: true }).fill("FOO");
    await page.getByLabel("Values new value").fill("bar");
    await page
      .locator(".ed-field")
      .filter({ has: page.getByLabel("Values", { exact: true }) })
      .getByRole("button", { name: "Add" })
      .click();

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForURL(`**/pipelines/${pipe1}`);
    const sentYaml = savedInputs[0]?.yaml ?? "";
    expect(sentYaml).toContain("name: Renamed");
    expect(sentYaml).toContain("on_conflict: skip");
    expect(sentYaml).toContain("echo edited");
    expect(sentYaml).toContain("continue_on_error: true");
    expect(sentYaml).toContain("API_KEY");
    expect(sentYaml).toContain("use: gh");
    expect(sentYaml).toContain("login: work");
    expect(sentYaml).toContain("- glab");
    expect(sentYaml).toContain("- probe");
    expect(sentYaml).toContain("use: forge");
    expect(sentYaml).toContain("login: team");
    expect(sentYaml).toContain("FOO: bar");
    expect(sentYaml).not.toContain("retry:");

    await ctx.close();
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 30_000);

test("at 390 px an owner creates a saved agent from a template and pins it in the visual editor", async () => {
  const { server, base, savedInputs, agentWrites, agents } = startServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    page.setDefaultTimeout(5000);
    await page.goto(`${base}/agents`);
    await page.getByRole("button", { name: "Saved agents" }).click();
    await page.getByRole("button", { name: "New saved agent" }).click();
    await page.getByLabel("Start from").selectOption("code-reviewer");
    expect(await page.getByLabel("CLI").inputValue()).toBe("claude");
    expect(await page.getByLabel("Model").inputValue()).toBe("");
    expect(agentWrites).toHaveLength(0);
    await page.getByLabel("Name").fill("Bad Name");
    expect(
      await page
        .getByLabel("Name")
        .evaluate((input: HTMLInputElement) => input.validity.patternMismatch),
    ).toBe(true);
    await page.getByLabel("Name").fill("code-reviewer");
    expect(
      await page.getByLabel("Name").evaluate((input: HTMLInputElement) => input.validity.valid),
    ).toBe(true);
    await page.getByLabel("Instructions").fill("Review the changed tests.");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.getByRole("button", { name: "Save agent", exact: true }).click();
    await page.getByRole("heading", { name: "code-reviewer" }).waitFor();
    expect(agentWrites).toEqual([
      {
        name: "code-reviewer",
        purpose: "Code reviewer",
        definition: { cli: "claude", instructions: "Review the changed tests." },
      },
    ]);
    const agent = agents[0];
    if (!agent) throw new Error("No saved agent");
    agent.versions.unshift({
      version: 2,
      purpose: "Code reviewer",
      definition: { cli: "claude", instructions: "Review the next changes." },
    });

    await page.goto(`${base}/projects/${p1}/pipelines/new`);
    await page.getByRole("button", { name: "Empty pipeline" }).click();
    await page.getByLabel("Add agent step").selectOption("use/code-reviewer@1");
    await page.locator('[data-step-card="agent"]').waitFor();
    expect(await page.getByLabel("Saved agent", { exact: true }).inputValue()).toBe(
      "code-reviewer@1",
    );
    await page.getByText("Review the changed tests.", { exact: true }).waitFor();
    await page.getByText("Version 2 is available.").waitFor();
    expect(await page.getByLabel("Model", { exact: true }).count()).toBe(0);
    await page.getByLabel("Task", { exact: true }).fill("Focus on the fixtures.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForURL(`**/pipelines/${pipeNew}`);
    expect(savedInputs[0]?.yaml).toContain("use: code-reviewer@1");
    expect(savedInputs[0]?.yaml).toContain("prompt: Focus on the fixtures.");
    expect(savedInputs[0]?.yaml).not.toContain("Review the changed tests.");
  } finally {
    await browser.close();
    server.stop(true);
  }
});

test("an archived definition stays visible and can become a direct step with its full settings", async () => {
  const source =
    baseYaml +
    "  - id: review\n    type: agent\n    use: code-reviewer@1\n    prompt: Focus on fixtures.\n    knowledge: off\n" +
    "  - id: next\n    type: approval\n    message: Continue?\n    when: { steps.review.output.passed: true }\n";
  const { server, base, agents, savedInputs } = startServer({ yaml: source });
  agents.push({
    name: "code-reviewer",
    archived: true,
    pipelines: [],
    versions: [
      {
        version: 2,
        purpose: "Review changes",
        definition: { cli: "claude", instructions: "Review again." },
      },
      {
        version: 1,
        purpose: "Review changes",
        definition: {
          cli: "claude",
          instructions: "Review the changes.",
          model: "offered-model",
          effort: "high",
          tools: [{ use: "gh", login: "work" }],
          output_schema: {
            type: "object",
            properties: { passed: { type: "boolean" } },
            required: ["passed"],
          },
          timeout: "5m",
          max_tool_calls: 10,
        },
      },
    ],
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    page.setDefaultTimeout(5000);
    await page.goto(`${base}/projects/${p1}/pipelines/${pipe1}/edit`);
    await page.locator('[data-step-card="review"]').click();
    await page.getByText("Review the changes.", { exact: true }).waitFor();
    expect(await page.getByText("Version 2 is available.").count()).toBe(0);
    const choice = page.getByLabel("Saved agent", { exact: true });
    expect(await choice.locator("option").allTextContents()).toEqual([
      "Set up this step directly",
      "code-reviewer (version 1) · archived",
    ]);
    expect(await page.getByLabel("Add agent step").locator("option").allTextContents()).toEqual([
      "+ Agent",
      "Claude",
    ]);
    await page.getByLabel("Add agent step").selectOption("cli/claude");
    expect(await page.getByLabel("Task", { exact: true }).inputValue()).toBe(
      "Say what this agent should do.",
    );
    await page.waitForFunction(() =>
      [...document.querySelectorAll("select")].some(
        (select) =>
          select.getAttribute("aria-label") !== "Add agent step" && select.value === "claude",
      ),
    );
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await page.locator('[data-step-card="review"]').click();
    await choice.selectOption("");
    expect(await page.getByLabel("Task", { exact: true }).inputValue()).toBe(
      "Review the changes.\n\nFocus on fixtures.",
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.waitForURL(`**/pipelines/${pipe1}`);
    const yaml = savedInputs[0]?.yaml ?? "";
    for (const field of [
      "agent: claude",
      "model: offered-model",
      "effort: high",
      "use: gh",
      "login: work",
      "output_schema:",
      "steps.review.output.passed: true",
      "timeout: 5m",
      "max_tool_calls: 10",
      "knowledge: off",
    ]) {
      expect(yaml).toContain(field);
    }
    expect(yaml).not.toContain("use: code-reviewer");
  } finally {
    await browser.close();
    server.stop(true);
  }
});

test("the saved agent page shows changes, updates checked pipelines, explains refusals, and offers archive and delete", async () => {
  const { server, base, agents, updates } = startServer();
  const name = "code-reviewer";
  const route = `${base}/agents/saved/view/${name}`;
  const agent: SavedAgentView = {
    name,
    archived: false,
    versions: [
      {
        version: 2,
        purpose: "Review changes",
        definition: { cli: "claude", instructions: "Default" },
      },
      { version: 1, purpose: "Review changes", definition: { cli: "claude" } },
    ],
    pipelines: [pipe1, pipeNew].map((id) => ({
      id,
      project: p1,
      name: "Build the site",
      version: 1,
      uses: [1],
    })),
  };
  agents.push(agent);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(5000);
    await page.goto(route);
    const first = page.getByRole("checkbox", {
      name: `Update Website / Build the site (${pipe1})`,
      exact: true,
    });
    const second = page.getByRole("checkbox", {
      name: `Update Website / Build the site (${pipeNew})`,
      exact: true,
    });
    await page.getByText("Version 1 → 2", { exact: true }).first().click();
    await page.locator("details[open]").getByText("Instructions before", { exact: true }).waitFor();
    await page.locator("details[open]").getByText("Unset", { exact: true }).waitFor();
    await page.locator("details[open]").getByText("Default", { exact: true }).waitFor();
    await first.check();
    await second.check();
    await page.getByRole("button", { name: "Update selected pipelines (2)" }).click();
    await page.getByText(/Somebody saved this pipeline meanwhile/).waitFor();
    await page.getByText(/· Updated/).waitFor();
    expect(updates).toEqual([
      {
        name,
        version: 2,
        pipelines: [
          { id: pipe1, basedOn: 1 },
          { id: pipeNew, basedOn: 1 },
        ],
      },
    ]);
    expect(await page.getByRole("button", { name: "Delete agent" }).count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    const archived = page.waitForResponse((response) =>
      response.url().endsWith("/api/agent.archive"),
    );
    await page.getByRole("button", { name: "Archive agent" }).click();
    expect(await (await archived).json()).toMatchObject({ ok: true });
    await page.getByText("Archived", { exact: true }).waitFor();
    expect(await page.getByRole("checkbox").count()).toBe(0);
    agent.pipelines = [];
    await page.reload();
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Delete agent" }).click();
    await page.waitForURL("**/agents/saved");
    await page.getByText("No saved agents yet.").waitFor();
  } finally {
    await browser.close();
    server.stop(true);
  }
});

const claudeChoice = { agent: "claude", model: "offered-model", effort: "high" };
const codexChoice = { agent: "codex", model: "gpt" };
const building = () => ({ name: "building", levels: [[claudeChoice], [codexChoice]], version: 7 });

test("manage model lists with the keyboard at 360 px and show save and delete refusals at the list", async () => {
  const fixture = startServer({ modelLists: [building()] });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true });
    page.setDefaultTimeout(4000);
    await page.goto(`${fixture.base}/agents`);
    const section = page.getByRole("region", { name: "Model lists", exact: true });
    const existing = section.getByRole("region", { name: "building", exact: true });
    await existing.getByText("Level 1 (best)").waitFor();
    const press = (key: string) => page.keyboard.press(key);
    const focused = page.locator(":focus");
    const tabTo = async (target: ReturnType<Page["locator"]>) => {
      for (let i = 0; i < 30; i++) {
        if (await target.evaluate((el) => el === document.activeElement)) return;
        await press("Tab");
      }
      throw new Error("Tab did not reach the control.");
    };
    const editButton = existing.getByRole("button", { name: "Edit", exact: true });
    await tabTo(editButton);
    await press("Enter");
    expect(await focused.textContent()).toBe("building");
    await press("Tab");
    expect(await focused.getAttribute("aria-label")).toBe("Move up Claude · offered-model · high");
    await existing
      .getByText("A pipeline uses the new list after you save the pipeline again.")
      .waitFor();
    await tabTo(existing.getByRole("button", { name: "Tie with level above Codex · gpt" }));
    await press("Enter");
    await press("Shift+Tab");
    await press("Shift+Tab");
    expect(await focused.getAttribute("aria-label")).toBe("Move up Codex · gpt");
    await press("Enter");
    await tabTo(existing.getByRole("button", { name: "Save list" }));
    await press("Enter");
    await existing.getByText("This model list changed meanwhile. Open it again.").waitFor();
    expect(fixture.listWrites[0]).toEqual({
      name: "building",
      levels: [[codexChoice, claudeChoice]],
      basedOn: 7,
    });
    await press("Tab");
    expect(await focused.textContent()).toBe("Cancel");
    await press("Enter");
    expect(await focused.textContent()).toBe("Edit");
    await press("Tab");
    expect(await focused.textContent()).toBe("Delete");
    await press("Enter");
    expect(await focused.textContent()).toBe("Cancel");
    await press("Enter");
    expect(await focused.textContent()).toBe("Delete");
    await press("Enter");
    await press("Tab");
    expect(await focused.textContent()).toBe("Delete list");
    await press("Enter");
    await existing.getByText("A pipeline or saved agent still uses this model list.").waitFor();

    const add = section.getByRole("button", { name: "Add model list" });
    await tabTo(add);
    await press("Enter");
    const fresh = section.getByRole("region", { name: "New model list" });
    const name = fresh.getByLabel("Name", { exact: true });
    expect(await name.evaluate((el) => el === document.activeElement)).toBe(true);
    await press("Tab");
    await tabTo(fresh.getByRole("button", { name: "Cancel" }));
    await press("Enter");
    expect(await focused.textContent()).toBe("Add model list");
    await press("Enter");
    await name.fill("backup");
    const cli = fresh.getByLabel("CLI", { exact: true });
    expect(await cli.locator("option").allTextContents()).toEqual([
      "Choose a CLI",
      "Claude",
      "Codex",
    ]);
    await cli.selectOption("codex");
    const model = fresh.getByLabel("Model", { exact: true });
    await model.selectOption("gpt");
    expect(await fresh.getByLabel("Effort", { exact: true }).count()).toBe(0);
    await fresh.getByRole("button", { name: "Add choice" }).press("Enter");
    await cli.selectOption("claude");
    await model.selectOption("offered-model");
    const effort = fresh.getByLabel("Effort", { exact: true });
    expect(await effort.locator("option").allTextContents()).toEqual(["Default", "high"]);
    await effort.selectOption("high");
    await fresh.getByRole("button", { name: "Add choice" }).press("Enter");
    const onLimit = fresh.getByLabel("When the limit is reached in the middle of a step");
    expect(await onLimit.inputValue()).toBe("wait");
    await onLimit.press("ArrowDown");
    await fresh.getByRole("button", { name: "Save list" }).press("Enter");
    const backup = section.getByRole("region", { name: "backup", exact: true });
    await backup
      .getByText("Start the step again with the next model when the limit is reached.")
      .waitFor();
    await existing.getByText("Wait for the reset when the limit is reached.").waitFor();
    await backup.getByText("Level 2").waitFor();
    expect(fixture.listWrites[1]).toEqual({
      name: "backup",
      levels: [[codexChoice], [claudeChoice]],
      onLimit: "next",
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      360,
    );
    await backup.getByRole("button", { name: "Delete", exact: true }).press("Enter");
    await backup.getByRole("button", { name: "Delete list" }).press("Enter");
    await backup.waitFor({ state: "hidden" });
    expect(fixture.listDeletes).toEqual([{ name: "building" }, { name: "backup" }]);
    expect(await focused.textContent()).toBe("Add model list");
  } finally {
    await browser.close();
    fixture.server.stop(true);
  }
});

test("automatic choices show quota, keep modes, and send step-only changes from the 360 px editor", async () => {
  const fixture = startServer({
    modelLists: [building()],
    yaml: `${baseYaml}  - {id: maker, type: agent, agent: claude, prompt: Make it}
  - {id: review, type: agent, agent: claude, model: offered-model, effort: high, prompt: Review it}
  - {id: later, type: agent, pick_from: building, prompt: Finish it}
`,
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true });
    page.setDefaultTimeout(5000);
    await page.goto(`${fixture.base}/projects/${p1}/pipelines/${pipe1}/edit`);
    await page.locator('[data-step-card="review"] .ed-card-main').press("Enter");
    const mode = page.getByLabel("Model mode");
    await mode.selectOption("automatic");
    expect(await page.getByLabel("Model list", { exact: true }).inputValue()).toBe("building");
    await page.getByText("55% left · checked 2 d ago", { exact: true }).waitFor();
    await page.getByText("Unknown", { exact: true }).waitFor();
    const earlier = page.getByLabel("Not the same CLI as step");
    expect(await earlier.locator("option").allTextContents()).toEqual(["None", "maker"]);
    await earlier.selectOption("maker");
    const choices = page.getByRole("checkbox", { name: "Codex · gpt" });
    await choices.press("Space");
    expect(await choices.evaluate((input) => input === document.activeElement)).toBe(true);
    expect(
      await page
        .getByRole("checkbox", { name: /Claude · offered-model/ })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    await choices.press("Space");
    expect(await page.getByLabel("Model list", { exact: true }).inputValue()).toBe("building");
    await mode.selectOption("one");
    await page
      .getByLabel("Model", { exact: true })
      .locator('option[value="offered-model"]')
      .waitFor({ state: "attached" });
    expect(await page.getByLabel("Model", { exact: true }).inputValue()).toBe("offered-model");
    expect(await page.getByLabel("Effort", { exact: true }).inputValue()).toBe("high");
    await mode.selectOption("automatic");
    expect(await earlier.inputValue()).toBe("maker");
    await page.getByLabel("CLI", { exact: true }).selectOption("claude");
    await page.getByLabel("Model", { exact: true }).selectOption("offered-model");
    await page.getByRole("button", { name: "Add choice" }).press("Enter");
    const added = page.getByRole("checkbox", { name: "Claude · offered-model", exact: true });
    await added.press("Space");
    expect(await page.getByLabel("Model list", { exact: true }).inputValue()).toBe("building");
    await page.getByRole("button", { name: "YAML", exact: true }).click();
    await page.getByRole("button", { name: "Drawing", exact: true }).click();
    await page.locator('[data-step-card="later"] .ed-card-main').press("Enter");
    await page.locator('[data-step-card="review"] .ed-card-main').press("Enter");
    expect(await added.isChecked()).toBe(false);
    await added.press("Space");
    expect(await added.isChecked()).toBe(true);
    expect(await page.getByLabel("Model list", { exact: true }).inputValue()).toBe("");
    await page.getByRole("button", { name: "Tie with level above Codex · gpt" }).press("Enter");
    await page.getByRole("button", { name: "Move up Codex · gpt" }).press("Enter");
    const onLimit = page.getByLabel("When the limit is reached in the middle of a step");
    expect(await onLimit.inputValue()).toBe("wait");
    await onLimit.press("ArrowDown");
    expect(fixture.usageRefreshes).toEqual([
      { login: pipeNew, refresh: "stale" },
      { login: pipe1, refresh: "stale" },
    ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      360,
    );

    await page.getByRole("button", { name: "YAML", exact: true }).press("Enter");
    const text = page.getByLabel("Pipeline YAML");
    expect(pipelineText.read(await text.inputValue())).toMatchObject({
      ok: true,
      value: {
        steps: [
          { id: "prepare" },
          { id: "maker" },
          {
            id: "review",
            pick_from: [[codexChoice, claudeChoice], [{ agent: "claude", model: "offered-model" }]],
            other_maker_than: "maker",
            on_limit: "next",
          },
          { id: "later", pick_from: "building" },
        ],
      },
    });
    await text.fill((await text.inputValue()).replace("on_limit: next", "on_limit: next # keep"));
    await page.getByRole("button", { name: "Drawing", exact: true }).press("Enter");
    expect(await earlier.inputValue()).toBe("maker");
    await page.getByRole("button", { name: "Save", exact: true }).press("Enter");
    await page.getByText("Saved.", { exact: true }).waitFor();
    expect(fixture.savedInputs[0]).toMatchObject({
      id: pipe1,
      basedOn: 1,
      yaml: expect.stringContaining("on_limit: next # keep"),
    });
    expect(fixture.listWrites).toEqual([]);
  } finally {
    await browser.close();
    fixture.server.stop(true);
  }
});

test("New pipeline offers keyboard-accessible copies and a disabled weekly schedule after Save", async () => {
  const name = "Look for improvements every week";
  const yaml = baseYaml.replace("Build the site", name);
  const { server, base, savedInputs, triggerWrites } = startServer({
    examples: [
      {
        name,
        about: "Suggest improvements.",
        group: "Research and improve",
        yaml,
        needs: [{ kind: "agent", name: "an agent", missing: true }],
        offer: "weekly",
      },
      {
        name: "Review a pull request",
        about: "Review a change.",
        group: "Review and release",
        yaml,
        needs: [
          { kind: "tool", name: "GitHub", missing: true },
          { kind: "connection", name: "GitHub", missing: false },
          { kind: "connection", name: "GitLab", missing: true },
          { kind: "secret", name: "GITHUB_TOKEN", missing: true },
          { kind: "repository", name: "trusted repository", missing: true },
        ],
      },
    ],
  });
  const browser = await chromium.launch();
  try {
    for (const width of [360, 1400]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.setDefaultTimeout(5000);
      await page.goto(`${base}/projects/${p1}/pipelines/new`);
      const empty = page.getByRole("button", { name: "Empty pipeline" });
      await empty.waitFor();
      await page.getByRole("heading", { name: "Research and improve" }).waitFor();
      await empty.focus();
      await page.keyboard.press("Tab");
      const example = page.getByRole("button", { name, exact: true });
      expect(await example.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await page.getByRole("link", { name: "Sign in to one" }).getAttribute("href")).toBe(
        "/agents",
      );
      expect(
        await page.getByRole("link", { name: "Set up a tool login" }).getAttribute("href"),
      ).toBe("/agents/tools");
      expect(await page.getByRole("link", { name: "Add a connection" }).getAttribute("href")).toBe(
        "/connections-and-secrets",
      );
      expect(await page.getByRole("link", { name: "Add the secret" }).getAttribute("href")).toBe(
        "/connections-and-secrets",
      );
      expect(
        await page.getByRole("link", { name: "Add your repository" }).getAttribute("href"),
      ).toBe(`/projects/${p1}#trusted-repos`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const before = savedInputs.length;
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "YAML", exact: true }).click();
      expect(await page.getByLabel("Pipeline YAML").inputValue()).toBe(yaml);
      expect(savedInputs).toHaveLength(before);
      expect(triggerWrites).toHaveLength(0);
      expect(await page.getByRole("button", { name: "Add weekly schedule (off)" }).count()).toBe(0);
      if (width === 1400) {
        await page.getByRole("button", { name: /^(Website|Project)$/ }).click();
        await page.waitForURL(`${base}/projects/${p1}`);
        await page.goto(`${base}/projects/${p1}/pipelines/new`);
        await page.getByRole("button", { name, exact: true }).click();
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.getByRole("link", { name: "Set up the weekly schedule" }).click();
        await page.getByRole("button", { name: "Add weekly schedule (off)" }).click();
        await page
          .getByRole("form", { name: "New schedule" })
          .getByRole("button", { name: "Save schedule" })
          .click();
        expect(triggerWrites).toEqual([
          expect.objectContaining({
            kind: "schedule",
            on: false,
            settings: expect.objectContaining({ cron: "0 9 * * 1" }),
          }),
        ]);
      }
      await page.close();
    }
  } finally {
    await browser.close();
    server.stop(true);
  }
});

test.each(["GitHub", "GitLab"] as const)(
  "Review example offers an off %s trigger mapped to the address after Save",
  async (provider) => {
    const name = "Review a pull request";
    const kind = provider === "GitHub" ? "github" : "gitlab";
    const host = provider === "GitHub" ? "github.com" : "gitlab.example.org:8443";
    const yaml = baseYaml
      .replace("Build the site", name)
      .replace("  branch:", "  pr_url:")
      .replace(
        "  - id: prepare",
        `  - id: address\n    env: { ${kind.toUpperCase()}_HOST: "${host}" }`,
      );
    const { server, base, triggerWrites } = startServer({
      examples: [
        {
          name,
          about: "Review a change.",
          group: "Review and release",
          yaml,
          needs: [],
          offer: "pull_request",
        },
      ],
      connections: [
        {
          id: "other",
          name: "other",
          kind,
          address: "https://other.example.org",
          state: "works",
          on: true,
          usedBy: [],
        },
        {
          id: "main",
          name: "main",
          kind,
          address: `https://${host}`,
          state: "works",
          on: true,
          usedBy: [],
        },
      ],
    });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 360, height: 900 } });
      page.setDefaultTimeout(5000);
      await page.goto(`${base}/projects/${p1}/pipelines/new`);
      await page.getByRole("button", { name, exact: true }).click();
      expect(triggerWrites).toEqual([]);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByRole("link", { name: `Set up a ${provider} trigger` }).click();
      await page.getByRole("button", { name: `Add ${provider} review trigger (off)` }).click();
      const form = page.getByRole("form", { name: `${provider} trigger settings` });
      await form
        .getByLabel(provider === "GitHub" ? "Repository" : "Project path", { exact: true })
        .fill("team/repo");
      const connection = form.getByLabel(`${provider} connection`);
      expect(await connection.inputValue()).toBe("main");
      expect(await connection.locator("option").allTextContents()).toEqual([
        "Choose a connection",
        "main",
      ]);
      await form.getByRole("button", { name: /save/i }).click();
      expect(triggerWrites).toEqual([
        expect.objectContaining({
          kind,
          on: false,
          settings: expect.objectContaining({
            paths: { pr_url: "pr.url" },
            filter: expect.objectContaining({ kinds: ["pr"] }),
          }),
        }),
      ]);
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
);
