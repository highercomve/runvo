import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import type { RunView } from "@runvo/api";
import { id } from "@runvo/core";

test("explaining a failed step live and after reload at 390 px", async () => {
  const run = id<"run">().parse("01900000-0000-7000-8000-000000000100");
  const attempt = id<"attempt">().parse("01900000-0000-7000-8000-000000000200");
  const helper = id<"execution">().parse("01900000-0000-7000-8000-000000000300");
  const dist = join(import.meta.dir, "../dist");
  const step = { id: "build", type: "script", image: "alpine", run: "build" };
  let state: RunView["steps"][number]["explain"] = { available: true };
  let retried = false;
  let failureHelp: string | undefined;
  let live: ReadableStreamDefaultController<Uint8Array> | undefined;
  let last = 0;
  let requested: unknown;
  const diff = "--- a/build\n+++ b/build\n@@ -1 +1 @@\n-old\n+new\n";
  const ok = (value: unknown) => Response.json({ ok: true, value });
  const runView = () => ({
    id: run,
    name: "Build",
    title: "#56 Desktop app\u202e",
    state: retried ? "running" : "failed",
    startedBy: "Sam",
    begin: 1000,
    trust: "trusted",
    version: 1,
    compiled: {
      pipeline: { version: 1, name: "Build", steps: [step] },
      steps: [{ step, after: [] }],
    },
    inputs: {},
    basis: "7",
    buttons: [],
    steps: [
      {
        name: "build",
        attempt: retried ? "01900000-0000-7000-8000-000000000201" : attempt,
        state: retried ? "running" : "failed",
        reason: retried ? undefined : "exit code 1",
        words: retried ? undefined : "main moved during the validation.",
        continuedAnyway: false,
        executions: [],
        explain: state,
        failureHelp,
      },
    ],
  });

  const signal = () => {
    const number = ++last;
    live?.enqueue(
      new TextEncoder().encode(
        `id: ${number}\ndata: ${JSON.stringify({ number, is: "run", run: runView() })}\n\n`,
      ),
    );
  };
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
              cancel() {
                live = undefined;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        case "/api/system.status":
          return ok({ version: "0.1.0", api: 1, needsSetUp: false, signedIn: true, problems: [] });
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
          const { input } = await request.json();
          requested = input;
          if (input.button === "stop_explanation") retried = false;
          state =
            input.button === "stop_explanation"
              ? { available: true, latest: { state: "failed", reason: "Stopped." } }
              : { available: false, latest: { state: "running", id: helper } };
          signal();
          return ok(runView());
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
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    await page.goto(`http://127.0.0.1:${server.port}/runs/${run}`, {
      waitUntil: "domcontentloaded",
    });
    const panel = page.getByRole("region", { name: "Failure explanation" });
    const explain = panel.getByRole("button", { name: "Explain this failure" });
    await page.getByRole("heading", { level: 1, name: "#56 Desktop app[U+202E]" }).waitFor();
    await page.getByText("Build · Started by Sam").waitFor();
    await page.getByText("“main moved during the validation.”", { exact: true }).waitFor();
    await page.getByText("exit code 1", { exact: false }).first().waitFor();
    await explain.click();
    await panel.getByText("Explaining this failure…").waitFor();
    expect(requested).toMatchObject({
      id: run,
      failedAttempt: attempt,
      step: "build",
      button: "explain_failure",
    });
    retried = true;
    state = { available: false, latest: { state: "running", id: helper, earlierAttempt: true } };
    signal();
    await panel.getByText("Explaining an earlier attempt…").waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    const stop = panel.getByRole("button", { name: "Stop explanation" });
    await stop.click();
    await panel.getByText("Stopped.", { exact: true }).waitFor();
    expect(requested).toMatchObject({ id: run, explanation: helper, button: "stop_explanation" });

    await explain.click();
    await stop.waitFor();
    const cause = '<img src="x"> https://example.com/fiction';
    state = {
      available: false,
      latest: {
        state: "done",
        answer: {
          cause,
          lines: ["error in build"],
          sure: "low",
          suggestion: { text: "Check the build.", diff },
        },
      },
    };
    signal();
    await panel.getByText(cause, { exact: true }).waitFor();
    await panel
      .getByRole("list", { name: "Quoted log lines" })
      .getByRole("listitem")
      .getByText("error in build", { exact: true })
      .waitFor();
    expect(await panel.locator("a, img").count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await panel.getByRole("button", { name: "Copy diff" }).click();
    await panel.getByText("Diff copied.").waitFor();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(diff);
    const downloading = page.waitForEvent("download");
    await panel.getByRole("button", { name: "Download diff" }).click();
    expect((await downloading).suggestedFilename()).toBe("failure-suggestion.diff");
    await page.reload({ waitUntil: "domcontentloaded" });
    await panel.getByText(cause, { exact: true }).waitFor();
    state = {
      available: false,
      latest: { state: "failed", reason: "The AI gave no useful answer." },
    };
    signal();
    await panel.getByText("The AI gave no useful answer.").waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    await panel.getByText("The AI gave no useful answer.").waitFor();
    state = undefined;
    failureHelp = "The step ran out of time. Check what took so long or give it more time.";
    signal();
    await page.getByText(failureHelp).waitFor();
    expect(await panel.count()).toBe(0);
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 30_000);
