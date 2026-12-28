import type { RunLine, StepLine } from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { formatDuration, liveRuns, runProgress, showHiddenChars, words } from "@runvo/screens";
import { type ReactNode, useEffect, useState } from "react";
import { AskPill, StateBadge, toneStyles } from "./components";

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

/** True on a monitor that has room for a second column. */
export function useBigMonitor(): boolean {
  const [query] = useState(() => window.matchMedia("(min-width: 1536px)"));
  const [big, setBig] = useState(query.matches);
  useEffect(() => {
    const read = () => setBig(query.matches);
    query.addEventListener("change", read);
    return () => query.removeEventListener("change", read);
  }, [query]);
  return big;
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

/** A step's state without its colour: a sign beside the name, and a bar that is hollow until the step has begun. */
function look({ state, continuedAnyway }: StepLine): { sign: string; color: string; bar: string } {
  if (continuedAnyway) return { sign: "!", color: "var(--bad)", bar: "bar-allowed" };
  if (state === "waiting") return { sign: "", color: "var(--muted)", bar: "bar-open" };
  if (state === "skipped") return { sign: "–", color: "var(--muted)", bar: "bar-open" };
  if (state === "stopped" || state === "replaced") return { sign: "■", color: "var(--quiet)", bar: "bar-full" };
  const { tone } = words.state(state);
  if (tone === "good") return { sign: "✓", color: "var(--good)", bar: "bar-full" };
  if (tone === "bad") return { sign: "✕", color: "var(--bad)", bar: "bar-full bar-broken" };
  if (tone === "asks") return { sign: "?", color: "var(--asks-ink)", bar: "bar-asks" };
  return { sign: "●", color: "var(--busy)", bar: "bar-full bar-busy" };
}

const timeOf = ({ begin, end }: StepLine, now: number) => (begin === undefined ? undefined : formatDuration(begin, end ?? now));

/** The steps from left to right, those of a group below each other. `now`: with their names and times where there is room. */
function StepMap({ run, now }: { run: RunLine; now?: number }) {
  const { columns, done, total } = runProgress(run);
  return (
    <div>
      <span className="sr-only">
        {done} of {total} steps done
      </span>
      <div className="flex gap-1.5" aria-hidden="true">
        {columns.map((column) => (
          <div key={column.name} className={`flex-1 min-w-0 flex flex-col ${now === undefined ? "gap-1" : "gap-1 md:gap-2"}`}>
            {column.steps.map((step) => {
              const { sign, color, bar } = look(step);
              const time = now === undefined ? undefined : timeOf(step, now);
              return (
                <div key={step.name} title={`${showHiddenChars(step.name)}: ${step.continuedAnyway ? "Failed, and the run went on" : words.state(step.state).label}`}>
                  <div className={`bar ${bar}`} style={{ color }} />
                  {now !== undefined ? (
                    <div className="hidden md:block text-xs 2xl:text-sm pt-1 leading-tight" style={{ color, fontWeight: bar.includes("bar-busy") || bar === "bar-asks" ? 600 : 400 }}>
                      <div className="truncate">
                        {sign ? `${sign} ` : ""}
                        {showHiddenChars(step.name)}
                      </div>
                      {time ? <div className="tabular-nums font-normal">{time}</div> : null}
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

const by = ({ startedBy }: RunLine) => `${startedBy.startsWith("schedule ") ? "by the" : "by"} ${showHiddenChars(startedBy)}`;

/** Short facts beside each other. Each stays whole when the line breaks. */
function Facts({ children }: { children: ReactNode[] }) {
  return (
    <div className="text-xs 2xl:text-sm flex flex-wrap gap-x-3 gap-y-0.5" style={{ color: "var(--muted)" }}>
      {children}
    </div>
  );
}
const Fact = ({ children }: { children: ReactNode }) => <span className="max-w-full break-words">{children}</span>;

function ActiveStep({ step, doing, now }: { step: StepLine; doing: string | undefined; now: number }) {
  const { sign, color } = look(step);
  return (
    <div className="flex flex-wrap md:flex-nowrap items-baseline gap-x-3 text-sm min-w-0">
      <span className="font-semibold shrink-0" style={{ color }}>
        {sign} {showHiddenChars(step.name)}
      </span>
      <span className="shrink-0 tabular-nums">{timeOf(step, now)}</span>
      <span className="w-full md:w-auto min-w-0 line-clamp-2 md:line-clamp-1 [overflow-wrap:anywhere]" style={{ color: "var(--muted)" }}>
        {showHiddenChars(step.reason ?? doing ?? step.doing ?? words.state(step.state).label)}
      </span>
    </div>
  );
}

type Shown = { client: Client; runs: RunLine[]; projects?: Map<c.ProjectId, string>; onOpenRun: (id: c.RunId) => void };

function LiveCard({ run, now, doing, project, onOpen }: { run: RunLine; now: number; doing: Map<c.AttemptId, string>; project: string | undefined; onOpen: () => void }) {
  const { active, asking, done, total, next } = runProgress(run);
  const question = asking[0]?.ask?.text;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="card card-open p-4 w-full text-left flex flex-col gap-3 min-w-0"
      style={{ borderColor: question === undefined ? "var(--busy)" : "var(--asks)", ...(question !== undefined && { backgroundColor: "var(--asks-soft)" }) }}
    >
      <div className="space-y-1 w-full">
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
            <span className="font-semibold text-base 2xl:text-lg leading-snug break-words min-w-0">{showHiddenChars(run.title ?? run.name)}</span>
            <span className="inline-flex items-center gap-3">
              {question === undefined ? <StateBadge state={run.state} /> : <AskPill>Waiting for you</AskPill>}
              <span className="text-sm font-semibold tabular-nums">{formatDuration(run.begin, now)}</span>
            </span>
          </div>
          <span aria-hidden="true" className="card-arrow">
            ›
          </span>
        </div>
        <Facts>
          {project ? <Fact>{showHiddenChars(project)}</Fact> : null}
          {run.title ? <Fact>{showHiddenChars(run.name)}</Fact> : null}
          <Fact>
            {done} of {total} steps done
          </Fact>
          <Fact>{by(run)}</Fact>
        </Facts>
      </div>
      {question === undefined ? null : (
        <div className="w-full flex flex-wrap items-center justify-between gap-3">
          <span className="font-semibold line-clamp-3 break-words min-w-0" style={{ color: "var(--asks-ink)" }}>
            {showHiddenChars(question)}
          </span>
          <span className="btn btn-primary shrink-0">Review</span>
        </div>
      )}
      {active.length > asking.length ? (
        <div className="space-y-1 w-full">
          {active
            .filter((step) => !step.ask)
            .map((step) => (
              <ActiveStep key={step.name} step={step} now={now} doing={step.attempt && doing.get(step.attempt)} />
            ))}
        </div>
      ) : null}
      <div className="w-full">
        <StepMap run={run} now={now} />
      </div>
      {next ? (
        <div className="md:hidden text-xs" style={{ color: "var(--muted)" }}>
          Next: {showHiddenChars(next)}
        </div>
      ) : null}
    </button>
  );
}

function LiveSection({ title, id, client, runs, projects, onOpenRun }: Shown & { title: string; id: string }) {
  const now = useNow(1000);
  const doing = useDoing(client, runs);
  if (runs.length === 0) return null;
  return (
    <section className="space-y-3" aria-labelledby={id}>
      <h2 id={id} className="text-lg font-bold tracking-tight">
        {title}
      </h2>
      {runs.map((run) => (
        <LiveCard key={run.id} run={run} now={now} doing={doing} project={projects?.get(run.project)} onOpen={() => onOpenRun(run.id)} />
      ))}
    </section>
  );
}

export const WaitingForYou = (shown: Shown) => <LiveSection {...shown} runs={liveRuns(shown.runs).asking} id="waiting-for-you" title="Waiting for you" />;
export const RunningNow = (shown: Shown) => <LiveSection {...shown} runs={liveRuns(shown.runs).working} id="running-now" title="Running now" />;

/** The runs that wait for another one to end: nothing happens in them yet, so a line each is enough. */
export function InLine({ runs, projects, onOpenRun }: Omit<Shown, "client">) {
  const { inLine } = liveRuns(runs);
  if (inLine.length === 0) return null;
  return (
    <section className="space-y-3" aria-labelledby="in-line">
      <h2 id="in-line" className="text-lg font-bold tracking-tight">
        In line
      </h2>
      <div className="card divide-y divide-(--line)">
        {inLine.map((run) => {
          const project = projects?.get(run.project);
          return (
            <button key={run.id} type="button" onClick={() => onOpenRun(run.id)} className="card-open w-full px-4 py-3 text-left flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <div className="font-semibold text-sm 2xl:text-base break-words">{showHiddenChars(run.title ?? run.name)}</div>
                <div className="text-sm break-words">{run.waitingFor ? `Starts after: ${showHiddenChars(run.waitingFor.name)}` : "Starts as soon as there is room"}</div>
                <Facts>
                  {project ? <Fact>{showHiddenChars(project)}</Fact> : null}
                  {run.title ? <Fact>{showHiddenChars(run.name)}</Fact> : null}
                  <Fact>{by(run)}</Fact>
                </Facts>
              </div>
              <span aria-hidden="true" className="card-arrow">
                ›
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** One line for a run that is over. */
export function RunRow({ run, now, onOpen }: { run: RunLine; now: number; onOpen: () => void }) {
  const { note } = runProgress(run);
  return (
    <button type="button" onClick={onOpen} className="card-open w-full px-4 py-3 text-left grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,1fr)_12rem_6.5rem] items-center gap-x-5 gap-y-2">
      <div className="min-w-0 space-y-0.5">
        <div className="font-semibold text-sm 2xl:text-base line-clamp-2 break-words">{showHiddenChars(run.title ?? run.name)}</div>
        <Facts>
          {run.title ? <Fact>{showHiddenChars(run.name)}</Fact> : null}
          <Fact>{words.time(run.begin, now)}</Fact>
          {run.end !== undefined ? <Fact>took {formatDuration(run.begin, run.end)}</Fact> : null}
          <Fact>{by(run)}</Fact>
        </Facts>
        {note ? (
          <div className="text-xs 2xl:text-sm line-clamp-2 break-words" style={{ color: run.state === "failed" || run.state === "interrupted" ? "var(--bad)" : "var(--ink)" }}>
            {showHiddenChars(note)}
          </div>
        ) : null}
      </div>
      <div className="order-last md:order-none col-span-2 md:col-span-1">
        <StepMap run={run} />
      </div>
      <div className="self-start md:self-center md:text-right">
        <StateBadge state={run.state} />
      </div>
    </button>
  );
}

/** What a pipeline does now, or how its last run ended. */
export function PipelineRuns({ last, live, now }: { last: RunLine | undefined; live: string | undefined; now: number }) {
  if (live)
    return (
      <span className="text-sm font-semibold" style={{ color: live.includes("waiting for you") ? "var(--asks-ink)" : "var(--busy)" }}>
        {live}
      </span>
    );
  if (!last)
    return (
      <span className="text-sm" style={{ color: "var(--muted)" }}>
        No runs yet
      </span>
    );
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm" style={{ color: "var(--muted)" }}>
      <span>Last run</span>
      <StateBadge state={last.state} />
      <span>{words.time(last.end ?? last.begin, now)}</span>
    </div>
  );
}
