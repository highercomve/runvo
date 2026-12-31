import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { type About, API } from "@runvo/api";

const commit = "abcdef0123".padEnd(40, "0");
const build = { version: "7.6.5", commit, date: "2027-01-04T09:00:00Z", after: 12 };

const about: About = {
  updatedAt: Date.UTC(2027, 0, 5, 9),
  parts: {
    server: { ...build, updatedAt: Date.UTC(2027, 0, 5) },
    runner: { ...build, modified: true, updatedAt: Date.UTC(2027, 0, 6) },
    proxy: { ...build, date: undefined },
  },
  schema: 38,
  agents: [
    { name: "Claude Code", version: { version: "2.1.358" } },
    { name: "Antigravity", version: { unknown: "it isn't installed" } },
  ],
  tools: [{ name: "gh", image: "sha256:gh", version: { version: "2.85.0" } }],
  added: [
    {
      name: "acme",
      image: `registry.acme.example/${"very-long-folder/".repeat(6)}acme@sha256:${"a".repeat(64)}`,
      version: { unknown: "this image has no verified version" },
    },
  ],
  underneath: [{ name: "Docker engine", version: { unknown: "Docker didn't answer" } }],
};

const dist = join(import.meta.dir, "../dist");

function start(signedIn = true, shown = about) {
  const ok = (value: unknown) => Response.json({ ok: true, value });
  return Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/api/live")
        return new Response(
          new ReadableStream({
            start: (out) => out.enqueue(new TextEncoder().encode(": open\n\n")),
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      if (path === "/api/system.status")
        return ok({
          version: signedIn ? "7.6.5" : "",
          api: API,
          needsSetUp: false,
          signedIn,
          problems: [],
          recoveryConfirmed: true,
        });
      if (path.startsWith("/api/") && !signedIn)
        return Response.json(
          { ok: false, problems: [{ code: "signed_out", text: "Please sign in." }] },
          { status: 401 },
        );
      if (path === "/api/person.me")
        return ok({
          id: "01900000-0000-7000-8000-000000000999",
          name: "Sam",
          entry: "app",
          csrf: "csrf",
        });
      if (path === "/api/system.about") return ok(shown);
      if (path === "/api/project.list") return ok([]);
      if (path.startsWith("/api/")) return ok({ items: [] });
      const asset = Bun.file(join(dist, path));
      return new Response(
        path !== "/" && (await asset.exists()) ? asset : Bun.file(join(dist, "index.html")),
      );
    },
  });
}

async function withBrowser(
  work: (browser: Browser, address: string, port: number) => Promise<void>,
  signedIn = true,
  engine = chromium,
  shown = about,
) {
  const server = start(signedIn, shown);
  try {
    const browser = await engine.launch({ env: { ...process.env, NO_PROXY: "*", no_proxy: "*" } });
    try {
      await work(browser, `http://127.0.0.1:${server.port}`, server.port ?? 0);
    } finally {
      await browser.close();
    }
  } finally {
    server.stop(true);
  }
}

const heading = (page: Page) => page.getByRole("heading", { name: "About", exact: true }).waitFor();

/** The lowest contrast between a text and what is behind it. */
const contrast = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const light = (color: string) => {
      if (!canvas) return 0;
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0] = [...canvas.getImageData(0, 0, 1, 1).data].map((part) =>
        part / 255 <= 0.04045 ? part / 255 / 12.92 : ((part / 255 + 0.055) / 1.055) ** 2.4,
      );
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };

    const behind = (element: Element | null): string => {
      const color = element ? getComputedStyle(element).backgroundColor : "white";
      return element && color === "rgba(0, 0, 0, 0)" ? behind(element.parentElement) : color;
    };
    const texts = [...document.querySelectorAll("main *")].filter((element) =>
      [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent?.trim()),
    );
    return Math.min(
      ...texts.map((element) => {
        const [one, two] = [light(getComputedStyle(element).color), light(behind(element))];
        return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
      }),
    );
  });

test.each(Object.entries({ chromium }))(
  "About navigation, keyboard, layout and copy in %s",
  (name, engine) =>
    withBrowser(
      async (browser, address) => {
        for (const [width, colorScheme] of [
          [360, "light"],
          [360, "dark"],
          [1400, "light"],
          [1400, "dark"],
        ] as const) {
          const context = await browser.newContext({
            viewport: { width, height: 900 },
            colorScheme,
          });
          if (name === "chromium")
            await context.grantPermissions(["clipboard-read", "clipboard-write"], {
              origin: address,
            });
          else
            await context.addInitScript(() => {
              // Firefox and WebKit use user activation for writes. Capture the text after the
              // native write succeeds.
              const write = navigator.clipboard.writeText.bind(navigator.clipboard);
              navigator.clipboard.writeText = async (text) => {
                await write(text);
                document.body.dataset.clipboard = text;
              };
            });
          const page = await context.newPage();
          page.setDefaultTimeout(3500);
          await page.goto(address);
          await page
            .getByRole("region", { name: "Settings" })
            .getByRole("link", { name: "About" })
            .press("Enter");
          await heading(page);
          expect(new URL(page.url()).pathname).toBe("/about");
          const part = (name: string) => page.getByRole("region", { name, exact: true });
          const link = part("Runvo").getByRole("link", { name: "Commit abcdef0 on GitHub" });
          expect(await link.getAttribute("href")).toBe(
            `https://github.com/highercomve/runvo/commit/${commit}`,
          );
          expect(await part("Runvo").innerText()).toContain("7.6.5, 12 commits later");
          expect(await part("Runvo").innerText()).toMatch(/Last updated\s+\S*.*2027/);
          expect(await part("Runner").innerText()).toContain(
            "Runner runs another version than the rest.",
          );
          expect(await part("Runner").innerText()).toContain("(modified)");
          expect(await part("Runner").innerText()).toMatch(/Last updated\s+.*2027/);
          expect(await part("Proxy").innerText()).toContain(
            "unknown: the build didn't record a commit date",
          );
          expect(await part("Proxy").innerText()).toContain("unknown: it wasn't noted yet");
          for (const name of ["Server", "Proxy"])
            expect(await part(name).innerText()).not.toContain("another version");
          expect(await part("Database").innerText()).toContain("38");
          expect(await part("Agents").innerText()).toContain("unknown: it isn't installed");
          expect(await part("Tools").innerText()).toContain("registry.acme.example/");
          expect(await part("Tools").innerText()).toContain("sha256:gh");
          expect(await part("Tools").innerText()).toContain("this image has no verified version");
          expect(await part("Underneath").innerText()).toContain("unknown: Docker didn't answer");
          expect(await page.getByText("Desktop app").count()).toBe(0);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
          expect(await contrast(page)).toBeGreaterThanOrEqual(4.5);
          await page.getByRole("button", { name: "Copy" }).press("Enter");
          await page.getByText("Copied.", { exact: true }).waitFor();
          const copied =
            (name === "chromium"
              ? await page.evaluate(() => navigator.clipboard.readText())
              : await page.locator("body").getAttribute("data-clipboard")) ?? "";
          for (const line of [
            "runner: 7.6.5, 12 commits later, commit abcdef0, from 2027-01-04, modified, runs another version than the rest, updated 2027-01-06",
            "gh: 2.85.0",
            "Added tools: 1",
            "Database schema: 38",
          ])
            expect(copied.split("\n")).toContain(line);
          for (const secret of ["acme", "sha256:", "://", "127.0.0.1", "Sam"])
            expect(copied).not.toContain(secret);
          await context.close();
        }
      },
      true,
      engine,
    ),
);

test.each(Object.entries({ chromium }))(
  "Without HTTPS Copy works too, and shows selectable text where a browser refuses it, in %s",
  (name, engine) =>
    withBrowser(
      async (browser, _address, port) => {
        const outside = Object.values(networkInterfaces())
          .flat()
          .find((ip) => ip?.family === "IPv4" && !ip.internal);
        if (!outside) throw new Error("This test needs a non-loopback IPv4 address.");
        const page = await browser.newPage();
        page.setDefaultTimeout(3500);
        const response = await page.goto(`http://${outside.address}:${port}/about`);
        expect(response?.status()).toBe(200);
        expect(await page.evaluate(() => isSecureContext)).toBe(false);
        await page.getByRole("button", { name: "Copy" }).press("Enter");
        await page.getByText("Copied.", { exact: true }).waitFor();
        await page.evaluate(() => {
          document.execCommand = () => false;
        });
        await page.getByRole("button", { name: "Copy" }).press("Enter");
        const report = page.getByRole("textbox", { name: "Versions as text" });
        expect(await report.inputValue()).toContain("Claude Code: 2.1.358");
        await report.focus();
        expect(
          await report.evaluate(
            (area) =>
              area instanceof HTMLTextAreaElement && area.selectionEnd === area.value.length,
          ),
        ).toBe(true);
      },
      true,
      engine,
    ),
);

test("inside the desktop app its version is shown, also after a reload, and nothing but a version", () =>
  withBrowser(async (browser, address) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(3500);
    await page.goto(`${address}/?desktop=${encodeURIComponent("<b>1</b>")}`);
    await page.getByRole("link", { name: "About" }).click();
    await heading(page);
    await page.getByRole("region", { name: "Underneath" }).waitFor();
    expect(await page.getByText("Desktop app").count()).toBe(0);
    await page.goto(`${address}/?desktop=0.4.2`);
    await page.getByRole("link", { name: "About" }).click();
    for (const _ of ["opened", "reloaded"]) {
      expect(
        await page
          .getByRole("region", { name: "Runvo", exact: true })
          .getByText("0.4.2")
          .innerText(),
      ).toBe("0.4.2");
      expect(page.url()).toBe(`${address}/about`);
      await page.reload();
    }
  }));

test("a stranger at /about gets the sign-in page, and no version, also not in the program of the page", async () => {
  await withBrowser(async (browser, address) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(3500);
    await page.goto(`${address}/about`);
    await page.getByLabel("Password").first().waitFor();
    expect(await page.locator("body").innerText()).not.toMatch(/\d+\.\d+\.\d+|commit/i);
  }, false);
  // The version comes from the server's answer, so the files for everybody don't need Runvo's
  // package.json.
  for (const file of readdirSync(join(dist, "assets")).filter((name) => name.endsWith(".js")))
    expect(readFileSync(join(dist, "assets", file), "utf8")).not.toContain(
      "PolyForm-Noncommercial",
    );
  for await (const file of new Bun.Glob(
    "{apps/web,packages/{core,api,client,screens}}/src/**/*.{ts,tsx}",
  ).scan({ cwd: join(import.meta.dir, "../../..") }))
    if (!/\.test\.tsx?$/.test(file))
      expect([
        file,
        /from "[./]+\/package\.json"/.test(
          await Bun.file(join(import.meta.dir, "../../..", file)).text(),
        ),
      ]).toEqual([file, false]);
});

test("parts that all run the same version are one line, not three cards", () =>
  withBrowser(
    async (browser, address) => {
      const page = await browser.newPage();
      await page.goto(`${address}/about`);
      await page.getByText("Server, runner and proxy all run this version.").waitFor();
      for (const name of ["Server", "Runner", "Proxy"])
        expect(await page.getByRole("region", { name, exact: true }).count()).toBe(0);
    },
    true,
    chromium,
    { ...about, parts: { server: build, runner: build, proxy: build } },
  ));
