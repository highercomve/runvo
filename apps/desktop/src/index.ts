import { dlopen } from "bun:ffi";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BrowserWindow, Tray, Utils } from "electrobun/main";
import { isFirst, runvoIn } from "./runvo";

// With NVIDIA's driver the web view stays blank unless this is set in the program itself, before
// the first window. `process.env` doesn't reach it.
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
let shown: BrowserWindow | undefined;
let ready = false;
let starting: Promise<string | undefined> | undefined;

const page = (title: string, text: string) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(`<body style="margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;font:16px system-ui;background:#0b1411;color:#e8f0ec"><h1 style="font-size:22px">${title}</h1><p style="max-width:34em;white-space:pre-wrap;overflow-wrap:anywhere;color:#a9bbb3">${text.replace(/[<&]/g, (c) => (c === "<" ? "&lt;" : "&amp;"))}</p></body>`)}`;

const hello = page("Starting Runvo…", "The first time takes a little longer.");

function show(url: string) {
  if (shown) {
    shown.webview.loadURL(url);
    return shown;
  }
  // Electrobun schedules constructor HTML after creation, so use URLs throughout.
  const window = new BrowserWindow({
    title: "Runvo",
    url,
    frame: { x: 200, y: 120, width: 1360, height: 900 },
    sandbox: true,
  });
  window.on("close", () => {
    shown = undefined;
  });
  shown = window;
  return window;
}

async function open() {
  if (shown && ready) return shown.activate();
  ready = false;
  const window = show(hello);
  starting ??= runvo.start().finally(() => {
    starting = undefined;
  });
  const problem = await starting;
  if (shown !== window) return;
  ready = !problem;
  if (problem)
    window.webview.loadURL(
      page("Runvo can't start", `${problem}\n\nTo try again, choose Open Runvo in the tray.`),
    );
  else window.webview.loadURL(runvo.page());
}

// Before the tray: a second app has no icon of its own.
const socket = process.env.XDG_RUNTIME_DIR
  ? join(process.env.XDG_RUNTIME_DIR, "runvo-desktop.sock")
  : join(homedir(), ".runvo-desktop.sock");

if (!(await isFirst(socket, () => void open()))) process.exit(0);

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
  Utils.quit();
});

void open();
