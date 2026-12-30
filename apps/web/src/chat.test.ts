import { expect, test } from "bun:test";
import { join } from "node:path";
import { expect as browser, chromium } from "@playwright/test";
import type { Message } from "@runvo/api";

const dist = join(import.meta.dir, "../dist");
const first = "01900000-0000-7000-8000-000000000001";
const login = "01900000-0000-7000-8000-000000000002";
const title = "A private conversation";
const at = Date.now();
const mime = (path: string) => (path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html");

test("chat can be configured and used with a keyboard at 360 and 1400 pixels", async () => {
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const subscribers = new Set<ReadableStreamDefaultController<string>>();
  let event = 0;
  function changed(what = "chat") {
    const number = ++event;
    for (const connection of subscribers) connection.enqueue(`id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what })}\n\n`);
  }
  let ready = false;
  let chosen = false;
  let opened = false;
  let paused = false;
  let messages: Message[] = [];
  let sentToMain = false;
  const thread = { id: first, title, kind: "normal" };
  const settings = () => ({
    agents: [
      { login, agent: "claude", name: "Claude Code", state: ready ? "ready" : "signed_out", slots: 2, working: 0, workingOn: [] },
      { agent: "codex", name: "Codex", state: "signed_out", slots: 2, working: 0, workingOn: [] },
    ],
    ...(chosen && { choice: { agent: "claude", model: "cli-model", effort: "deep" } }),
  });
  const open = () => ({ ...thread, messages, paused, restored: false, crowded: false, working: messages.some(({ state }) => state === "running" || state === "waiting") });
  const raw = "<script>window.chatWasExecuted = true</script> [docs](https://example.org/help) [unsafe](javascript:alert) [mail](mailto:owner@example.org) hi\u202e";
  const replaceReply = (text: string) => {
    messages = messages.map((message, index) =>
      index === 0
        ? {
            ...message,
            reply: [
              { is: "activity", activity: { id: "tool", kind: "command", status: "done", title: "Read folder", begin: at, result: { stdout: "private.txt", exitCode: 0 } } },
              {
                is: "activity",
                activity: {
                  id: "helper",
                  parent: "tool",
                  kind: "message",
                  status: "done",
                  title: "Helper",
                  begin: at,
                  result: "[nested mail](mailto:owner@example.org) [nested docs](https://example.org/nested)",
                },
              },
              { is: "text", markdown: text },
            ],
          }
        : message,
    );
    changed();
  };
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/live") {
        let controller: ReadableStreamDefaultController<string>;
        const stream = new ReadableStream<string>({
          start(line) {
            controller = line;
            subscribers.add(line);
            line.enqueue(": ready\n\n");
          },
          cancel() {
            subscribers.delete(controller);
          },
        });
        return new Response(stream.pipeThrough(new TextEncoderStream()), { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname.startsWith("/api/")) {
        const body: { input?: { text?: string; main?: boolean; message?: string; action?: string; model?: string } } = req.method === "POST" ? await req.json() : {};
        const input = body.input;
        switch (url.pathname.slice(5)) {
          case "system.status":
            return ok({ version: "1", api: 1, needsSetUp: false, signedIn: true, problems: [], recoveryConfirmed: true });
          case "person.me":
            return ok({ id: first, name: "Owner", entry: "app", csrf: "fixture" });
          case "inbox.list":
            return ok({ items: [] });
          case "project.list":
          case "agent.list":
          case "agent.model_lists":
            return ok([]);
          case "chat.settings":
            return ok(settings());
          case "agent.sign_in":
            sentToMain = input?.main === true;
            ready = true;
            changed("agents");
            return ok({ terminal: login });
          case "agent.choices":
            return ok({ models: [{ id: "cli-model", name: "Offered model", efforts: ["deep"] }], at });
          case "chat.configure":
            chosen = input?.model === "cli-model";
            changed("agents");
            return ok(null);
          case "chat.open":
            opened = true;
            changed();
            return ok(open());
          case "chat.list":
            return ok({ items: opened ? [thread] : [] });
          case "chat.get":
            return ok(open());
          case "chat.send": {
            const message: Message = {
              id: `message-${messages.length}`,
              at,
              from: "person",
              via: "app",
              state: messages.length ? "waiting" : "running",
              parts: [{ is: "text", markdown: input?.text ?? "" }],
            };
            messages = [...messages, message];
            changed();
            return ok(message);
          }
          case "chat.stop_turn":
            paused = false;
            messages = messages.map((message) => ({ ...message, state: message.state === "waiting" ? "not_sent" : "stopped" }));
            changed();
            return ok(null);
          case "chat.pending":
            messages =
              input?.action === "remove" ? messages.filter(({ id }) => id !== input.message) : messages.map((message) => (message.id === input?.message ? { ...message, state: "answered" } : message));
            changed();
            return ok(null);
          case "chat.delete":
            opened = false;
            messages = [];
            changed();
            return ok(null);
          default:
            return Response.json({ ok: false, problems: [{ code: "unavailable", text: "Fixture action unavailable." }] }, { status: 503 });
        }
      }
      const file = join(dist, url.pathname.startsWith("/assets/") ? url.pathname : "index.html");
      return new Response(Bun.file(file), { headers: { "content-type": mime(file) } });
    },
  });
  const chrome = await chromium.launch();
  try {
    for (const width of [360, 1400]) {
      opened = false;
      messages = [];
      ready = false;
      chosen = false;
      sentToMain = false;
      const context = await chrome.newContext({ viewport: { width, height: 820 } });
      try {
        const page = await context.newPage();
        await page.goto(server.url.href);
        if (width < 640) await page.getByRole("button", { name: "Menu", exact: true }).click();
        await page.getByRole("button", { name: "Chat", exact: true }).click();
        await browser(page.getByRole("heading", { name: "Chat", exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Open Agents" }).click();
        const panel = page.getByRole("region", { name: "Main agent" });
        await panel.getByRole("combobox", { name: "Agent", exact: true }).selectOption("claude");
        await panel.getByRole("button", { name: "Sign in for Chat" }).click();
        await page.waitForURL("**/agents/sign-in/**");
        expect(sentToMain).toBe(true);
        await page.goto(new URL("/agents", server.url).href);
        await panel.getByRole("combobox", { name: "Agent", exact: true }).selectOption("claude");
        await panel.getByLabel("Model", { exact: true }).selectOption("cli-model");
        await panel.getByLabel("Effort", { exact: true }).selectOption("deep");
        await panel.getByRole("button", { name: "Save main agent" }).click();
        await browser(panel.getByText(/Selected for Chat/)).toBeVisible();
        if (width < 640) await page.getByRole("button", { name: "Menu", exact: true }).click();
        await page.getByRole("button", { name: "Chat", exact: true }).click();
        const newChat = page.getByRole("button", { name: "New conversation" });
        await browser(newChat).toBeEnabled();
        await newChat.press("Enter");
        const field = page.getByRole("textbox", { name: "Message the main agent" });
        await field.fill("A question");
        await field.press("Enter");
        await browser(page.getByText("A question", { exact: true })).toBeVisible();
        await field.fill("Next question");
        paused = true;
        await page.getByRole("button", { name: "Send", exact: true }).click();
        const log = page.getByRole("region", { name: "Messages" });
        await browser(log.getByText("Waiting for the pause to end")).toBeVisible();
        if (width === 360) await page.setViewportSize({ width, height: 520 });
        const lines = Array.from({ length: 100 }, (_, i) => `Answer line ${i}`).join("\n\n");
        replaceReply(`${raw}\n\n${lines}\n\n\`\`\`\n${"wide ".repeat(300)}\n\`\`\``);
        await browser(log.getByText("Answer line 99", { exact: true })).toBeAttached();
        // The newest message stays in view while the answer above it grows.
        await browser(log.getByText("Next question", { exact: true })).toBeInViewport();
        expect(await log.evaluate((el) => el.scrollTop)).toBeGreaterThan(1000);
        await browser(log.getByRole("link", { name: "docs" })).toHaveAttribute("href", "https://example.org/help");
        await browser(log.getByRole("link", { name: "unsafe" })).toHaveCount(0);
        await browser(log.getByRole("link", { name: "mail" })).toHaveCount(0);
        await browser(log.getByText(/\[U\+202E\]/)).toBeVisible();
        expect(await log.locator("script").count()).toBe(0);
        expect(await log.locator(".chat-answer pre").evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        const composerBounds = await field.boundingBox();
        expect((composerBounds?.y ?? 1000) + (composerBounds?.height ?? 0)).toBeLessThan(width === 360 ? 520 : 820);
        await log.evaluate((el) => {
          el.scrollTop = 0;
        });
        await browser.poll(() => log.evaluate((el) => el.scrollTop)).toBe(0);
        replaceReply(`${raw}\n\n${lines}\n\nMore streamed text`);
        await browser(log.getByText("More streamed text", { exact: true })).toBeAttached();
        expect(await log.evaluate((el) => el.scrollTop)).toBe(0);
        await log.getByText("Activity (2)", { exact: true }).click();
        await log.getByText("Read folder", { exact: true }).click();
        await browser(log.getByText("private.txt")).toBeVisible();
        await log.getByText("Helper", { exact: true }).click();
        await browser(log.getByRole("link", { name: "nested docs" })).toHaveAttribute("href", "https://example.org/nested");
        await browser(log.getByRole("link", { name: "nested mail" })).toHaveCount(0);
        await page.getByRole("button", { name: "Stop", exact: true }).click();
        await browser(log.getByText("Not sent", { exact: true })).toBeVisible();
        await log.getByRole("button", { name: "Remove", exact: true }).click();
        await browser(log.getByText("Next question", { exact: true })).toHaveCount(0);
        await page.getByRole("button", { name: "Delete", exact: true }).click();
        await page.getByRole("button", { name: "Delete conversation", exact: true }).click();
        await browser(page.getByText("Open a conversation or start a new one.")).toBeVisible();
      } finally {
        await context.close();
      }
    }
  } finally {
    await chrome.close();
    server.stop(true);
  }
}, 60_000);
