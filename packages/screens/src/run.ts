import type * as api from "@runvo/api";
import type * as c from "@runvo/core";
import { ok } from "@runvo/core";
import { box } from "./box";
import { buildDrawing, describeRunsAgain } from "./drawing";
import type { OpenScreen, RunScreen } from "./interfaces";
import { withWaitingConfirmation } from "./starts";
import { words } from "./words";

const needsEyes = (step: api.RunView["steps"][number]) =>
  step.state === "running" || step.state === "waiting_input" || step.state === "lost";

/** Follows the work: stays on a step while it is busy, then goes to the next busy one. */
function followedStep(run: api.RunView, before: c.StepName | undefined): c.StepName | undefined {
  const last = run.steps.find((s) => s.name === before);
  if (last && needsEyes(last)) return last.name;
  return (
    run.steps.find(needsEyes) ??
    last ??
    run.steps.find((s) => s.state === "failed" && !s.continuedAnyway && !s.couldntCheck) ??
    run.steps.find((s) => s.retryAt !== undefined) ??
    run.steps.find((s) => s.state === "failed" && !s.continuedAnyway) ??
    run.steps.find((s) => s.state === "failed") ??
    run.steps[0]
  )?.name;
}

function confirmTextFor(button: c.Button, run: api.RunView): string {
  const parts: string[] = [];
  if (button.runsAgain.length > 0)
    parts.push(
      `This will run these steps again: ${describeRunsAgain(button.runsAgain, run.compiled).join(", ")}.`,
    );
  if (button.name === "continue_anyway" && button.step) {
    const target = run.steps.find((s) => s.name === button.step);
    if (target?.state === "lost") {
      const warningText = button.warning ?? "";
      if (!/may (already )?have/i.test(warningText)) {
        parts.push("This step may already have done something.");
      }
    }
  }
  if (button.warning) parts.push(button.warning);
  if (parts.length === 0) parts.push(`Confirm: ${words.button(button).label}?`);
  return parts.join(" ");
}

const isStopButton = (button: c.Button) =>
  button.name === "stop_run" || button.name === "stop_step";

export type RunHooks = {
  confirmWaiting?: () => boolean;
  onNewRun?: (runId: c.RunId) => void;
  onReview?: (id: string) => void;
  onChecking?: (id: string) => void;
  onBusy?: (busy: boolean) => void;
  onStopping?: (stopping: boolean) => void;
};

export function openRunView(
  client: Parameters<OpenScreen<c.RunId, RunScreen>>[0],
  _device: Parameters<OpenScreen<c.RunId, RunScreen>>[1],
  runId: c.RunId,
  hooks?: RunHooks,
): RunScreen {
  const view = client.watch("run.get", { id: runId });
  let picked: c.StepName | undefined;
  let pickedByPerson = false;
  let pendingConfirm: { button: c.Button; text: string; basis: string } | undefined;
  let problems: c.Problem[] = [];
  let closed = false;
  let busy = false;
  let stopping = false;

  const setBusy = (next: boolean) => {
    busy = next;
    hooks?.onBusy?.(next);
  };

  const setStopping = (next: boolean) => {
    stopping = next;
    hooks?.onStopping?.(next);
  };

  const ensurePicked = (run: api.RunView) => {
    if (pickedByPerson && run.steps.some((s) => s.name === picked)) return;
    picked = followedStep(run, picked);
  };

  const readState = () => {
    const run = view.now();
    if (run.is === "ready") ensurePicked(run.value);
    return {
      run,
      drawing:
        run.is === "ready" ? buildDrawing(run.value.compiled, run.value.steps) : { rows: [] },
      ...(picked !== undefined && { picked }),
      ...(pendingConfirm !== undefined && {
        confirm: { button: pendingConfirm.button, text: pendingConfirm.text },
      }),
      problems,
    };
  };

  const state = box(readState());
  const update = () => {
    if (!closed) state.set(readState());
  };

  const stopView = view.changed(update);

  const sendPress = async (
    button: c.Button,
    basis: string,
    sendAgain?: boolean,
    nextModel?: c.ModelChoice,
  ): Promise<c.Result<null>> => {
    const stop = isStopButton(button);
    if (stop ? stopping : busy) return ok(null);
    if (stop) setStopping(true);
    else setBusy(true);
    try {
      const result = await withWaitingConfirmation(
        (confirmWaiting) =>
          client.call("run.press", {
            id: runId,
            button: button.name,
            ...(button.step && { step: button.step }),
            basis,
            ...(sendAgain !== undefined && { sendAgain }),
            ...(nextModel && { nextModel }),
            ...(confirmWaiting !== undefined && { confirmWaiting }),
          }),
        button.name === "restart_run" ? hooks?.confirmWaiting : undefined,
        () => closed,
      );
      if (!result) return ok(null);
      if (!result.ok) {
        problems = result.problems;
        update();
        return result;
      }
      if (closed) return ok(null);
      if (result.value.review) {
        hooks?.onReview?.(result.value.review);
      } else if (result.value.checking) {
        hooks?.onChecking?.(result.value.checking);
      } else if (result.value.id !== runId) {
        hooks?.onNewRun?.(result.value.id);
      }
      return ok(null);
    } finally {
      if (stop) setStopping(false);
      else setBusy(false);
    }
  };

  return {
    now: state.now,
    changed: state.changed,
    pick(step) {
      picked = step;
      pickedByPerson = true;
      update();
    },
    press(button, basis, sendAgain, nextModel) {
      const stop = isStopButton(button);
      if (stop ? stopping : busy) return;
      problems = [];
      const watched = view.now();
      if (watched.is !== "ready") {
        update();
        return;
      }
      if (sendAgain !== undefined || nextModel) {
        update();
        void sendPress(button, basis, sendAgain, nextModel);
        return;
      }
      const needsLostConfirm =
        button.name === "continue_anyway" &&
        watched.value.steps.find((s) => s.name === button.step)?.state === "lost";
      if (button.runsAgain.length > 0 || button.warning || needsLostConfirm) {
        pickedByPerson = true; // the question must not move away while it is read
        pendingConfirm = { button, text: confirmTextFor(button, watched.value), basis };
        update();
      } else {
        update();
        void sendPress(button, basis);
      }
    },
    async repair(step, basis, repair) {
      if (busy || stopping) return ok(null);
      pickedByPerson = true;
      setBusy(true);
      try {
        const result = await client.call("run.press", {
          id: runId,
          step,
          basis,
          button: "fix_failure",
          repair,
        });
        return result.ok ? ok(null) : result;
      } finally {
        setBusy(false);
      }
    },
    async explain(step, failedAttempt, stop, accept) {
      if (stop ? stopping : busy) return ok(null);
      const watched = view.now();
      if (watched.is !== "ready") return ok(null);
      const working = stop ? setStopping : setBusy;
      pickedByPerson = true;
      working(true);
      try {
        const result = await client.call("run.press", {
          id: runId,
          step,
          failedAttempt,
          basis: watched.value.basis,
          button: accept ? "accept_explanation" : stop ? "stop_explanation" : "explain_failure",
          ...(accept || stop ? { explanation: accept ?? stop } : {}),
        });
        return result.ok ? ok(null) : result;
      } finally {
        working(false);
      }
    },
    async confirm(yes, sendAgain) {
      problems = [];
      const pending = pendingConfirm;
      if (yes && pending && (isStopButton(pending.button) ? stopping : busy)) return ok(null);
      pendingConfirm = undefined;
      update();
      if (!yes || !pending) return ok(null);
      return sendPress(pending.button, pending.basis, sendAgain);
    },
    close() {
      closed = true;
      stopView();
      view.close();
    },
  };
}

export const openRun: OpenScreen<c.RunId, RunScreen> = (client, device, runId) =>
  openRunView(client, device, runId);
