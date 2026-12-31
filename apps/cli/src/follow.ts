import type { Operations, RunLine, StepView } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { ExecutionId, LogLine, Problem, RunId, RunState } from "@runvo/core";

export type Followed =
  | {
      is: "step";
      step: string;
      state: StepView["state"];
      reason?: string;
      words?: string;
      couldntCheck?: true;
      retryAt?: number;
    }
  /** The run goes on only after a decision in the app. */
  | { is: "waiting" }
  /** `step`: whose lines these are, when the run has more than one. */
  | { is: "lines"; execution: ExecutionId; step?: string; lines: LogLine[] }
  | { is: "gap"; execution: ExecutionId; why: string }
  | ({ is: "over" } & Pick<RunLine, "state" | "ending" | "stop">)
  | { is: "failed"; problems: Problem[] };

type Log = { step?: string; next: number; over: boolean; failures: number; gap?: string };

const OVER: readonly RunState[] = ["succeeded", "failed", "stopped", "interrupted"];

const STEP_OVER: readonly StepView["state"][] = [
  "succeeded",
  "failed",
  "stopped",
  "lost",
  "skipped",
  "replaced",
];

const SOON = 1000;
const TRIES = 5;
/** The server takes 20 topics; one is the run. */
const LOGS = 19;

/** The new part of a page: its lines, and a gap for each hole. */
function* newOf(
  execution: ExecutionId,
  log: Log,
  page: Operations["run.log"]["out"],
): Generator<Followed> {
  function* upTo(position: number): Generator<Followed> {
    const why = page.missing ?? `Lines ${log.next + 1} to ${position} are missing.`;
    if (position <= log.next) return;
    log.next = position;
    if (log.gap !== why) yield { is: "gap", execution, why };
    log.gap = why;
  }
  let lines: LogLine[] = [];
  for (const line of page.lines) {
    if (line.position > log.next) {
      if (lines.length)
        yield { is: "lines", execution, ...(log.step && { step: log.step }), lines };
      lines = [];
      yield* upTo(line.position);
    }
    lines.push(line);
    log.next = line.position + 1;
  }
  if (lines.length) yield { is: "lines", execution, ...(log.step && { step: log.step }), lines };
  yield* upTo(page.next);
  log.over = page.over;
  if (page.over && page.missing && log.gap !== page.missing)
    yield { is: "gap", execution, why: page.missing };
}

/**
 * Everything that happens in a run, in order, each line once, until the run is over.
 * The live line only says that there is something new. What it is gets asked for, from where we are,
 * so it doesn't matter which news were lost, came twice, or came while the line was changing.
 */
export async function* followRun(
  client: Client,
  id: RunId,
  signal: AbortSignal,
  soon = SOON,
): AsyncGenerator<Followed, undefined> {
  const logs = new Map<ExecutionId, Log>();
  const shown = new Map<string, string>();
  let news = true;
  let wake = () => {};
  const look = () => {
    news = true;
    wake();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lookSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(look, soon);
  };
  let followed: ExecutionId[] | undefined;
  let leave = () => {};
  let waiting = false;
  let triesAtEnd = 0;
  const deaf = client.live.state.changed(look);
  signal.addEventListener("abort", look);

  try {
    while (!signal.aborted) {
      if (!news) await new Promise<void>((done) => (wake = done));
      news = false;
      const asked = await client.call("run.get", { id });
      if (!asked.ok) {
        if (
          asked.problems[0]?.code !== "unavailable" ||
          client.session.state.now() === "update_needed"
        ) {
          yield { is: "failed", problems: asked.problems };
          return;
        }
        lookSoon();
        continue;
      }
      const run = asked.value;
      for (const { name, executions } of run.steps)
        for (const execution of executions)
          if (!logs.has(execution))
            logs.set(execution, {
              ...(run.steps.length > 1 && { step: name }),
              next: 0,
              over: false,
              failures: 0,
            });

      const shownState = (step: StepView) =>
        JSON.stringify([step.state, step.couldntCheck, step.retryAt]);
      const changed = run.steps.filter((step) => shown.get(step.name) !== shownState(step));
      const tell = function* (steps: StepView[]): Generator<Followed> {
        for (const step of steps) {
          const { name, state, reason, words, couldntCheck, retryAt } = step;
          shown.set(name, shownState(step));
          yield {
            is: "step",
            step: name,
            state,
            ...(reason && { reason }),
            ...(words && { words }),
            ...(couldntCheck && { couldntCheck, retryAt }),
          };
        }
      };
      yield* tell(changed.filter((step) => !STEP_OVER.includes(step.state)));

      // One page of each log at a time, so that a long one doesn't hold up the others.
      const open = [...logs].filter(([, log]) => !log.over);
      const pages = await Promise.all(
        open.map(async ([execution, log]) => ({
          execution,
          log,
          page: await client.call("run.log", { execution, from: log.next }),
        })),
      );
      let more = false;
      for (const { execution, log, page } of pages) {
        if (page.ok) {
          log.failures = 0;
          yield* newOf(execution, log, page.value);
          more ||= !log.over && page.value.lines.length > 0;
        } else if (++log.failures < TRIES) {
          lookSoon();
        } else {
          log.over = true;
          yield {
            is: "gap",
            execution,
            why: page.problems[0]?.text ?? "The rest of this log can't be read.",
          };
        }
      }
      if (more) {
        news = true;
        continue;
      }
      // A step ends after its last line.
      yield* tell(changed.filter((step) => STEP_OVER.includes(step.state)));
      if ((run.state === "waiting") !== waiting) {
        waiting = !waiting;
        if (waiting) yield { is: "waiting" };
      }

      const unfinished = [...logs].filter(([, log]) => !log.over);
      if (OVER.includes(run.state)) {
        if (!unfinished.length || ++triesAtEnd >= TRIES) {
          for (const [execution] of unfinished)
            yield { is: "gap", execution, why: "The end of this log isn't there yet." };
          yield { is: "over", state: run.state, ending: run.ending, stop: run.stop };
          return;
        }
        lookSoon();
      }
      const wanted = unfinished.map(([execution]) => execution).slice(-LOGS);
      if (!followed || wanted.some((execution) => !followed?.includes(execution))) {
        followed = wanted;
        const before = leave;
        leave = client.live.follow([{ run: id }, ...wanted.map((log) => ({ log }))], look);
        before();
      }
    }
  } finally {
    clearTimeout(timer);
    leave();
    deaf();
    signal.removeEventListener("abort", look);
  }
}
