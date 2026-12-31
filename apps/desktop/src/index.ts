import { dlopen } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Electrobun, { BrowserWindow, Tray, Utils } from "electrobun/main";
import { nativeNotifications } from "./native-notifications";
import {
  desktopNotifications,
  fingerprint,
  notificationPreload,
  notificationUrl,
  notificationWake,
  runvoOrigin,
} from "./notifications";
import { isFirst, runvoIn } from "./runvo";

// With NVIDIA's driver the web view stays blank unless this is set in the program itself, before the first window. `process.env` doesn't reach it.
if (process.platform === "linux" && existsSync("/proc/driver/nvidia")) {
  const text = (value: string) => Buffer.from(`${value}\0`);
  dlopen("libc.so.6", { setenv: { args: ["ptr", "ptr", "i32"], returns: "i32" } }).symbols.setenv(
    text("WEBKIT_DISABLE_DMABUF_RENDERER"),
    text("1"),
    0,
  );
}

const folder = process.env.RUNVO_FOLDER ?? join(homedir(), ".local/share/runvo-desktop");
const runvo = runvoIn(folder);
let origin: string | undefined;
let shown: BrowserWindow | undefined;
let ready = false;
let starting: Promise<string | undefined> | undefined;

const page = (title: string, text: string) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(`<body style="margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;font:16px system-ui;background:#0b1411;color:#e8f0ec"><h1 style="font-size:22px">${title}</h1><p style="max-width:34em;white-space:pre-wrap;overflow-wrap:anywhere;color:#a9bbb3">${text.replace(/[<&]/g, (c) => (c === "<" ? "&lt;" : "&amp;"))}</p></body>`)}`;
const hello = page("Starting Runvo…", "The first time takes a little longer.");

const native = nativeNotifications((address) => {
  const url = typeof address === "string" ? URL.parse(address) : null;
  const current = runvoOrigin(runvo.address());
  const target =
    url && current && url.origin === current && notificationUrl(current, url.pathname + url.search);
  if (target) void open(target);
});
let feed: ReturnType<typeof desktopNotifications> | undefined;
let blocked = native.blocked;
function publish(window = shown) {
  if (!origin || !window) return;
  const descriptor = feed?.descriptor() ?? { blocked };
  window.webview.executeJavascript(`if (window === window.top && location.origin === ${JSON.stringify(origin)} && window.runvoDesktopNotifications) {
    window.runvoDesktopNotifications.state = ${JSON.stringify(descriptor)};
    window.dispatchEvent(new Event("runvo-desktop-notifications"));
  }`);
}

function show(url: string) {
  if (shown) {
    shown.webview.loadURL(url);
    return shown;
  }
  // Electrobun schedules constructor HTML after creation, so use URLs throughout.
  const capability = randomUUID();
  const address = origin;
  const window = new BrowserWindow({
    title: "Runvo",
    url,
    frame: { x: 200, y: 120, width: 1360, height: 900 },
    sandbox: true,
    ...(address && { preload: notificationPreload(address, capability) }),
  });
  const event = `host-message-${window.webview.id}`;
  const wake = (message: unknown) => {
    if (
      shown !== window ||
      !address ||
      address !== origin ||
      address !== runvoOrigin(runvo.address())
    )
      return;
    const request = notificationWake(message, address, capability);
    if (request?.prepare !== undefined) feed?.prepare(request.prepare);
    else if (request) feed?.wake();
  };
  Electrobun.events.on(event, wake);
  window.webview.on("dom-ready", () => {
    if (shown === window) publish(window);
  });
  window.on("close", () => {
    Electrobun.events.off(event, wake);
    if (shown === window) shown = undefined;
  });
  shown = window;
  return window;
}

function refreshAddress(address = runvo.address()) {
  const current = runvoOrigin(address);
  if (current === origin) return false;
  origin = current;
  const previous = shown;
  shown = undefined;
  previous?.close();
  ready = false;
  feed?.close();
  feed = undefined;
  blocked = native.blocked;
  const showNotice = native.show;
  if (current && showNotice) {
    try {
      const config = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
      feed = desktopNotifications(
        current,
        join(config, "runvo-desktop", fingerprint(current) + ".json"),
        (notice) => {
          const path =
            current === runvoOrigin(runvo.address()) && notificationUrl(current, notice.path);
          if (!path) throw new Error("Runvo's address changed.");
          return showNotice({ ...notice, path });
        },
        () => publish(),
      );
    } catch {
      blocked = "Couldn't open the desktop notification settings.";
    }
  }
  return true;
}

async function open(target?: string): Promise<void> {
  refreshAddress();
  const requested = target ? new URL(target) : undefined;
  const destination = requested?.origin === origin ? requested : undefined;
  if (destination)
    destination.searchParams.set(
      "desktop",
      new URL(runvo.page()).searchParams.get("desktop") ?? "",
    );
  if (shown && ready) {
    if (destination) shown.webview.loadURL(destination.href);
    return shown.activate();
  }
  ready = false;
  const window = show(hello);
  starting ??= runvo.start().finally(() => {
    starting = undefined;
  });
  const problem = await starting;
  if (shown !== window) return;
  const homepage = problem ? undefined : runvo.page();
  if (refreshAddress(homepage)) return open();
  ready = !problem;
  if (problem)
    window.webview.loadURL(
      page("Runvo can't start", `${problem}\n\nTo try again, choose Open Runvo in the tray.`),
    );
  else if (homepage) window.webview.loadURL(destination ? destination.href : homepage);
}

// Before the tray: a second app has no icon of its own.
const socket = process.env.XDG_RUNTIME_DIR
  ? join(process.env.XDG_RUNTIME_DIR, "runvo-desktop.sock")
  : join(homedir(), ".runvo-desktop.sock");
if (!(await isFirst(socket, () => void open()))) process.exit(0);

const watchAddress = setInterval(() => {
  const reopen = shown !== undefined;
  if (refreshAddress() && reopen) void open();
}, 5_000).unref();
const tray = new Tray({ title: "Runvo", image: "views://icon.png", width: 22, height: 22 });
tray.setMenu([
  { type: "normal", label: "Open Runvo", action: "open" },
  { type: "separator" },
  { type: "normal", label: "Quit (Runvo keeps running)", action: "quit" },
  { type: "normal", label: "Stop Runvo and quit", action: "stop" },
]);
tray.on("tray-clicked", async (event) => {
  const { action } = (event as { data: { action: string } }).data;
  if (action === "open") return open();
  if (action === "stop") {
    const problem = await runvo.stop();
    if (problem) {
      ready = false;
      return show(page("Runvo can't stop", problem)).activate();
    }
  }
  clearInterval(watchAddress);
  feed?.close();
  native.close?.();
  Utils.quit();
});

void open();
