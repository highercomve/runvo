import { setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import type { RunView } from "@runvo/api";
import { id, pipelineText } from "@runvo/core";

setDefaultTimeout(30_000);

const dist = join(import.meta.dir, "../dist");
const uuid = (n: string) => `01900000-0000-7000-8000-00000000000${n}`;
const project = id<"project">().parse(uuid("1"));
const pipeline = id<"pipeline">().parse(uuid("2"));
const run = id<"run">().parse(uuid("3"));
const user = uuid("4");

const yaml = `version: 1
name: Check a change
steps:
  - id: checks
    parallel:
      - id: rules
        type: script
        image: alpine:3
        run: ./rules.sh
      - id: types
        type: script
        image: alpine:3
        run: ./types.sh
`;

function fixture(presses?: unknown[], change?: (run: RunView) => void) {
  const source = pipelineText.read(
    yaml.replace("    parallel:", "    fix: { agent: codex }\n    parallel:"),
  );
  if (!source.ok) throw new Error("Invalid test YAML");
  const compiled = pipelineText.compile(source.value);
  if (!compiled.ok) throw new Error("Could not compile test YAML");
  const result: RunView = {
    id: run,
    project,
    pipeline,
    version: 1,
    name: source.value.name,
    state: "succeeded",
    trust: "trusted",
    startedBy: "Sam",
    begin: 0,
    end: 10,
    basis: "basis",
    buttons: presses
      ? [
          {
            name: "fix_failure",
            step: "rules",
            runsAgain: ["rules", "types"],
            warning: "types uses network and may do something outside this run twice.",
          },
        ]
      : [],
    progress: [],
    compiled: compiled.value,
    inputs: {},
    steps: compiled.value.steps.map(({ step }) => ({
      name: step.id,
      executions: [],
      ...(step.id === "rules" && { currentExecution: id<"execution">().parse(uuid("5")) }),
      continuedAnyway: step.id === "rules",
      state:
        step.id === "rules"
          ? "failed"
          : ["checks-fix-2", "rules-3", "types-3", "checks-result"].includes(step.id)
            ? "skipped"
            : "succeeded",
      ...(presses &&
        step.id === "rules" && {
          attempt: id<"attempt">().parse(uuid("5")),
          explain: { available: true },
          repairDefault: { agent: "codex", model: "model" },
        }),
      ...(step.id === "checks-fix-1" && { fix: { fixed: true, why: "Repaired the parser." } }),
    })),
  };
  change?.(result);
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const ok = (value: unknown) => Response.json({ ok: true, value });
      switch (path) {
        case "/api/live":
          return new Response(
            new ReadableStream({
              start: (stream) => stream.enqueue(new TextEncoder().encode(": open\n\n")),
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        case "/api/system.status":
          return ok({ version: "1", api: 1, needsSetUp: false, signedIn: true, problems: [] });
        case "/api/person.me":
          return ok({ name: "Sam", id: user, entry: "app", csrf: "fixture" });
        case "/api/pipeline.get":
          return ok({
            id: pipeline,
            project,
            name: result.name,
            version: 1,
            on: true,
            yaml,
            images: [],
            savedInputs: [],
          });
        case "/api/pipeline.check":
          return ok({ problems: [] });
        case "/api/agent.list":
          return ok([
            { id: "codex", agent: "codex", name: "Codex", login: "login", state: "ready" },
          ]);
        case "/api/agent.choices":
          return ok({ models: [{ id: "model", name: "Model", efforts: ["medium"] }] });
        case "/api/project.list":
          return ok([{ id: project, name: "Checks", paused: false, running: 0, asks: 0 }]);
        case "/api/inbox.list":
          return ok({ items: [] });
        case "/api/run.log":
          return ok({
            lines: Array.from({ length: 100 }, (_, position) => ({
              at: 0,
              stream: "err",
              text: `Line ${position + 1}.`,
              position,
            })),
            next: 100,
            over: true,
          });
        case "/api/run.press":
          presses?.push(await request.json());
          return ok({ ...result, state: "running" });
        case "/api/run.get":
          return ok(result);
        default:
          if (path.startsWith("/api/")) return ok([]);
          return new Response(Bun.file(join(dist, path.includes(".") ? path : "index.html")));
      }
    },
  });
}

const browserAvailable = await chromium.launch().then(
  async (browser) => {
    await browser.close();
    return true;
  },
  () => false,
);

for (const width of [360, 1400]) {
  test.skipIf(!browserAvailable)(
    `fix rounds on the editor and run pages at ${width}px`,
    async () => {
      const server = fixture();
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width, height: 1200 } });
        page.setDefaultTimeout(4500);
        const fits = async () =>
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        await page.goto(
          new URL(`/projects/${project}/pipelines/${pipeline}/edit`, server.url).href,
        );
        await page.getByRole("button", { name: "checks", exact: true }).click();
        await page.getByText("Repair failed checks", { exact: true }).click();
        await page.getByRole("checkbox", { name: "Let an AI fix a failure" }).check();
        await page.getByLabel("Agent", { exact: true }).selectOption("codex");
        await page.getByLabel("Model", { exact: true }).selectOption("model");
        await page.getByLabel("Effort", { exact: true }).selectOption("medium");
        await page.getByLabel("Rounds", { exact: true }).fill("3");
        await page.getByLabel("Extra instructions").fill("Keep the checks.");
        await expect(page.getByText("Fix 3 · Checks, fourth time")).toBeVisible();
        await fits();
        await page.getByRole("button", { name: "YAML", exact: true }).click();
        const written = await page.getByRole("textbox", { name: "Pipeline YAML" }).inputValue();
        const parsed = pipelineText.read(written);
        expect(parsed).toMatchObject({
          ok: true,
          value: {
            steps: [
              {
                fix: {
                  agent: "codex",
                  model: "model",
                  effort: "medium",
                  rounds: 3,
                  prompt: "Keep the checks.",
                },
              },
            ],
          },
        });

        await page.goto(new URL(`/runs/${run}`, server.url).href);
        const steps = page.getByRole("region", { name: "Steps" });
        await expect(steps.getByText("Fix 1", { exact: true })).toBeVisible();
        await expect(steps.getByText("Checks, second time", { exact: true })).toBeVisible();
        await expect(steps.getByText("Repaired the parser.", { exact: true })).toBeVisible();
        await expect(steps.getByText("No fix needed", { exact: true })).toHaveCount(1);
        await expect(steps.getByText("Fix 2", { exact: true })).toHaveCount(0);
        await fits();
        const log = page.getByRole("log");
        await expect(log.getByText("Line 100.", { exact: true })).toBeVisible();
        await log.evaluate((box) => {
          box.scrollTop = 0;
        });
        await expect(log.getByText("Line 1.", { exact: true })).toBeVisible();
        // A tall window shows more lines than the empty box had room for.
        const last = Math.floor((await log.evaluate((box) => box.clientHeight)) / 20) - 1;
        await expect(log.getByText(`Line ${last}.`, { exact: true })).toBeVisible();
      } finally {
        server.stop(true);
        await browser.close();
      }
    },
  );
}

for (const width of [360, 1400]) {
  test.skipIf(!browserAvailable)(
    `the Fix this failure dialog fits and sends the owner's choices at ${width}px`,
    async () => {
      const presses: unknown[] = [];
      const server = fixture(presses);
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width, height: 920 } });
        page.setDefaultTimeout(5000);
        await page.goto(new URL(`/runs/${run}?step=rules`, server.url).href);
        await expect(page.getByRole("button", { name: "Explain this failure" })).toBeVisible();
        await page.getByRole("button", { name: "Fix this failure", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Fix this failure" });
        await expect(dialog.getByText("rules (in checks)", { exact: true })).toBeVisible();
        await expect(dialog.getByText("types (in checks)", { exact: true })).toBeVisible();
        await expect(
          dialog.getByText("types uses network and may do something outside this run twice."),
        ).toBeVisible();
        await expect(dialog.getByRole("combobox", { name: "Agent", exact: true })).toHaveValue(
          "codex",
        );
        await expect(dialog.getByRole("combobox", { name: "Model", exact: true })).toHaveValue(
          "model",
        );
        await dialog.getByRole("combobox", { name: "Effort", exact: true }).selectOption("medium");
        await dialog.getByLabel("Note for the agent (optional)").fill("Keep every check.");
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        await dialog.getByRole("button", { name: "Start fix" }).click();
        await expect(dialog).toHaveCount(0);
        expect(presses).toMatchObject([
          {
            input: {
              id: run,
              step: "rules",
              basis: "basis",
              button: "fix_failure",
              repair: {
                agent: "codex",
                model: "model",
                effort: "medium",
                note: "Keep every check.",
              },
            },
          },
        ]);
      } finally {
        server.stop(true);
        await browser.close();
      }
    },
  );
}

test.skipIf(!browserAvailable)(
  "the run page shows an unavailable check and when it will retry",
  async () => {
    const server = fixture(undefined, (view) => {
      view.state = "running";
      const check = view.steps.find(({ name }) => name === "rules");
      if (!check) throw new Error("Missing the check");
      check.state = "waiting";
      check.couldntCheck = true;
      check.reason = "Chromium is missing.";
      check.retryAt = 60_000;
    });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(new URL(`/runs/${run}?step=rules`, server.url).href);
      await expect(page.getByText("Couldn’t check", { exact: true }).first()).toBeVisible();
      await expect(page.getByText("Chromium is missing.", { exact: false }).first()).toBeVisible();
      await expect(page.getByText(/Tries again at/)).toBeVisible();
    } finally {
      server.stop(true);
      await browser.close();
    }
  },
);

test.skipIf(!browserAvailable)(
  "an unavailable parallel group has the unavailable badge",
  async () => {
    const server = fixture(undefined, (view) => {
      view.state = "failed";
      view.ending = "couldnt_check";
      view.groups = { checks: { state: "failed", couldntCheck: true } };
      const rules = view.steps.find(({ name }) => name === "rules");
      if (!rules) throw Error("Missing check.");
      rules.couldntCheck = true;
      rules.continuedAnyway = false;
    });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(new URL(`/runs/${run}?step=rules`, server.url).href);
      const group = page.getByText("parallel · 2", { exact: true }).locator("../..");
      await expect(group.getByText("Couldn’t check", { exact: true })).toBeVisible();
    } finally {
      server.stop(true);
      await browser.close();
    }
  },
);

test.skipIf(!browserAvailable)(
  "on a small phone the badges of an unavailable optional check leave its name in view",
  async () => {
    const server = fixture(undefined, (view) => {
      for (const step of view.steps) {
        step.state = "failed";
        step.couldntCheck = true;
        step.continuedAnyway = true;
      }
    });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 320, height: 700 } });
      await page.goto(new URL(`/runs/${run}`, server.url).href);
      const badges = page.getByText("Continued anyway", { exact: true });
      await badges.first().waitFor();
      const cut = await page.evaluate(
        () =>
          [...document.querySelectorAll("button[aria-pressed]")]
            .filter((card) => card.textContent?.includes("Continued anyway"))
            .filter((card) => {
              const name = card.querySelector(".font-semibold")?.getBoundingClientRect();
              return card.scrollWidth > card.clientWidth || !name || name.width < 60;
            }).length,
      );
      expect(cut).toBe(0);
    } finally {
      server.stop(true);
      await browser.close();
    }
  },
);
