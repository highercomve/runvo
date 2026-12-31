import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { shots } from "./shots";

// Starting a browser can take long while the computer is busy.
setDefaultTimeout(30_000);

const dist = join(import.meta.dir, "../dist");
const key = Array.from({ length: 8 }, (_, index) => `RUNVO-TEST-ONLY-LINE-${index}`).join("\n");

type SecretRow = {
  id: string;
  name: string;
  project?: string;
  version: number;
  on: boolean;
  createdAt: number;
  usedBy: { id: string; name: string }[];
};

function mock(initialSecrets: SecretRow[] = []) {
  let secrets: SecretRow[] = initialSecrets;
  let connections: {
    id: string;
    kind: string;
    name: string;
    address: string;
    on: boolean;
    state: string;
    usedBy: string[];
  }[] = [];
  let recoveryConfirmed = false;
  const received: string[] = [];
  const connectionInputs: { id?: unknown; name: unknown }[] = [];
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/live")
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": open\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      if (url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        if (action === "system.status")
          return ok({
            version: "0.1.0",
            api: 1,
            needsSetUp: false,
            signedIn: true,
            recoveryConfirmed,
            problems: [],
          });
        if (action === "person.me")
          return ok({
            id: "01900000-0000-7000-8000-000000000999",
            name: "Sam",
            entry: "app",
            csrf: "csrf",
          });
        if (action === "project.list")
          return ok([{ id: "01900000-0000-7000-8000-000000000001", name: "Site" }]);
        if (action === "inbox.list") return ok({ items: [] });
        if (action === "run.list" || action === "start.waiting") return ok({ items: [] });
        if (action === "system.settings") return ok({});
        if (action === "secret.list") return ok(secrets);
        if (action === "connection.list") return ok(connections);
        const body: { input: Record<string, unknown> } = await request.json();
        if (action === "connection.save") {
          connectionInputs.push({ id: body.input.id, name: body.input.name });
          const settings = body.input.settings as { address: string };
          const row = {
            id: String(body.input.id ?? `connection-${connections.length + 1}`),
            kind: String(body.input.kind),
            name: String(body.input.name),
            address: settings.address,
            on: true,
            state: "unchecked",
            usedBy: [],
          };
          connections = [...connections.filter((item) => item.id !== row.id), row];
          return ok(row);
        }
        if (action === "secret.save") {
          received.push(String(body.input.value));
          const row = {
            id: "01900000-0000-7000-8000-000000000010",
            name: String(body.input.name),
            version: secrets.length + 1,
            on: true,
            createdAt: 1,
            usedBy: [],
          };
          secrets = [row];
          return ok(row);
        }
        if (action === "system.recovery_make") return ok({ key });
        if (action === "system.recovery_confirm") {
          recoveryConfirmed = body.input.key === key;
          return ok(null);
        }
        return Response.json(
          { ok: false, problems: [{ code: "unavailable", text: "Not mocked." }] },
          { status: 503 },
        );
      }
      const path =
        url.pathname.startsWith("/assets/") || url.pathname.endsWith(".svg")
          ? join(dist, url.pathname)
          : join(dist, "index.html");
      const contentType = path.endsWith(".js")
        ? "application/javascript"
        : path.endsWith(".css")
          ? "text/css"
          : path.endsWith(".svg")
            ? "image/svg+xml"
            : "text/html";
      return new Response(Bun.file(path), { headers: { "content-type": contentType } });
    },
  });
  return { server, received, connectionInputs };
}

test("deleting a project secret explains the installation fallback", async () => {
  const id = "01900000-0000-7000-8000-000000000001";
  const { server } = mock([
    { id: "global", name: "API_KEY", version: 1, on: true, createdAt: 1, usedBy: [] },
    {
      id: "project",
      project: id,
      name: "API_KEY",
      version: 1,
      on: true,
      createdAt: 2,
      usedBy: [{ id: "pipeline", name: "Build" }],
    },
  ]);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`http://127.0.0.1:${server.port}`);
    await page.getByRole("button", { name: "Connections and secrets" }).click();
    await page.getByRole("button", { name: "Menu" }).click();
    expect(await page.getByRole("button", { name: "Projects" }).count()).toBe(1);
    await page.keyboard.press("Escape");
    await page
      .getByRole("region", { name: "Saved secrets" })
      .getByRole("button", { name: "Delete" })
      .last()
      .click();
    const question = page.getByRole("alertdialog", { name: "Confirm delete secret" });
    expect(await question.innerText()).toContain("Build will use the installation secret");
  } finally {
    await browser.close();
    server.stop(true);
  }
});

for (const width of [1200, 390])
  test(`secrets and recovery pages work at ${width}px`, async () => {
    const { server, received, connectionInputs } = mock();
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page.getByRole("button", { name: "Connections and secrets" }).click();
      if (width < 640) await page.getByRole("button", { name: "Menu" }).click();
      expect(await page.getByRole("button", { name: "Projects" }).count()).toBe(1);
      if (width < 640) await page.keyboard.press("Escape");
      await page.getByLabel("Name", { exact: true }).fill("first");
      await page.getByLabel("Token", { exact: true }).fill("test-connection-token");
      await page.getByRole("button", { name: "Save connection" }).click();
      await page.getByRole("heading", { name: "first" }).waitFor();
      await page.getByRole("button", { name: "Replace token" }).click();
      await page.getByRole("button", { name: "Cancel replacement" }).waitFor();
      await page.getByLabel("Name", { exact: true }).fill("second");
      expect(await page.getByRole("button", { name: "Cancel replacement" }).count()).toBe(0);
      await page.getByLabel("Token", { exact: true }).fill("new-connection-token");
      await page.getByRole("button", { name: "Save connection" }).click();
      await page.getByRole("heading", { name: "second" }).waitFor();
      expect(connectionInputs[1]?.id).toBeUndefined();
      await page.getByRole("button", { name: "Replace token" }).last().click();
      await page.getByLabel("Token", { exact: true }).fill("third-connection-token");
      await page.getByRole("button", { name: "Save connection" }).click();
      await page.getByRole("alertdialog", { name: "Confirm replacing connection" }).waitFor();
      expect(connectionInputs).toHaveLength(2);
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.getByRole("button", { name: "Cancel replacement" }).click();
      await page.getByLabel("Environment variable name").fill("API_KEY");
      await page.getByLabel("Value", { exact: true }).fill("test-only-value-42");
      await page.getByRole("button", { name: "Save secret" }).click();
      await page.getByRole("heading", { name: "API_KEY" }).waitFor();
      expect(received).toEqual(["test-only-value-42"]);
      expect(await page.getByLabel("Value", { exact: true }).inputValue()).toBe("");
      expect(await page.locator("body").innerText()).not.toContain("test-only-value-42");
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await page.getByLabel("Environment variable name").fill("API_KEY");
      await page.getByLabel("Value", { exact: true }).fill("test-only-value-43");
      await page.getByRole("button", { name: "Save secret" }).click();
      await page.getByRole("alertdialog", { name: "Confirm replacing secret" }).waitFor();
      expect(received).toHaveLength(1);
      await page.getByRole("button", { name: "Replace secret" }).click();
      expect(received).toHaveLength(2);
      await page.waitForFunction(
        () => document.querySelector<HTMLTextAreaElement>("#secret-value")?.value === "",
      );
      expect(await page.getByLabel("Value", { exact: true }).inputValue()).toBe("");
      const longName = `LONG_${"X".repeat(90)}`;
      await page.getByLabel("Environment variable name").fill(longName);
      await page.getByLabel("Value", { exact: true }).fill("test-only-value-44");
      await page.getByRole("button", { name: "Save secret" }).click();
      await page.getByRole("heading", { name: longName }).waitFor();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await page
        .getByRole("region", { name: "Saved secrets" })
        .getByRole("button", { name: "Switch off" })
        .click();
      const question = page.getByRole("alertdialog", { name: "Confirm off secret" });
      await question.waitFor();
      expect(
        await question.evaluate(
          (element) =>
            element === document.activeElement &&
            element.getBoundingClientRect().top < window.innerHeight,
        ),
      ).toBe(true);
      await page.getByRole("button", { name: "Cancel" }).click();
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: `${shots}/secrets-${width}.png`, fullPage: true });
      await page.getByRole("button", { name: "Runvo home" }).click();
      await page.getByRole("button", { name: "Recovery key" }).first().click();
      await page.getByLabel("Your password").fill("test-only-password");
      await page.getByRole("button", { name: "Make a new recovery key" }).click();
      expect(await page.getByLabel("Recovery key shown once").inputValue()).toBe(key);
      expect(
        await page
          .getByLabel("Recovery key shown once")
          .evaluate((element) => element.scrollHeight <= element.clientHeight + 1),
      ).toBe(true);
      await page.screenshot({ path: `${shots}/recovery-key-${width}.png`, fullPage: true });
      await page.getByLabel("Type the key again to confirm").fill(key);
      await page.getByRole("button", { name: "Confirm key" }).click();
      await page.getByText("Recovery key saved.").waitFor();
      expect(await page.locator("body").innerText()).not.toContain(key);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: `${shots}/recovery-${width}.png`, fullPage: true });
    } finally {
      await browser.close();
      server.stop(true);
    }
  });

test("a prepared connection replacement keeps the saved self-hosted address", async () => {
  const { server } = mock();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const url = `http://127.0.0.1:${server.port}/connections-and-secrets`;
    await page.goto(url);
    await page.getByLabel("Name", { exact: true }).fill("Internal GitLab");
    await page.getByLabel("Provider").selectOption("gitlab");
    await page.getByLabel("HTTPS address").fill("https://gitlab.example.org");
    await page.getByLabel("Token", { exact: true }).fill("test-connection-value");
    await page.getByRole("button", { name: "Save connection" }).click();
    await page.getByRole("heading", { name: "Internal GitLab" }).waitFor();
    await page.goto(`${url}?connection=connection-1&kind=github&connectionName=Different`);
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLInputElement>("#connection-address")?.value ===
        "https://gitlab.example.org",
    );
    expect(await page.getByLabel("Name", { exact: true }).inputValue()).toBe("Internal GitLab");
    expect(await page.getByLabel("Provider").inputValue()).toBe("gitlab");
  } finally {
    await browser.close();
    server.stop(true);
  }
});
