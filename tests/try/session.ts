import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { type BrowserContext, chromium, type Page } from "@playwright/test";
import { world, worldForFirstUse } from "../design/world";
import { freePoint, keyboardKeys, screen } from "./screen";
import { record } from "./video";

const sizes = {
  phone: { width: 390, height: 844 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1440, height: 900 },
};
const slow = { offline: false, latency: 400, downloadThroughput: 90_000, uploadThroughput: 35_000 };
const normal = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
const timeout = 7000;
const line = (text: string) => text.replace(/\s+/g, " ").trim();

export async function session(pages: string, kind: string, output: string) {
  if (kind !== "empty" && kind !== "day" && kind !== "much")
    throw Error("Choose empty, day or much.");
  const seeded = kind === "empty" ? undefined : await world(pages, kind);
  const firstUse = seeded ? undefined : await worldForFirstUse(pages);
  const fixture = seeded ?? firstUse;
  if (!fixture) throw Error("Could not make the world.");
  const { origin, server } = fixture;
  const browser = await chromium.launch().catch(async (error: unknown) => {
    await server.stop();
    throw error;
  });
  try {
    const context = await browser.newContext({ viewport: sizes.desktop, serviceWorkers: "block" });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    await context.routeWebSocket("**/*", (socket) => {
      if (new URL(socket.url()).host === new URL(origin).host) socket.connectToServer();
      else socket.close();
    });
    if (seeded) await signIn(context, origin, seeded.cookie);
    const tabs: {
      page: Page;
      connect: (mode: typeof normal) => Promise<unknown>;
      resize: () => Promise<void>;
      keys: () => Promise<void>;
    }[] = [];
    let index = 0;
    let viewport = sizes.desktop;
    let keyboard = false;
    let touch = false;
    let theme: "light" | "dark" = "light";
    let network = normal;
    let live = true;
    let updating = false;
    let lastTime = 0;
    let clip = 0;
    let recording: { path: string; finish: () => Promise<void> } | undefined;
    const failures = new Set<string>();
    const note = (message: string) => {
      // An update cuts every connection on purpose.
      if (updating) return;
      if (failures.size === 60) failures.delete(failures.values().next().value ?? "");
      failures.add(line(message).slice(0, 220));
    };
    const keyboardHeight = () => (keyboard ? Math.min(300, Math.max(0, viewport.height - 160)) : 0);
    const newTab = async () => {
      const page = await context.newPage();
      page.setDefaultTimeout(timeout);
      page.setDefaultNavigationTimeout(timeout);
      page.on("console", (message) => {
        if (message.type() === "error") note(`Console: ${message.text()}`);
      });
      page.on("pageerror", (error) => note(`Page error: ${error.message}`));
      page.on("requestfailed", (request) => {
        const reason = request.failure()?.errorText ?? "";
        // Leaving a page ends its requests.
        if (reason !== "net::ERR_ABORTED")
          note(`Request failed: ${request.method()} ${new URL(request.url()).pathname} ${reason}`);
      });
      page.on("response", (response) => {
        if (response.status() >= 400)
          note(`HTTP ${response.status()}: ${new URL(response.url()).pathname}`);
      });
      const cdp = await context.newCDPSession(page);
      const connect = async (mode: typeof normal) => {
        page.setDefaultTimeout(mode === slow ? 35_000 : timeout);
        page.setDefaultNavigationTimeout(mode === slow ? 35_000 : timeout);
        await cdp.send("Network.emulateNetworkConditions", mode);
      };
      await connect(network);
      const resize = async () => {
        await cdp.send("Emulation.setTouchEmulationEnabled", {
          enabled: touch,
          maxTouchPoints: touch ? 5 : 1,
        });
        await page.setViewportSize(viewport);
      };
      await resize();
      await cdp.send("Page.enable");
      let script: string | undefined;
      const keys = async () => {
        if (script)
          await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: script });
        script = undefined;
        const height = keyboardHeight();
        if (height)
          script = (
            await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
              source: `(${keyboardKeys})(${height})`,
            })
          ).identifier;
        await page.evaluate(keyboardKeys, height);
      };
      await keys();
      await page.emulateMedia({ colorScheme: theme });
      tabs.push({ page, connect, resize, keys });
      return page;
    };
    const aliases = new Map([
      ["home", "/"],
      ["new-chat", "/chat"],
    ]);
    if (seeded) {
      const project = `/projects/${seeded.project}`;
      aliases.set("project", project);
      aliases.set("pipeline", `${project}/pipelines/${seeded.pipeline}`);
      aliases.set("run", `/runs/${seeded.failed}`);
      aliases.set("conversation", `/chat?conversation=${seeded.chat}`);
    }
    const update = async (page: Page) => {
      updating = true;
      try {
        await server.showUpdate(() =>
          page.getByText("Runvo is being updated.", { exact: true }).waitFor({ timeout: 12000 }),
        );
        await page
          .getByText("Runvo was updated. Reload this page to use the new version.", { exact: true })
          .waitFor({ timeout: 12000 });
      } finally {
        updating = false;
      }
    };
    const first = await newTab();
    await first.goto(kind === "much" ? `${origin}/chat` : origin);
    if (kind === "much") {
      await first.getByRole("heading", { name: "Chat", exact: true }).waitFor();
      await update(first);
    }
    const stopStandIns = await fixture.runStandIns();
    const current = () => {
      const tab = tabs[index];
      if (!tab) throw Error("No such tab.");
      return tab.page;
    };

    const command = async ([verb, ...args]: string[]) => {
      const page = current();
      const arg = args.join(" ");
      const target = async (value: string, typing = false) => {
        if (value.startsWith("css=")) return page.locator(value.slice(4));
        const exact = { exact: true };
        const named = { ...exact, name: value };
        const label = page.getByLabel(value, exact);
        const text = page.getByText(value, exact);
        const fields = page.locator("input, textarea, [contenteditable]");
        const controls = typing
          ? label.or(text).and(fields).or(page.getByRole("textbox", named).and(fields))
          : label
              .and(fields.or(page.locator("select, summary")))
              .or(page.getByRole("button", named))
              .or(page.getByRole("link", named))
              .or(page.getByRole("menuitem", named))
              .or(page.getByRole("option", named))
              .or(page.getByRole("tab", named))
              .or(page.getByRole("checkbox", named))
              .or(page.getByRole("radio", named))
              .or(page.getByRole("switch", named));
        const preferred = controls.filter({ visible: true }).first();
        if (typing) return preferred;
        // A labelled container can have the same name as the control it contains.
        const fallback = label.or(text).filter({ visible: true });
        await preferred.or(fallback).first().waitFor();
        return (await preferred.count()) ? preferred : fallback.first();
      };
      switch (verb) {
        case "open": {
          if (args[0] === "tab") {
            const selected = Number(args[1]) - 1;
            if (!tabs[selected]) throw Error("No such tab.");
            index = selected;
            await current().bringToFront();
            return `Tab ${index + 1}`;
          }
          const newWindow = args[0] === "new-tab";
          const where = newWindow ? args.slice(1).join(" ") || "/" : arg;
          const path = aliases.get(where) ?? where;
          if (!path.startsWith("/") || new URL(path, origin).origin !== origin)
            throw Error(
              "Open a local path, or use home, new-chat, project, pipeline, run or conversation.",
            );
          const opened = newWindow ? await newTab() : page;
          if (newWindow) index = tabs.length - 1;
          await opened.goto(new URL(path, origin).href, { waitUntil: "commit" });
          return `Opened ${path} in tab ${index + 1}`;
        }
        case "look": {
          const { visible, issues } = await screen(page, false);
          return [new URL(page.url()).pathname, ...visible, ...issues].join(" | ");
        }
        case "click": {
          const double = args[0] === "--double";
          const what = await target(double ? args.slice(1).join(" ") : arg);
          // Like a person, click where the element can be seen: a card's button has the card's text over its middle.
          await what.waitFor();
          const free = await what.evaluate(freePoint);
          if (free === "keyboard")
            throw Error("The phone's keyboard covers it. Use keyboard off first.");
          await what[double ? "dblclick" : "click"](free && { position: free });
          return `Clicked ${arg}`;
        }
        case "type":
          if (args.length > 1) {
            const field = args[0] ?? "";
            const value = args.slice(1).join(" ");
            const setup = kind === "empty" && field === "Setup code" && value === "@setup";
            await (await target(field, true)).fill(setup ? (firstUse?.setUpCode() ?? "") : value);
          } else await page.keyboard.insertText(arg);
          return "Typed";
        case "press":
          if (arg === "Back") await page.goBack({ waitUntil: "domcontentloaded" });
          else if (arg === "Reload") await page.reload({ waitUntil: "domcontentloaded" });
          else await page.keyboard.press(arg);
          return `Pressed ${arg}`;
        case "wait":
          await page.getByText(arg, { exact: false }).filter({ visible: true }).first().waitFor();
          return `Found ${arg}`;
        case "size": {
          const custom = /^([1-9]\d{1,3})x([1-9]\d{1,3})$/i.exec(arg);
          if (arg === "phone" || arg === "tablet" || arg === "desktop") viewport = sizes[arg];
          else if (custom && Number(custom[1]) <= 2400 && Number(custom[2]) <= 2400)
            viewport = { width: Number(custom[1]), height: Number(custom[2]) };
          else throw Error("Choose phone, tablet, desktop or WxH (up to 2400×2400).");
          touch = viewport.width <= 1024;
          for (const { resize, keys } of tabs) {
            await resize();
            await keys();
          }
          return `Size ${viewport.width}x${viewport.height}`;
        }
        case "dark":
        case "light":
          theme = verb;
          await Promise.all(tabs.map(({ page }) => page.emulateMedia({ colorScheme: theme })));
          return verb;
        case "keyboard":
          if (arg !== "on" && arg !== "off") throw Error("Use keyboard on or off.");
          keyboard = arg === "on";
          await Promise.all(tabs.map(({ keys }) => keys()));
          return `Visible height ${viewport.height - keyboardHeight()}px`;
        case "network":
          if (arg !== "normal" && arg !== "slow" && arg !== "offline")
            throw Error("Choose slow, offline or normal.");
          network = arg === "slow" ? slow : { ...normal, offline: arg === "offline" };
          await Promise.all(tabs.map(({ connect }) => connect(network)));
          return `Network ${arg}`;
        case "server":
          if (arg === "update") {
            if (!live) throw Error("Use server start first.");
            await update(page);
            return "Server updated; the page shows its notice until it is loaded again";
          }
          if (arg !== "stop" && arg !== "start") throw Error("Use server stop, start or update.");
          if (arg === "stop" && live) await server.stop();
          if (arg === "start" && !live) await server.start();
          live = arg === "start";
          return `Server ${live ? "running" : "stopped"}`;
        case "picture": {
          if (!/^[\w-]{1,60}$/.test(arg))
            throw Error("Use letters, numbers, hyphens or underscores in the picture name.");
          const path = resolve(output, `${arg}.png`);
          await mkdir(output, { recursive: true });
          await page.screenshot({ path });
          return path;
        }
        case "record":
          if (arg === "start" && !recording) {
            await mkdir(output, { recursive: true });
            const path = resolve(output, `try-${++clip}.webm`);
            recording = { path, finish: await record(current, path) };
            return "Recording (up to two minutes)";
          }
          if (arg === "stop" && recording) {
            const { path, finish } = recording;
            recording = undefined;
            await finish();
            return path;
          }
          throw Error("Use record start, then record stop.");
        case "time":
          return `${Math.round(lastTime)} ms`;
        case "problems": {
          const { issues } = await screen(page, true);
          return [...failures, ...issues].join(" | ") || "No problems found";
        }
        default:
          throw Error("Unknown command. See README.md for bun run try commands.");
      }
    };
    return {
      async command(args: string[]) {
        const start = performance.now();
        try {
          return line(await command(args));
        } finally {
          if (args[0] !== "time") lastTime = performance.now() - start;
        }
      },
      async stop() {
        try {
          await recording?.finish();
        } finally {
          await stopStandIns();
          await server.stop();
          await browser.close();
        }
      },
    };
  } catch (error) {
    await server.stop();
    await browser.close();
    throw error;
  }
}

async function signIn(context: BrowserContext, origin: string, cookie: string) {
  const separator = cookie.indexOf("=");
  await context.addCookies([
    { name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: origin },
  ]);
}
