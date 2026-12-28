import type * as api from "@runvo/api";
import type * as c from "@runvo/core";

type RunProgress = {
  /** From left to right; the steps of a group are in one column. */
  columns: { name: c.StepName; steps: api.StepLine[] }[];
  done: number;
  total: number;
  /** The steps that work or wait for something now. */
  active: api.StepLine[];
  /** The step that ended the run badly. */
  failed?: api.StepLine;
};

const isDone = ({ state, continuedAnyway }: api.StepLine) => state === "succeeded" || state === "skipped" || Boolean(continuedAnyway);

export const isRunOver = ({ state }: api.RunLine) => state !== "queued" && state !== "running" && state !== "waiting";

/** What a list shows of a run: how far it is, what works now and where it broke. */
export function runProgress({ progress }: api.RunLine): RunProgress {
  const columns: RunProgress["columns"] = [];
  for (const step of progress) {
    const last = columns.at(-1);
    if (step.group && last?.name === step.group) last.steps.push(step);
    else columns.push({ name: step.group ?? step.name, steps: [step] });
  }
  const failed = progress.find((step) => (step.state === "failed" || step.state === "lost") && !step.continuedAnyway);
  return {
    columns,
    done: progress.filter(isDone).length,
    total: progress.length,
    active: progress.filter(({ state }) => state === "starting" || state === "running" || state === "waiting_input" || state === "collecting"),
    ...(failed && { failed }),
  };
}
