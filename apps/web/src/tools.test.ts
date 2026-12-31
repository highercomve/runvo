import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const project = "01900000-0000-7000-8000-000000000001";
const login = "01900000-0000-7000-8000-000000000101";
const gitlab = "01900000-0000-7000-8000-000000000102";
const deviceTerminal = "device-terminal";
const tokenTerminal = "token-terminal";
const dist = join(import.meta.dir, "../dist");

test("the phone Tools page saves access and opens GitHub and GitLab sign-in in the terminal", async () => {
  const writes: { action: string; input: unknown }[] = [];
  let typed = "";
  let exists = false;
  let footerDismissed = false;
  let gitlabHost: string | undefined;
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const server = Bun.serve<{ token: boolean }>({
    port: 0,
    idleTimeout: 0,
    async fetch(request, srv) {
      const { pathname } = new URL(request.url);
      if (
        pathname.startsWith("/api/terminals/") &&
        srv.upgrade(request, { data: { token: pathname.endsWith(tokenTerminal) } })
      )
        return;
      if (pathname === "/api/live")
        return new Response(": connected\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      if (pathname === "/api/system.status") return ok({ signedIn: true, api: 1, problems: [] });
      if (pathname === "/api/person.me") return ok({ name: "Owner", csrf: "test" });
      if (pathname === "/api/project.list")
        return ok([
          {
            id: project,
            name: "Repo",
            running: 0,
            asks: 0,
            footerHint: exists && !footerDismissed,
          },
        ]);
      if (pathname === "/api/inbox.list") return ok({ items: [] });
      if (pathname === "/api/pipeline.list" || pathname === "/api/run.list")
        return ok({ items: [] });
      if (pathname === "/api/project.trusted_repos.get") return ok({ repos: [] });
      if (pathname === "/api/notification.webhook_list")
        return ok({ addresses: [], pipelines: [], standby: false });
      if (pathname === "/api/agent.list") return ok([]);
      if (pathname === "/api/tool.list")
        return ok([
          ...(exists
            ? [
                {
                  id: login,
                  tool: "gh",
                  name: "work",
                  account: "octocat",
                  ready: true,
                  enabled: true,
                  checking: false,
                  projects: [project],
                  defaults: [project],
                },
              ]
            : []),
          ...(gitlabHost
            ? [
                {
                  id: gitlab,
                  tool: "glab",
                  name: "work",
                  host: gitlabHost,
                  ready: false,
                  enabled: false,
                  checking: false,
                  projects: [],
                  defaults: [],
                },
              ]
            : []),
        ]);
      if (request.method === "POST") {
        const { input } = await request.json();
        writes.push({ action: pathname, input });
        if (pathname === "/api/tool.save") {
          if (input.tool === "glab") {
            gitlabHost = input.host;
            return ok(gitlab);
          }
          exists = true;
          return ok(login);
        }
        if (pathname === "/api/tool.sign_in")
          return ok({ terminal: input.method === "token" ? tokenTerminal : deviceTerminal });
        if (pathname === "/api/project.footer.dismiss") footerDismissed = true;
        if (pathname === "/api/project.footer.save") return ok(input);
        return ok(null);
      }
      if (pathname.startsWith("/api/")) return ok([]);
      return new Response(
        Bun.file(join(dist, pathname.startsWith("/assets/") ? pathname : "/index.html")),
      );
    },
    websocket: {
      open(socket) {
        socket.send(
          new TextEncoder().encode(
            socket.data.token
              ? "Paste your token\r\n"
              : "Open https://github.com/login/device\r\nGitHub device sign-in\r\nFirst copy your one-time code: AB12-CD34\r\n",
          ),
        );
      },
      message(_socket, data) {
        if (typeof data !== "string") typed += data.toString();
      },
    },
  });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({
      viewport: { width: 360, height: 800 },
      isMobile: true,
      hasTouch: true,
      permissions: ["clipboard-read", "clipboard-write"],
    });
    page.setDefaultTimeout(5000);
    await page.goto(new URL("/agents", server.url).href);
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByText(/A step can do everything/).waitFor();
    await page.getByRole("button", { name: "Add gh login" }).click();
    await page.getByLabel("Login name").fill("work");
    await page.getByLabel("Allow Repo").check();
    await page.getByLabel("Default for Repo").check();
    await page.getByRole("button", { name: "Save login" }).click();
    expect(
      await page.getByRole("link", { name: "Personal access tokens" }).getAttribute("href"),
    ).toBe("https://github.com/settings/tokens");
    await page.getByRole("button", { name: "Save login" }).waitFor({ state: "hidden" });
    // Reload as a second browser could after the write.
    await page.reload();
    await page.getByText(/octocat/).waitFor();
    await page.getByText("for Repo", { exact: true }).waitFor();
    const footerLink = page.getByRole("link", { name: "Set up a Runvo footer for Repo" });
    expect(await footerLink.getAttribute("href")).toBe(`/projects/${project}#footer`);
    await footerLink.click();
    await page.getByRole("heading", { name: "Runvo footer" }).waitFor();
    const comments = page.getByLabel("Comments and reviews");
    const descriptions = page.getByLabel("Descriptions of new issues and pull requests");
    expect(await comments.isChecked()).toBe(false);
    expect(await descriptions.isChecked()).toBe(false);
    await page.getByText(/gh api.*get around it/).waitFor();
    await comments.check();
    const input = page.getByLabel("Footer text");
    await input.fill("Runvo only");
    expect(await page.getByRole("button", { name: "Approve footer" }).isDisabled()).toBe(true);
    await input.fill("Runvo wrote this for {step} · {run}");
    await page
      .getByText("Runvo wrote this for security · 7f3a0000-0000-7000-8000-000000000000", {
        exact: true,
      })
      .waitFor();
    expect(writes.filter(({ action }) => action === "/api/project.footer.save")).toHaveLength(0);
    const save = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/project.footer.save",
    );
    await page.getByRole("button", { name: "Approve footer" }).click();
    await save;
    expect(writes).toContainEqual({
      action: "/api/project.footer.save",
      input: {
        project,
        template: "Runvo wrote this for {step} · {run}",
        comments: true,
        descriptions: false,
      },
    });
    await page.goto(new URL("/agents/tools", server.url).href);
    await page.getByText("for Repo", { exact: true }).waitFor();
    expect(await footerLink.count()).toBe(0);
    if (process.env.RUNVO_SHOTS)
      await page.screenshot({ path: join(process.env.RUNVO_SHOTS, "tools.png"), fullPage: true });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    for (const [button, method] of [
      ["Sign in again", "device"],
      ["Paste a token", "token"],
    ]) {
      await page.getByRole("button", { name: button }).click();
      await page.getByRole("heading", { name: "GitHub sign-in" }).waitFor();
      await page.getByRole("button", { name: "Send Ctrl-D" }).waitFor();
      expect(writes.at(-1)).toEqual({ action: "/api/tool.sign_in", input: { login, method } });
      expect(
        new URL(page.url()).pathname.endsWith(method === "token" ? tokenTerminal : deviceTerminal),
      ).toBe(true);
      if (method === "device") {
        await page.getByRole("link", { name: "Open https://github.com/login/device" }).waitFor();
        await page.getByText("Your code: AB12-CD34").waitFor();
        await page.getByRole("button", { name: "Copy code" }).click();
        await page.getByText("Code copied.").waitFor();
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("AB12-CD34");
        // Copying with the keyboard must not end the sign-in.
        await page.locator(".xterm").click();
        await page.keyboard.press("Control+c");
        await page.keyboard.type("x");
        for (let i = 0; !typed && i < 50; i++) await Bun.sleep(20);
        expect(typed).toBe("x");
      } else
        expect(
          await page.getByRole("link", { name: "Open https://github.com/login/device" }).count(),
        ).toBe(0);
      await page.getByRole("button", { name: "Menu", exact: true }).click();
      await page.getByRole("button", { name: "Back to Tools", exact: true }).click();
    }
    expect(writes[0]).toEqual({
      action: "/api/tool.save",
      input: { tool: "gh", name: "work", projects: [project], defaults: [project] },
    });
    const section = page.getByRole("region", { name: "glab", exact: true });
    await section.getByRole("button", { name: "Add glab login" }).click();
    await section.getByLabel("Login name").fill("work");
    expect(await section.getByLabel("GitLab host").inputValue()).toBe("gitlab.com");
    await section.getByLabel("GitLab host").fill("gitlab.example.org:8443");
    await section.getByRole("button", { name: "Save login" }).click();
    await section
      .getByRole("region", { name: "work" })
      .getByRole("link", { name: "gitlab.example.org:8443" })
      .waitFor();
    expect(writes.at(-1)).toEqual({
      action: "/api/tool.save",
      input: {
        tool: "glab",
        host: "gitlab.example.org:8443",
        name: "work",
        projects: [],
        defaults: [],
      },
    });
    expect(await section.getByRole("button", { name: /Sign in/i }).count()).toBe(0);
    for (const [action, card, text] of [
      [
        "Turn off",
        page.getByRole("region", { name: "gh", exact: true }),
        "Turn off GitHub login work?",
      ],
      ["Delete", section, "Delete GitLab login work on gitlab.example.org:8443?"],
    ] as const) {
      await card.getByRole("button", { name: action, exact: true }).click();
      const dialog = page.getByRole("alertdialog");
      expect(await dialog.textContent()).toContain(text);
      await dialog.getByRole("button", { name: "Cancel" }).click();
    }
    await section.getByRole("button", { name: "Paste a token" }).click();
    await page.getByRole("heading", { name: "GitLab sign-in" }).waitFor();
    expect(writes.at(-1)).toEqual({
      action: "/api/tool.sign_in",
      input: { login: gitlab, method: "token" },
    });
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 30_000);

test("the owner can check, approve and update a custom tool at 360 and 1400 pixels with the keyboard", async () => {
  const digest = (c: string) => `registry.example.org/probe@sha256:${c.repeat(64)}`;
  const initial = {
    id: "probe",
    image: "registry.example.org/probe:1",
    commands: ["probe"],
    hosts: ["api.example.org"],
    enabled: true,
  };
  let active: (typeof initial & { digest: string }) | undefined;
  let checking = initial;
  let next = digest("a");
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/live")
        return new Response(": connected\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      if (pathname === "/api/system.status") return ok({ signedIn: true, api: 1, problems: [] });
      if (pathname === "/api/person.me") return ok({ name: "Owner", csrf: "test" });
      if (
        pathname === "/api/inbox.list" ||
        pathname === "/api/pipeline.list" ||
        pathname === "/api/run.list"
      )
        return ok({ items: [] });
      if (pathname === "/api/tool.definitions") return ok(active ? [active] : []);
      if (pathname === "/api/tool.prepare") {
        const { input } = await request.json();
        checking = input;
        return ok({ ticket: login, previous: active?.digest, digest: next });
      }
      if (pathname === "/api/tool.install") {
        active = { ...checking, enabled: true, digest: next };
        return ok(null);
      }
      if (pathname.startsWith("/api/")) return ok([]);
      return new Response(
        Bun.file(join(dist, pathname.startsWith("/assets/") ? pathname : "/index.html")),
      );
    },
  });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 800 } });
    page.setDefaultTimeout(5000);
    await page.goto(new URL("/agents/tools", server.url).href);
    await page.getByText(/can't recognise what a custom tool writes/).waitFor();
    expect(await page.getByRole("link", { name: "secret", exact: true }).getAttribute("href")).toBe(
      "/connections-and-secrets",
    );
    await page.getByRole("button", { name: "Add a tool", exact: true }).press("Enter");
    await page.getByLabel(/^Name/).fill("Bad Name");
    await page.getByLabel(/^Image/).fill(initial.image);
    await page.getByLabel(/^Commands/).fill("probe");
    await page.getByLabel(/^Hosts for use/).fill("api.example.org");
    await page.getByRole("button", { name: "Check image" }).press("Enter");
    await page.getByText(/Use up to 32 lowercase letters/).waitFor();
    await page.getByLabel(/^Name/).fill(initial.id);
    await page.getByRole("button", { name: "Check image" }).press("Enter");
    await page.getByText(digest("a"), { exact: true }).waitFor();
    expect(active).toBeUndefined();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await page.getByRole("button", { name: "Add checked tool" }).press("Enter");
    await page.getByRole("region", { name: "probe", exact: true }).waitFor();
    expect(active).toMatchObject({ ...initial, digest: digest("a") });

    await page.setViewportSize({ width: 1400, height: 800 });
    next = digest("b");
    await page.getByRole("button", { name: "Edit or check for a new image" }).press("Enter");
    await page.getByLabel(/^Image/).fill("registry.example.org/probe:2");
    await page.getByRole("button", { name: "Check image" }).press("Enter");
    await page.getByRole("status").getByText(digest("a"), { exact: true }).waitFor();
    await page.getByRole("status").getByText(digest("b"), { exact: true }).waitFor();
    await page.getByRole("button", { name: "Use checked image" }).press("Enter");
    expect(active).toMatchObject({ image: "registry.example.org/probe:2", digest: digest("b") });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 30_000);
