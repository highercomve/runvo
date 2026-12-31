import type { StepView } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { AttemptId, RunId } from "@runvo/core";
import { showHiddenChars } from "@runvo/screens";
import type { ReactNode } from "react";
import { useWatch } from "./useScreen";

export function StepInDoubt({
  client,
  run,
  attempt,
  items,
  actions,
}: {
  client: Client;
  run: RunId;
  attempt: AttemptId | undefined;
  items: NonNullable<StepView["inDoubt"]>;
  actions(ready: boolean): ReactNode;
}) {
  const hasAnswer = items.some(({ kind }) => kind === "answer");
  const view = useWatch(
    () => (hasAnswer && attempt ? client.watch("run.given", { id: run, attempt }) : undefined),
    [client, run, attempt, hasAnswer],
  );
  const text = view.is === "ready" && view.value.type === "agent" ? view.value.text : undefined;
  const answers =
    text?.state === "recorded" ? text.messages.filter((message) => message.inDoubt) : [];
  const other = items.filter((item) => item.kind !== "answer");
  return (
    <section
      className="rounded-lg border p-4 space-y-2"
      aria-label="In doubt"
      style={{
        backgroundColor: "var(--asks-soft)",
        borderColor: "var(--asks)",
        color: "var(--asks-ink)",
      }}
    >
      <h3 className="text-sm font-bold">What may already have happened</h3>
      {hasAnswer && !answers.length && (
        <p className="text-sm" role="status">
          {view.is === "loading" && attempt ? "Loading the answer…" : "Could not load the answer."}
        </p>
      )}
      {(answers.length > 0 || other.length > 0) && (
        <ul className="list-disc pl-5 text-sm space-y-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
          {answers.map(({ id, text }) => (
            <li key={id}>
              <span className="font-semibold">Answer:</span> {showHiddenChars(text)}
            </li>
          ))}
          {other.map(({ kind, text }) => (
            <li key={`${kind}-${text}`}>
              <span className="font-semibold capitalize">{kind}:</span> {showHiddenChars(text)}
            </li>
          ))}
        </ul>
      )}
      {hasAnswer && actions(answers.length > 0)}
    </section>
  );
}
