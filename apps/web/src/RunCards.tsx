import type { RunLine, StepLine } from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { formatDuration, isRunOver, runProgress, showHiddenChars, words } from "@runvo/screens";
import { useEffect, useState } from "react";
import { StateBadge, toneStyles } from "./components";

/** The server hears at most 20 topics for a page, and the page itself needs some. */
const MOST_FOLLOWED = 12;

/** The time, again and again while something on the page counts it. */
export function useNow(every: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}

/** What the agents of these runs do, as it happens. */
function useDoing(client: Client, runs: RunLine[]): Map<c.AttemptId, string> {
  const [doing, setDoing] = useState<Map<c.AttemptId, string>>(() => new Map());
  const attempts = runs
    .flatMap((run) => run.progress.flatMap(({ attempt }) => (attempt ? [attempt] : [])))
    .slice(0, MOST_FOLLOWED)
    .join();
  useEffect(() => {
    const topics = attempts.split(",").flatMap((activity) => (activity ? [{ activity: activity as c.AttemptId }] : []));
    if (topics.length === 0) return;
    return client.live.follow(topics, (event) => {
      if (event.is === "activity") setDoing((before) => new Map(before).set(event.attempt, event.activity.title));
    });
  }, [client, attempts]);
  return doing;
}

export function StepBars({ run, names = false }: { run: RunLine; names?: boolean }) {
  const { columns, done, total } = runProgress(run);
  return (
    <div>
      <span className="sr-only">
        {done} of {total} steps done
      </span>
      <div className="flex gap-1" aria-hidden="true">
        {columns.map((column) => (
          <div key={column.name} className="flex-1 min-w-0 flex flex-col gap-1">
            {column.steps.map((step) => {
              const { tone } = words.state(step.state);
              const waits = step.state === "waiting";
              return (
                <div key={step.name} title={`${showHiddenChars(step.name)}: ${words.state(step.state).label}`}>
                  <div
                    className={`h-1.5 rounded-full ${tone === "busy" ? "bar-busy" : ""}`}
                    style={{ backgroundColor: waits ? "var(--line)" : toneStyles[tone].border === "var(--line)" ? "var(--quiet)" : toneStyles[tone].border }}
                  />
                  {names ? (
                    <div
                      className="hidden lg:block text-xs truncate pt-1"
                      style={{ color: waits ? "var(--muted)" : toneStyles[tone].color, fontWeight: tone === "busy" || tone === "asks" ? 600 : 400 }}
                    >
                      {showHiddenChars(step.name)}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

const by = (run: RunLine) => (run.startedBy.startsWith("schedule ") ? `by the ${showHiddenChars(run.startedBy)}` : `by ${showHiddenChars(run.startedBy)}`);

function ActiveStep({ step, doing }: { step: StepLine; doing: string | undefined }) {
  const { label, tone } = words.state(step.state);
  return (
    <div className="flex items-baseline gap-2 text-sm min-w-0">
      <span className="font-semibold shrink-0" style={{ color: toneStyles[tone].color }}>
        {showHiddenChars(step.name)}
      </span>
      <span className="truncate" style={{ color: "var(--muted)" }}>
        {showHiddenChars(step.reason ?? doing ?? step.doing ?? label)}
      </span>
    </div>
  );
}

/** The runs that aren't over, with their steps and what they do now. */
export function RunningNow({ client, runs, onOpenRun }: { client: Client; runs: RunLine[]; onOpenRun: (id: c.RunId) => void }) {
  const now = useNow(1000);
  const doing = useDoing(client, runs);
  if (runs.length === 0) return null;
  return (
    <section className="space-y-3" aria-labelledby="running-now">
      <h2 id="running-now" className="text-lg font-bold tracking-tight">
        Running now
      </h2>
      <div className={`grid grid-cols-1 gap-3 ${runs.length > 1 ? "2xl:grid-cols-2" : ""}`}>
        {runs.map((run) => {
          const { active, done, total } = runProgress(run);
          return (
            <button
              key={run.id}
              type="button"
              onClick={() => onOpenRun(run.id)}
              className="card p-4 text-left space-y-3 min-w-0 cursor-pointer hover:opacity-95"
              style={{ borderColor: "var(--busy)" }}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="font-semibold break-words">{showHiddenChars(run.title ?? run.name)}</div>
                  <div className="text-xs flex flex-wrap gap-x-1.5" style={{ color: "var(--muted)" }}>
                    {run.title ? <span>{showHiddenChars(run.name)} ·</span> : null}
                    <span>{by(run)} ·</span>
                    <span>
                      {done} of {total} steps done
                    </span>
                  </div>
                </div>
                <div className="shrink-0 text-right space-y-1">
                  <StateBadge state={run.state} />
                  <div className="text-sm font-semibold tabular-nums">{formatDuration(run.begin, now)}</div>
                </div>
              </div>
              <StepBars run={run} names />
              {run.waitingFor ? (
                <div className="text-sm font-medium" style={{ color: "var(--asks-ink)" }}>
                  Waiting in line for {showHiddenChars(run.waitingFor.name)}
                </div>
              ) : null}
              {active.length > 0 ? (
                <div className="space-y-1">
                  {active.map((step) => (
                    <ActiveStep key={step.name} step={step} doing={step.attempt && doing.get(step.attempt)} />
                  ))}
                </div>
              ) : null}
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** One line for a run that is over. */
export function RunRow({ run, now, onOpen }: { run: RunLine; now: number; onOpen: () => void }) {
  const { failed } = runProgress(run);
  return (
    <button type="button" onClick={onOpen} className="w-full px-4 py-3 flex items-center justify-between gap-4 text-left cursor-pointer hover:opacity-90" style={{ borderColor: "var(--line)" }}>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="font-semibold text-sm truncate">{showHiddenChars(run.title ?? run.name)}</div>
        <div className="text-xs flex flex-wrap items-center gap-x-1.5 gap-y-0.5" style={{ color: "var(--muted)" }}>
          {run.title ? <span>{showHiddenChars(run.name)} ·</span> : null}
          <span>{by(run)} ·</span>
          <span>
            {words.time(run.begin, now)}
            {run.end !== undefined ? " ·" : ""}
          </span>
          {run.end !== undefined ? <span>took {formatDuration(run.begin, run.end)}</span> : null}
        </div>
        {failed && run.state !== "succeeded" ? (
          <div className="text-xs truncate" style={{ color: "var(--bad)" }}>
            {showHiddenChars(failed.name)}: {showHiddenChars(failed.reason ?? words.state(failed.state).label)}
          </div>
        ) : null}
      </div>
      <div className="hidden md:block w-48 2xl:w-80 shrink-0">
        <StepBars run={run} />
      </div>
      <div className="shrink-0 md:w-28 text-right">
        <StateBadge state={run.state} />
      </div>
    </button>
  );
}

/** The last run of a pipeline, on its card. */
export function LastRun({ run, now }: { run: RunLine; now: number }) {
  const { active } = runProgress(run);
  return (
    <div className="space-y-2">
      <StepBars run={run} />
      <div className="flex items-center justify-between gap-2 text-xs" style={{ color: "var(--muted)" }}>
        <StateBadge state={run.state} />
        <span className="truncate">{isRunOver(run) || active.length === 0 ? words.time(run.begin, now) : active.map(({ name }) => showHiddenChars(name)).join(", ")}</span>
      </div>
    </div>
  );
}
