import { test } from "bun:test";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import {
  id,
  queueRules as production,
  type QueueRules,
  type RunId,
  release,
} from "../../packages/core/src";
import { type Model, replay } from "./replay";

const broken = process.env.RUNVO_BROKEN_QUEUE;
const queueRules: QueueRules = broken ? (await import(broken)).queueRules : production;

type Q = "waiting" | "running" | "stopping" | "over" | "replaced" | "skipped";
type Run = { q: Q; since: number; byOwner: boolean; ok: boolean; heldBack: boolean };
type Situation = { runs: Run[]; clock: number; taps: number; bad: string };
type Mode = "wait in line" | "replace the old one" | "skip the new one";

const queueModelPath = "../../plan/model/queue.model.ts";

const {
  model,
  MODES,
}: { model(mode: Mode, arrivals: number, maxTaps: number): Model<Situation>; MODES: Mode[] } =
  await import(queueModelPath);

const toApiMode = (mode: Mode): "cancel_previous" | "queue" | "skip" =>
  mode === "wait in line" ? "queue" : mode === "replace the old one" ? "cancel_previous" : "skip";

const runId = (index: number): RunId =>
  id<"run">().parse(`01890f3d-4f4a-7000-8000-${String(index + 1).padStart(12, "0")}`);

const holds = (r: Run) => r.q === "running" || r.q === "stopping";

test("replays every queue-model move across all modes", () => {
  let totalSituations = 0;
  for (const mode of MODES) {
    const apiMode = toApiMode(mode);
    const qm = model(mode, 3, 3);
    const counts = replay(qm, (s, { name, to }) => {
      const holderIdx = s.runs.findIndex(holds);
      const holder = holderIdx >= 0 ? runId(holderIdx) : undefined;
      const waiting = s.runs
        .map((r, i) => ({ r, i }))
        .filter(({ r }) => r.q === "waiting")
        .sort((a, b) => a.r.since - b.r.since)
        .map(({ i }) => runId(i));

      if (name.endsWith(" arrives")) {
        const arrivingIdx = s.runs.length;
        const arriving = runId(arrivingIdx);
        const decision = queueRules.arrive(apiMode, holder, waiting, arriving);

        const afterRun = to.runs[arrivingIdx];
        ok(afterRun, "missing arriving run");
        equal(decision.skip, afterRun.q === "skipped", `${mode}: skip mismatch`);
        equal(decision.hold, afterRun.q === "running", `${mode}: hold mismatch`);

        const expectedReplace = s.runs.flatMap((r, i) => {
          const after = to.runs[i];
          if (!after) return [];
          const stoppedByArrive =
            apiMode === "cancel_previous" &&
            (r.q === "running" || r.q === "stopping") &&
            after.q === "stopping";
          const replacedByArrive = r.q === "waiting" && after.q === "replaced";
          return stoppedByArrive || replacedByArrive ? [runId(i)] : [];
        });
        deepStrictEqual(
          decision.replace.sort(),
          expectedReplace.sort(),
          `${mode}: replace mismatch`,
        );

        // Verify at most one holder after arrival.
        const holdersAfter = (decision.hold ? 1 : 0) + (holder !== undefined ? 1 : 0);
        ok(holdersAfter <= 1, `${mode}: two holders of one key`);
        return;
      }

      if (name.startsWith("OWNER: Resume or start ")) {
        const i = Number(name.slice(-1)) - 1;
        // Resume always uses "queue" mode, so it never replaces a newer running or waiting run.
        const decision = queueRules.arrive("queue", holder, waiting, runId(i));
        deepStrictEqual(decision.replace, [], "resume must never replace another run");
        equal(decision.skip, false, "resume must never skip");
        const afterRun = to.runs[i];
        ok(afterRun);
        equal(decision.hold, afterRun.q === "running", "resume hold mismatch");
        return;
      }

      if (
        name.endsWith(" ends well") ||
        name.endsWith(" ends with an error") ||
        name.endsWith(" has really stopped")
      ) {
        const match = /^run (\d+) /.exec(name);
        ok(match, `unparsed move: ${name}`);
        const done = runId(Number(match[1]) - 1);
        const after = release(holder, waiting, done);
        const afterHolderIdx = to.runs.findIndex(holds);
        const afterHolder = afterHolderIdx >= 0 ? runId(afterHolderIdx) : undefined;
        const afterWaiting = to.runs
          .map((r, i) => ({ r, i }))
          .filter(({ r }) => r.q === "waiting")
          .sort((a, b) => a.r.since - b.r.since)
          .map(({ i }) => runId(i));
        equal(after.holder, afterHolder, `${mode}: holder mismatch after ${name}`);
        deepStrictEqual(after.waiting, afterWaiting, `${mode}: waiting mismatch after ${name}`);
        return;
      }

      if (name.startsWith("OWNER: Stop ")) {
        const i = Number(name.slice(-1)) - 1;
        const target = runId(i);
        const wasWaiting = s.runs[i]?.q === "waiting";
        const afterHolderIdx = to.runs.findIndex(holds);
        const afterHolder = afterHolderIdx >= 0 ? runId(afterHolderIdx) : undefined;
        const afterWaiting = to.runs
          .map((r, idx) => ({ r, idx }))
          .filter(({ r }) => r.q === "waiting")
          .sort((a, b) => a.r.since - b.r.since)
          .map(({ idx }) => runId(idx));
        if (wasWaiting) {
          const after = release(holder, waiting, target);
          equal(
            after.holder,
            afterHolder,
            `${mode}: holder mismatch after stopping waiting ${name}`,
          );
          deepStrictEqual(
            after.waiting,
            afterWaiting,
            `${mode}: waiting mismatch after stopping waiting ${name}`,
          );
        } else {
          // Stopping a running holder keeps it as holder until it really stops.
          equal(holder, afterHolder, `${mode}: stopping running run must keep holder`);
          deepStrictEqual(waiting, afterWaiting, `${mode}: stopping running run must keep waiting`);
        }
      }
    });
    totalSituations += counts.situations;
  }
  ok(totalSituations > 100, `expected > 100 queue situations, got ${totalSituations}`);
});

test("queueRules rejects overtaking, double holding, and skipping when idle", () => {
  const r1 = runId(0);
  const r2 = runId(1);
  const r3 = runId(2);

  deepStrictEqual(queueRules.arrive("queue", undefined, [], r1), {
    hold: true,
    replace: [],
    skip: false,
  });
  deepStrictEqual(queueRules.arrive("queue", r1, [], r2), {
    hold: false,
    replace: [],
    skip: false,
  });
  deepStrictEqual(queueRules.arrive("queue", undefined, [r2], r3), {
    hold: false,
    replace: [],
    skip: false,
  });

  deepStrictEqual(queueRules.arrive("skip", undefined, [], r1), {
    hold: true,
    replace: [],
    skip: false,
  });
  deepStrictEqual(queueRules.arrive("skip", r1, [], r2), { hold: false, replace: [], skip: true });
  deepStrictEqual(queueRules.arrive("skip", undefined, [r2], r3), {
    hold: false,
    replace: [],
    skip: true,
  });

  deepStrictEqual(queueRules.arrive("cancel_previous", undefined, [], r1), {
    hold: true,
    replace: [],
    skip: false,
  });
  deepStrictEqual(queueRules.arrive("cancel_previous", r1, [r2], r3), {
    hold: false,
    replace: [r1, r2],
    skip: false,
  });
  deepStrictEqual(queueRules.arrive("cancel_previous", undefined, [r2], r3), {
    hold: true,
    replace: [r2],
    skip: false,
  });
});
