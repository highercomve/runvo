import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { API, type BackupSettings } from "@runvo/api";

test("the owner reaches Backups, uses the keyboard and copies a restore command at 360 and 1400 px", async () => {
  const updates: BackupSettings[] = [];
  let ran = 0;
  let sequence = 0;
  const encoder = new TextEncoder();
  const listeners = new Set<ReadableStreamDefaultController<Uint8Array>>();
  function changed() {
    const number = ++sequence;
    for (const controller of listeners)
      controller.enqueue(
        encoder.encode(
          `id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what: "system" })}\n\n`,
        ),
      );
  }
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      switch (path) {
        case "/api/live":
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(": open\n\n"));
                listeners.add(controller);
                req.signal.addEventListener("abort", () => listeners.delete(controller), {
                  once: true,
                });
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        case "/api/person.me":
          return ok({
            id: "01900000-0000-7000-8000-000000000999",
            name: "Sam",
            entry: "app",
            csrf: "csrf",
          });
        case "/api/system.status":
          return ok({
            api: API,
            signedIn: true,
            problems: [],
            backupProblem: "The last good backup is overdue.",
            recoveryConfirmed: false,
          });
        case "/api/system.backup_settings":
          updates.push(((await req.json()) as { input: BackupSettings }).input);
          changed();
          return ok(null);
        case "/api/system.backup_now":
          ran++;
          changed();
          return ok(null);
        case "/api/system.backups":
          return ok({
            settings: updates.at(-1) ?? {
              frequency: "daily",
              hour: 4,
              timeZone: "America/New_York",
              limitBytes: 2_000_000_000,
            },
            files: [
              {
                name: "runvo-backup-auto-20270104T090000Z-ffaa0011.rvb",
                source: "automatic",
                at: Date.UTC(2027, 0, 4, 9),
                size: 2_000_000,
                sealed: true,
              },
            ],
            totalBytes: 3_000_000,
            automaticBytes: 2_000_000,
            freeBytes: 100_000_000,
            recoveryRequired: true,
            standby: false,
            running: false,
            ...(ran && {
              last: { at: Date.UTC(2027, 0, 4, 9), text: "Nothing changed since the last backup." },
            }),
          });
        case "/api/project.list":
          return ok([]);
        default: {
          if (path.startsWith("/api/")) return ok({ items: [] });
          const asset = Bun.file(join(import.meta.dir, "../dist", path));
          return new Response(
            path !== "/" && (await asset.exists())
              ? asset
              : Bun.file(join(import.meta.dir, "../dist/index.html")),
            {
              headers: {
                "Content-Type": path.endsWith(".js")
                  ? "text/javascript"
                  : path.endsWith(".css")
                    ? "text/css"
                    : "text/html",
              },
            },
          );
        }
      }
    },
  });
  const browser = await chromium.launch();
  try {
    for (const width of [360, 1400]) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        permissions: ["clipboard-read", "clipboard-write"],
      });
      const page = await context.newPage();
      page.setDefaultTimeout(3500);
      await page.goto(`http://127.0.0.1:${server.port}/`);
      const link = page.getByRole("link", { name: "Open Backups" });
      await link.focus();
      await link.press("Enter");
      await page.getByRole("heading", { name: "Backups", exact: true }).waitFor();
      await page.getByRole("link", { name: "Recovery key" }).waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      const shownHour = () =>
        page
          .getByLabel("Hour")
          .evaluate((box) =>
            box instanceof HTMLSelectElement ? box.selectedOptions[0]?.textContent : undefined,
          );
      expect(await shownHour()).toBe(width === 360 ? "04:00" : "07:00");
      const copy = page.getByRole("button", { name: "Copy command" });
      await copy.focus();
      await copy.press("Enter");
      await page.getByText("Copied.", { exact: true }).waitFor();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        "./setup --from './runvo-backup-auto-20270104T090000Z-ffaa0011.rvb'",
      );
      if (width === 360) {
        await page.getByLabel("Frequency").selectOption("weekly");
        for (const _ of [1, 2, 3]) await page.getByLabel("Hour").press("ArrowDown");
        expect(await shownHour()).toBe("07:00");
        await Promise.all([
          page.waitForResponse(
            (response) => response.url().endsWith("/api/system.backup_settings") && response.ok(),
          ),
          page.getByRole("button", { name: "Save settings" }).press("Enter"),
        ]);
        await page.getByText("Backup settings saved.", { exact: true }).waitFor();
        expect(await shownHour()).toBe("07:00");
        await page.waitForFunction(
          () => document.activeElement?.textContent?.trim() === "Save settings",
        );
        expect(updates.at(-1)).toMatchObject({ frequency: "weekly", hour: 7 });
        const start = page
          .getByRole("button", { name: "Back up now" })
          .and(page.locator("button:enabled"));
        await Promise.all([
          page.waitForResponse(
            (response) => response.url().endsWith("/api/system.backup_now") && response.ok(),
          ),
          start.press("Enter"),
        ]);
        await page.getByText(/Nothing changed since/).waitFor();
      }
      await context.close();
    }
    expect(ran).toBe(1);
  } finally {
    await browser.close();
    server.stop(true);
  }
});
