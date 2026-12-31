// Crash tests for repository start checks (`source_check` -> `trustRules` -> `checkout` -> `publish` -> run).
// The server is killed after every transaction and before/after every runner request.
import { expect, test } from "bun:test";
import type { ExecutionId, ProjectId, RunId } from "@runvo/core";
import type { Backend } from "@runvo/ports";
import { makeWorld, pipeline, request, savePipeline, script, who } from "../runs/world.test";
import { trustedReposKey } from "./check";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REPO = "https://git.example.com/example/repo";

type Story = {
  ref: string;
  onBranch: boolean;
  failCheckouts?: number;
  tempRefusalOnce?: boolean;
  expectState: "started" | "refused";
  expectCheckoutLaunches: number;
};

async function runKilledStory(
  story: Story,
  kills: (life: number) => number,
): Promise<{ points: number; lives: number }> {
  const sourceExecs = new Set<ExecutionId>();
  const checkoutExecs = new Set<ExecutionId>();
  let checkoutFailsLeft = story.failCheckouts ?? 0;
  let tempRefused = false;

  const intercept = (runner: Backend): Partial<Backend> => ({
    launch: async (spec) => {
      if (spec.kind === "checkout" && story.tempRefusalOnce && !tempRefused) {
        tempRefused = true;
        return { admitted: false, why: "disk_full", again: true };
      }
      if (spec.kind === "source_check") sourceExecs.add(spec.execution);
      if (spec.kind === "checkout") checkoutExecs.add(spec.execution);
      const answer = await runner.launch(spec);
      if (answer.admitted && !answer.facts && spec.kind === "source_check") {
        (runner as ReturnType<typeof makeWorld>["runner"]).say(
          spec.execution,
          JSON.stringify({ commit: COMMIT, onBranch: story.onBranch }),
        );
        (runner as ReturnType<typeof makeWorld>["runner"]).end(spec.execution, {
          success: true,
          output: "",
        });
      } else if (answer.admitted && !answer.facts && spec.kind === "checkout") {
        if (checkoutFailsLeft > 0) {
          checkoutFailsLeft--;
          (runner as ReturnType<typeof makeWorld>["runner"]).end(spec.execution, {
            success: false,
            output: "flake",
          });
        } else {
          (runner as ReturnType<typeof makeWorld>["runner"]).end(spec.execution, {
            success: true,
            output: "",
          });
        }
      }
      return answer;
    },
  });

  const world = makeWorld(undefined, intercept);
  const yaml = `${pipeline(script("one"))}workspace: { connection: public, repo: "${REPO}", ref: "${story.ref}" }\n`;
  const id = await savePipeline(world.live(), yaml);
  const project = world.store.read((tx) => tx.table("pipelines").get(id)?.project) as ProjectId;
  world.store.change((tx) => {
    tx.table("settings").add({ id: trustedReposKey(project), value: [REPO] });
  });

  let lives = 0;
  let program = world.live(kills(lives++));
  const first = program;
  world.boot(program);
  let startId: string | undefined;
  let runId: RunId | undefined;

  const owner = async () => {
    if (program.dead) {
      program = world.live(kills(lives++));
      world.boot(program);
    }
    const { starts } = program.services;
    if (!startId) {
      void starts["start.now"](who, { pipeline: id, inputs: {} }, request("start")).then(
        (res) => {
          if (res.ok && res.value.checking) startId = res.value.checking;
        },
        () => {},
      );
      return;
    }
    const row = world.store.read((tx) => tx.table("start_requests").get(startId ?? ""));
    if (row?.run) runId = row.run;
  };

  const done = () => {
    if (!startId) return false;
    const req = world.store.read((tx) => tx.table("start_requests").get(startId ?? ""));
    if (!req || req.state === "checking") return false;
    if (story.expectState === "refused") return req.state === "refused" && world.idle();
    return (
      req.state === "started" &&
      runId !== undefined &&
      world.facts(runId).state === "succeeded" &&
      world.idle()
    );
  };

  const ended = await world.pass(1500, done, owner);
  if (!ended) {
    const req = startId
      ? world.store.read((tx) => tx.table("start_requests").get(startId ?? ""))
      : undefined;
    throw new Error(
      `hangs: start=${JSON.stringify(req)} jobs=${JSON.stringify(world.store.everything().jobs)}`,
    );
  }

  const req = world.store.read((tx) => tx.table("start_requests").get(startId ?? ""));
  expect(req?.state).toBe(story.expectState);
  expect(sourceExecs.size).toBe(1);
  expect(checkoutExecs.size).toBe(story.expectCheckoutLaunches);
  const runs = world.store.read((tx) => tx.table("runs").find());
  if (story.expectState === "started") {
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ commit: COMMIT, repo: REPO, checkoutFile: req?.checkoutFile });
    expect(world.launched("one")).toHaveLength(1);
    const scriptExec = [...world.runner.executions.values()].find(
      (entry) => entry.spec.kind === "script",
    );
    expect(scriptExec?.spec.files.from).toBe(req?.checkoutFile ?? "empty");
  } else {
    expect(runs).toHaveLength(0);
    expect(world.launched("one")).toHaveLength(0);
  }
  return { points: first.points, lives };
}

const stories: Record<string, Story> = {
  "trusted branch checkout": {
    ref: "main",
    onBranch: true,
    expectState: "started",
    expectCheckoutLaunches: 1,
  },
  "temporary refusal does not consume a try": {
    ref: "main",
    onBranch: true,
    tempRefusalOnce: true,
    expectState: "started",
    expectCheckoutLaunches: 1,
  },
  "checkout retries succeed on third try": {
    ref: "main",
    onBranch: true,
    failCheckouts: 2,
    expectState: "started",
    expectCheckoutLaunches: 3,
  },
  "fork commit is refused": {
    ref: COMMIT,
    onBranch: false,
    expectState: "refused",
    expectCheckoutLaunches: 0,
  },
};

for (const [name, story] of Object.entries(stories)) {
  test(`${name}: killed at every point`, async () => {
    const { points } = await runKilledStory(story, () => Number.POSITIVE_INFINITY);
    expect(points).toBeGreaterThan(10);
    for (let at = 1; at <= points; at++) {
      try {
        await runKilledStory(story, (life) => (life === 0 ? at : Number.POSITIVE_INFINITY));
      } catch (cause) {
        throw new Error(`killed at point ${at} of ${points}: ${cause}`, { cause });
      }
    }
  }, 60_000);
}
