import type { RunLine, RunView, StepView } from "@runvo/api";
import { type Compiled, runRules } from "@runvo/core";
import type { ReadTx, Row } from "@runvo/ports";
import { unfinished } from "../projects";

type Run = Row<"runs">;

export function runLine(tx: ReadTx, { id, pipeline, facts, state, by, begin, end, trust }: Run): RunLine {
  const startedBy = "user" in by ? (tx.table("users").get(by.user)?.name ?? by.user) : by.service;
  return { id, pipeline, name: facts.compiled.pipeline.name, state, startedBy, begin, ...(end !== undefined && { end }), trust };
}

function stepView({ step }: Compiled["steps"][number], { facts }: Run, executions: Row<"executions">[]): StepView {
  const attempt = facts.attempts.findLast((entry) => entry.step === step.id);
  const own = executions.filter((entry) => entry.step === step.id);
  const current = own.findLast((entry) => entry.attempt === attempt?.id);
  return {
    name: step.id,
    ...(attempt && { attempt: attempt.id }),
    state: !attempt || attempt.state === "pending" ? "waiting" : attempt.state,
    ...(attempt?.reason && { reason: attempt.reason }),
    ...(current && { begin: current.begin }),
    ...(current?.end !== undefined && { end: current.end }),
    continuedAnyway: attempt?.toleratedBy !== undefined,
    executions: own.map((entry) => entry.id),
  };
}

export function runView(tx: ReadTx, run: Run): RunView {
  const { compiled, inputs, basis } = run.facts;
  const executions = tx.table("executions").find({ run: run.id }).reverse();
  return {
    ...runLine(tx, run),
    version: run.version,
    compiled,
    inputs,
    steps: compiled.steps.map((entry) => stepView(entry, run, executions)),
    // A new run isn't a change of this one, so the rules don't know this button.
    buttons: [...runRules.buttons(run.facts), ...(unfinished(run.state) ? [] : [{ name: "restart_run" as const, runsAgain: [] }])],
    basis: String(basis),
  };
}

export function previewOf(name: string): "text" | "image" | "none" {
  if (/\.(png|jpe?g|gif|webp)$/i.test(name)) return "image";
  return /\.(txt|log|md|json|ya?ml|csv|xml|diff|patch)$/i.test(name) ? "text" : "none";
}
