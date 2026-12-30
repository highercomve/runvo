import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { shots } from "./shots";

setDefaultTimeout(30_000);

test("the home page explains the drain and an open browser comes back after maintenance", async () => {
  const dist = join(import.meta.dir, "../dist");
  let phase: "drain" | "maintenance" | "ready" = "drain";
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (phase === "maintenance")
        return Response.json(
          { ok: false, problems: [{ code: "unavailable", text: "Runvo is being updated." }] },
          { status: 503, headers: { "x-runvo-maintenance": "1" } },
        );
      if (pathname === "/api/system.status")
        return Response.json({
          ok: true,
          value: {
            api: 1,
            signedIn: true,
            problems: [],
            ...(phase === "drain" && { updating: true }),
          },
        });
      if (pathname === "/api/person.me")
        return Response.json({ ok: true, value: { name: "Owner", csrf: "test" } });
      if (pathname === "/api/project.list")
        return Response.json({
          ok: true,
          value: [
            { id: "01900000-0000-7000-8000-000000000001", name: "Example", running: 0, asks: 0 },
          ],
        });
      if (pathname === "/api/live")
        return new Response(": connected\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      const asset = pathname.startsWith("/assets/") ? pathname : "/index.html";
      return new Response(Bun.file(join(dist, asset)));
    },
  });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const desktop = await browser.newPage({
      viewport: { width: 1200, height: 800 },
      colorScheme: "light",
    });
    const phone = await browser.newPage({
      viewport: { width: 390, height: 844 },
      colorScheme: "dark",
    });
    for (const page of [desktop, phone]) {
      await page.goto(server.url.href);
      await page.getByText("Runvo is being updated.", { exact: true }).waitFor();
    }
    await desktop.screenshot({ path: join(shots, "update-drain-1200.png") });
    phase = "maintenance";
    for (const page of [desktop, phone]) {
      await page.getByRole("heading", { name: "Runvo is being updated." }).waitFor();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    }
    await phone.screenshot({ path: join(shots, "update-maintenance-390-dark.png") });
    phase = "ready";
    for (const page of [desktop, phone]) {
      await page.getByText("Example", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Reload" }).waitFor();
    }
    await phone.screenshot({ path: join(shots, "update-done-390-dark.png") });
  } finally {
    await browser.close();
    server.stop(true);
  }
});

test("an open page notices a new version that came without maintenance", async () => {
  const dist = join(import.meta.dir, "../dist");
  let index = await Bun.file(join(dist, "index.html")).text();
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/live")
        return new Response(": connected\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      if (pathname.startsWith("/api/"))
        return Response.json({ ok: true, value: { api: 1, signedIn: false, problems: [] } });
      if (pathname.startsWith("/assets/")) return new Response(Bun.file(join(dist, pathname)));
      return new Response(index, { headers: { "content-type": "text/html" } });
    },
  });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    await page.clock.install();
    await page.goto(server.url.href);
    const reload = page.getByRole("button", { name: "Reload" });
    const minute = async () => {
      for (let i = 0; i < 25; i++) {
        await page.clock.runFor(3000);
        await Bun.sleep(20);
      }
    };
    await minute();
    expect(await reload.count()).toBe(0);
    index = index.replace(/\/assets\/[^"]+\.js/g, "/assets/another.js");
    await minute();
    await reload.waitFor();
  } finally {
    await browser.close();
    server.stop(true);
  }
});
