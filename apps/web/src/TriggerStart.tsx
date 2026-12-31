import type { WebCall } from "@runvo/api";
import type { RunId } from "@runvo/core";
import { showHiddenChars } from "@runvo/screens";
import { Link } from "@tanstack/react-router";

const button = "btn text-xs min-h-[44px] sm:min-h-[34px]";
const border = { borderColor: "var(--line)" };

const results = {
  pending: "Received",
  checking: "Checking code",
  held: "Held",
  refused: "Refused",
  skipped: "Skipped",
  started: "Started",
};

export function TriggerStart({
  call,
  release,
  follows,
  startLabel,
}: {
  call: WebCall;
  release: (start: boolean) => void;
  follows?: RunId;
  startLabel?: string;
}) {
  return (
    <li className="space-y-2 border-t pt-2 break-words" style={border}>
      <div className="flex flex-wrap gap-x-2">
        <time dateTime={new Date(call.at).toISOString()}>{new Date(call.at).toLocaleString()}</time>
        {call.event ? <span>{call.event}</span> : null}
        {call.reason === "Connected." ? null : <strong>{results[call.state]}</strong>}
        {follows ? (
          <Link to="/runs/$runId" params={{ runId: follows }} className="underline">
            Source run
          </Link>
        ) : null}
        {call.run ? (
          <Link to="/runs/$runId" params={{ runId: call.run }} className="underline">
            View run
          </Link>
        ) : null}
      </div>
      {call.reason ? <p>{showHiddenChars(call.reason)}</p> : null}
      {call.textReview ? (
        <Link className="underline" to="/inbox" search={{ event: call.id }}>
          Answer in the Inbox
        </Link>
      ) : call.state === "held" ? (
        <>
          {call.inputs && Object.keys(call.inputs).length > 0 ? (
            <pre className="whitespace-pre-wrap break-all max-h-40 overflow-auto">
              {showHiddenChars(JSON.stringify(call.inputs, null, 2))}
            </pre>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {call.canStart ? (
              <button type="button" className={button} onClick={() => release(true)}>
                {startLabel ?? (follows ? "Start held request" : "Start held call")}
              </button>
            ) : null}
            <button type="button" className={button} onClick={() => release(false)}>
              {follows ? "Discard held request" : "Discard held call"}
            </button>
          </div>
        </>
      ) : null}
    </li>
  );
}
