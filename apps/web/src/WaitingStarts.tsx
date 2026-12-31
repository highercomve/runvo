import type { Operations } from "@runvo/api";
import type { Client } from "@runvo/client";
import { openWaitingStarts, showHiddenChars } from "@runvo/screens";
import { Link } from "@tanstack/react-router";
import { useId } from "react";
import { browserTimers, ProblemsList } from "./components";
import { useScreen } from "./useScreen";

export const confirmWaitingStart = () =>
  window.confirm("A start with the same inputs is waiting. Start another?");

function StartTime({ at }: { at: number }) {
  const time = new Date(at);
  return <time dateTime={time.toISOString()}>{time.toLocaleString()}</time>;
}

export function WaitingStarts({
  client,
  project,
  pipeline,
  restartOf,
}: { client: Client } & Omit<Operations["start.waiting"]["in"], "recent">) {
  const heading = useId();
  const { screen, state } = useScreen(
    () => openWaitingStarts(client, { project, pipeline, restartOf }, browserTimers),
    [client, project, pipeline, restartOf],
  );
  if (!state) return null;
  const { items, recent, pending, problems } = state;
  if (!items.length && !recent.length && !problems.length) return null;
  return (
    <section aria-labelledby={heading} className="card p-4 space-y-2">
      <h2 id={heading} className="font-semibold">
        {items.length ? "Starts waiting" : "Recent starts"}
      </h2>
      <ProblemsList problems={problems} />
      <ul aria-live="polite" className="space-y-2">
        {items.map((start) => (
          <li key={start.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <div>
              <p className="font-medium">
                {showHiddenChars(start.name)}
                {start.restartOf ? (
                  <>
                    {" · Restart of "}
                    <Link
                      to="/runs/$runId"
                      params={{ runId: start.restartOf }}
                      className="underline"
                    >
                      run
                    </Link>
                  </>
                ) : null}
              </p>
              <p>
                {showHiddenChars(start.startedBy)} · <StartTime at={start.at} />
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
              disabled={start.stopping || pending.includes(start.id)}
              onClick={() => void screen?.stop(start.id)}
            >
              Stop
            </button>
          </li>
        ))}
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
