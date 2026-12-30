import { expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version } from "../../../package.json";
import { isFirst } from "./runvo";

test("a running Runvo stays visible after launch, tray reopen and second launch", async () => {
  const folder = mkdtempSync(join(tmpdir(), "runvo-window-"));
  using server = Bun.serve({
    port: 0,
    fetch: () =>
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
      }),
  });
  const address = `http://localhost:${server.port}`;
  const oldAddress = process.env.RUNVO_ADDRESS;
  const oldRuntime = process.env.XDG_RUNTIME_DIR;
  process.env.RUNVO_ADDRESS = address;
  process.env.XDG_RUNTIME_DIR = folder;

  let shown: Window | undefined;
  let navigated = Promise.withResolvers<void>();
  let clicked: ((event: { data: { action: string } }) => unknown) | undefined;
  class Window {
    private html: string | null | undefined;
    page: string | null | undefined;
    close = () => {};
    webview = {
      loadHTML: (html: string) => {
        this.html = this.page = html;
      },
      loadURL: (url: string) => {
        this.page = url;
        navigated.resolve();
      },
    };

    constructor({ html, url }: { html?: string | null; url?: string | null }) {
      this.html = html;
      this.page = url;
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
    BrowserWindow: Window,
    Tray: class {
      setMenu() {}
      on(_event: "tray-clicked", handler: typeof clicked) {
        clicked = handler;
      }
    },
    Utils: {},
  }));

  async function seeRunvo() {
    await navigated.promise;
    shown?.finishCreating();
    expect(shown?.page).toBe(`${address}/?desktop=${version}`);
    shown?.close();
    navigated = Promise.withResolvers<void>();
  }

  try {
    await import(join(import.meta.dir, "index.ts"));
    await seeRunvo();
    await clicked?.({ data: { action: "open" } });
    await seeRunvo();
    expect(await isFirst(join(folder, "runvo-desktop.sock"), () => {})).toBe(false);
    await seeRunvo();
  } finally {
    if (oldAddress === undefined) delete process.env.RUNVO_ADDRESS;
    else process.env.RUNVO_ADDRESS = oldAddress;
    if (oldRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = oldRuntime;
    rmSync(folder, { recursive: true, force: true });
  }
});
