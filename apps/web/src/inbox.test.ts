import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium, expect as pageExpect } from "@playwright/test";
import type { Ask, IgnoredAsk, Operations } from "@runvo/api";
import { sampleId } from "@runvo/fakes";

const dist = join(import.meta.dir, "../dist");
const run = sampleId<"run">(10);
const newRun = sampleId<"run">(11);
const unclear = (n: number, runName: string, step: string): Ask => ({
  id: sampleId<"ask">(n),
  run,
  runName,
  step,
  kind: "unclear",
  title: step,
  basis: String(n),
  canIgnore: true,
  text: "The connection to the agent was lost. Runvo can't tell whether its last action took effect. Resume goes on with the saved files.",
});

function serve() {
  const first = unclear(1, "Build the desktop app", "build");
  const second = unclear(2, "Publish the website", "codex");
  const startedAgain = unclear(3, "Check the release", "build");
  const question = {
    ...unclear(4, "Review files", "Review files"),
    kind: "question" as const,
    canIgnore: undefined,
    text: "Which files?",
  };
  const all = [first, second, question, startedAgain];
  const ignored = new Map<Ask["id"], NonNullable<Ask["ignored"]>>([
    [startedAgain.id, { token: "restart", startedAgain: newRun }],
  ]);
  const listeners = new Set<ReadableStreamDefaultController<string>>();
  let event = 0;
  const changed = () => {
    const message = { number: ++event, is: "asks", open: all.length - ignored.size };
    for (const stream of listeners)
      stream.enqueue(`id: ${event}\ndata: ${JSON.stringify(message)}\n\n`);
  };
  const ok = (value: unknown) => Response.json({ ok: true, value });
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        let stream: ReadableStreamDefaultController<string>;
        return new Response(
          new ReadableStream<string>({
            start(controller) {
              stream = controller;
              listeners.add(stream);
              stream.enqueue(": ready\n\n");
            },
            cancel() {
              listeners.delete(stream);
            },
          }).pipeThrough(new TextEncoderStream()),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      switch (url.pathname) {
        case "/api/system.status":
          return ok({
            version: "1",
            api: 1,
            signedIn: true,
            problems: [],
            recoveryConfirmed: true,
          });
        case "/api/person.me":
          return ok({ id: sampleId<"user">(1), name: "Owner", entry: "app", csrf: "test" });
        case "/api/pipeline.proposals":
          return ok({ items: [], openCount: 0 });
        case "/api/start.held":
        case "/api/knowledge.search":
          return ok({ items: [] });
        case "/api/inbox.list": {
          const input = JSON.parse(url.searchParams.get("input") ?? "{}");
          if (input.ignored) {
            return ok({
              items: [...ignored.entries()].reverse().flatMap(([id, entry]) => {
                const item = all.find((ask) => ask.id === id);
                return item ? [{ ...item, canIgnore: undefined, ignored: entry }] : [];
              }),
            });
          }
          const items = all.filter(({ id }) => !ignored.has(id));
          return ok({ items, openCount: items.length });
        }
        case "/api/inbox.ignore": {
          const { input }: { input: Operations["inbox.ignore"]["in"] } = await req.json();
          const entries: IgnoredAsk[] = [];
          for (const id of input.ids) {
            const token = String(event);
            if (ignored.has(id) || !all.some((ask) => ask.id === id && ask.canIgnore)) continue;
            ignored.set(id, { token });
            entries.push({ id, token });
          }
          changed();
          return ok(entries);
        }
        case "/api/inbox.move_back": {
          const { input }: { input: Operations["inbox.move_back"]["in"] } = await req.json();
          const moved = input.entries.flatMap(({ id, token }) =>
            ignored.get(id)?.token === token && ignored.delete(id) ? [id] : [],
          );
          changed();
          return ok(moved);
        }
        default: {
          if (url.pathname.startsWith("/api/")) return ok([]);
          const path = url.pathname.startsWith("/assets/") ? url.pathname : "/index.html";
          const mime = path.endsWith(".js")
            ? "text/javascript"
            : path.endsWith(".css")
              ? "text/css"
              : "text/html";
          return new Response(Bun.file(join(dist, path)), { headers: { "content-type": mime } });
        }
      }
    },
  });
}

for (const [width, colorScheme] of [
  [390, "light"],
  [1200, "dark"],
] as const) {
  test(`the Inbox supports Ignore and Undo at ${width}px in ${colorScheme} mode`, async () => {
    const server = serve();
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme });
      const secondDevice = await browser.newPage();
      await Promise.all([
        page.goto(new URL("/inbox", server.url).href),
        secondDevice.goto(new URL("/inbox", server.url).href),
      ]);
      const first = page.getByRole("region", { name: "Unclear: Build the desktop app" });
      const second = page.getByRole("region", { name: "Unclear: Publish the website" });
      const status = page.getByRole("status").filter({ hasText: "Ignored one unclear entry." });
      await pageExpect(page.getByText("3 open", { exact: true })).toBeVisible();
      await pageExpect(secondDevice.getByText("3 open", { exact: true })).toBeVisible();
      await pageExpect(first.getByText("build", { exact: true })).toBeVisible();
      await pageExpect(first.getByText(/Resume goes on with the saved files/)).toBeVisible();
      await pageExpect(first.getByText(/Ignore leaves the step as it is/)).toBeVisible();
      const ignore = first.getByRole("button", { name: "Ignore", exact: true });
      const bulk = page.getByRole("button", { name: "Ignore all unclear (2)", exact: true });
      if (width === 390) {
        for (const button of [ignore, first.getByRole("button", { name: "Open run" }), bulk]) {
          expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        }
      }
      await pageExpect(
        page
          .getByRole("region", { name: "Question: Review files" })
          .getByRole("button", { name: "Ignore" }),
      ).toHaveCount(0);
      const announcement = await page
        .getByRole("status")
        .filter({ hasText: /^$/ })
        .elementHandle({ timeout: 5000 });
      await ignore.focus();
      await page.keyboard.press("Enter");
      await pageExpect(first).toHaveCount(0);
      await pageExpect(second).toBeFocused();
      await pageExpect(status).toHaveCount(1);
      expect(await announcement.textContent()).toBe("Ignored one unclear entry.");
      await pageExpect(page.getByText("2 open", { exact: true })).toBeVisible();
      await pageExpect(secondDevice.getByText("2 open", { exact: true })).toBeVisible();
      const undo = page.getByRole("button", { name: "Undo", exact: true });
      if (width === 390) expect((await undo.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await undo.click();
      await pageExpect(page.getByText("3 open", { exact: true })).toBeVisible();
      await bulk.click();
      await pageExpect(page.getByText("1 open", { exact: true })).toBeVisible();
      await pageExpect(
        page.getByRole("status").filter({ hasText: "Ignored 2 unclear entries." }),
      ).toHaveCount(1);
      await undo.click();
      await pageExpect(page.getByText("3 open", { exact: true })).toBeVisible();
      await ignore.click();
      await page.getByRole("link", { name: "Ignored", exact: true }).click();
      const restarted = page.getByRole("region", { name: "Unclear: Check the release" });
      await pageExpect(restarted.getByText("Started again.", { exact: false })).toBeVisible();
      await pageExpect(restarted.getByRole("link", { name: "Open new run" })).toHaveAttribute(
        "href",
        `/runs/${newRun}`,
      );
      const move = first.getByRole("button", { name: "Move back" });
      if (width === 390) expect((await move.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await move.click();
      await pageExpect(first.getByRole("button", { name: "Ignore" })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await secondDevice.goto(new URL(`/inbox?ask=${sampleId<"ask">(3)}#ignored`, server.url).href);
      const ignoredEntry = secondDevice.getByRole("region", { name: "Unclear: Check the release" });
      await pageExpect(ignoredEntry).toBeFocused();
      await ignoredEntry.getByRole("button", { name: "Open run" }).click();
      await pageExpect(secondDevice).toHaveURL(new URL(`/runs/${run}?step=build`, server.url).href);
      await second.getByRole("button", { name: "Open run" }).click();
      await pageExpect(page).toHaveURL(new URL(`/runs/${run}?step=codex`, server.url).href);
    } finally {
      await browser.close();
      server.stop(true);
    }
  }, 30_000);
}
