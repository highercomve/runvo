import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";

const project = "01900000-0000-7000-8000-000000000001";
const pipeline = "01900000-0000-7000-8000-000000000002";
const hook = "01900000-0000-7000-8000-000000000003";
const replacement = "01900000-0000-7000-8000-000000000004";
const dist = join(import.meta.dir, "../dist");

test.each([360, 1400])("the project notification settings work at %i px", async (width) => {
  const listeners = new Set<ReadableStreamDefaultController<string>>();
  const writes: { action: string; input: unknown }[] = [];
  const saved = {
    id: hook,
    name: "Release monitor",
    host: "receiver.example",
    lastFour: "1234",
    on: true,
    waits: true,
    sign: false,
    ownNetwork: false,
    pipelines: [pipeline],
    endings: ["failed"],
  };
  let row: (typeof saved & { last?: { at: number; status: number } }) | undefined;
  let pipelines = [{ id: pipeline, name: "Release" }];
  let seq = 0;
  const changed = () => {
    for (const follower of listeners)
      follower.enqueue(
        `id: ${++seq}\ndata: {"number":${seq},"is":"changed","what":"projects"}\n\n`,
      );
  };
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/live") {
        let current: ReadableStreamDefaultController<string>;
        return new Response(
          new ReadableStream<string>({
            start(controller) {
              current = controller;
              listeners.add(controller);
              controller.enqueue(": connected\n\n");
            },
            cancel() {
              listeners.delete(current);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (pathname === "/api/system.status") return ok({ signedIn: true, api: 1, problems: [] });
      if (pathname === "/api/person.me") return ok({ name: "Owner", csrf: "test" });
      if (pathname === "/api/project.list")
        return ok([{ id: project, name: "Repo", running: 0, asks: 0 }]);
      if (
        pathname === "/api/inbox.list" ||
        pathname === "/api/pipeline.list" ||
        pathname === "/api/run.list"
      )
        return ok({ items: [] });
      if (pathname === "/api/project.trusted_repos.get") return ok({ repos: [] });
      if (pathname === "/api/notification.webhook_list")
        return ok({ addresses: row ? [row] : [], pipelines, standby: false });
      if (request.method === "POST") {
        const { input } = await request.json();
        writes.push({ action: pathname, input });
        if (pathname.endsWith("webhook_save")) row = { ...saved, pipelines: input.pipelines };
        if (pathname.endsWith("webhook_switch") && row) row = { ...row, on: input.on };
        if (pathname.endsWith("webhook_test") && row)
          row = { ...row, last: { at: Date.now(), status: 401 } };
        if (pathname.endsWith("webhook_delete")) row = undefined;
        changed();
        return ok(pathname.endsWith("webhook_save") ? {} : null);
      }
      if (pathname.startsWith("/api/")) return ok([]);
      return new Response(
        Bun.file(join(dist, pathname.startsWith("/assets/") ? pathname : "/index.html")),
      );
    },
  });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(5000);
    await page.goto(new URL(`/projects/${project}`, server.url).href);
    const settings = page.getByRole("region", { name: "When a run ends" });
    await settings.getByRole("button", { name: "Add address" }).click();
    await settings.getByLabel("Name", { exact: true }).fill("Release monitor");
    await settings
      .getByLabel("Web address", { exact: true })
      .fill("https://receiver.example/stream/1234");
    await settings.getByLabel("All pipelines").uncheck();
    await settings.getByLabel("Release", { exact: true }).check();
    for (const ending of ["succeeded", "stopped", "unclear", "Couldn’t check"])
      await settings.getByLabel(ending, { exact: true }).uncheck();
    await settings.getByLabel("Also when a run waits for you").check();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await settings.getByRole("button", { name: "Save address" }).click();
    await settings.getByText(/receiver\.example ···1234/).waitFor();
    expect(writes[0]).toMatchObject({
      input: { pipelines: [pipeline], endings: ["failed"], waits: true },
    });
    expect(await settings.getByLabel("Web address", { exact: true }).count()).toBe(0);
    await settings.getByRole("button", { name: "Edit" }).click();
    pipelines = [{ id: replacement, name: "Replacement" }];
    changed();
    await settings.getByText("Choose a pipeline or select All pipelines.").waitFor();
    const save = settings.getByRole("button", { name: "Save address" });
    expect(await save.isDisabled()).toBe(true);
    await settings.getByLabel("Replacement", { exact: true }).check();
    await Promise.all([
      page.waitForResponse((answer) => answer.url().endsWith("webhook_save")),
      save.click(),
    ]);
    expect(writes[1]).toMatchObject({ input: { id: hook, pipelines: [replacement] } });
    await settings.getByRole("button", { name: "Send a test" }).click();
    await settings.getByText(/Refused: 401/).waitFor();
    await settings.getByRole("button", { name: "Turn off" }).click();
    await settings.getByRole("button", { name: "Turn on" }).waitFor();
    expect(await settings.getByRole("button", { name: "Send a test" }).isDisabled()).toBe(true);
    await settings.getByRole("button", { name: "Delete" }).click();
    await settings.getByText("Add a web address to receive run notifications.").waitFor();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  } finally {
    await browser.close();
    server.stop(true);
  }
});
