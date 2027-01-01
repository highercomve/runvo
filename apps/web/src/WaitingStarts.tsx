import type { Operations } from "@runvo/api";
import type { Client } from "@runvo/client";
import { openWaitingStarts, showHiddenChars } from "@runvo/screens";
import { Link } from "@tanstack/react-router";
import { useCallback, useId, useRef, useState } from "react";
import { browserTimers, ProblemsList } from "./components";
import { useScreen } from "./useScreen";

export const confirmWaitingStart = () =>
  window.confirm("A start with the same inputs is waiting. Start another?");

function startTime(at: number, precise = false) {
  return new Date(at).toLocaleString(
    undefined,
    precise
      ? {
          year: "numeric",
          month: "numeric",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit",
          fractionalSecondDigits: 3,
        }
      : undefined,
  );
}

type ListedStart =
  | Operations["start.waiting"]["out"]["items"][number]
  | NonNullable<Operations["start.waiting"]["out"]["recent"]>[number];

function startLabels(start: ListedStart, starts: ListedStart[]) {
  const sameName = starts.filter(
    (other) => other.name === start.name && other.pipeline !== start.pipeline,
  );
  const shortId = start.pipeline.slice(-8);
  const pipelineLabel = !sameName.length
    ? ""
    : sameName.some((other) => other.pipeline.endsWith(shortId))
      ? start.pipeline
      : shortId;
  const sameTime = starts
    .filter((other) => other.pipeline === start.pipeline && other.at === start.at)
    .sort((a, b) => a.id.localeCompare(b.id));
  const number = sameTime.length > 1 ? ` · Start ${sameTime.indexOf(start) + 1}` : "";
  return {
    name: showHiddenChars(start.name) + (pipelineLabel ? ` · Pipeline ${pipelineLabel}` : ""),
    link: !!pipelineLabel,
    time: startTime(start.at, true),
    number,
  };
}

function StartName({ start, name, link }: { start: ListedStart; name: string; link: boolean }) {
  return link ? (
    <Link
      to="/projects/$projectId/pipelines/$pipelineId"
      params={{ projectId: start.project, pipelineId: start.pipeline }}
      className="underline"
    >
      {name}
    </Link>
  ) : (
    name
  );
}

function StartTime({ at, label }: { at: number; label?: string }) {
  return <time dateTime={new Date(at).toISOString()}>{label ?? startTime(at)}</time>;
}

export function WaitingStarts({
  client,
  project,
  pipeline,
  restartOf,
}: { client: Client } & Omit<Operations["start.waiting"]["in"], "recent">) {
  const heading = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [allWaiting, setAllWaiting] = useState(false);
  const [allRecent, setAllRecent] = useState(false);
  // The page stays where it is, so that a person keeps their place in a long list.
  const focusHeading = useCallback(() => headingRef.current?.focus({ preventScroll: true }), []);
  const leavingRef = useCallback(
    (button: HTMLButtonElement | null) => {
      if (!button) return;
      return () => {
        if (document.activeElement === button) focusHeading();
      };
    },
    [focusHeading],
  );
  const { screen, state } = useScreen(
    () => openWaitingStarts(client, { project, pipeline, restartOf }, browserTimers),
    [client, project, pipeline, restartOf],
  );
  if (!state) return null;
  const { items, recent, pending, problems } = state;
  if (!items.length && !recent.length && !problems.length) return null;
  const starts = [...items, ...recent];
  const waitingLimit = items.length > 2 || recent.length > 2 ? 1 : 2;
  const recentLimit = items.length ? 1 : 2;
  return (
    <section aria-labelledby={heading} className="card min-w-0 p-4 space-y-2 wrap-anywhere">
      <h2 ref={headingRef} id={heading} tabIndex={-1} className="font-semibold">
        {items.length ? "Starts waiting" : "Recent starts"}
      </h2>
      <ProblemsList problems={problems} />
      {items.length > 0 && recent.length > 0 && (
        <h3 className="text-sm font-medium">Recent starts</h3>
      )}
      {recent.length > recentLimit && (
        <button
          ref={leavingRef}
          type="button"
          className="btn"
          aria-expanded={allRecent}
          onClick={() => setAllRecent(!allRecent)}
        >
          {allRecent ? "Show fewer recent starts" : `Show all ${recent.length} recent starts`}
        </button>
      )}
      <ul aria-live="polite" className="space-y-2">
        {recent.slice(0, allRecent ? undefined : recentLimit).map((start) => {
          const { name, link, time, number } = startLabels(start, starts);
          return (
            <li key={start.id} className="flex flex-wrap items-center gap-x-2 text-sm">
              <span>
                <StartName start={start} name={name} link={link} />
              </span>
              <span>
                <StartTime at={start.at} label={time} />
                {number}
              </span>
              {"run" in start ? (
                <Link to="/runs/$runId" params={{ runId: start.run }} className="underline">
                  Open run
                </Link>
              ) : "stoppedBy" in start ? (
                <span>Stopped by {showHiddenChars(start.stoppedBy)}.</span>
              ) : (
                <span>{showHiddenChars(start.problem)}</span>
              )}
            </li>
          );
        })}
      </ul>
      {items.length > 0 && recent.length > 0 && (
        <h3 className="text-sm font-medium">Waiting now</h3>
      )}
      {items.length > waitingLimit && (
        <button
          ref={leavingRef}
          type="button"
          className="btn"
          aria-expanded={allWaiting}
          onClick={() => setAllWaiting(!allWaiting)}
        >
          {allWaiting ? "Show fewer waiting starts" : `Show all ${items.length} waiting starts`}
        </button>
      )}
      <ul aria-live="polite" className="space-y-2">
        {items.slice(0, allWaiting ? undefined : waitingLimit).map((start) => {
          const { name, link, time, number } = startLabels(start, starts);
          const previous = start.restartOf;
          return (
            <li
              key={start.id}
              className="flex flex-wrap items-center justify-between gap-2 text-sm"
            >
              <div className="min-w-0 max-w-full">
                <p className="font-medium">
                  <StartName start={start} name={name} link={link} />
                </p>
                {previous ? (
                  <p>
                    {"Restart of "}
                    {previous === restartOf ? (
                      "this run"
                    ) : (
                      <Link to="/runs/$runId" params={{ runId: previous }} className="underline">
                        {start.restartAt === undefined ? (
                          `Run ${previous}`
                        ) : (
                          <>
                            Run from <StartTime at={start.restartAt} />
                          </>
                        )}
                      </Link>
                    )}
                  </p>
                ) : null}
                <p>
                  {showHiddenChars(start.startedBy)} · <StartTime at={start.at} label={time} />
                  {number}
                </p>
                <p>{showHiddenChars(start.reason)}</p>
                {start.since !== start.at ? (
                  <p>
                    Since <StartTime at={start.since} />
                  </p>
                ) : null}
              </div>
              <button
                ref={leavingRef}
                type="button"
                className="btn aria-disabled:opacity-50"
                aria-label={`Stop ${name} at ${time}${number}`}
                aria-disabled={start.stopping}
                disabled={pending.includes(start.id)}
                onClick={(event) => {
                  if (start.stopping) return;
                  if (document.activeElement === event.currentTarget) focusHeading();
                  void screen?.stop(start.id);
                }}
              >
                Stop
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
