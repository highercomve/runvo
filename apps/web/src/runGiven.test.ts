import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";

for (const width of [360, 1400]) {
  test(`run inputs and step Given at ${width} px`, async () => {
    const run = "01900000-0000-7000-8000-000000000100";
    const attempt = "01900000-0000-7000-8000-000000000200";
    const next = "01900000-0000-7000-8000-000000000201";
    const execution = "01900000-0000-7000-8000-000000000300";
    const project = "01900000-0000-7000-8000-000000000400";
    const pipeline = "01900000-0000-7000-8000-000000000500";
    const dist = join(import.meta.dir, "../dist");
    const task = `<img src="x">\u202e\n${"a".repeat(4090)}\nLast input line`;
    const prompt = `# Read this\n\n${task}\nLast prompt line`;
    const steps = [
      { id: "review", type: "agent", pick_from: "building" },
      { id: "build", type: "script", image: "alpine", run: "build" },
    ];
    let retried = false;
    let waiting = false;
    const presses: unknown[] = [];
    let live: ReadableStreamDefaultController<Uint8Array> | undefined;
    const given: unknown[] = [];
    const runView = () => ({
      id: run,
      pipeline,
      project,
      name: "Build",
      state: "running",
      startedBy: "Sam",
      begin: 1000,
      trust: "trusted",
      version: 4,
      compiled: {
        pipeline: { version: 1, name: "Build", steps },
        steps: steps.map((step) => ({ step, after: [] })),
      },
      inputs: { branch: "main", task },
      repo: "https://example.com/work/repo",
      ref: "main",
      commit: "abcdef",
      basis: retried ? "8" : "7",
      buttons: waiting ? [{ name: "try_now", step: "review", runsAgain: [] }] : [],
      steps: [
        {
          name: "review",
          attempt: retried ? next : attempt,
          state: waiting ? "waiting_input" : retried ? "starting" : "running",
          continuedAnyway: false,
          executions: [execution],
          ...(waiting
            ? {
                modelPick: { reasons: ["Codex (gpt): 95% used, left out"] },
                reason: "Waiting for the next usage reset.",
                quotaUntil: Date.now() + 3_600_000,
              }
            : {
                modelPick: {
                  choice: { agent: "claude", model: "sonnet", effort: "low" },
                  reasons: ["Claude (sonnet, low): 42% used"],
                },
              }),
          ...(!retried && { currentExecution: execution }),
        },
        {
          name: "build",
          state: "skipped",
          reason: "Build was skipped by its condition.",
          continuedAnyway: false,
          executions: [],
        },
      ],
    });
    const ok = (value: unknown) => Response.json({ ok: true, value });
    const browser = await chromium.launch();
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url);
        switch (url.pathname) {
          case "/api/live":
            return new Response(
              new ReadableStream({
                start(controller) {
                  live = controller;
                  controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          case "/api/system.status":
            return ok({
              version: "0.1.0",
              api: 1,
              needsSetUp: false,
              signedIn: true,
              problems: [],
            });
          case "/api/person.me":
            return ok({
              id: "01900000-0000-7000-8000-000000000999",
              name: "Sam",
              entry: "web",
              csrf: "csrf",
            });
          case "/api/run.get":
            return ok(runView());
          case "/api/run.press": {
            presses.push((await request.json()).input);
            waiting = false;
            live?.enqueue(
              new TextEncoder().encode(
                `id: 3\ndata: ${JSON.stringify({ number: 3, is: "run", run: runView() })}\n\n`,
              ),
            );
            return ok(runView());
          }
          case "/api/run.given": {
            const input: unknown = JSON.parse(url.searchParams.get("input") ?? "{}");
            given.push(input);
            if (input && typeof input === "object" && "step" in input)
              return ok({
                type: "script",
                image: "alpine",
                command: "build",
                env: ["BRANCH"],
                secrets: ["HIDDEN"],
              });
            const second =
              input && typeof input === "object" && "attempt" in input && input.attempt === next;
            return ok({
              type: "agent",
              agent: "claude",
              model: "sonnet",
              effort: "low",
              actualModel: "sonnet-4",
              pickReasons: [
                "Claude (sonnet, low): 42% used. Picked because it was the only available choice in the best available level.",
                "Codex (gpt): 95% used. Left out because it reached the 90% usage limit.",
                "Gemini (flash): 2% used. Left out because a higher level had an available choice.",
              ],
              saved: { name: "reviewer", version: 2 },
              timeout: "5m",
              callLimit: 20,
              text: second
                ? { state: "removed" }
                : {
                    state: "recorded",
                    prompt,
                    messages: [{ id: "answer", kind: "answer", text: "Yes, go on." }],
                  },
            });
          }
          case "/api/run.log":
            return ok({
              lines: [
                { at: 1000, stream: "out", text: "Output from the previous attempt", position: 0 },
              ],
              next: 1,
              over: true,
            });
          case "/api/run.files":
            return ok([]);
          default:
            if (url.pathname.startsWith("/api/")) return ok({ items: [] });
            if (url.pathname.startsWith("/assets/"))
              return new Response(Bun.file(join(dist, url.pathname)));
            return new Response(Bun.file(join(dist, "index.html")));
        }
      },
    });
    try {
      const page = await browser.newPage({
        viewport: { width, height: 840 },
        permissions: ["clipboard-read", "clipboard-write"],
      });
      await page.goto(`http://127.0.0.1:${server.port}/runs/${run}?step=review`, {
        waitUntil: "domcontentloaded",
      });
      const summary = page.locator("summary").filter({ hasText: "Started with" });
      await summary.waitFor({ timeout: 3000 });
      expect(await summary.innerText()).toContain("2 inputs");
      expect(await summary.innerText()).toContain("branch main");
      expect(await summary.evaluate((el) => el.closest("details")?.open)).toBe(false);
      expect(given).toEqual([]);
      await summary.click();
      const card = page.locator("details").filter({ has: summary });
      await card.getByRole("link", { name: /version 4/i }).waitFor();
      await card.getByText("abcdef", { exact: true }).waitFor();
      await card.getByRole("button", { name: "Show all task" }).click();
      expect(
        await card.locator("pre").filter({ hasText: "Last input line" }).textContent(),
      ).toContain("Last input line");
      await card.getByRole("button", { name: "Copy task" }).click();
      await card.getByText("Copied.").waitFor();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(task);

      expect(await page.getByText("Claude (sonnet, low): 42% used", { exact: true }).count()).toBe(
        0,
      );
      await page.getByRole("tab", { name: "Raw log" }).click();
      await page
        .getByRole("tabpanel", { name: "Raw log" })
        .getByText("Output from the previous attempt")
        .waitFor();
      const activity = page.getByRole("tab", { name: "Activity" });
      await activity.focus();
      await activity.press("End");
      const panel = page.getByRole("tabpanel", { name: "Given" });
      await panel.getByText("sonnet-4", { exact: true }).waitFor();
      expect(given).toEqual([{ id: run, attempt }]);
      await panel.getByText("reviewer · version 2").waitFor();
      await panel.getByText(/Picked because it was the only available choice/).waitFor();
      await panel
        .getByText("Codex (gpt): 95% used. Left out because it reached the 90% usage limit.")
        .waitFor();
      await panel.getByText(/Left out because a higher level/).waitFor();
      await panel.getByText("Yes, go on.").waitFor();
      await panel.getByRole("button", { name: "Show all Prompt" }).click();
      expect(
        await panel.locator("pre").filter({ hasText: "Last prompt line" }).textContent(),
      ).toContain("[U+202E]");
      expect(
        await panel.locator("pre").filter({ hasText: "Last prompt line" }).textContent(),
      ).toContain("Last prompt line");
      expect(await panel.locator("a, img, h1").count()).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );

      retried = true;
      live?.enqueue(
        new TextEncoder().encode(
          `id: 1\ndata: ${JSON.stringify({ number: 1, is: "run", run: runView() })}\n\n`,
        ),
      );
      await panel.getByText("The text was removed after 14 days").waitFor();
      expect(given.at(-1)).toEqual({ id: run, attempt: next });
      await page.getByRole("tab", { name: "Raw log" }).click();
      await page
        .getByRole("tabpanel", { name: "Raw log" })
        .getByText("This step has not started yet.")
        .waitFor({ timeout: 3000 });
      waiting = true;
      live?.enqueue(
        new TextEncoder().encode(
          `id: 2\ndata: ${JSON.stringify({ number: 2, is: "run", run: runView() })}\n\n`,
        ),
      );
      await page.getByText(/Checks usage again at/).waitFor({ timeout: 3000 });
      expect(await page.getByText("Codex (gpt): 95% used, left out", { exact: true }).count()).toBe(
        0,
      );
      const retry = page.getByRole("button", { name: "Try again", exact: true });
      await retry.click();
      await retry.waitFor({ state: "hidden", timeout: 3000 });
      expect(presses).toEqual([{ id: run, button: "try_now", step: "review", basis: "8" }]);
      await page.goto(`http://127.0.0.1:${server.port}/runs/${run}?step=build`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByText("Build was skipped by its condition.").waitFor();
      expect(await page.getByText("This step ended without output.").count()).toBe(0);
      await page.getByRole("tab", { name: "Given" }).click();
      await panel.getByText("BRANCH", { exact: true }).waitFor();
      await panel.getByText("HIDDEN", { exact: true }).waitFor();
    } finally {
      await browser.close();
      server.stop(true);
    }
  }, 20_000);
}

for (const width of [360, 1400]) {
  test(`change models from the keyboard and read both attempts at ${width} px`, async () => {
    const run = "01900000-0000-7000-8000-000000000100";
    const before = "01900000-0000-7000-8000-000000000200";
    const after = "01900000-0000-7000-8000-000000000201";
    const project = "01900000-0000-7000-8000-000000000400";
    const pipeline = "01900000-0000-7000-8000-000000000500";
    const model = { agent: "codex", model: "gpt" };
    const step = { id: "review", type: "agent", pick_from: "building" };
    const dist = join(import.meta.dir, "../dist");
    const sent: unknown[] = [];
    const asked: unknown[] = [];
    let switched = false;
    let started = false;
    let live: ReadableStreamDefaultController<Uint8Array> | undefined;
    const snapshot = () => ({
      id: run,
      pipeline,
      project,
      name: "Review",
      state: switched ? "running" : "waiting",
      startedBy: "Sam",
      begin: 1,
      version: 1,
      trust: "trusted",
      compiled: {
        pipeline: { name: "Review", version: 1, steps: [step] },
        steps: [{ step, after: [] }],
      },
      inputs: {},
      basis: switched ? "2" : "1",
      buttons: switched
        ? []
        : [
            { name: "try_now", step: step.id, runsAgain: [] },
            { name: "next_model", step: step.id, runsAgain: [], models: [model] },
          ],
      steps: [
        {
          name: step.id,
          attempt: switched ? after : before,
          state: switched ? "running" : "waiting_input",
          continuedAnyway: false,
          executions: [],
          ...(switched
            ? { quotaChanges: [{ attempt: before, from: "Opus", to: "gpt", started, files: true }] }
            : { quotaUntil: Date.now() + 3_600_000 }),
        },
      ],
    });
    const ok = (value: unknown) => Response.json({ ok: true, value });
    const browser = await chromium.launch();
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const url = new URL(request.url);
        switch (url.pathname) {
          case "/api/live":
            return new Response(
              new ReadableStream({
                start(controller) {
                  live = controller;
                  controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          case "/api/system.status":
            return ok({
              version: "0.1.0",
              api: 1,
              needsSetUp: false,
              signedIn: true,
              problems: [],
            });
          case "/api/person.me":
            return ok({
              id: "01900000-0000-7000-8000-000000000999",
              name: "Sam",
              entry: "web",
              csrf: "csrf",
            });
          case "/api/run.get":
            return ok(snapshot());
          case "/api/run.press":
            sent.push((await request.json()).input);
            switched = true;
            live?.enqueue(
              new TextEncoder().encode(
                `id: 2\ndata: ${JSON.stringify({ number: 2, is: "run", run: snapshot() })}\n\n`,
              ),
            );
            return ok(snapshot());
          case "/api/run.given": {
            const input = JSON.parse(url.searchParams.get("input") ?? "{}");
            asked.push(input);
            return ok(
              input.attempt === before
                ? {
                    type: "agent",
                    agent: "claude",
                    model: "opus",
                    timeout: "2h",
                    callLimit: 500,
                    text: { state: "recorded", prompt: "Old prompt", messages: [] },
                  }
                : {
                    type: "agent",
                    agent: "codex",
                    model: "gpt",
                    timeout: "2h",
                    callLimit: 500,
                    pickReasons: ["Opus reached its usage limit.", "GPT was picked by the owner."],
                    text: { state: "recorded", prompt: "Work on this step", messages: [] },
                  },
            );
          }
          case "/api/run.files":
            return ok([]);
          default:
            if (url.pathname.startsWith("/api/")) return ok({ items: [] });
            if (url.pathname.startsWith("/assets/"))
              return new Response(Bun.file(join(dist, url.pathname)));
            return new Response(Bun.file(join(dist, "index.html")));
        }
      },
    });
    try {
      const page = await browser.newPage({ viewport: { width, height: 840 } });
      await page.goto(`http://127.0.0.1:${server.port}/runs/${run}?step=review`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByRole("button", { name: "Try again" }).waitFor({ timeout: 3000 });
      await page.getByRole("button", { name: "Go on with another model" }).press("Enter");
      await page
        .getByText("The step starts again on clean files and may repeat earlier work.")
        .waitFor({ timeout: 3000 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const next = page.getByRole("button", { name: /Go on with gpt.*on clean files/ });
      await next.press("Enter");
      await page
        .getByText(
          "Opus reached its usage limit. gpt was selected for a new attempt on clean files.",
        )
        .waitFor({ timeout: 3000 });
      started = true;
      live?.enqueue(
        new TextEncoder().encode(
          `id: 3\ndata: ${JSON.stringify({ number: 3, is: "run", run: snapshot() })}\n\n`,
        ),
      );
      await page
        .getByText("Opus reached its usage limit. gpt went on in a new attempt on clean files.")
        .waitFor({ timeout: 3000 });
      expect(sent).toEqual([
        { id: run, step: "review", basis: "1", button: "next_model", nextModel: model },
      ]);
      await page.getByRole("tab", { name: "Activity" }).press("End");
      await page.getByText("GPT was picked by the owner.").waitFor({ timeout: 3000 });
      await page.getByLabel("Read an attempt").press("ArrowDown");
      await page.getByText("Old prompt", { exact: true }).waitFor({ timeout: 3000 });
      expect(
        await page
          .getByRole("link", { name: "Download this attempt’s workspace" })
          .getAttribute("href"),
      ).toBe(`/api/workspace/${run}/${before}`);
      expect(asked).toEqual([
        { id: run, attempt: after },
        { id: run, attempt: before },
      ]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  }, 15_000);
}
