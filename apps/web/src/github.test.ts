import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import type { TriggerView } from "@runvo/api";

const project = "01900000-0000-7000-8000-000000000001";
const pipeline = "01900000-0000-7000-8000-000000000002";
const trigger = "01900000-0000-7000-8000-000000000003";
const run = "01900000-0000-7000-8000-000000000004";
const address = `https://runvo-hooks.example.ts.net/hooks/${trigger}`;

const yaml = `version: 1
name: GitHub build
inputs:
  pull_request: {type: number, required: true}
steps:
  - id: build
    type: script
    image: alpine:3
    run: echo build
`;

test("GitHub setup and delivery history fit phone and wide layouts", async () => {
  const example = crypto.randomUUID();
  let settings: Record<string, unknown> | undefined;
  let connected = false;
  let released = false;
  const recoveredAt = Date.UTC(2026, 11, 20, 19, 16);
  let sequence = 0;
  const gap = { from: Date.UTC(2026, 11, 20), to: Date.UTC(2026, 11, 21) };
  let recovery: TriggerView["recovery"];
  const listeners = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/live") {
        let listener: ReadableStreamDefaultController<Uint8Array>;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              listener = controller;
              listeners.add(controller);
              controller.enqueue(encoder.encode(": ready\n\n"));
            },
            cancel() {
              listeners.delete(listener);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      const ok = (value: unknown) => Response.json({ ok: true, value });
      const kind = () => JSON.parse(url.searchParams.get("input") ?? "{}").kind;
      const announce = () => {
        sequence++;
        for (const listener of listeners)
          listener.enqueue(
            encoder.encode(
              `id: ${sequence}\ndata: ${JSON.stringify({ number: sequence, is: "changed", what: "triggers" })}\n\n`,
            ),
          );
      };
      switch (url.pathname) {
        case "/api/system.status":
          return ok({ version: "0.1.0", api: 1, needsSetUp: false, signedIn: true, problems: [] });
        case "/api/person.me":
          return ok({ id: project, name: "Owner", entry: "app", csrf: "csrf" });
        case "/api/project.list":
          return ok([{ id: project, name: "Project", paused: false, running: 0, asks: 0 }]);
        case "/api/pipeline.get":
          return ok({
            id: pipeline,
            project,
            name: "GitHub build",
            on: true,
            version: 1,
            yaml,
            images: [],
            savedInputs: [],
          });
        case "/api/pipeline.check":
          return ok({ problems: [] });
        case "/api/connection.list":
          return ok([
            { id: trigger, name: "GitHub token", kind: "github", state: "works", usedBy: [] },
          ]);
        case "/api/trigger.save": {
          const body: { input: { settings: Record<string, unknown> } } = await request.json();
          const { rotate: _rotate, ...saved } = body.input.settings;
          settings = saved;
          return ok({
            id: trigger,
            pipeline,
            kind: "github",
            on: true,
            settings,
            credential: example,
          });
        }
        case "/api/trigger.check": {
          const body: { input: { id: string } } = await request.json();
          if (body.input.id !== trigger) return new Response(null, { status: 400 });
          recovery = { lastAt: gap.to, fetched: 2, gap };
          return ok({ id: trigger, pipeline, kind: "github", on: true, settings, recovery });
        }
        case "/api/trigger.ack_gap": {
          const body: { input: { id: string; from: number; to: number } } = await request.json();
          if (
            body.input.id !== trigger ||
            body.input.from !== gap.from ||
            body.input.to !== gap.to ||
            !recovery
          )
            return new Response(null, { status: 400 });
          recovery = { ...recovery, gap: undefined };
          announce();
          return ok(null);
        }
        case "/api/trigger.list":
          return ok({
            items:
              kind() !== "github" || !settings
                ? []
                : [
                    {
                      id: trigger,
                      pipeline,
                      kind: "github",
                      on: true,
                      address: connected ? address : undefined,
                      settings,
                      connected,
                      recovery,
                      calls: [
                        {
                          id: "started",
                          at: Date.now(),
                          event: "Pull request opened",
                          state: "started",
                          run,
                        },
                        {
                          id: "held",
                          at: Date.now(),
                          event: "Pull request updated",
                          state: "held",
                          reason: "This pull request is from a fork.",
                        },
                      ],
                    },
                  ],
          });
        case "/api/start.held": {
          const input: { recovered?: boolean } = JSON.parse(url.searchParams.get("input") ?? "{}");
          return ok({
            items:
              input.recovered && !released
                ? [
                    {
                      id: "recovered",
                      trigger,
                      at: gap.to,
                      about: "This arrived while Runvo was away. Start it?",
                      recoveredAt,
                      canStart: true,
                      event: "Pull request opened",
                    },
                  ]
                : [],
          });
        }
        case "/api/start.release": {
          const body: { input: { ids: string[]; start: boolean } } = await request.json();
          released = body.input.start && body.input.ids[0] === "recovered";
          announce();
          return ok(null);
        }
        case "/api/inbox.list":
        case "/api/knowledge.search":
        case "/api/pipeline.proposals":
          return ok({ items: [] });
        default: {
          if (url.pathname.startsWith("/api")) return ok({});
          const name = !url.pathname.includes(".") ? "index.html" : url.pathname;
          return new Response(Bun.file(join(import.meta.dir, "../dist", name)));
        }
      }
    },
  });
  const browser = await chromium.launch();
  try {
    for (const width of [360, 1400]) {
      settings = undefined;
      connected = false;
      released = false;
      recovery = undefined;
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        timezoneId: "America/New_York",
      });
      await page.clock.install({ time: recoveredAt + 2 * 3_600_000 });
      const url = `http://127.0.0.1:${server.port}/projects/${project}/pipelines/${pipeline}`;
      await page.goto(url, { waitUntil: "domcontentloaded" });
      const section = page.getByRole("region", { name: "GitHub" });
      await section.getByRole("button", { name: "Add GitHub trigger" }).click();
      await section.getByLabel("Name", { exact: true }).fill("Pull request build");
      await section.getByLabel("Repository", { exact: true }).fill("team/repo");
      await section.getByLabel("GitHub connection").selectOption("GitHub token");
      await section.getByLabel("pull_request").selectOption("pr.number");
      await section.getByLabel("Never hold based on age").check({ timeout: 2000 });
      await section.getByLabel("Author IDs").fill("alice, 2");
      await section.getByRole("button", { name: "Save GitHub trigger" }).click();
      await section
        .getByRole("alert")
        .getByText("Enter positive numeric GitHub account IDs", { exact: false })
        .waitFor();
      expect(settings).toBeUndefined();
      await section.getByLabel("Author IDs").fill("");
      await section.getByRole("button", { name: "Save GitHub trigger" }).click();
      const setup = section.getByRole("status");
      await setup.getByText("Copy this secret now.", { exact: false }).waitFor();
      expect(await setup.locator("strong").allTextContents()).toEqual([
        "Payload URL",
        "Content type",
        "Secret",
        "SSL verification",
        "Events",
        "Active",
      ]);
      expect(settings).toMatchObject({
        holdAfterMinutes: "never",
        repository: "team/repo",
        paths: { pull_request: "pr.number" },
        filter: { kinds: ["pr"], actions: ["opened", "updated"] },
      });
      expect(await section.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      await setup.getByText("Waiting for GitHub’s connection test.").waitFor();
      connected = true;
      sequence++;
      for (const listener of listeners)
        listener.enqueue(
          encoder.encode(
            `id: ${sequence}\ndata: ${JSON.stringify({ number: sequence, is: "changed", what: "triggers" })}\n\n`,
          ),
        );
      await setup.getByText("Connected", { exact: true }).waitFor();
      await setup.getByText(address, { exact: true }).waitFor();
      await setup.getByRole("button", { name: "Done" }).click();
      await page.reload({ waitUntil: "domcontentloaded" });
      await section.getByText("Pull request opened", { exact: true }).waitFor();
      await section.getByText("This pull request is from a fork.").waitFor();
      await section.getByText("Connected · team/repo").waitFor();
      expect(await section.getByRole("status").count()).toBe(0);
      await section.getByRole("button", { name: "Check now" }).click();
      await section.getByText("Messages fetched: 2.", { exact: false }).waitFor();
      await section.getByText("Messages may be missing from", { exact: false }).waitFor();
      await section.getByRole("button", { name: "I know" }).click();
      await section.getByRole("button", { name: "I know" }).waitFor({ state: "detached" });
      expect(await section.getByRole("button", { name: "Start held call" }).count()).toBe(0);
      expect(await section.getByRole("link", { name: "View run" }).getAttribute("href")).toBe(
        `/runs/${run}`,
      );
      const nextCheckAt = gap.to + 60_000;
      recovery = {
        lastAt: nextCheckAt,
        fetched: 3,
        missing: { since: gap.from },
        fetchedOnly: { since: recoveredAt, count: 3 },
      };
      await page.clock.fastForward(31_000);
      const checkedTime = await page.evaluate((at) => new Date(at).toLocaleString(), nextCheckAt);
      await section
        .getByText(`Last checked ${checkedTime}.`, { exact: false })
        .waitFor({ timeout: 3000 });
      const missingSince = await page.evaluate((at) => new Date(at).toLocaleString(), gap.from);
      await section
        .getByText(`Webhook messages have been missing since ${missingSince}.`, { exact: true })
        .waitFor();
      await section
        .getByText(
          "GitHub couldn't deliver 3 messages since 14:16. Runvo fetched them. Check the public address.",
          { exact: true },
        )
        .waitFor({ timeout: 3000 });
      recovery = {
        lastAt: nextCheckAt,
        fetched: 2,
        fetchedOnly: { since: recoveredAt, count: 1, rejected: true },
      };
      await page.clock.fastForward(24 * 3_600_000);
      await section
        .getByText(
          "GitHub couldn't deliver 1 message since Dec 20, 14:16. Runvo fetched it. Check the webhook URL and secret.",
          { exact: true },
        )
        .waitFor({ timeout: 3000 });
      await page.goto(`http://127.0.0.1:${server.port}/inbox`, { waitUntil: "domcontentloaded" });
      const recovered = page.getByRole("region", { name: "Recovered messages" });
      const localTime = await page.evaluate((at) => new Date(at).toLocaleString(), recoveredAt);
      await recovered
        .getByText(`This is from ${localTime}, while Runvo was away. Start it?`)
        .waitFor({ timeout: 3000 });
      await recovered.getByRole("button", { name: "Start it" }).click();
      await recovered.waitFor({ state: "detached" });
      expect(released).toBe(true);
      await page.close();
    }
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 20_000);
