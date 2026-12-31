import { expect, test } from "bun:test";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import type { RunLine, StepLine } from "@runvo/api";
import { id } from "@runvo/core";

const project = id<"project">().parse("01900000-0000-7000-8000-000000000100");
const pipeline = id<"pipeline">().parse("01900000-0000-7000-8000-000000000101");
const attempt = id<"attempt">().parse("01900000-0000-7000-8000-000000000102");
const askId = id<"ask">().parse("01900000-0000-7000-8000-000000000103");
const runId = (n: number) => id<"run">().parse(`01900000-0000-7000-8000-00000000020${n}`);

const names: [string, string?][] = [
  ["install"],
  ["build"],
  ["changed"],
  ["correctness", "review"],
  ["security", "review"],
  ["simplicity", "review"],
  ["fix"],
  ["types", "checks"],
  ["services", "checks"],
  ["pull_request"],
];

const steps = (state: (index: number) => Partial<StepLine>): StepLine[] =>
  names.map(([name, group], index) => ({
    name,
    ...(group && { group }),
    state: "waiting",
    ...state(index),
  }));

const line = (n: number, change: Partial<RunLine>): RunLine => ({
  id: runId(n),
  project,
  pipeline,
  name: "Build a feature",
  state: "succeeded",
  startedBy: "Sam",
  begin: Date.now() - 3_600_000,
  end: Date.now() - 1_800_000,
  trust: "trusted",
  progress: steps(() => ({ state: "succeeded" })),
  ...change,
});

test("a running run shows its steps and what its agent does, and a failed one where it broke", async () => {
  const { end: _, ...running } = line(1, {
    title: "GitHub's own tool inside agent steps",
    state: "running",
    begin: Date.now() - 65_000,
    progress: steps((index) =>
      index < 3 || index === 4
        ? { state: "succeeded" }
        : index === 3
          ? {
              state: "running",
              attempt,
              doing: { title: "Read the diff", kind: "tool_call", at: Date.now() - 200_000 },
              begin: Date.now() - 30_000,
            }
          : index === 5
            ? {
                state: "stopped",
                reason: "Stopped by Sam · Key Laptop · 2026-12-31T12:00:00.000Z · Maintenance",
              }
            : {},
    ),
  });
  const { end: _end, ...open } = line(4, { begin: Date.now() - 65_000 });
  const asking: RunLine = {
    ...open,
    title: "release-2026-12",
    state: "waiting",
    progress: steps((index) =>
      index === 0
        ? { state: "succeeded" }
        : index === 1
          ? {
              state: "waiting_input",
              begin: Date.now() - 30_000,
              ask: { id: askId, text: "Publish it?", since: Date.now() - 30_000 },
            }
          : {},
    ),
  };
  const queued: RunLine = {
    ...open,
    id: runId(5),
    title: "GitLab's tool",
    state: "queued",
    waitingFor: { id: runId(1), name: "GitHub's own tool" },
    progress: steps(() => ({})),
  };
  const gaps = line(6, {
    title: "Checks with gaps",
    progress: steps((index) => ({
      state: index === 2 || index === 3 ? "failed" : "succeeded",
      ...((index === 2 || index === 3) && { continuedAnyway: true as const, reason: "No network" }),
      ...(index === 3 && { couldntCheck: true as const }),
    })),
  });
  let runs: RunLine[] = [
    running,
    asking,
    queued,
    line(2, { title: "Memories that the owner approves" }),
    line(3, {
      title: "Skills that every agent step knows",
      state: "failed",
      progress: steps((index) =>
        index === 0
          ? { state: "succeeded" }
          : index === 1
            ? { state: "failed", reason: "exit code 1", words: "main moved." }
            : {},
      ),
    }),
    gaps,
  ];
  const lines = new Map<ReadableStreamDefaultController<string>, string>();
  let number = 0;
  const tell = (event: object) => {
    number++;
    for (const line of lines.keys())
      line.enqueue(`id: ${number}\ndata: ${JSON.stringify({ number, ...event })}\n\n`);
  };
  const out = (value: unknown) => Response.json({ ok: true, value });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch(req) {
      const url = new URL(req.url);
      switch (url.pathname) {
        case "/api/live": {
          let own: ReadableStreamDefaultController<string>;
          const stream = new ReadableStream<string>({
            start(send) {
              own = send;
              lines.set(send, url.searchParams.get("topics") ?? "");
              send.enqueue(`id: ${number}\ndata: \n\n`);
            },
            cancel: () => void lines.delete(own),
          });
          return new Response(stream.pipeThrough(new TextEncoderStream()), {
            headers: { "content-type": "text/event-stream" },
          });
        }
        case "/api/system.status":
          return out({
            version: "0.1.0",
            api: 1,
            needsSetUp: false,
            signedIn: true,
            problems: [],
            recoveryConfirmed: true,
          });
        case "/api/person.me":
          return out({
            id: "01900000-0000-7000-8000-000000000999",
            name: "Sam",
            entry: "app",
            csrf: "fixture",
          });
        case "/api/system.settings":
          return out({ onboardingHidden: true });
        case "/api/project.list":
          return out([{ id: project, name: "Site", running: 1, asks: 0, paused: false }]);
        case "/api/pipeline.list":
          return out({
            items: [
              {
                id: pipeline,
                project,
                name: "Build a feature",
                on: true,
                version: 5,
                lastRun: runs[0],
                images: [],
                savedInputs: [],
              },
            ],
          });
        case "/api/run.list": {
          const { state } = JSON.parse(url.searchParams.get("input") ?? "{}");
          return out({ items: runs.filter((run) => !state || run.state === state) });
        }
        case "/api/inbox.list":
          return out({ items: [] });
        case "/api/project.trusted_repos.get":
          return out({ repos: [] });
      }
      if (url.pathname.startsWith("/api/")) return new Response(null, { status: 404 });
      const file = Bun.file(
        join(
          import.meta.dir,
          "../dist",
          url.pathname.startsWith("/assets/") ? url.pathname : "index.html",
        ),
      );
      return new Response(file, { headers: { "content-type": file.type } });
    },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8000);
    await page.goto(new URL(`/projects/${project}`, server.url).href);
    const now = page.getByRole("region", { name: "Running now" });
    await now.getByText("GitHub's own tool inside agent steps").waitFor();
    await now.getByText("4 of 10 steps done").first().waitFor();
    await now.getByText("✓ build").waitFor();
    await now.getByText("Read the diff").waitFor();
    await now.getByText("no news for 3m").waitFor();
    await now.getByText(/^1m \d+s$/).waitFor();
    await page.getByText("build: “main moved.”").waitFor();
    await page.getByText("1 waiting for you, 1 running, 1 in line").first().waitFor();
    await page
      .getByRole("region", { name: "Waiting for you" })
      .getByRole("button", { name: /^Review: release-2026-12. Publish it/ })
      .waitFor();
    await page
      .getByRole("region", { name: "In line" })
      .getByText("Starts after: GitHub's own tool")
      .waitFor();

    // The agent's next action comes by the live line alone.
    const until = Date.now() + 5000;
    while (![...lines.values()].some((topics) => topics.includes(attempt)) && Date.now() < until)
      await Bun.sleep(20);
    tell({
      is: "activity",
      attempt,
      activity: {
        id: "a",
        kind: "command",
        status: "running",
        title: "bun test packages",
        begin: 0,
      },
    });
    await now.getByText("bun test packages").waitFor();

    // A broken run leads to the step that broke it.
    await page.getByRole("button", { name: "See what build did" }).click();
    await page.waitForURL(/\/runs\/.*step=build/);
    await page.goBack();
    await now.getByText("GitHub's own tool inside agent steps").waitFor();

    const shots = process.env.RUNVO_SHOTS;
    for (const width of [390, 1440, 2560]) {
      await page.setViewportSize({ width, height: 900 });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      if (shots) await page.screenshot({ path: join(shots, `runs-${width}.png`) });
      // The longest badge stays beside the words of its row.
      if (width !== 390)
        await page.waitForFunction(() => {
          const box = (text: string) =>
            [...document.querySelectorAll("span, div")]
              .filter((item) => item.children.length === 0 && item.textContent?.trim() === text)
              .map((item) => item.getBoundingClientRect())
              .find((rect) => rect.width > 0);
          const badge = box("Done, 1 failed, 1 not checked");
          const title = box("Checks with gaps");
          return badge && title && badge.right <= title.left;
        });
      // Only a phone has too little room for the names of the steps.
      const more = now.getByRole("button", { name: "Show steps" });
      expect(await more.isVisible()).toBe(width === 390);
      if (width !== 390) continue;
      await more.click();
      await now
        .getByRole("listitem")
        .filter({ hasText: "pull_request" })
        .getByText("Not yet")
        .waitFor();
      await now.getByText(/^Stopped by Sam · Key Laptop · .*Dec.* · Maintenance$/).waitFor();
      await now.getByRole("button", { name: "Hide steps" }).click();
    }

    await page.goto(new URL("/", server.url).href);
    await now.getByText("GitHub's own tool inside agent steps").waitFor();
    if (shots) await page.screenshot({ path: join(shots, "runs-home.png") });

    runs = [line(1, { title: "GitHub's own tool inside agent steps" }), ...runs.slice(1)];
    tell({ is: "run", run: runs[0] });
    await now.waitFor({ state: "detached" });
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 45_000);
