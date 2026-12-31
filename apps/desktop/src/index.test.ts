import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version } from "../../../package.json";
import { isFirst } from "./runvo";

test("a running Runvo stays visible after launch, tray reopen and second launch", async () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo-window-"));
  const fetch = () =>
    Response.json({
      ok: true,
      value: {
        version: "0.1.0",
        api: 1,
        needsSetUp: true,
        signedIn: false,
        problems: [],
        recoveryConfirmed: false,
      },
    });
  using server = Bun.serve({ port: 0, fetch });
  using moved = Bun.serve({ port: 0, fetch });
  let address = `http://localhost:${server.port}`;
  const settings = join(folder, ".runvo.env");
  writeFileSync(settings, `RUNVO_PORT=${server.port}\n`);
  const oldAddress = process.env.RUNVO_ADDRESS;
  const oldFolder = process.env.RUNVO_FOLDER;
  const oldRuntime = process.env.XDG_RUNTIME_DIR;
  const oldConfig = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = folder;
  delete process.env.RUNVO_ADDRESS;
  process.env.RUNVO_FOLDER = folder;
  process.env.XDG_RUNTIME_DIR = folder;

  let shown: Window | undefined;
  let navigated = Promise.withResolvers<void>();
  let clicked: ((event: { data: { action: string } }) => unknown) | undefined;
  class Window {
    private html: string | null | undefined;
    preload: string | undefined;
    page: string | null | undefined;
    close = () => {};
    webview = {
      id: 1,
      on() {},
      loadHTML: (html: string) => {
        this.html = this.page = html;
      },
      loadURL: (url: string) => {
        this.page = url;
        navigated.resolve();
      },
    };

    constructor({
      html,
      url,
      preload,
    }: { html?: string | null; url?: string | null; preload?: string }) {
      this.html = html;
      this.page = url;
      this.preload = preload;
      shown = this;
    }

    finishCreating() {
      // Electrobun 2.0.8 loads constructor HTML on a timer after creating the view.
      if (this.html) this.webview.loadHTML(this.html);
    }

    on(_event: "close", close: () => void) {
      this.close = close;
    }
  }
  mock.module("electrobun/main", () => ({
    default: { events: new EventEmitter() },
    BrowserWindow: Window,
    Tray: class {
      setMenu() {}
      on(_event: "tray-clicked", handler: typeof clicked) {
        clicked = handler;
      }
    },
    Utils: { quit() {} },
  }));

  async function seeRunvo(close = true) {
    await navigated.promise;
    shown?.finishCreating();
    expect(shown?.page).toBe(`${address}/?desktop=${version}`);
    expect(shown?.preload).toContain(JSON.stringify(address));
    if (close) shown?.close();
    navigated = Promise.withResolvers<void>();
  }

  try {
    await import(join(import.meta.dir, "index.ts"));
    await seeRunvo();
    await clicked?.({ data: { action: "open" } });
    await seeRunvo();
    expect(await isFirst(join(folder, "runvo-desktop.sock"), () => {})).toBe(false);
    await seeRunvo(false);
    address = `http://localhost:${moved.port}`;
    writeFileSync(settings, `RUNVO_PORT=${moved.port}\n`);
    await clicked?.({ data: { action: "open" } });
    await seeRunvo();
  } finally {
    await clicked?.({ data: { action: "quit" } });
    if (oldAddress === undefined) delete process.env.RUNVO_ADDRESS;
    else process.env.RUNVO_ADDRESS = oldAddress;
    if (oldFolder === undefined) delete process.env.RUNVO_FOLDER;
    else process.env.RUNVO_FOLDER = oldFolder;
    if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldConfig;
    if (oldRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = oldRuntime;
    rmSync(folder, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "notify-send gets literal backslashes and reports delivery failure",
  async () => {
    mock.module("electrobun/main", () => ({ Utils: {} }));
    const { nativeNotifications } = await import(join(import.meta.dir, "native-notifications.ts"));
    const folder = mkdtempSync(join(tmpdir(), "runvo-notify-send-"));
    const path = process.env.PATH;
    const command = join(folder, "notify-send");
    const received = join(folder, "received.json");
    writeFileSync(
      command,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "--help") process.exit(0);
await Bun.write(${JSON.stringify(received)}, JSON.stringify(args));
process.exit(args.includes("failed") ? 1 : 0);
`,
    );
    chmodSync(command, 0o755);
    const gdbus = join(folder, "gdbus");
    const capabilities = join(folder, "capabilities");
    writeFileSync(
      gdbus,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (!args.includes("org.freedesktop.Notifications.GetCapabilities")) process.exit(1);
console.log(await Bun.file(${JSON.stringify(capabilities)}).text());
`,
    );
    chmodSync(gdbus, 0o755);
    writeFileSync(capabilities, "(['body', 'actions'],)");
    process.env.PATH = folder;
    try {
      const native = nativeNotifications(() => {});
      const notice = {
        title: "Runvo",
        body: String.raw`C:\new \d+ \377 <&>`,
        path: "/inbox",
        tag: "0000000000000001",
      };
      if (!native.show) throw new Error("The test notification sender was not found.");
      await native.show(notice);
      expect((await Bun.file(received).json()).slice(-3)).toEqual([
        "--",
        "Runvo",
        String.raw`C:\\new \\d+ \\377 <&>`,
      ]);
      writeFileSync(capabilities, "(['body', 'body-markup'],)");
      await native.show(notice);
      expect((await Bun.file(received).json()).slice(-3)).toEqual([
        "--",
        "Runvo",
        String.raw`C:\\new \\d+ \\377 &lt;&amp;&gt;`,
      ]);
      await expect(native.show({ ...notice, title: "failed" })).rejects.toThrow("did not accept");
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
