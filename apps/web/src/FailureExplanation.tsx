import type { StepView } from "@runvo/api";
import type { ExecutionId, Result } from "@runvo/core";
import { type Device, showHiddenChars } from "@runvo/screens";
import { type ReactNode, useState } from "react";
import { HelperLogLines } from "./HelperLogLines";

export function FailureExplanation({
  view,
  device,
  busy,
  onPress,
  repair,
  dialog,
}: {
  view: NonNullable<StepView["explain"]>;
  device: Device;
  busy: boolean;
  repair?: ReactNode;
  dialog?: ReactNode;
  onPress(stop?: ExecutionId, accept?: ExecutionId): Promise<Result<null>>;
}) {
  const [notice, setNotice] = useState("");
  const { latest } = view;
  const answer = latest?.state === "done" ? latest.answer : undefined;
  const diff = answer?.suggestion?.diff;
  const press = async (stop?: ExecutionId, accept?: ExecutionId) => {
    setNotice("");
    const result = await onPress(stop, accept);
    if (!result.ok) setNotice(result.problems[0]?.text ?? "The request failed. Try again.");
  };

  const transfer = async (text: string, download: boolean) => {
    try {
      if (download) {
        await device.saveFile(
          "failure-suggestion.diff",
          (async function* () {
            yield new TextEncoder().encode(text);
          })(),
        );
        setNotice("Diff downloaded.");
      } else {
        await device.copy(text);
        setNotice("Diff copied.");
      }
    } catch {
      setNotice(download ? "Could not download the diff." : "Could not copy the diff.");
    }
  };
  return (
    <section
      aria-label="Failure explanation"
      className="card p-4 text-sm space-y-3 min-w-0 break-words"
    >
      {latest?.state === "running" && (
        <div className="flex flex-wrap gap-2 items-center justify-between">
          <p role="status">
            {latest.earlierAttempt ? "Explaining an earlier attempt…" : "Explaining this failure…"}
          </p>
          <button
            type="button"
            className="btn min-h-11"
            disabled={busy}
            onClick={() => void press(latest.id)}
          >
            Stop explanation
          </button>
        </div>
      )}
      {latest?.state === "failed" && <p role="status">{showHiddenChars(latest.reason)}</p>}
      {answer && latest?.state === "done" && (
        <>
          <h3 className="font-semibold">AI explanation · may be wrong</h3>
          <p className="whitespace-pre-wrap">{showHiddenChars(answer.cause)}</p>
          {latest.accepted ? (
            <p>Accepted for learning</p>
          ) : (
            latest.id && (
              <button
                type="button"
                className="btn min-h-11"
                disabled={busy}
                onClick={() => void press(undefined, latest.id)}
              >
                Accept explanation
              </button>
            )
          )}
          <p>Confidence: {answer.sure}</p>
          {latest.checkoutNote && <p>{showHiddenChars(latest.checkoutNote)}</p>}
          {answer.lines.length > 0 && (
            <HelperLogLines
              label="Quoted log lines"
              lines={answer.lines.map((text) => ({ key: text, text }))}
            />
          )}
          {answer.suggestion && (
            <>
              <h4 className="font-semibold">Suggested change</h4>
              <p className="whitespace-pre-wrap">{showHiddenChars(answer.suggestion.text)}</p>
            </>
          )}
          {diff && (
            <>
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs">
                {showHiddenChars(diff)}
              </pre>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="btn min-h-11"
                  onClick={() => void transfer(diff, false)}
                >
                  Copy diff
                </button>
                <button
                  type="button"
                  className="btn min-h-11"
                  onClick={() => void transfer(diff, true)}
                >
                  Download diff
                </button>
              </div>
            </>
          )}
        </>
      )}
      {view.reason && <p>{showHiddenChars(view.reason)}</p>}
      <div className="flex flex-wrap gap-2">
        {view.available && (
          <button
            type="button"
            className="btn min-h-11"
            disabled={busy}
            onClick={() => void press()}
          >
            Explain this failure
          </button>
        )}
        {repair}
      </div>
      {dialog}
      {notice && <p role="status">{showHiddenChars(notice)}</p>}
    </section>
  );
}
