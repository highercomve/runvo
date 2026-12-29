import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { captureViews } from "./shots";

test("an interrupted capture is named and later pictures still save; an all-missing round fails", async () => {
  const folder = await mkdtemp(join(tmpdir(), "runvo-interrupted-shots-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      new Response(
        new URL(request.url).pathname === "/ready"
          ? "<h1>Trail guide</h1><p>Ready</p>"
          : '<h1>Trail guide</h1><p>Loading routes…</p><script>setTimeout(() => document.querySelector("p").textContent = "Ready", 500)</script>',
        {
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      ),
  });
  try {
    const browser = await chromium.launch();
    try {
      const origin = new URL(server.url).origin;
      const session = { origin, firstUse: origin, cookie: "" };
      const views = [
        { name: "interrupted", path: "/", shows: "Interrupted page", guest: true, ready: async (page: Page) => page.close() },
        { name: "ready", path: "/", shows: "Loaded page", guest: true, ready: (page: Page) => page.getByRole("heading", { name: "Trail guide" }).waitFor() },
        {
          name: "expected",
          path: "/ready",
          shows: "Same page already loaded",
          guest: true,
          ready: (page: Page) => page.getByRole("heading", { name: "Trail guide" }).waitFor(),
        },
      ];
      const out = join(folder, "partial");
      await captureViews(browser, views, session, folder, out);
      const manifest = await Bun.file(join(out, "shots.json")).json();
      expect(manifest.missing.map(({ file }: { file: string }) => file)).toContain("01-interrupted-390-dark.webp");
      expect(manifest.pictures.map(({ file }: { file: string }) => file)).toContain("02-ready-390-dark.webp");
      const loaded = await Bun.file(join(out, "02-ready-390-dark.webp")).arrayBuffer();
      const expected = await Bun.file(join(out, "03-expected-390-dark.webp")).arrayBuffer();
      expect(Buffer.from(loaded).equals(Buffer.from(expected))).toBe(true);

      const stopped = join(folder, "stopped");
      const finished = { name: "finished", path: "/ready", shows: "Finished page", guest: true, ready: (page: Page) => page.getByRole("heading").waitFor() };
      await captureViews(browser, [finished, { ...finished, name: "disconnect", ready: () => browser.close() }, { ...finished, name: "unavailable" }], session, folder, stopped);
      expect(await Bun.file(join(stopped, "shots.json")).json()).toMatchObject({
        pictures: [expect.objectContaining({ file: "01-finished-1440-light.webp" })],
        missing: expect.arrayContaining([expect.objectContaining({ file: "03-unavailable-390-dark.webp" })]),
      });
      const empty = join(folder, "empty");
      await expect(captureViews(browser, views, session, folder, empty)).rejects.toThrow("No pictures could be taken.");
      expect(await Bun.file(join(empty, "shots.json")).json()).toMatchObject({ pictures: [], missing: expect.arrayContaining([expect.objectContaining({ file: "02-ready-390-dark.webp" })]) });
    } finally {
      await browser.close();
    }
  } finally {
    server.stop();
    await rm(folder, { recursive: true, force: true });
  }
});

test("large desktop pictures leave room for both phone themes", async () => {
  const folder = await mkdtemp(join(tmpdir(), "runvo-shots-budget-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        `<canvas aria-label="Texture" style="display: block"></canvas><script>
      const canvas = document.querySelector("canvas");
      canvas.width = innerWidth - 20;
      canvas.height = 2200;
      const ctx = canvas.getContext("2d");
      const image = ctx.createImageData(canvas.width, canvas.height);
      let seed = 1;
      for (let i = 0; i < image.data.length; i += 4) {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        image.data[i] = seed & 255;
        image.data[i + 1] = (seed >>> 8) & 255;
        image.data[i + 2] = (seed >>> 16) & 255;
        image.data[i + 3] = 255;
      }
      ctx.putImageData(image, 0, 0);
    </script>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      ),
  });
  try {
    const browser = await chromium.launch();
    try {
      const origin = new URL(server.url).origin;
      const view = { name: "texture", path: "/", shows: "Detailed image", guest: true, ready: (page: Page) => page.getByLabel("Texture").waitFor() };
      const out = join(folder, "pictures");
      await captureViews(browser, [view], { origin, firstUse: origin, cookie: "" }, folder, out);
      const manifest = await Bun.file(join(out, "shots.json")).json();
      expect(manifest.missing).toEqual([]);
      const files = manifest.pictures.map(({ file }: { file: string }) => file);
      expect(files).toEqual(["01-texture-1440-light.webp", "01-texture-1440-dark.webp", "01-texture-390-light.webp", "01-texture-390-dark.webp"]);
      expect(files.reduce((size: number, file: string) => size + Bun.file(join(out, file)).size, 0)).toBeLessThanOrEqual(12_900_000);
    } finally {
      await browser.close();
    }
  } finally {
    server.stop();
    await rm(folder, { recursive: true, force: true });
  }
}, 30_000);
