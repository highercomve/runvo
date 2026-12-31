import type { Operations } from "@runvo/api";
import type { Client } from "@runvo/client";
import { openWaitingStarts, showHiddenChars } from "@runvo/screens";
import { Link } from "@tanstack/react-router";
import { useId, useRef } from "react";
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
  const { screen, state } = useScreen(
    () => openWaitingStarts(client, { project, pipeline, restartOf }, browserTimers),
    [client, project, pipeline, restartOf],
  );
  if (!state) return null;
  const { items, recent, pending, problems } = state;
  if (!items.length && !recent.length && !problems.length) return null;
  return (
    <section aria-labelledby={heading} className="card min-w-0 p-4 space-y-2 wrap-anywhere">
      <h2 ref={headingRef} id={heading} tabIndex={-1} className="font-semibold">
        {items.length ? "Starts waiting" : "Recent starts"}
      </h2>
      <ProblemsList problems={problems} />
      <ul aria-live="polite" className="space-y-2">
        {items.map((start) => {
          const sameSecond = items.filter(
            (other) =>
              other.pipeline === start.pipeline &&
              Math.floor(other.at / 1000) === Math.floor(start.at / 1000),
          );
          const sameTime = sameSecond.filter((other) => other.at === start.at);
          const time = startTime(start.at, sameSecond.length > 1);
          const number = sameTime.length > 1 ? ` · Start ${sameTime.indexOf(start) + 1}` : "";
          const name = showHiddenChars(start.name);
          const previous = start.restartOf;
          return (
            <li
              key={start.id}
              className="flex flex-wrap items-center justify-between gap-2 text-sm"
            >
              <div className="min-w-0 max-w-full">
                <p className="font-medium">{name}</p>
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
                type="button"
                className="btn"
                aria-label={`Stop ${name} at ${time}${number}`}
                disabled={start.stopping || pending.includes(start.id)}
                onClick={(event) => {
                  if (document.activeElement === event.currentTarget) headingRef.current?.focus();
                  void screen?.stop(start.id);
                }}
              >
                Stop
              </button>
            </li>
          );
        })}
        {recent.map((start) => (
          <li key={start.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span>{showHiddenChars(start.name)}</span>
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
        ))}
      </ul>
    </section>
  );
}
