import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import {
  desktopNotifications,
  loadRegistration,
  notificationPreload,
  notificationUrl,
  notificationWake,
  runvoOrigin,
} from "./notifications";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const origin = "https://runvo.example";
const tag = (n: number) => String(n).padStart(16, "0");
const notice = (n: number, path = "/inbox") => ({
  tag: tag(n),
  title: "Runvo",
  body: "Notice " + n,
  path,
});

function desktop() {
  const folder = mkdtempSync(join(tmpdir(), "runvo-desktop-notifications-"));
  folders.push(folder);
  const file = join(folder, "notifications.json");
  const shown: string[] = [];
  const asked: (string | undefined)[] = [];
  const cursors: { after?: string; seen?: string[]; quiet?: string[] }[] = [];
  let messages = [notice(1)];
  let through = tag(1);
  let checkpoint: string | undefined;
  let status = 200;
  let [next, wait] = [() => {}, 0];
  let changes = 0;
  let showFails = false;
  const run = () =>
    desktopNotifications(
      origin,
      file,
      (item) => {
        if (showFails) throw new Error("No notification service");
        shown.push(item.body);
      },
      () => changes++,
      async (url, init) => {
        const to = new URL(String(url));
        expect(to.origin).toBe(origin);
        expect(to.pathname).toBe("/api/notification.desktop_read");
        expect(init?.redirect).toBe("error");
        expect(new Headers(init?.headers).has("authorization")).toBe(true);
        const cursor = JSON.parse(to.searchParams.get("input") ?? "{}");
        cursors.push(cursor);
        asked.push(cursor.after);
        if (status === 0) throw new Error("Offline");
        return Response.json({ ok: true, value: { messages, through, checkpoint } }, { status });
      },
      (work, ms) => {
        next = work;
        wait = ms;
        return () => {
          next = () => {};
          wait = 0;
        };
      },
    );
  return {
    file,
    shown,
    asked,
    cursors,
    run,
    wait: () => wait,
    changes: () => changes,
    failToShow: (fail: boolean) => {
      showFails = fail;
    },
    reply: (code: number, items = messages, end = through, savedThrough?: string) => {
      status = code;
      messages = items;
      through = end;
      checkpoint = savedThrough;
    },
    tick: async (work = next) => {
      work();
      await Bun.sleep(1);
    },
  };
}

test("desktop catches up once after lost connections and after restarting", async () => {
  const f = desktop();
  const first = f.run();
  await f.tick(first.wake);
  expect(f.shown).toEqual(["Notice 1"]);
  expect(f.wait()).toBe(20_000);
  f.reply(0);
  await f.tick();
  expect(f.wait()).toBe(2000);
  await f.tick();
  expect(f.wait()).toBe(4000);
  f.reply(200, [notice(1), notice(2), notice(2)], tag(2));
  await f.tick();
  expect(f.shown).toEqual(["Notice 1", "Notice 2"]);
  expect(f.wait()).toBe(20_000);

  f.run();
  await Bun.sleep(1);
  expect(f.asked.at(-1)).toBe(tag(2));
  expect(f.shown).toEqual(["Notice 1", "Notice 2"]);
});

test("a restart keeps the step cooldown and remembers delivery past a deferred request", async () => {
  const f = desktop();
  const app = f.run();
  await f.tick(app.wake);
  f.reply(200, [notice(3)], tag(3), tag(1));
  await f.tick();
  expect(f.cursors.at(-1)).toEqual({ after: tag(1), quiet: [tag(1)] });
  expect(f.shown).toEqual(["Notice 1", "Notice 3"]);
  app.close();

  f.reply(200, [notice(2)], tag(3));
  const restarted = f.run();
  await Bun.sleep(5);
  expect(f.cursors.at(-1)).toEqual({ after: tag(1), seen: [tag(3)], quiet: [tag(1), tag(3)] });
  expect(f.shown).toEqual(["Notice 1", "Notice 3", "Notice 2"]);
  expect(loadRegistration(f.file, origin)?.after).toBe(tag(3));
  restarted.close();
});

test("four missed notices make one summary, and rejected paths stay silent", async () => {
  const f = desktop();
  f.reply(200, [notice(1), notice(2), notice(3), notice(4)], tag(4));
  await f.tick(f.run().wake);
  expect(f.shown).toEqual(["You have missed notifications. Open Runvo to catch up."]);
  f.reply(200, [notice(5, "//foreign.example/inbox")], tag(5));
  await f.tick();
  expect(f.shown).toHaveLength(1);
  await f.tick();
  expect(f.asked.at(-1)).toBe(tag(5));
});

test("revocation stops the schedule and retires the registration", async () => {
  const f = desktop();
  const app = f.run();
  const first = app.descriptor().id;
  await f.tick(app.wake);
  f.reply(401);
  await f.tick();
  expect(f.wait()).toBe(0);
  expect(f.changes()).toBe(1);
  expect(app.descriptor().id).not.toBe(first);
  expect(loadRegistration(f.file, origin)?.id).toBe(app.descriptor().id);
  const attempts = f.asked.length;
  f.run();
  await f.tick();
  expect(f.asked).toHaveLength(attempts);
});

test("a wake during the cooldown reads the new registration after revocation", async () => {
  const f = desktop();
  const app = f.run();
  f.reply(401);
  await f.tick(app.wake);
  expect(f.wait()).toBe(0);
  const id = app.descriptor().id;
  app.prepare(id);
  f.reply(200);
  await f.tick(app.wake);
  expect(f.wait()).toBeGreaterThan(0);
  await f.tick();
  expect(f.shown).toEqual(["Notice 1"]);
  expect(loadRegistration(f.file, origin)?.id).toBe(id);
});

test("the tray resumes a pending approval after restart, including when the page never wakes it", async () => {
  const f = desktop();
  const app = f.run();
  app.prepare(app.descriptor().id);
  app.close();
  f.reply(401);
  const resumed = f.run();
  await Bun.sleep(1);
  expect(resumed.descriptor().id).toBe(app.descriptor().id);
  expect(f.wait()).toBe(2000);
  f.reply(200);
  await f.tick();
  expect(f.shown).toEqual(["Notice 1"]);
  expect(resumed.descriptor().pending).toBe(false);
});

test("a failed native delivery stays pending after restart", async () => {
  const f = desktop();
  const app = f.run();
  app.prepare(app.descriptor().id);
  f.failToShow(true);
  await f.tick(app.wake);
  expect(loadRegistration(f.file, origin)?.after).toBe(tag(0));
  expect(f.wait()).toBe(2000);
  app.close();
  f.failToShow(false);
  f.run();
  await Bun.sleep(1);
  expect(f.shown).toEqual(["Notice 1"]);
  expect(loadRegistration(f.file, origin)?.after).toBe(tag(1));
});

test("registration and cursor are private files and the key is bound to one origin", async () => {
  const f = desktop();
  await f.tick(f.run().wake);
  expect(statSync(f.file).mode & 0o777).toBe(0o600);
  expect(loadRegistration(f.file, origin)?.after).toBe(tag(1));
  expect(loadRegistration(f.file, "https://runvo.example:444")).toBeUndefined();
  symlinkSync(f.file, f.file + "-link");
  expect(loadRegistration(f.file + "-link", origin)).toBeUndefined();
  chmodSync(f.file, 0o644);
  expect(loadRegistration(f.file, origin)).toBeUndefined();
});

test("only the pinned top page can wake the desktop, and only Runvo paths can open", () => {
  const capability = "window challenge";
  for (const [address, top, allowed] of [
    [origin, true, true],
    ["https://elsewhere.example", true, false],
    [origin + ":444", true, false],
    [origin, false, false],
  ] as const) {
    let event: unknown;
    const window: {
      top: object;
      __electrobunSendToHost(detail: unknown): void;
      runvoDesktopNotifications?: { wake(): void };
    } = {
      top: {},
      __electrobunSendToHost: (detail: unknown) => {
        event = { data: { detail } };
      },
    };
    if (top) window.top = window;
    runInNewContext(notificationPreload(origin, capability), {
      window,
      location: { origin: address },
    });
    window.runvoDesktopNotifications?.wake();
    expect(!!notificationWake(event, origin, capability)).toBe(allowed);
    expect(notificationWake(event, origin, "wrong challenge")).toBeUndefined();
  }
  expect(notificationUrl(origin, "/inbox?ask=1234-5678")).toBe(origin + "/inbox?ask=1234-5678");
  expect(notificationUrl(origin, "/runs/1234-5678")).toBe(origin + "/runs/1234-5678");
  for (const path of [
    "https://elsewhere.example/inbox",
    "//foreign.example/inbox",
    "/\\foreign.example/inbox",
    "/inbox\n",
    "/inbox?return=//elsewhere",
    "/api/person.keys",
    "/runs/../inbox",
  ]) {
    expect(notificationUrl(origin, path)).toBeUndefined();
  }
  expect(runvoOrigin("file:///inbox")).toBeUndefined();
  expect(runvoOrigin("https://someone@runvo.example/")).toBeUndefined();
});

test("the feed never follows an HTTP redirect with its bearer key", async () => {
  let forwarded = false;
  using other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      forwarded = true;
      return new Response();
    },
  });
  using runvo = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.redirect(other.url),
  });
  const folder = mkdtempSync(join(tmpdir(), "runvo-notification-redirect-"));
  folders.push(folder);
  const scheduled = Promise.withResolvers<number>();
  desktopNotifications(
    runvo.url.origin,
    join(folder, "key"),
    () => {},
    () => {},
    fetch,
    (_work, delay) => {
      scheduled.resolve(delay);
      return () => {};
    },
  ).wake();
  expect(await scheduled.promise).toBe(2000);
  expect(forwarded).toBe(false);
});
