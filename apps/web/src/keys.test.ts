import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";

// Starting a browser can take long while the computer is busy.
setDefaultTimeout(30_000);

const distDir = join(import.meta.dir, "../dist");
const p1 = "01900000-0000-7000-8000-000000000001";
const p2 = "01900000-0000-7000-8000-000000000002";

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

function startMockServer() {
  let keys: {
    id: string;
    name: string;
    may: "read" | "read_and_run" | "use_everything";
    projects: string[] | "all";
    propose?: boolean;
    lastUsed?: number;
  }[] = [
    {
      id: "k-existing",
      name: "Build box",
      may: "read_and_run",
      projects: [p1],
      lastUsed: Date.now() - 60_000,
    },
  ];
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const refuse = (code: string, text: string, status = 400) =>
    Response.json({ ok: false, problems: [{ code, text }] }, { status });

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(": open\n\n"));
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
            entry: "app",
            csrf: "csrf",
          });
        if (action === "project.list") {
          return ok([
            { id: p1, name: "Alpha", paused: false, running: 0, asks: 0 },
            { id: p2, name: "Beta", paused: false, running: 0, asks: 0 },
          ]);
        }
        if (action === "person.keys") return ok(keys);
        if (action === "person.make_key") {
          const body = (await req.json()) as {
            input: {
              name: string;
              may: "read" | "read_and_run" | "use_everything";
              projects: string[] | "all";
              propose?: boolean;
            };
          };
          const view = {
            id: `k-${Date.now()}`,
            name: body.input.name,
            may: body.input.may,
            projects: body.input.projects,
            propose: body.input.propose,
          };
          keys = [view, ...keys];
          return ok({ key: "runvo_test_only_key_value_123456", view });
        }
        if (action === "person.revoke_key") {
          const body = (await req.json()) as { input: { id: string } };
          keys = keys.filter((k) => k.id !== body.input.id);
          return ok(null);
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
  return server;
}

for (const viewport of [
  { width: 1200, height: 800 },
  { width: 390, height: 844 },
]) {
  test(`Keys page works at ${viewport.width}px: open from home, make, copy once, list, revoke with confirm`, async () => {
    const server = startMockServer();
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        colorScheme: "light",
      });
      const page = await ctx.newPage();
      await page.goto(`http://127.0.0.1:${server.port}/`);

      if (viewport.width < 640) await page.getByRole("button", { name: "Menu" }).click();
      await page.getByRole("button", { name: "Keys for programs" }).click();
      await page.waitForURL("**/keys");
      await page.getByRole("heading", { level: 1 }).waitFor();
      await page.getByText("Build box").waitFor();
      await page.getByText(/Last used/).waitFor();

      await page.getByLabel("Name").fill("Laptop");
      expect(await page.getByLabel("Propose pipelines").isChecked()).toBe(false);
      await page.getByLabel("Propose pipelines").check();
      await page.getByRole("button", { name: "Make key" }).click();
      await page.getByText("Copy this key now. It is shown only once.").waitFor();
      expect(await page.getByLabel("Generated API key").inputValue()).toBe(
        "runvo_test_only_key_value_123456",
      );

      await page.getByRole("button", { name: "Done" }).click();
      await page.getByText("Can propose pipelines").waitFor();
      expect(await page.getByLabel("Generated API key").count()).toBe(0);

      if (viewport.width < 640)
        await page.goto(`http://127.0.0.1:${server.port}/keys?revoke=k-existing`);
      else await page.getByRole("button", { name: "Revoke Build box" }).click();
      await page.getByRole("alertdialog", { name: "Confirm revoke key" }).waitFor();
      await page.getByRole("button", { name: "Yes, revoke key" }).click();
      await page
        .getByRole("alertdialog", { name: "Confirm revoke key" })
        .waitFor({ state: "detached" });
      await page.getByText("Build box", { exact: true }).waitFor({ state: "detached" });
    } finally {
      await browser.close();
      server.stop();
    }
  });
}

test("Use everything is explicit and can be limited to a project's pipelines", async () => {
  const server = startMockServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.port}/keys`);
    const may = page.getByLabel("May");
    expect(await may.inputValue()).toBe("read");
    const draft = encodeURIComponent(
      JSON.stringify({ name: "Project agent", may: "use_everything", projects: [p1] }),
    );
    await page.goto(`http://127.0.0.1:${server.port}/keys?draft=${draft}`);
    expect(await page.getByLabel("Name").inputValue()).toBe("Project agent");
    expect(await may.inputValue()).toBe("use_everything");
    expect(await page.getByLabel("Limit to chosen pipelines").isDisabled()).toBe(true);
    expect(await page.getByLabel("Chosen projects").isChecked()).toBe(true);
    expect(await page.getByLabel("Alpha", { exact: true }).isChecked()).toBe(true);
    await page.getByRole("button", { name: "Make key" }).click();
    await page.getByRole("button", { name: "Done" }).click();
    const row = page.getByRole("listitem").filter({ hasText: "Project agent" });
    expect(await row.innerText()).toContain("Use everything");
    expect(await row.innerText()).toContain("Alpha");
    expect(await may.inputValue()).toBe("read");
  } finally {
    await browser.close();
    server.stop(true);
  }
});
