import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { chromium } from "@playwright/test";

setDefaultTimeout(30_000);

const dist = join(import.meta.dir, "../dist");
const ask = "01900000-0000-7000-8000-000000000001";
const user = "01900000-0000-7000-8000-000000000002";

const browserAvailable = await chromium.launch().then(
  async (browser) => {
    await browser.close();
    return true;
  },
  () => false,
);

function appServer() {
  let enabled = false;
  let desktopEnabled = false;
  let bot = {
    saved: false,
    on: false,
    standby: false,
    development: false,
    protect: true,
    notices: ["failed", "unclear", "waiting"],
    projects: "all" as "all" | string[],
    account: undefined as { id: string; name: string } | undefined,
  };
  const project = "01900000-0000-7000-8000-000000000003";
  const writes: string[] = [];
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  let number = 0;
  const changed = () => {
    number++;
    for (const stream of streams)
      stream.enqueue(
        encoder.encode(
          `id: ${number}\ndata: ${JSON.stringify({ number, is: "changed", what: "system" })}\n\n`,
        ),
      );
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const ok = (value: unknown) => Response.json({ ok: true, value });
      switch (url.pathname) {
        case "/api/live": {
          let current: ReadableStreamDefaultController<Uint8Array>;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(stream) {
                current = stream;
                streams.add(stream);
                stream.enqueue(encoder.encode(": open\n\n"));
              },
              cancel() {
                streams.delete(current);
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        case "/api/system.status":
          return ok({ version: "1", api: 1, needsSetUp: false, signedIn: true, problems: [] });
        case "/api/person.me":
          return ok({ name: "Sam", id: user, entry: "app", csrf: "csrf" });
        case "/api/inbox.list": {
          const focus = new URLSearchParams(url.search).get("input")?.includes(ask);
          return ok({
            items: focus
              ? [
                  {
                    id: ask,
                    kind: "question",
                    title: "build",
                    text: "Which branch?",
                    basis: "basis",
                  },
                ]
              : [],
          });
        }
        case "/api/project.list":
          return ok([{ id: project, name: "Build project", paused: false, running: 0, asks: 0 }]);
        case "/api/notification.telegram_status":
          return ok(bot);
        case "/api/notification.telegram_save": {
          const { input } = await request.json();
          bot = {
            ...bot,
            saved: true,
            on: true,
            notices: input.notices,
            projects: input.projects,
            protect: input.protect,
          };
          changed();
          return ok(null);
        }
        case "/api/notification.telegram_test":
          return ok({ name: "runvo_test_bot", sent: bot.account !== undefined });
        case "/api/notification.telegram_switch":
          bot = { ...bot, on: (await request.json()).input.on };
          changed();
          return ok(null);
        case "/api/notification.telegram_remove":
          bot = { ...bot, saved: false, on: false, account: undefined };
          changed();
          return ok(null);
        case "/api/notification.telegram_unlink":
          bot = { ...bot, account: undefined };
          changed();
          return ok(null);
        case "/api/person.pair":
          return ok({ code: "fixture-code", until: Date.now() + 600_000 });
        case "/api/notification.desktop_status":
          return ok({ enabled: desktopEnabled, standby: false });
        case "/api/notification.desktop_switch": {
          const { input } = await request.json();
          desktopEnabled = input.on;
          writes.push(desktopEnabled ? "desktop on" : "desktop off");
          return ok(null);
        }
        case "/api/notification.status":
          return ok({ enabled, standby: false });
        case "/api/notification.prepare":
          writes.push("prepare");
          return ok({ publicKey: "BA" });
        case "/api/notification.enable":
          writes.push("enable");
          enabled = true;
          return ok(null);
        case "/api/notification.disable":
          writes.push("disable");
          enabled = false;
          return ok(null);
        case "/api/notification.test":
          writes.push("test");
          return ok(null);
        default: {
          if (url.pathname.startsWith("/api/"))
            return Response.json(
              { ok: false, problems: [{ code: "not_found", text: "Unknown action." }] },
              { status: 404 },
            );
          const file = Bun.file(
            join(dist, url.pathname.includes(".") ? url.pathname : "index.html"),
          );
          return new Response(file);
        }
      }
    },
  });
  return {
    server,
    writes,
    inbox: new URL("/inbox", server.url).href,
    notifications: new URL("/notifications", server.url).href,
    revokeDesktop: () => {
      desktopEnabled = false;
    },
    paired: () => {
      bot = { ...bot, account: { id: "7304", name: "Sam" } };
      changed();
    },
  };
}

test.skipIf(!browserAvailable)(
  "Inbox notifications ask permission after a tap, send a test, and turn off on this device",
  async () => {
    const app = appServer();
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.addInitScript(() => {
        let permission = "default";
        const makeSubscription = (discarded = false): PushSubscription => ({
          endpoint: "https://fcm.googleapis.com/send",
          expirationTime: null,
          options: { userVisibleOnly: true, applicationServerKey: null },
          getKey: () => null,
          toJSON: () => ({ keys: { p256dh: "test-public", auth: "fixture" } }),
          async unsubscribe() {
            if (discarded) document.documentElement.dataset.discarded = "yes";
            subscription = null;
            return true;
          },
        });
        let subscription: PushSubscription | null = makeSubscription(true);
        Object.defineProperty(Notification, "permission", { get: () => permission });
        Notification.requestPermission = async () => {
          document.documentElement.dataset.prompted = "yes";
          permission = "granted";
          return "granted";
        };
        PushManager.prototype.getSubscription = async () => subscription;
        PushManager.prototype.subscribe = async () => {
          subscription = makeSubscription();
          return subscription;
        };
      });
      await page.goto(app.inbox);
      const panel = page.getByRole("region", { name: "Notifications" });
      await panel.getByText("Off for this device.").waitFor();
      expect(await page.locator("html").getAttribute("data-prompted")).toBeNull();
      expect(app.writes).toEqual([]);
      await panel.getByRole("button", { name: "Turn on" }).click();
      await panel.getByText("On for this device.").waitFor();
      await page.waitForFunction(() =>
        navigator.serviceWorker.controller?.scriptURL.endsWith("/push-worker.js"),
      );
      expect(await page.locator("html").getAttribute("data-prompted")).toBe("yes");
      expect(await page.locator("html").getAttribute("data-discarded")).toBe("yes");
      await panel.getByRole("button", { name: "Send a test" }).click();
      await panel.getByText("Test notification queued.").waitFor();
      await panel.getByRole("button", { name: "Turn off" }).click();
      await panel.getByText("Off for this device.").waitFor();
      expect(app.writes).toEqual(["prepare", "enable", "test", "disable"]);
    } finally {
      await browser.close();
      app.server.stop(true);
    }
  },
);

test.skipIf(!browserAvailable)(
  "Inbox notifications explain browser blockers and a push link focuses its item",
  async () => {
    const app = appServer();
    const browser = await chromium.launch();
    try {
      for (const [blocker, message] of [
        ["insecure", "Open Runvo over HTTPS (or localhost)"],
        ["unsupported", "This browser doesn't support push notifications."],
        ["denied", "Notifications are blocked."],
        ["iphone", "Add Runvo to your Home Screen"],
      ] as const) {
        const page = await browser.newPage();
        await page.addInitScript((kind) => {
          if (kind === "insecure")
            Object.defineProperty(window, "isSecureContext", { value: false });
          if (kind === "unsupported") Reflect.deleteProperty(window, "PushManager");
          if (kind === "denied")
            Object.defineProperty(Notification, "permission", { value: "denied" });
          if (kind === "iphone") Object.defineProperty(navigator, "userAgent", { value: "iPhone" });
        }, blocker);
        await page.goto(`${app.inbox}?${blocker === "iphone" ? "group" : "ask"}=${ask}`);
        const panel = page.getByRole("region", { name: "Notifications" });
        await panel.getByText(message, { exact: false }).waitFor();
        expect(await panel.getByRole("button", { name: "Turn on" }).isDisabled()).toBe(true);
        await page.locator(`#ask-${ask}:focus`).waitFor();
        await page.getByText("Which branch?").waitFor();
        await page.close();
      }
      expect(app.writes).toEqual([]);
    } finally {
      await browser.close();
      app.server.stop(true);
    }
  },
);

test.skipIf(!browserAvailable)(
  "the desktop Inbox asks for confirmation and controls the desktop key while browsers keep their push card",
  async () => {
    const app = appServer();
    const browser = await chromium.launch();
    try {
      const desktop = await browser.newPage();
      await desktop.addInitScript((id) => {
        Reflect.deleteProperty(window, "PushManager");
        window.runvoDesktopNotifications = {
          state: { id, fingerprint: "a".repeat(64) },
          async prepare() {
            document.documentElement.dataset.prepared = "yes";
            return true;
          },
          wake() {
            document.documentElement.dataset.woke = "yes";
          },
        };
      }, user);
      await desktop.goto(app.inbox);
      const panel = desktop.getByRole("region", { name: "Notifications" });
      await panel.getByText("Off for this desktop.").waitFor();
      expect(
        await panel.getByText("This browser doesn't support push notifications.").count(),
      ).toBe(0);
      await panel.getByRole("button", { name: "Turn on" }).click();
      await panel.getByText("This creates a read-only key", { exact: false }).waitFor();
      expect(app.writes).toEqual([]);
      await panel.getByRole("button", { name: "Cancel" }).click();
      await panel.getByRole("button", { name: "Turn on" }).click();
      await panel.getByRole("button", { name: "Allow notifications" }).click();
      await panel.getByText("On for this desktop.").waitFor();
      expect(await desktop.locator("html").getAttribute("data-prepared")).toBe("yes");
      expect(await desktop.locator("html").getAttribute("data-woke")).toBe("yes");
      await panel.getByRole("button", { name: "Turn off" }).click();
      await panel.getByText("Off for this desktop.").waitFor();
      expect(app.writes).toEqual(["desktop on", "desktop off"]);

      await panel.getByRole("button", { name: "Turn on" }).click();
      await panel.getByRole("button", { name: "Allow notifications" }).click();
      await panel.getByText("On for this desktop.").waitFor();
      app.revokeDesktop();
      await desktop.evaluate(() => window.dispatchEvent(new Event("focus")));
      await panel.getByText("Off for this desktop.").waitFor();

      const web = await browser.newPage();
      await web.addInitScript(() => {
        Reflect.deleteProperty(window, "PushManager");
      });
      await web.goto(app.inbox + "?desktop=0.1.0");
      const webPanel = web.getByRole("region", { name: "Notifications" });
      await webPanel.getByText("This browser doesn't support push notifications.").waitFor();
      expect(await webPanel.getByRole("button", { name: "Turn on" }).isDisabled()).toBe(true);
    } finally {
      await browser.close();
      app.server.stop(true);
    }
  },
);

test("push worker displays a tagged notification and reuses an open window or opens the app", async () => {
  type Event = {
    waitUntil(work: Promise<unknown>): void;
    data?: { json(): unknown };
    notification?: { data: { path: string }; close(): void };
  };
  const handlers = new Map<string, (event: Event) => void>();
  const origin = "https://runvo.example";
  const path = `/inbox?ask=${ask}`;
  const shown: unknown[] = [];
  const opened: string[] = [];
  const navigated: string[] = [];
  let controlled = false;
  let focused = 0;
  let closed = 0;
  const clients = [
    {
      url: `${origin}/`,
      async navigate(url: string) {
        if (!controlled) throw new TypeError("The worker does not control this window.");
        navigated.push(url);
        return this;
      },
      async focus() {
        focused++;
      },
    },
  ];
  const self = {
    location: { origin },
    registration: {
      async showNotification(title: string, options: unknown) {
        shown.push({ title, options });
      },
    },
    async skipWaiting() {},
    clients: {
      async claim() {
        controlled = true;
      },
      matchAll: async () => clients,
      openWindow: async (url: string) => opened.push(url),
    },
    addEventListener(type: string, handler: (event: Event) => void) {
      handlers.set(type, handler);
    },
  };
  runInNewContext(await Bun.file(join(import.meta.dir, "../public/push-worker.js")).text(), {
    self,
    URL,
  });
  expect([...handlers.keys()]).toEqual(["install", "activate", "push", "notificationclick"]);
  const waiting: Promise<unknown>[] = [];
  const waitUntil = (work: Promise<unknown>) => {
    waiting.push(work);
  };
  handlers.get("install")?.({ waitUntil });
  handlers.get("activate")?.({ waitUntil });
  await Promise.all(waiting.splice(0));
  handlers.get("push")?.({
    data: { json: () => ({ title: "Build", body: "Needs approval", tag: "same", path }) },
    waitUntil,
  });
  await Promise.all(waiting.splice(0));
  expect(shown).toEqual([
    {
      title: "Build",
      options: { body: "Needs approval", tag: "same", icon: "/icon-192.png", data: { path } },
    },
  ]);
  const click = (path: string) =>
    handlers.get("notificationclick")?.({
      notification: {
        data: { path },
        close: () => {
          closed++;
        },
      },
      waitUntil,
    });
  const group = `/inbox?group=${ask}`;
  click(group);
  await Promise.all(waiting.splice(0));
  expect(navigated).toEqual([origin + group]);
  expect(focused).toBe(1);
  expect(opened).toEqual([]);
  clients.length = 0;
  click(path);
  click("//unrelated.example");
  await Promise.all(waiting.splice(0));
  expect(opened).toEqual([origin + path]);
  expect(closed).toBe(3);
});

for (const width of [360, 1400]) {
  test.skipIf(!browserAvailable)(
    `Telegram settings fit ${width}px and work by keyboard`,
    async () => {
      const app = appServer();
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width, height: 850 } });
        page.setDefaultTimeout(4000);
        await page.goto(app.notifications);
        const panel = page.getByRole("region", { name: "Telegram" });
        await panel.getByText("Telegram is off.").waitFor();
        expect(await panel.getByRole("checkbox", { name: "Run succeeded" }).isChecked()).toBe(
          false,
        );
        await panel.getByLabel("Bot token", { exact: true }).focus();
        await page.keyboard.insertText("fixture-value");
        expect(await panel.getByLabel("Bot token", { exact: true }).getAttribute("type")).toBe(
          "password",
        );
        await panel.getByRole("checkbox", { name: "Run succeeded" }).press("Space");
        await panel.getByRole("checkbox", { name: "All projects" }).press("Space");
        await panel.getByRole("checkbox", { name: "Build project" }).press("Space");
        const protect = panel.getByRole("checkbox", { name: "Protect messages" });
        expect(await protect.isChecked()).toBe(true);
        await protect.press("Space");
        await panel.getByRole("button", { name: "Save Telegram settings" }).press("Enter");
        await panel.getByText("Telegram is on.").waitFor();
        expect(await protect.isChecked()).toBe(false);
        expect(await panel.getByLabel("Replace bot token").inputValue()).toBe("");
        expect(await panel.getByRole("checkbox", { name: "Build project" }).isChecked()).toBe(true);
        await panel.getByRole("button", { name: "Test", exact: true }).press("Enter");
        await panel
          .getByText("runvo_test_bot works, but no account is linked yet, so nothing is sent.")
          .waitFor();
        await panel.getByRole("button", { name: "Get pairing code" }).press("Enter");
        await panel.getByText("fixture-code", { exact: true }).waitFor();
        app.paired();
        await panel.getByText("Linked to Sam (ID 7304).").waitFor();
        await panel.getByRole("button", { name: "Test", exact: true }).press("Enter");
        await panel.getByText("Sent a test message to your Telegram.").waitFor();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        await panel.getByRole("button", { name: "Unlink" }).press("Enter");
        await panel.getByRole("button", { name: "Get pairing code" }).waitFor();
        await panel.getByRole("button", { name: "Turn off Telegram" }).press("Enter");
        await panel.getByText("Telegram is off.").waitFor();
        await panel.getByRole("button", { name: "Remove bot" }).press("Enter");
        await panel.getByLabel("Bot token", { exact: true }).waitFor();
      } finally {
        await browser.close();
        app.server.stop(true);
      }
    },
  );
}
