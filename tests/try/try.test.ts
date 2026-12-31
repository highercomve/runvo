import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { buildApp } from "../design/shots";
import { world } from "../design/world";
import { fittingMap } from "./scope";
import { keyboardKeys, screen } from "./screen";

const cwd = resolve(import.meta.dir, "../..");

test("the map gives every router page an action and an expected result", async () => {
  const app = await Bun.file(join(cwd, "apps/web/src/App.tsx")).text();
  const routes = [...app.matchAll(/\bpath: "([^"]+)"/g)].map((match) => match[1]);
  const map = await Bun.file(join(import.meta.dir, "map.md")).text();
  const entries = map.trim().split(/\n\n/).slice(2);
  const paths = entries.map((entry) => {
    expect(entry.split("\n")).toHaveLength(3);
    return /^\x60([^\x60]+)\x60/.exec(entry)?.[1];
  });
  expect(routes.length).toBeGreaterThan(0);
  expect([...new Set(paths)].toSorted()).toEqual(routes.toSorted());
  expect(fittingMap(map, ["apps/web/src/ChatPage.tsx"])).toContain("message box");
  expect(fittingMap(map, ["apps/web/src/ChatPage.tsx"])).toContain("Delete conversation");
  expect(fittingMap(map, ["apps/web/src/HomePage.tsx"])).toContain("Stop everything");
  expect(fittingMap(map, ["apps/web/src/HomePage.tsx"])).toContain("Pause everything");
  expect(fittingMap(map, ["apps/web/src/HomePage.tsx"])).not.toContain("Backups");
  expect(fittingMap(map, ["apps/web/src/ChatPage.tsx"])).not.toContain("Backups");
  expect(fittingMap(map, ["apps/web/src/RunPage.tsx"])).toContain("`/runs/$runId`");
  expect(fittingMap(map, ["apps/web/src/RunPage.tsx"])).toContain("open Restart");
  expect(fittingMap(map, ["apps/web/src/ProjectSetupPage.tsx"])).toContain(
    "Let agents try the app before a merge",
  );
  for (const file of ["main.tsx", "App.tsx", "styles.css"])
    expect(fittingMap(map, [`apps/web/src/${file}`]).split("\n\n")).toEqual(entries);
});

test("problems reports wide elements and faults in the menu itself, and measures buttons only for fingers", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`
      <button style="width:90px;height:21px">Model</button>
      <div style="width:300px;overflow:hidden"><section aria-label="Wide panel" style="width:1600px">Text</section></div>
      <div role="menu" aria-label="Clipped menu" style="position:fixed;top:-40px;left:350px;width:200px;background:white">
        <div style="height:70px">Heading</div><button role="menuitem" style="height:44px">Choose</button>
      </div>
      <div role="menu" aria-label="Covered menu" style="position:fixed;top:100px;left:350px;width:200px;background:white">
        <div style="height:70px">Heading</div><button role="menuitem" style="height:44px">Select</button>
      </div>
      <div style="position:fixed;top:100px;left:350px;width:200px;height:70px;background:black"></div>
    `);
    const { issues } = await screen(page, true);
    expect(issues).toContain("Wider than screen: section Wide panel (1600px / 1440px)");
    expect(issues.some((issue) => issue.startsWith("Under 44 px"))).toBe(false);
    const touch = await browser.newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    await touch.evaluate(() => Object.defineProperty(navigator, "maxTouchPoints", { value: 5 }));
    await touch.setContent(
      '<meta name="viewport" content="width=device-width"><button style="width:90px;height:21px">Model</button>',
    );
    expect((await screen(touch, true)).issues).toContain("Under 44 px: button Model (90×21)");
    expect(issues).toContain("Outside visible area and unreachable: menu Clipped menu");
    expect(issues).toContain("Covered: menu Covered menu");
    expect(issues).not.toContain("Covered: menuitem Select");
    expect(issues.some((issue) => issue.startsWith("Page wider"))).toBe(false);
  } finally {
    await browser.close();
  }
});

function tool(output: string, folder = tmpdir()) {
  const env = {
    ...process.env,
    TMPDIR: folder,
    RUNVO_TRY_SESSION: output,
    RUNVO_TRY_OUTPUT: output,
  };
  return async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, "run", "try", ...args], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [text, errors, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code) throw Error(errors);
    expect(text.trim().split("\n")).toHaveLength(1);
    return text.trim();
  };
}

test("R14 clicking a confirmation by name deletes the conversation", async () => {
  const output = await mkdtemp(join(tmpdir(), "try-delete-"));
  const call = tool(output);
  const title = "Distances in the winter guide";
  try {
    await call("start", "day");
    await call("open", "conversation");
    await call("wait", title);
    await call("click", "Delete");
    await call("click", "Cancel");
    expect(await call("look")).toContain(title);
    await call("click", "Delete");
    await call("click", "Delete conversation");
    await call("wait", "What are we working on?");
    await call("press", "Reload");
    await call("wait", "What are we working on?");
    expect(await call("look")).not.toContain(title);
  } finally {
    await call("stop").catch(() => {});
    await rm(output, { recursive: true, force: true });
  }
}, 30_000);

test("R28 problems reports clipped wide boxes and leaves reachable wide boxes alone", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.setContent(`
      <style>body { margin: 0 } section { width: 800px }</style>
      <section>Page scrolls</section>
      <div style="width:300px;overflow:auto"><div><section>Inner box scrolls</section></div></div>
      <div style="width:300px;overflow:hidden"><section>Clipped</section></div>
      <div style="width:300px;overflow:auto"><div style="overflow:hidden"><section>Clipped inside scroller</section></div></div>
      <section style="position:fixed;top:200px">Fixed</section>
    `);
    expect(
      await page.evaluate(() => {
        window.scrollTo(410, 0);
        return window.scrollX;
      }),
    ).toBe(410);
    await page.evaluate(() => window.scrollTo(20, 0));
    const { issues } = await screen(page, true);
    expect(issues).toEqual([
      "Wider than screen: section Clipped (800px / 390px)",
      "Wider than screen: section Clipped inside scroller (800px / 390px)",
      "Wider than screen: section Fixed (800px / 390px)",
    ]);
    expect(await page.evaluate(() => window.scrollX)).toBe(20);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.addStyleTag({ content: "html { overflow-x: hidden }" });
    expect((await screen(page, true)).issues).toEqual(
      expect.arrayContaining([
        "Page wider than screen (800px / 390px)",
        "Wider than screen: section Page scrolls (800px / 390px)",
      ]),
    );
    expect(await page.evaluate(() => window.scrollX)).toBe(0);
  } finally {
    await browser.close();
  }
});

test.each([
  ["much", "Work limit: Work limit reached", "Go on", "Allowed more work."],
  [
    "day",
    "Question: Winter route notes",
    "Include the diversion",
    "Answered: Include the diversion.",
  ],
] as const)(
  "R43 the %s world can take a decision in the Inbox and continue the run",
  async (size, region, action, accepted) => {
    const pages = await mkdtemp(join(tmpdir(), "try-decision-"));
    try {
      await buildApp(pages);
      const fixture = await world(pages, size);
      const stop = await fixture.runStandIns();
      try {
        const browser = await chromium.launch();
        try {
          const context = await browser.newContext();
          const separator = fixture.cookie.indexOf("=");
          await context.addCookies([
            {
              name: fixture.cookie.slice(0, separator),
              value: fixture.cookie.slice(separator + 1),
              url: fixture.origin,
            },
          ]);
          const page = await context.newPage();
          page.setDefaultTimeout(7000);
          await page.goto(`${fixture.origin}/inbox`);
          const card = page.getByRole("region", { name: region, exact: true });
          await card.getByRole("button", { name: "Open run" }).click();
          await page
            .getByRole("region", { name: "Waiting for your answer" })
            .getByRole("button", { name: action, exact: true })
            .waitFor();
          const run = page.url();
          await page.goBack();
          await card.getByRole("button", { name: action, exact: true }).click();
          await page.getByText(accepted, { exact: true }).waitFor();
          await page.goto(run);
          await page
            .getByText("Publish the corrected elevation chart?", { exact: true })
            .first()
            .waitFor();
        } finally {
          await browser.close();
        }
      } finally {
        await stop();
        await fixture.server.stop();
      }
    } finally {
      await rm(pages, { recursive: true, force: true });
    }
  },
  40_000,
);

test("commands keep one real browser, with tabs, controls, interruption and evidence", async () => {
  const output = await mkdtemp(join(tmpdir(), "try-test-"));
  const call = tool(output);
  try {
    expect(await call("start", "empty")).toBe("Started empty");
    await call("open", "home");
    await call("wait", "Setup code");
    await call("type", "Setup code", "@setup");
    await call("type", "Your name", "Trail guide stand-in");
    await call("type", "Password (at least 12 characters)", "Stand-in browser fixture");
    await call("click", "Create owner account");
    await call("wait", "First project name");
    expect(await call("look")).toMatch(/project/i);
    await call("stop");
    await expect(call("look")).rejects.toThrow("No browser session");

    expect(await call("start")).toBe("Started day");
    await call("size", "tablet");
    await call("size", "desktop");
    await call("size", "412x780");
    await call("size", "phone");
    await call("open", "new-chat");
    await call("wait", "What are we working on?");
    await call("dark");
    await call("light");
    await call("click", "css=.chat-draft");
    await call("type", "A sample draft");
    await call("press", "End");
    expect(await call("keyboard", "on")).toBe("Visible height 544px");
    expect(await call("keyboard", "off")).toBe("Visible height 844px");
    await call("click", "Send");
    await call("wait", "I checked the stand-in trail notes.");
    await call("record", "start");
    expect(await call("picture", "phone")).toBe(join(output, "phone.png"));
    expect(await call("record", "stop")).toBe(join(output, "try-1.webm"));
    expect((await Bun.file(join(output, "phone.png")).arrayBuffer()).byteLength).toBeGreaterThan(
      1000,
    );
    expect(
      new Uint8Array((await Bun.file(join(output, "try-1.webm")).arrayBuffer()).slice(0, 4)),
    ).toEqual(Uint8Array.of(26, 69, 223, 163));
    await call("open", "new-tab", "/about");
    expect(await call("open", "tab", "1")).toBe("Tab 1");
    await call("press", "Reload");
    await call("wait", "I checked the stand-in trail notes.");
    await call("network", "slow");
    await call("open", "/about");
    expect(await call("time")).toMatch(/^[1-9]\d* ms$/);
    await call("network", "normal");
    await call("press", "Back");
    await call("network", "offline");
    await expect(call("press", "Reload")).rejects.toThrow();
    expect(await call("problems")).toMatch(/Request failed|Console/);
    await call("network", "normal");
    await call("server", "stop");
    await expect(call("open", "home")).rejects.toThrow();
    await call("server", "start");
    await call("open", "home");
    await call("wait", "Lantern Trail Editions");
  } finally {
    await call("stop").catch(() => {});
    await rm(output, { recursive: true, force: true });
  }
}, 115_000);

test("the much world opens its cards and shows its update notice again after a page was loaded", async () => {
  const output = await mkdtemp(join(tmpdir(), "try-much-"));
  const call = tool(output);
  try {
    expect(await call("start", "much")).toBe("Started much");
    expect(await call("look")).toContain("Runvo was updated.");
    expect(await call("problems")).toBe("No problems found");
    await call("size", "phone");
    await call("open", "home");
    await call("click", "Open Pocket edition without the route photographs");
    await call("wait", "Started with");
    await call("open", "new-chat");
    await call("wait", "What are we working on?");
    expect(await call("look")).not.toContain("Runvo was updated.");
    await call("server", "update");
    expect(await call("look")).toContain("Runvo was updated.");
    await call("click", "css=.chat-model-button");
    await call("click", "Claude");
    await call("wait", "Trail model 38");
    expect(await call("look")).toContain("Trail model");
  } finally {
    await call("stop").catch(() => {});
    await rm(output, { recursive: true, force: true });
  }
}, 115_000);

test("a run goes on after the server restarts, a killed session doesn't block the next, and a fault can be repeated on another commit", async () => {
  const output = await mkdtemp(join(tmpdir(), "try-again-"));
  const call = tool(output, output);
  try {
    await call("start");
    await call("open", "pipeline");
    await call("click", "Start run");
    await call("wait", "Started with");
    await call("server", "stop");
    await call("server", "start");
    await call("click", "Approve");
    await call("wait", "publish: approved.");

    const [owner] = await Array.fromAsync(new Bun.Glob("runvo-try-*/pid").scan({ cwd: output }));
    process.kill(Number(await Bun.file(join(output, owner ?? "")).text()), "SIGKILL");
    await expect(call("look")).rejects.toThrow("ended unexpectedly");
    expect(await call("start", "day", "--base", "HEAD")).toBe("Started day");
    await call("open", "new-chat");
    await call("wait", "What are we working on?");
    await call("stop");
    await expect(call("start", "day", "--base", "no-such-commit")).rejects.toThrow(
      "Could not read no-such-commit",
    );
    await expect(call("look")).rejects.toThrow("No browser session");
  } finally {
    await call("stop").catch(() => {});
    await rm(output, { recursive: true, force: true });
  }
}, 60_000);

test("problems finds a model menu clipped above new chat and a composer pushed offscreen by a notice", async () => {
  const pages = await mkdtemp(join(tmpdir(), "try-layout-"));
  try {
    await buildApp(pages);
    const fixture = await world(pages, "day");
    try {
      const browser = await chromium.launch();
      try {
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 },
          bypassCSP: true,
        });
        const separator = fixture.cookie.indexOf("=");
        await context.addCookies([
          {
            name: fixture.cookie.slice(0, separator),
            value: fixture.cookie.slice(separator + 1),
            url: fixture.origin,
          },
        ]);
        const page = await context.newPage();
        const healthy = async () => expect((await screen(page, true)).issues).toEqual([]);
        await page.goto(fixture.origin);
        await page.getByRole("button", { name: /^Open Pocket edition/ }).waitFor();
        await healthy();
        const cover = await page.evaluateHandle(() => {
          const over = document.createElement("div");
          over.style.cssText = "position:fixed;inset:0;z-index:99";
          document.body.append(over);
          return over;
        });
        expect((await screen(page, true)).issues).toContain(
          "Covered: button Open Pocket edition without the route photographs",
        );
        await cover.evaluate((node) => node.remove());
        await page.goto(`${fixture.origin}/chat`);
        const model = page.getByRole("button", { name: /^Model:/ });
        await model.click();
        await page.getByRole("button", { name: "Claude", exact: true }).click();
        await page
          .getByRole("button", { name: "Trail model 8", exact: true })
          .waitFor({ state: "attached" });
        const search = page.getByRole("textbox", { name: "Search models" });
        await search.waitFor();
        await healthy();
        const oldMenu = await page.addStyleTag({
          content:
            ".chat-welcome .chat-menu { position: absolute; inset: auto 0 calc(100% + 0.5rem) auto; max-height: none; grid-template-rows: auto auto; }",
        });
        expect((await search.boundingBox())?.y).toBeLessThan(0);
        expect((await screen(page, true)).issues).toContain(
          "Outside visible area and unreachable: input Search models",
        );
        expect((await screen(page, true)).issues).toContain(
          "Outside visible area and unreachable: dialog Model",
        );
        await oldMenu.evaluate((node) => node.parentNode?.removeChild(node));
        await page.keyboard.press("Escape");
        await page.goto(`${fixture.origin}/chat?conversation=${fixture.chat}`);
        const draft = page.getByRole("textbox", { name: "Message the main agent" });
        await draft.waitFor();
        await fixture.server.showUpdate(() =>
          page.getByText("Runvo is being updated.", { exact: true }).waitFor({ timeout: 12000 }),
        );
        await page.getByText(/Runvo was updated/).waitFor({ timeout: 12000 });
        await draft.waitFor();
        expect((await screen(page, true)).issues).not.toContain(
          "Outside visible area and unreachable: textarea Message the main agent",
        );
        await page.evaluate(keyboardKeys, 300);
        expect(await page.evaluate(() => innerHeight - (window.visualViewport?.height ?? 0))).toBe(
          300,
        );
        await healthy();
        // The menu floats over the box that would cut it off, so all of it can be reached.
        await page.evaluate(keyboardKeys, 0);
        await page.getByRole("button", { name: "New conversation" }).click();
        await model.click();
        await search.waitFor();
        await healthy();
        await page.keyboard.press("Escape");
        await page.goBack();
        await draft.waitFor();
        const lost = "Outside visible area and unreachable: textarea Message the main agent";
        await page.addStyleTag({
          content: "html, body { overflow: hidden } .chat-shell { height: 100dvh !important; }",
        });
        for (const height of [300, 0]) {
          await page.evaluate(keyboardKeys, height);
          expect((await screen(page, true)).issues).toContain(lost);
          expect((await screen(page, false)).issues).toContain(lost);
        }
      } finally {
        await browser.close();
      }
    } finally {
      fixture.server.stop();
    }
  } finally {
    await rm(pages, { recursive: true, force: true });
  }
}, 40_000);

test("the much world gives the real app large stand-in data and a reached work limit", async () => {
  const fixture = await world(join(cwd, "apps/web/public"), "much");
  try {
    fixture.store.read((tx) => {
      expect(tx.table("pipelines").find()).toHaveLength(200);
      expect(tx.table("runs").find()).toHaveLength(5000);
      const messages = tx.table("chat_messages").find({ conversation: fixture.chat });
      expect(messages).toHaveLength(2000);
      expect(messages.some(({ answer }) => answer?.length === 1_000_000)).toBe(true);
      expect(messages.some(({ text }) => /[\u0600-\u06ff]/.test(text))).toBe(true);
      const models = tx.table("logins").find({ agent: "claude" })[0]?.models ?? [];
      expect(models).toHaveLength(40);
      expect(models.some(({ name }) => name.length === 200)).toBe(true);
      expect(tx.table("logins").find({ agent: "agy" })).toHaveLength(0);
      expect(tx.table("asks").find({ kind: "work_limit", state: "open" })).toHaveLength(1);
    });
  } finally {
    fixture.server.stop();
  }
});
