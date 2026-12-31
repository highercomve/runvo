import type * as api from "@runvo/api";
import type * as c from "@runvo/core";
import { failureText } from "@runvo/core";
import { localTimes } from "./localTimes";

type RunProgress = {
  /** From left to right; the steps of a group are in one column. */
  columns: { name: c.StepName; steps: api.StepLine[] }[];
  done: number;
  total: number;
  /** The steps that work or wait for something now. */
  active: api.StepLine[];
  /** The steps with a question that the owner has to answer. */
  asking: api.StepLine[];
  /** The first column that hasn't begun. */
  next?: string;
  /** The steps that ended the run badly, or failed while it went on. */
  broken: c.StepName[];
  /** How many of those couldn't check, although the run went on. */
  unchecked: number;
  /** Why the run ended as it did, or what went wrong although it ended well. */
  note?: string;
};

const isDone = ({ state, continuedAnyway }: api.StepLine) =>
  state === "succeeded" || state === "skipped" || Boolean(continuedAnyway);

export const isRunOver = ({ state }: api.RunLine) =>
  state !== "queued" && state !== "running" && state !== "waiting";

/** The runs that are over, the one that ended last first. */
export const endedRuns = (runs: api.RunLine[]): api.RunLine[] =>
  runs.filter(isRunOver).sort((a, b) => (b.end ?? b.begin) - (a.end ?? a.begin));

/** So long without news from an agent is worth a word. */
const LONG_SILENCE = 2 * 60_000;

/** What an agent did last, in words, and whether it is long since anything came from it. */
export function describeDoing(
  { title, kind, at }: NonNullable<api.StepLine["doing"]>,
  now: c.Time,
): { text: string; silent: boolean } {
  return {
    text: kind === "command" ? `Command: ${title}` : title,
    silent: at !== undefined && now - at >= LONG_SILENCE,
  };
}

/** The check that couldn't run and matters most now: one that is tried again comes first. */
export const uncheckedStep = ({ progress }: Pick<api.RunLine, "progress">) =>
  progress.find((step) => step.couldntCheck && step.retryAt !== undefined) ??
  progress.find((step) => step.couldntCheck && !step.continuedAnyway) ??
  progress.find((step) => step.couldntCheck);

/** The step that ended a run badly. A real failure counts before a check that couldn't run. */
export function brokenStep({ state, progress }: Pick<api.RunLine, "state" | "progress">) {
  if (state !== "failed" && state !== "interrupted") return undefined;
  const steps = progress.filter(
    (step) => (step.state === "failed" || step.state === "lost") && !step.continuedAnyway,
  );
  return steps.find((step) => !step.couldntCheck) ?? steps[0];
}

const allowedFailures = (progress: api.StepLine[]) =>
  progress.filter((step) => step.continuedAnyway && !step.fixResult && !step.couldntCheck);

const allowedGaps = (progress: api.StepLine[]) =>
  progress.filter((step) => step.continuedAnyway && !step.fixResult && step.couldntCheck);

function noteOf(run: api.RunLine): string | undefined {
  const { state, progress } = run;
  if (run.stop) return localTimes(run.stop);
  const issue = progress.find((step) => step.couldntCheck && !step.continuedAnyway);
  if (run.ending === "couldnt_check" && issue)
    return `${issue.name}: ${issue.reason ?? "Couldn’t check."}`;
  const allowed = allowedFailures(progress).map(({ name, words }) =>
    words === undefined ? name : `${name} (${failureText({ words })})`,
  );
  if (state === "succeeded") {
    const gaps = allowedGaps(progress).map(({ name, reason }) =>
      reason === undefined ? name : `${name} (${reason})`,
    );
    const parts = [
      allowed.length && `${allowed.join(", ")} failed`,
      gaps.length && `${gaps.join(", ")} couldn’t check`,
    ].filter(Boolean);
    return parts.length ? `${parts.join("; ")}, and the run went on` : undefined;
  }
  const stopped = progress.find((step) => step.state === "stopped");
  if (state === "stopped") return stopped && `Stopped at ${stopped.name}`;
  const broken = brokenStep(run);
  return (
    broken &&
    `${broken.name}: ${failureText(broken) ?? (broken.state === "lost" ? "It is unclear how it ended." : "It failed.")}`
  );
}

/** What a list shows of a run: how far it is, what works now, what it asks and where it broke. */
export function runProgress(run: api.RunLine): RunProgress {
  const columns: RunProgress["columns"] = [];
  for (const step of run.progress) {
    const last = columns.at(-1);
    if (step.group && last?.name === step.group) last.steps.push(step);
    else columns.push({ name: step.group ?? step.name, steps: [step] });
  }
  const next = columns.find(({ steps }) => steps.every(({ state }) => state === "waiting"));
  const broken =
    run.state === "succeeded"
      ? [...allowedFailures(run.progress), ...allowedGaps(run.progress)]
      : [brokenStep(run)].filter((step) => step !== undefined);
  const note = isRunOver(run) ? noteOf(run) : undefined;
  return {
    columns,
    done: run.progress.filter(isDone).length,
    total: run.progress.length,
    active: run.progress.filter(
      ({ state }) =>
        state === "starting" ||
        state === "running" ||
        state === "waiting_input" ||
        state === "collecting",
    ),
    asking: run.progress.filter(({ ask }) => ask),
    ...(next && { next: next.steps.map(({ name }) => name).join(", ") }),
    broken: broken.map(({ name }) => name),
    unchecked: run.state === "succeeded" ? allowedGaps(run.progress).length : 0,
    ...(note && { note }),
  };
}

/** The runs that aren't over, the ones that need the owner first. */
export function liveRuns(runs: api.RunLine[]): {
  asking: api.RunLine[];
  working: api.RunLine[];
  inLine: api.RunLine[];
} {
  const live = runs.filter((run) => !isRunOver(run));
  const asks = (run: api.RunLine) => run.progress.some(({ ask }) => ask);
  return {
    asking: live.filter(asks),
    working: live.filter((run) => !asks(run) && run.state !== "queued"),
    inLine: live.filter((run) => !asks(run) && run.state === "queued").reverse(),
  };
}

/** "1 waiting for you, 2 running, 1 in line" */
export function describeLive(runs: api.RunLine[]): string {
  const { asking, working, inLine } = liveRuns(runs);
  const parts = [
    asking.length && `${asking.length} waiting for you`,
    working.length && `${working.length} running`,
    inLine.length && `${inLine.length} in line`,
  ];
  return parts.filter(Boolean).join(", ") || "Nothing is running";
}
