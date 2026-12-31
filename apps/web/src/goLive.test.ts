import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";

// Starting a browser can take long while the computer is busy.
setDefaultTimeout(30_000);

const distDir = join(import.meta.dir, "../dist");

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
  let standby = true;
  const ok = (value: unknown) => Response.json({ ok: true, value });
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
        if (action === "system.status") {
          return ok({
            version: "0.1.0",
            api: 1,
            needsSetUp: false,
            signedIn: true,
            problems: [],
            ...(standby
              ? { standby: { backupAt: Date.now() - 3600_000, originals: ["orig-1"] } }
              : {}),
          });
        }
        if (action === "person.me")
          return ok({
            id: "01900000-0000-7000-8000-000000000999",
            name: "Sam",
            entry: "app",
            csrf: "csrf",
          });
        if (action === "project.list") return ok([]);
        if (action === "system.standby") {
          return ok({
            standby,
            backupAt: Date.now() - 3600_000,
            originals: ["orig-1"],
            missedSchedules: [
              { id: "t-1", pipeline: "p-1", name: "Nightly build", nextAt: Date.now() - 1800_000 },
            ],
            offSecrets: [{ id: "s-1", name: "API_TOKEN", problem: "Enter it again." }],
            offConnections: [{ id: "c-1", name: "GitHub" }],
          });
        }
        if (action === "system.go_live") {
          const body = (await req.json()) as { input: { confirmOriginalOff: boolean } };
          if (!body.input.confirmOriginalOff)
            return Response.json(
              { ok: false, problems: [{ code: "invalid", text: "Confirm first." }] },
              { status: 400 },
            );
          standby = false;
          return ok({ originals: ["orig-1"], claimed: "runvo-live-orig-1" });
        }
        return ok({ items: [] });
      }
      const file =
        url.pathname === "/" || url.pathname === "/go-live" ? "index.html" : url.pathname.slice(1);
      const target = Bun.file(join(distDir, file));
      if (await target.exists())
        return new Response(target, { headers: { "content-type": mime(file) } });
      return new Response(Bun.file(join(distDir, "index.html")), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });
  return server;
}

test("go live page renders at 1200px and 390px and completes going live", async () => {
  const server = startMockServer();
  const browser = await chromium.launch();
  try {
    for (const width of [1200, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.goto(`http://127.0.0.1:${server.port}/go-live`);
      await page.getByText("This is a restored copy.").first().waitFor();
      if (width === 1200) {
        await expect(page.getByText("Nightly build").isVisible()).resolves.toBe(true);
        await expect(page.getByText("Secret: API_TOKEN").isVisible()).resolves.toBe(true);
        await expect(page.getByText("Connection: GitHub").isVisible()).resolves.toBe(true);
      }
      const submit = page.getByRole("button", { name: "Go live" }).last();
      await expect(submit.isDisabled()).resolves.toBe(true);
      if (width === 390) {
        await page.getByRole("checkbox").check();
        await expect(submit.isEnabled()).resolves.toBe(true);
        await submit.click();
        await page.getByText("This installation is live.").waitFor();
      }
      await page.close();
    }
  } finally {
    await browser.close();
    server.stop(true);
  }
});
