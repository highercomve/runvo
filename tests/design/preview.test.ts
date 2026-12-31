import { expect, test } from "bun:test";
import { join } from "node:path";
import { expect as browserExpect, chromium } from "@playwright/test";
import { world } from "./world";

test("the phone run page previews a real image download and rejects an interrupted picture", async () => {
  const fixture = await world(join(import.meta.dir, "../../apps/web/dist"));
  try {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const separator = fixture.cookie.indexOf("=");
      await context.addCookies([
        {
          name: fixture.cookie.slice(0, separator),
          value: fixture.cookie.slice(separator + 1),
          url: fixture.origin,
        },
      ]);
      const page = await context.newPage();
      await page.goto(
        `${fixture.origin}/runs/${fixture.failed}?step=check-guide#artifact-check-guide-proof-preview.png`,
      );
      await browserExpect(page.getByText("proof-preview.png", { exact: true })).toBeInViewport();
      const preview = (name: string) =>
        page
          .getByText(name, { exact: true })
          .locator("../..")
          .getByRole("button", { name: "Preview" });
      await preview("proof-preview.png").click();
      const image = page.getByRole("img", { name: "proof-preview.png" });
      await browserExpect(image).toHaveJSProperty("naturalWidth", 192);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await preview("interrupted-preview.png").click();
      await page.getByText("Could not open this image.").waitFor();
      await browserExpect(page.getByRole("img", { name: "interrupted-preview.png" })).toHaveCount(
        0,
      );
      await page.getByRole("button", { name: "Close", exact: true }).click();

      const path = await page
        .getByText("interrupted-preview.png", { exact: true })
        .locator("../..")
        .getByRole("link", { name: "Download" })
        .getAttribute("href");
      await page.evaluate((path) => {
        const fetchArtifact = window.fetch;
        const previewFetch: typeof window.fetch = Object.assign(
          (request: RequestInfo | URL, init?: RequestInit) => {
            if (request !== path) return fetchArtifact(request, init);
            let chunks = 0;
            const bytes = new Uint8Array(1_000_000);
            const body = new ReadableStream({
              pull(controller) {
                if (++chunks <= 24) controller.enqueue(bytes);
                else controller.close();
              },
              cancel() {
                document.body.dataset.cancelledPreview = "yes";
              },
            });
            return Promise.resolve(
              new Response(body, { headers: { "content-type": "image/png" } }),
            );
          },
          fetchArtifact,
        );
        window.fetch = previewFetch;
      }, path);
      await preview("interrupted-preview.png").click();
      await page.getByText("Preview needs a PNG, JPEG or WebP image up to 20 MB.").waitFor();
      await browserExpect(page.locator("body")).toHaveAttribute("data-cancelled-preview", "yes");
    } finally {
      await browser.close();
    }
  } finally {
    fixture.server.stop();
  }
});
