import type { RunLine, StepLine } from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import {
  describeDoing,
  describeLive,
  formatDuration,
  liveRuns,
  localTimes,
  runProgress,
  showHiddenChars,
  words,
} from "@runvo/screens";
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
type Doing = NonNullable<StepLine["doing"]>;

function useDoing(client: Client, runs: RunLine[]): Map<c.AttemptId, Doing> {
  const [doing, setDoing] = useState<Map<c.AttemptId, Doing>>(() => new Map());
  const attempts = runs
    .flatMap((run) => run.progress.flatMap(({ attempt }) => (attempt ? [attempt] : [])))
    .slice(0, MOST_FOLLOWED)
    .join();
  useEffect(() => {
    const topics = attempts
      .split(",")
      .flatMap((activity) => (activity ? [{ activity: activity as c.AttemptId }] : []));
    if (topics.length === 0) return;
    return client.live.follow(topics, (event) => {
      if (event.is === "activity")
        setDoing((before) =>
          new Map(before).set(event.attempt, {
            title: event.activity.title,
            kind: event.activity.kind,
            at: Date.now(),
          }),
        );
    });
  }, [client, attempts]);
  return doing;
}

/**
 * A step's state without its colour: a sign beside the name, and a bar that is hollow until the
 * step has begun.
 */
function look({ state, continuedAnyway, couldntCheck }: StepLine): {
  sign: string;
  color: string;
  bar: string;
} {
  if (couldntCheck) return { sign: "?", color: "var(--asks-ink)", bar: "bar-asks" };
  if (continuedAnyway) return { sign: "!", color: "var(--bad)", bar: "bar-allowed" };
  if (state === "waiting") return { sign: "", color: "var(--muted)", bar: "bar-open" };
  if (state === "skipped") return { sign: "–", color: "var(--muted)", bar: "bar-open" };
  if (state === "stopped" || state === "replaced")
    return { sign: "■", color: "var(--quiet)", bar: "bar-full" };
  const { tone } = words.state(state);
  if (tone === "good") return { sign: "✓", color: "var(--good)", bar: "bar-full" };
  if (tone === "bad") return { sign: "✕", color: "var(--bad)", bar: "bar-full bar-broken" };
  if (tone === "asks") return { sign: "?", color: "var(--asks-ink)", bar: "bar-asks" };
  return { sign: "●", color: "var(--busy)", bar: "bar-full bar-busy" };
}

const timeOf = ({ begin, end }: StepLine, now: number) =>
  begin === undefined ? undefined : formatDuration(begin, end ?? now);

/**
 * The steps from left to right, those of a group below each other. `now`: with their names and
 * times where there is room. `silent`: the steps without news.
 */
function StepMap({ run, now, silent }: { run: RunLine; now?: number; silent?: Set<string> }) {
  const { columns, done, total } = runProgress(run);
  return (
    <div>
      <span className="sr-only">
        {done} of {total} steps done
      </span>
      <div className="flex gap-1.5" aria-hidden="true">
        {columns.map((column) => (
          <div
            key={column.name}
            className={`flex-1 min-w-0 flex flex-col ${now === undefined ? "gap-1" : "gap-1 md:gap-2"}`}
          >
            {column.steps.map((step) => {
              const { sign, color, bar } = look(step);
              // The time of a step that works now is in the line above.
              const time =
                now === undefined || step.end === undefined ? undefined : timeOf(step, now);
              return (
                <div
                  key={step.name}
                  title={`${showHiddenChars(step.name)}: ${step.couldntCheck ? `Couldn’t check. ${step.reason ?? ""}` : step.continuedAnyway ? "Failed, and the run went on" : step.state === "stopped" && step.reason ? localTimes(step.reason) : words.state(step.state).label}`}
                >
                  <div
                    className={`bar ${silent?.has(step.name) ? "bar-full" : bar}`}
                    style={{ color }}
                  />
                  {now !== undefined ? (
                    <div
                      className="hidden md:block text-xs 2xl:text-sm pt-1 leading-snug"
                      style={{
                        color,
                        fontWeight: bar.includes("bar-busy") || bar === "bar-asks" ? 600 : 400,
                      }}
                    >
                      <div className="truncate">
                        {sign ? `${sign} ` : ""}
                        {showHiddenChars(step.name)}
                      </div>
                      {silent?.has(step.name) ? (
                        <div style={{ color: "var(--asks-ink)" }}>No news</div>
                      ) : null}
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

const by = ({ startedBy }: RunLine) =>
  `${startedBy.startsWith("schedule ") ? "by the" : "by"} ${showHiddenChars(startedBy)}`;

/** Short facts beside each other. Each stays whole when the line breaks. */
function Facts({ children }: { children: ReactNode[] }) {
  return (
    <div
      className="facts text-xs 2xl:text-sm flex flex-wrap items-center gap-y-0.5"
      style={{ color: "var(--muted)" }}
    >
      {children}
    </div>
  );
}

const Fact = ({ children }: { children: ReactNode }) => (
  <span className="max-w-full break-words">{children}</span>
);

function ActiveStep({
  step,
  doing,
  now,
}: {
  step: StepLine;
  doing: Doing | undefined;
  now: number;
}) {
  const { sign, color } = look(step);
  const { text, silent } =
    step.reason || !doing
      ? {
          text: step.reason ? localTimes(step.reason) : words.state(step.state).label,
          silent: false,
        }
      : describeDoing(doing, now);
  const time = timeOf(step, now);
  return (
    <div className="text-sm min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <span className="font-semibold" style={{ color }}>
          {sign} {showHiddenChars(step.name)}
        </span>
        {time ? <span className="tabular-nums">for {time}</span> : null}
        {doing?.at === undefined ? null : silent ? (
          <span className="font-semibold" style={{ color: "var(--asks-ink)" }}>
            no news for {formatDuration(doing.at, now).split(" ")[0]}
          </span>
        ) : (
          <span style={{ color: "var(--muted)" }}>last news {words.time(doing.at, now)}</span>
        )}
      </div>
      <div className="[overflow-wrap:anywhere]" style={{ color: "var(--muted)" }}>
        {showHiddenChars(text)}
      </div>
    </div>
  );
}

/** For a phone, where the map has no room for names. */
function StepList({ run, now, silent }: { run: RunLine; now: number; silent: Set<string> }) {
  return (
    <ol className="list-none p-0 text-sm space-y-1.5">
      {runProgress(run).columns.map((column) => (
        <li
          key={column.name}
          className={column.steps.length > 1 ? "border-l-2 pl-2.5 space-y-1.5" : ""}
          style={{ borderColor: "var(--track)" }}
        >
          {column.steps.map((step) => {
            const { sign, color } = look(step);
            const ended = step.state === "stopped" || step.couldntCheck ? step.reason : undefined;
            return (
              <div
                key={step.name}
                className="flex flex-wrap items-baseline justify-between gap-x-3"
              >
                <span className="min-w-0 break-words" style={{ color }}>
                  {sign || "○"} {showHiddenChars(step.name)}
                </span>
                <span className="shrink-0 tabular-nums" style={{ color: "var(--muted)" }}>
                  {step.couldntCheck
                    ? "Couldn’t check"
                    : step.continuedAnyway
                      ? "Failed, went on"
                      : step.state === "waiting"
                        ? "Not yet"
                        : words.state(step.state).label}{" "}
                  {timeOf(step, now)}
                  {silent.has(step.name) ? (
                    <span style={{ color: "var(--asks-ink)" }}>, no news</span>
                  ) : null}
                </span>
                {ended ? (
                  <span
                    className="basis-full [overflow-wrap:anywhere]"
                    style={{ color: "var(--muted)" }}
                  >
                    {showHiddenChars(localTimes(ended))}
                  </span>
                ) : null}
              </div>
            );
          })}
        </li>
      ))}
    </ol>
  );
}

export const Arrow = () => (
  <span aria-hidden="true" className="card-arrow">
    ›
  </span>
);

type OpenRun = (id: c.RunId, step?: c.StepName) => void;

type Shown = {
  client: Client;
  runs: RunLine[];
  projects?: Map<c.ProjectId, string>;
  onOpenRun: OpenRun;
};

function LiveCard({
  run,
  now,
  doing,
  project,
  onOpen,
}: {
  run: RunLine;
  now: number;
  doing: Map<c.AttemptId, Doing>;
  project: string | undefined;
  onOpen: () => void;
}) {
  const { active, asking, done, total, next } = runProgress(run);
  const newest = (step: StepLine) => (step.attempt && doing.get(step.attempt)) ?? step.doing;
  const silent = new Set<string>(
    active
      .filter((step) => describeDoing(newest(step) ?? { title: "" }, now).silent)
      .map(({ name }) => name),
  );
  const [showSteps, setShowSteps] = useState(false);
  const ask = asking[0]?.ask;
  const issue = run.progress.find((step) => step.couldntCheck);
  const title = showHiddenChars(run.title ?? run.name);
  return (
    <div
      className="card card-open relative p-4 w-full flex flex-col gap-3 min-w-0"
      style={{
        borderColor: ask ? "var(--asks)" : "var(--busy)",
        ...(ask && { backgroundColor: "var(--asks-soft)" }),
      }}
    >
      <button
        type="button"
        onClick={onOpen}
        className="card-cover"
        aria-label={ask ? `Review: ${title}. ${showHiddenChars(ask.text)}` : `Open ${title}`}
      />
      <div className="space-y-1 w-full">
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
            <span className="font-semibold text-base 2xl:text-lg leading-snug break-words min-w-0">
              {title}
            </span>
            <span className="inline-flex items-center gap-3">
              {ask ? (
                <AskPill>
                  Waiting for you for {formatDuration(ask.since, now).split(" ")[0]}
                </AskPill>
              ) : (
                <>
                  <StateBadge state={run.state} />
                  <span className="text-sm font-semibold tabular-nums">
                    {formatDuration(run.begin, now)}
                  </span>
                </>
              )}
            </span>
          </div>
          <Arrow />
        </div>
        <Facts>
          {project ? <Fact>{showHiddenChars(project)}</Fact> : null}
          {run.title ? <Fact>{showHiddenChars(run.name)}</Fact> : null}
          <Fact>
            {done} of {total} steps done
          </Fact>
          {ask ? <Fact>started {words.time(run.begin, now)}</Fact> : null}
          <Fact>{by(run)}</Fact>
        </Facts>
      </div>
      {ask ? (
        <div className="w-full flex flex-wrap items-center gap-x-5 gap-y-3">
          <span
            className="font-semibold 2xl:text-lg line-clamp-3 break-words min-w-0"
            style={{ color: "var(--asks-ink)" }}
          >
            {showHiddenChars(ask.text)}
          </span>
          <span aria-hidden="true" className="btn btn-primary shrink-0">
            Review
          </span>
        </div>
      ) : null}
      {issue ? (
        <p className="text-sm break-words" style={{ color: "var(--asks-ink)" }}>
          {showHiddenChars(issue.name)} couldn’t check. {showHiddenChars(issue.reason ?? "")}
          {issue.retryAt !== undefined
            ? ` Tries again at ${new Date(issue.retryAt).toLocaleTimeString()}.`
            : ""}
        </p>
      ) : null}
      {active.length > asking.length ? (
        <div className="space-y-1 w-full">
          {active
            .filter((step) => !step.ask)
            .map((step) => (
              <ActiveStep key={step.name} step={step} now={now} doing={newest(step)} />
            ))}
        </div>
      ) : null}
      <div className="w-full">
        <StepMap run={run} now={now} silent={silent} />
      </div>
      <div className="md:hidden space-y-2">
        <div
          className="flex items-center justify-between gap-3 text-sm"
          style={{ color: "var(--muted)" }}
        >
          <span className="min-w-0 break-words">
            {next ? `${ask ? "After your answer" : "Next"}: ${showHiddenChars(next)}` : ""}
          </span>
          <button
            type="button"
            className="btn text-sm min-h-11 shrink-0 relative"
            aria-expanded={showSteps}
            onClick={() => setShowSteps((shown) => !shown)}
          >
            {showSteps ? "Hide steps" : "Show steps"}
          </button>
        </div>
        {showSteps ? <StepList run={run} now={now} silent={silent} /> : null}
      </div>
    </div>
  );
}

function LiveSection({
  title,
  id,
  client,
  runs,
  projects,
  onOpenRun,
}: Shown & { title: string; id: string }) {
  const now = useNow(1000);
  const doing = useDoing(client, runs);
  if (runs.length === 0) return null;
  return (
    <section className="space-y-3" aria-labelledby={id}>
      <h2 id={id} className="text-lg font-bold tracking-tight">
        {title}
      </h2>
      {runs.map((run) => (
        <LiveCard
          key={run.id}
          run={run}
          now={now}
          doing={doing}
          project={projects?.get(run.project)}
          onOpen={() => onOpenRun(run.id)}
        />
      ))}
    </section>
  );
}

export const WaitingForYou = (shown: Shown) => (
  <LiveSection
    {...shown}
    runs={liveRuns(shown.runs).asking}
    id="waiting-for-you"
    title="Waiting for you"
  />
);

export const RunningNow = (shown: Shown) => (
  <LiveSection
    {...shown}
    runs={liveRuns(shown.runs).working}
    id="running-now"
    title="Running now"
  />
);

/**
 * The runs that wait for another one to end: nothing happens in them yet, so a line each is enough.
 */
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
            <button
              key={run.id}
              type="button"
              onClick={() => onOpenRun(run.id)}
              className="card-open w-full px-4 py-3 text-left flex items-start justify-between gap-3"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="font-semibold text-sm 2xl:text-base break-words">
                  {showHiddenChars(run.title ?? run.name)}
                </div>
                <div className="text-sm break-words text-pretty">
                  {run.waitingFor
                    ? `Starts after: ${showHiddenChars(run.waitingFor.name)}`
                    : "Starts as soon as there is room"}
                </div>
                <Facts>
                  {project ? <Fact>{showHiddenChars(project)}</Fact> : null}
                  {run.title ? <Fact>{showHiddenChars(run.name)}</Fact> : null}
                  <Fact>{by(run)}</Fact>
                </Facts>
              </div>
              <Arrow />
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** How a run ended. One that went on without a failed step isn't as good as the others. */
function EndBadge({ run }: { run: RunLine }) {
  const { broken, unchecked } = runProgress(run);
  const failed = broken.length - unchecked;
  if (run.ending === "couldnt_check") return <StateBadge state={run.ending} />;
  if (run.state !== "succeeded" || broken.length === 0) return <StateBadge state={run.state} />;
  return (
    <span
      className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap border border-dashed 2xl:text-sm"
      style={{ color: "var(--asks-ink)", borderColor: "var(--asks-ink)" }}
    >
      Done,{" "}
      {[failed && `${failed} failed`, unchecked && `${unchecked} not checked`]
        .filter(Boolean)
        .join(", ")}
    </span>
  );
}

/** One line for a run that is over. */
function RunRow({
  run,
  now,
  project,
  onOpen,
}: {
  run: RunLine;
  now: number;
  project: string | undefined;
  onOpen: (step?: c.StepName) => void;
}) {
  const { note, broken } = runProgress(run);
  const title = showHiddenChars(run.title ?? run.name);
  return (
    <div className="card-open relative w-full px-4 py-3 grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[8.5rem_minmax(0,3fr)_minmax(10rem,2fr)_auto] items-center gap-x-4 gap-y-2">
      <button
        type="button"
        onClick={() => onOpen()}
        className="card-cover"
        aria-label={`Open ${title}`}
      />
      <div className="hidden md:block">
        <EndBadge run={run} />
      </div>
      <div className="min-w-0 space-y-1 md:space-y-0.5">
        <div className="font-semibold text-sm 2xl:text-base break-words text-pretty">{title}</div>
        <Facts>
          <span className="md:hidden">
            <EndBadge run={run} />
          </span>
          {project ? <Fact>{showHiddenChars(project)}</Fact> : null}
          {run.title ? <Fact>{showHiddenChars(run.name)}</Fact> : null}
          <Fact>{words.time(run.end ?? run.begin, now)}</Fact>
          {run.end !== undefined ? <Fact>took {formatDuration(run.begin, run.end)}</Fact> : null}
          <span className="hidden md:inline">{by(run)}</span>
        </Facts>
        {note ? (
          <div
            className="text-xs 2xl:text-sm break-words"
            style={{
              color:
                run.ending === "couldnt_check"
                  ? "var(--asks-ink)"
                  : run.state === "failed" || run.state === "interrupted"
                    ? "var(--bad)"
                    : "var(--ink)",
            }}
          >
            {showHiddenChars(note)}
          </div>
        ) : null}
        {broken.map((step) => (
          <button
            key={step}
            type="button"
            onClick={() => onOpen(step)}
            className="relative block text-sm font-semibold underline cursor-pointer min-h-11 md:min-h-0"
          >
            See what {showHiddenChars(step)} did
          </button>
        ))}
      </div>
      <div
        className={`${note ? "" : "hidden"} md:block order-last md:order-none col-span-2 md:col-span-1`}
        style={{ opacity: note ? 1 : 0.45 }}
      >
        <StepMap run={run} />
      </div>
      <Arrow />
    </div>
  );
}

/** The runs that are over, the last one first. */
export function RecentRuns({
  runs,
  projects,
  now,
  onOpenRun,
}: Omit<Shown, "client"> & { now: number }) {
  return (
    <div className="card divide-y divide-(--line)">
      {runs.map((run) => (
        <RunRow
          key={run.id}
          run={run}
          now={now}
          project={projects?.get(run.project)}
          onOpen={(step) => onOpenRun(run.id, step)}
        />
      ))}
    </div>
  );
}

/** What a pipeline or a project does now, or how its last run ended. */
export function LastRun({
  last,
  live,
  now,
  none,
}: {
  last: RunLine | undefined;
  live: RunLine[];
  now: number;
  none: string;
}) {
  if (live.length)
    return (
      <span
        className="text-sm font-semibold"
        style={{ color: liveRuns(live).asking.length ? "var(--asks-ink)" : "var(--busy)" }}
      >
        {describeLive(live)}
      </span>
    );
  if (!last)
    return (
      <span className="text-sm" style={{ color: "var(--muted)" }}>
        {none}
      </span>
    );
  return (
    <span className="flex flex-wrap items-center gap-2 text-sm" style={{ color: "var(--muted)" }}>
      <span>Last run</span>
      <EndBadge run={last} />
      <span>{words.time(last.end ?? last.begin, now)}</span>
    </span>
  );
}
