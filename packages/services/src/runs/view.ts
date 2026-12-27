import type { RunLine, RunView, StepView } from "@runvo/api";
import { type Actor, type Compiled, id, runRules } from "@runvo/core";
import type { ReadTx, Row } from "@runvo/ports";
import { unfinished } from "../projects";
import { waitingForOf } from "../queue";

/** Characters of each approval text in the view of a run, which is sent again with every change. */
const SHOWN = 20_000;

type Run = Row<"runs">;

export function runLine(tx: ReadTx, run: Run, knownHolders?: Map<string, { id: Run["id"]; name: string }>): RunLine {
  const { id, pipeline, facts, state, by, begin, end, trust } = run;
  const startedBy = "user" in by ? (tx.table("users").get(by.user)?.name ?? by.user) : by.service;
  const waitingFor = waitingForOf(tx, run, knownHolders);
  return { id, pipeline, name: facts.compiled.pipeline.name, state, startedBy, begin, ...(end !== undefined && { end }), trust, ...(waitingFor && { waitingFor }) };
}

function decidedBy(by: Actor | undefined, users: Row<"users">[]): string | undefined {
  if (!by) return undefined;
  return "user" in by ? (users.find((user) => user.id === by.user)?.name ?? by.user) : by.id;
}

function stepView({ step }: Compiled["steps"][number], { facts }: Run, executions: Row<"executions">[], asks: Row<"asks">[], users: Row<"users">[]): StepView {
  const attempt = facts.attempts.findLast((entry) => entry.step === step.id);
  const ask = asks.find((item) => item.attempt === attempt?.id);
  const own = executions.filter((entry) => entry.step === step.id);
  const current = own.findLast((entry) => entry.attempt === attempt?.id);
  const state = !attempt || attempt.state === "pending" ? "waiting" : attempt.state;
  const reason = attempt?.reason ?? (state === "starting" || state === "waiting" ? (current?.waitReason ?? (current ?? own.at(-1))?.notStarted) : undefined);
  return {
    name: step.id,
    ...(attempt && { attempt: attempt.id }),
    state,
    ...(reason && { reason }),
    ...(current && { begin: current.begin }),
    ...(current?.end !== undefined && { end: current.end }),
    continuedAnyway: attempt?.toleratedBy !== undefined,
    executions: own.map((entry) => entry.id),
    ...(attempt?.when && { when: attempt.when }),
    ...(attempt?.approval && {
      approval: {
        id: id<"ask">().parse(attempt.id),
        message: attempt.approval.message.slice(0, SHOWN),
        shown: attempt.approval.shown.map(({ name, value }) => ({ name, value: value.slice(0, SHOWN) })),
        ...([attempt.approval.message, ...attempt.approval.shown.map((item) => item.value)].some((text) => text.length > SHOWN) && { shortened: true }),
        facts: ask?.parts?.facts ?? [],
        ...(attempt.approval.until !== undefined && { until: attempt.approval.until }),
        ...(attempt.approval.answer && { answer: attempt.approval.answer }),
        ...(attempt.approval.comment !== undefined && { comment: attempt.approval.comment }),
        ...(decidedBy(attempt.approval.by, users) && { by: decidedBy(attempt.approval.by, users) }),
        ...(attempt.approval.at !== undefined && { at: attempt.approval.at }),
        ...(ask?.basis && { basis: ask.basis }),
      },
    }),
  };
}

function groupsOf(compiled: Compiled, steps: StepView[]): RunView["groups"] {
  const byName = new Map(steps.map((step) => [step.name, step]));
  const groups: NonNullable<RunView["groups"]> = {};
  let hasAny = false;
  for (const item of compiled.pipeline.steps) {
    if (!("parallel" in item)) continue;
    hasAny = true;
    const members = item.parallel.flatMap((member) => {
      const view = byName.get(member.id);
      return view ? [view] : [];
    });
    const failed = members.find((member) => member.state === "failed" && !member.continuedAnyway);
    const lost = members.find((member) => member.state === "lost" && !member.continuedAnyway);
    const stopped = members.find((member) => member.state === "stopped");
    let state: StepView["state"];
    let reason: string | undefined;
    if (members.some((member) => member.state === "starting" || member.state === "running" || member.state === "collecting")) {
      state = "running";
    } else if (members.length > 0 && members.every((member) => member.state === "skipped")) {
      state = "skipped";
    } else if (failed) {
      state = "failed";
      reason = failed.reason;
    } else if (lost) {
      state = "lost";
      reason = lost.reason;
    } else if (stopped) {
      state = "stopped";
      reason = stopped.reason;
    } else if (members.every((member) => member.state === "succeeded" || member.state === "skipped" || member.continuedAnyway)) {
      state = "succeeded";
    } else {
      state = "waiting";
    }
    groups[item.id] = { state, ...(reason && { reason }) };
  }
  return hasAny ? groups : undefined;
}

export function runView(tx: ReadTx, run: Run): RunView {
  const { compiled, inputs, basis } = run.facts;
  const executions = tx.table("executions").find({ run: run.id }).reverse();
  const asks = tx.table("asks").find({ run: run.id });
  const users = tx.table("users").find();
  const steps = compiled.steps.map((entry) => stepView(entry, run, executions, asks, users));
  const groups = groupsOf(compiled, steps);
  return {
    ...runLine(tx, run),
    version: run.version,
    compiled,
    inputs,
    steps,
    ...(groups && { groups }),
    // A new run isn't a change of this one, so the rules don't know this button.
    buttons: [...runRules.buttons(run.facts), ...(unfinished(run.state) ? [] : [{ name: "restart_run" as const, runsAgain: [] }])],
    basis: String(basis),
  };
}

export function previewOf(name: string): "text" | "image" | "none" {
  if (/\.(png|jpe?g|gif|webp)$/i.test(name)) return "image";
  return /\.(txt|log|md|json|ya?ml|csv|xml|diff|patch)$/i.test(name) ? "text" : "none";
}
