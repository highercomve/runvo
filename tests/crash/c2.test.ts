import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { copyFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { RunId } from "@runvo/core";
import { closeOpenLabs, docker, HELPER, Lab, until, value } from "./lab";
import { WebLab, waitForRelease } from "./web-lab";

afterAll(closeOpenLabs, 45_000);

const step = (id: string, script: string, fields = "") =>
  `  - id: ${id}\n    type: script\n    image: ${HELPER}\n    network: []\n${fields}    run: ${JSON.stringify(script)}\n`;

const group = (id: string, fields: string, ...steps: string[]) =>
  `  - id: ${id}\n${fields}    parallel:\n${steps.join("").replace(/^ +/gm, (space) => `${space}    `)}`;

async function withWeb(work: (lab: WebLab) => Promise<void>) {
  const lab = new WebLab();
  try {
    await lab.prepare();
    await lab.server();
    await work(lab);
  } finally {
    await lab.close();
  }
}

async function begin(lab: WebLab, steps: string, extra = "", inputs: Record<string, boolean> = {}) {
  const pipeline = await lab.pipeline(steps, extra);
  value(await lab.client.call("start.now", { pipeline, inputs }));
  return until("one run", async () => (await lab.call("run.list", { pipeline })).items[0]?.id);
}

async function lines(lab: WebLab, run: RunId, name: string) {
  const step = (await lab.get(run)).steps.find((entry) => entry.name === name);
  const execution = step?.executions[0];
  if (!execution) throw new Error(`No execution for ${name}.`);
  return (await lab.call("run.log", { execution, from: 0 })).lines.map((line) => line.text);
}

function databaseFile(lab: WebLab) {
  return join(lab.env.RUNVO_APP_DIR, "app.db");
}

function saveOldDatabase(lab: WebLab) {
  const file = databaseFile(lab);
  using db = new Database(file);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const old = join(lab.root, "old-app.db");
  copyFileSync(file, old);
  return old;
}

function restoreOldDatabase(lab: WebLab, old: string) {
  const file = databaseFile(lab);
  copyFileSync(old, file);
  rmSync(`${file}-wal`, { force: true });
  rmSync(`${file}-shm`, { force: true });
}

test("row 16 · cleanup interrupted before deleting an execution repeats without leaks", async () => {
  const lab = new Lab();
  try {
    await lab.prepare();
    const spec = lab.spec("echo retained > /workspace/payload");
    expect(await lab.ask("launch", spec)).toMatchObject({ admitted: true });
    expect(await lab.over(spec)).toMatchObject({ ending: { known: true, success: true } });
    lab.arm("runner", "runner.cleaning");
    const first = lab.ask("cleanup", spec.execution, "saved", "files").catch(() => undefined);
    await lab.hit("runner", "runner.cleaning");
    expect((await lab.outcome("runner")).signal).toBe("SIGKILL");
    await first;
    await lab.runner();
    await lab.ask("cleanup", spec.execution, "saved", "files");
    expect(readFileSync(lab.workspace(spec, "payload"), "utf8")).toBe("retained\n");
    expect(
      await lab.detached("container", ["--filter", `label=runvo.execution=${spec.execution}`]),
    ).toEqual([]);
    expect(await lab.detached("network")).toHaveLength(1); // Proxy control network only.
    expect((await lab.ask("inspect", spec.execution))?.cleaned).toBe(true);
  } finally {
    await lab.close();
  }
}, 180_000);

test(
  "row 51 · tolerated final group retry lets its follower start once",
  () =>
    withWeb(async (lab) => {
      const run = await begin(
        lab,
        group(
          "pair",
          "",
          step("other", "echo other"),
          step("flaky", "exit 9", "    retry: 1\n    continue_on_error: true\n"),
        ) + step("after", "echo after"),
      );
      await lab.step(run, "after", "succeeded");
      expect(
        (await lab.get(run)).steps.find((entry) => entry.name === "flaky")?.executions,
      ).toHaveLength(2);
      expect(lab.startsOf(run, "after")).toHaveLength(1);
      expect(await lines(lab, run, "after")).toEqual(["after"]);
    }),
  180_000,
);

test(
  "row 71 · conditions reject skipped and tolerated outputs, and fail on a missing successful field",
  () =>
    withWeb(async (lab) => {
      const run = await begin(
        lab,
        step("review", 'printf \'{"verdict":"PASS"}\' > "$RUNVO_OUTPUT"') +
          step("skipped", "echo never", "    when: { steps.review.output.verdict: FAIL }\n") +
          step(
            "skipped_not",
            "echo never",
            "    when: { steps.skipped.output.verdict: { not: PASS } }\n",
          ) +
          step("tolerated", "exit 7", "    continue_on_error: true\n") +
          step(
            "tolerated_not",
            "echo never",
            "    when: { steps.tolerated.output.verdict: { not: PASS } }\n",
          ) +
          step("passed", "echo passed", "    when: { steps.review.output.verdict: PASS }\n") +
          step("missing", "echo never", "    when: { steps.review.output.missing: value }\n"),
      );
      await lab.step(run, "missing", "failed");
      const view = await lab.get(run);
      expect(view.steps.map(({ name, state }) => [name, state])).toEqual([
        ["review", "succeeded"],
        ["skipped", "skipped"],
        ["skipped_not", "skipped"],
        ["tolerated", "failed"],
        ["tolerated_not", "skipped"],
        ["passed", "succeeded"],
        ["missing", "failed"],
      ]);
      expect(view.steps.find(({ name }) => name === "missing")?.reason).toContain("review");
      expect(lab.startsOf(run, "skipped_not")).toEqual([]);
      expect(lab.startsOf(run, "tolerated_not")).toEqual([]);
    }),
  180_000,
);

test(
  "row 88 · fail fast stops a retrying sibling without another try",
  () =>
    withWeb(async (lab) => {
      const run = await begin(
        lab,
        group(
          "pair",
          "    fail_fast: true\n",
          step("failed", `${waitForRelease}; exit 7`),
          step("stopped", "trap 'exit 9' TERM; while :; do sleep 0.1; done", "    retry: 1\n"),
        ) + step("after", "echo never"),
      );
      const stopped = await lab.step(run, "stopped", "running");
      await lab.step(run, "failed", "running");
      await lab.release(
        (await lab.get(run)).steps.find(({ name }) => name === "failed")?.executions[0],
      );
      await lab.step(run, "stopped", "stopped");
      expect((await lab.get(run)).steps.find(({ name }) => name === "stopped")?.executions).toEqual(
        stopped.executions,
      );
      expect(lab.startsOf(run, "stopped")).toHaveLength(1);
      expect(lab.startsOf(run, "after")).toEqual([]);
    }),
  180_000,
);

test(
  "row 19 · an old app database locks before an already completed script can repeat",
  () =>
    withWeb(async (lab) => {
      await lab.kill("server");
      const old = saveOldDatabase(lab);
      await lab.server();
      const run = await begin(lab, step("once", "echo completed"));
      await lab.step(run, "once", "succeeded");
      expect(lab.startsOf(run, "once")).toHaveLength(1);
      await lab.kill("server");
      restoreOldDatabase(lab, old);
      await lab.server(true);
      await until(
        "rollback lock",
        async () => {
          const status = await lab.client.call("system.status", {});
          return status.ok && status.value.locked ? status.value.locked : undefined;
        },
        10_000,
      );
      expect(lab.startsOf(run, "once")).toHaveLength(1);
    }),
  180_000,
);

test(
  "row 61 · rolling back behind a running step's saved log number locks without truncating",
  () =>
    withWeb(async (lab) => {
      const run = await begin(lab, step("work", `echo before; ${waitForRelease}; echo after`));
      const running = await lab.step(run, "work", "running");
      const execution = running.executions[0];
      await until("the first saved log line", async () =>
        (await lines(lab, run, "work")).includes("before") ? true : undefined,
      );
      await lab.kill("server");
      const old = saveOldDatabase(lab);
      await lab.server();
      await lab.release(execution);
      await lab.step(run, "work", "succeeded");
      const folder = join(lab.env.RUNVO_APP_DIR, "logs");
      const log = join(folder, String(execution));
      const complete = readFileSync(log);
      expect(complete.length).toBeGreaterThan(0);
      await lab.kill("server");
      restoreOldDatabase(lab, old);
      await lab.server(true);
      await until(
        "log rollback lock",
        async () => {
          const status = await lab.client.call("system.status", {});
          return status.ok && status.value.locked ? status.value.locked : undefined;
        },
        10_000,
      );
      expect(readFileSync(log)).toEqual(complete);
      expect(readdirSync(folder)).toContain(`${execution}.position`);
    }),
  180_000,
);

test(
  "row 56 · a vanished container leaves a visible log gap and permits Restart, cleanup, and update",
  () =>
    withWeb(async (lab) => {
      const run = await begin(lab, step("work", `echo before; ${waitForRelease}; echo unread`));
      const running = await lab.step(run, "work", "running");
      const old = running.executions[0];
      if (!old) throw new Error("No execution for work.");
      await until("first log line", async () =>
        (await lines(lab, run, "work")).includes("before") ? true : undefined,
      );
      await lab.kill("server");
      await docker("rm", "-f", `runvo-${old}`);
      await lab.server();
      await lab.step(run, "work", "lost");
      const gap = await lab.call("run.log", { execution: old, from: 0 });
      expect(gap.missing).toBeDefined();
      expect(gap.lines.map(({ text }) => text)).toContain("before");
      await lab.press(run, "restart_step", "work");
      const fresh = await until(
        "replacement execution",
        async () => (await lab.get(run)).steps.find(({ name }) => name === "work")?.executions[1],
      );
      await lab.release(fresh);
      await lab.step(run, "work", "succeeded");
      await until("cleanup", async () =>
        (await lab.detached("container", ["--filter", `label=runvo.execution=${fresh}`])).length ===
        0
          ? true
          : undefined,
      );
      expect(await lab.ask("update_mode", true)).toMatchObject({ quiet: true });
      expect(await lab.ask("update_mode", false)).toMatchObject({ quiet: true });
    }),
  180_000,
);

test(
  "row 65 · a saved condition decision survives a server crash and launches once",
  () =>
    withWeb(async (lab) => {
      const pipeline = await lab.pipeline(
        step("conditional", "echo ran", "    when: { inputs.go: true }\n"),
        "inputs:\n  go: { type: boolean }\n",
      );
      lab.arm("server", "server.launch_saved");
      const started = lab.client
        .call("start.now", { pipeline, inputs: { go: true } })
        .catch(() => undefined);
      await lab.hit("server", "server.launch_saved");
      expect((await lab.outcome("server")).signal).toBe("SIGKILL");
      await lab.server();
      await started;
      const run = await until(
        "conditional run",
        async () => (await lab.call("run.list", { pipeline })).items[0]?.id,
      );
      const done = await lab.step(run, "conditional", "succeeded");
      expect(done.when).toMatchObject({ run: true, saw: { inputs: { go: true } } });
      expect(lab.startsOf(run, "conditional")).toHaveLength(1);
    }),
  180_000,
);

test(
  "row 66 · Continue anyway and Restart at the same basis accept one decision",
  () =>
    withWeb(async (lab) => {
      const run = await begin(lab, step("failed", "exit 7") + step("next", "echo next"));
      await lab.step(run, "failed", "failed");
      const { basis } = await lab.get(run);
      const input = { id: run, step: "failed", basis };
      const [continueResult, restartResult] = await Promise.all([
        lab.client.call("run.press", { ...input, button: "continue_anyway" }),
        lab.client.call("run.press", { ...input, button: "restart_step" }),
      ]);
      expect([continueResult.ok, restartResult.ok].filter(Boolean)).toHaveLength(1);
      if (restartResult.ok) {
        await until(
          "restarted attempt",
          async () =>
            (await lab.get(run)).steps.find(({ name }) => name === "failed")?.executions[1],
        );
        await lab.step(run, "failed", "failed");
        await lab.press(run, "continue_anyway", "failed");
      }
      await lab.step(run, "next", "succeeded");
      expect(lab.startsOf(run, "next")).toHaveLength(1);
    }),
  180_000,
);

test(
  "row 66 · Continue anyway keeps the stopped fail-fast sibling visible until Resume",
  () =>
    withWeb(async (lab) => {
      const sibling =
        "if [ -f tried ]; then echo resumed; exit 0; fi; touch tried; trap 'exit 9' TERM; while :; do sleep 0.1; done";
      const run = await begin(
        lab,
        group(
          "pair",
          "    fail_fast: true\n",
          step("failed", `${waitForRelease}; exit 7`),
          step("sibling", sibling),
        ) + step("after", "echo after"),
      );
      await lab.step(run, "sibling", "running");
      const failed = await lab.step(run, "failed", "running");
      await lab.release(failed.executions[0]);
      await lab.step(run, "sibling", "stopped");
      await lab.press(run, "continue_anyway", "failed");
      const page = await lab.get(run);
      expect(page.steps.find(({ name }) => name === "failed")?.continuedAnyway).toBe(true);
      expect(page.groups?.pair?.state).toBe("stopped");
      expect(
        page.buttons.some((button) => button.name === "resume_step" && button.step === "sibling"),
      ).toBe(true);
      expect(lab.startsOf(run, "after")).toEqual([]);
      await lab.press(run, "resume_step", "sibling");
      await lab.step(run, "after", "succeeded");
      expect(lab.startsOf(run, "after")).toHaveLength(1);
      expect(lab.startsOf(run, "sibling")).toHaveLength(2);
    }),
  180_000,
);
