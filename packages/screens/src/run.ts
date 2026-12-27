import type * as api from "@runvo/api";
import type * as c from "@runvo/core";
import { ok } from "@runvo/core";
import { box } from "./box";
import type { Drawing, OpenScreen, RunScreen } from "./interfaces";
import { words } from "./words";

function buildDrawing(run: api.RunView): Drawing {
  const stepStates = new Map<c.StepName, api.StepView["state"]>();
  for (const s of run.steps) stepStates.set(s.name, s.state);

  const rows: Drawing["rows"] = [];
  for (const entry of run.compiled.steps) {
    const item = {
      name: entry.step.id,
      type: entry.step.type,
      title: entry.step.id,
      problems: [],
      state: stepStates.get(entry.step.id),
    };
    const last = rows.at(-1);
    if (entry.group && last && last.group === entry.group) {
      last.steps.push(item);
    } else if (entry.group) {
      rows.push({ group: entry.group, steps: [item] });
    } else {
      rows.push({ steps: [item] });
    }
  }
  return { rows };
}

function chooseInitialStep(run: api.RunView): c.StepName | undefined {
  return run.steps.find((s) => s.state === "running" || s.state === "waiting_input" || s.state === "lost")?.name ?? run.steps[0]?.name;
}

function confirmTextFor(button: c.Button): string {
  const parts: string[] = [];
  if (button.runsAgain.length > 0) parts.push(`This will run these steps again: ${button.runsAgain.join(", ")}.`);
  if (button.warning) parts.push(button.warning);
  if (parts.length === 0) parts.push(`Confirm: ${words.button(button).label}?`);
  return parts.join(" ");
}

export const openRun: OpenScreen<c.RunId, RunScreen> = (client, _device, runId) => {
  const view = client.watch("run.get", { id: runId });
  let picked: c.StepName | undefined;
  let pendingConfirm: { button: c.Button; text: string; basis: string } | undefined;
  let problems: c.Problem[] = [];
  let closed = false;

  const ensurePicked = (run: api.RunView) => {
    if (picked !== undefined && run.steps.some((s) => s.name === picked)) return;
    picked = chooseInitialStep(run);
  };

  const readState = () => {
    const run = view.now();
    if (run.is === "ready") ensurePicked(run.value);
    return {
      run,
      drawing: run.is === "ready" ? buildDrawing(run.value) : { rows: [] },
      ...(picked !== undefined && { picked }),
      ...(pendingConfirm !== undefined && { confirm: { button: pendingConfirm.button, text: pendingConfirm.text } }),
      problems,
    };
  };

  const state = box(readState());
  const update = () => {
    if (!closed) state.set(readState());
  };

  const stopView = view.changed(update);

  const sendPress = async (button: c.Button, basis: string): Promise<c.Result<null>> => {
    const result = await client.call("run.press", {
      id: runId,
      button: button.name,
      ...(button.step && { step: button.step }),
      basis,
    });
    if (!result.ok) {
      problems = result.problems;
      update();
      return result;
    }
    return ok(null);
  };

  return {
    now: state.now,
    changed: state.changed,
    pick(step) {
      picked = step;
      update();
    },
    press(button) {
      problems = [];
      const watched = view.now();
      if (watched.is !== "ready") {
        update();
        return;
      }
      if (button.runsAgain.length > 0 || button.warning) {
        pendingConfirm = { button, text: confirmTextFor(button), basis: watched.value.basis };
        update();
      } else {
        update();
        void sendPress(button, watched.value.basis);
      }
    },
    async confirm(yes) {
      problems = [];
      const pending = pendingConfirm;
      pendingConfirm = undefined;
      update();
      if (!yes || !pending) return ok(null);
      return sendPress(pending.button, pending.basis);
    },
    close() {
      closed = true;
      stopView();
      view.close();
    },
  };
};
