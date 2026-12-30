import type { Client } from "@runvo/client";
import type { AgentMessage, AttemptId, RunId, StepName } from "@runvo/core";
import { type Device, showHiddenChars } from "@runvo/screens";
import { RunText } from "./RunText";
import { useWatch } from "./useScreen";

const labels: Record<AgentMessage["kind"], string> = {
  prompt: "Prompt",
  answer: "Answer",
  continue: "Go on",
  closed: "Question closed",
  warning: "Warning",
  expired: "Answer timed out",
  call_warning: "Tool call warning",
  record: "Earlier conversation",
};

function Facts({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="space-y-1 [overflow-wrap:anywhere]">
      {rows.map(([name, text]) => (
        <div key={name} className="flex flex-wrap gap-x-2">
          <dt className="font-semibold">{name}</dt>
          <dd>{showHiddenChars(text)}</dd>
        </div>
      ))}
    </dl>
  );
}

export function GivenPanel({
  client,
  device,
  run,
  step,
  attempt,
}: {
  client: Client;
  device: Device;
  run: RunId;
  step: StepName;
  attempt: AttemptId | undefined;
}) {
  const view = useWatch(
    () => client.watch("run.given", attempt ? { id: run, attempt } : { id: run, step }),
    [client, run, step, attempt],
  );
  if (view.is === "loading")
    return (
      <p role="status" className="text-sm">
        Loading what this step was given…
      </p>
    );
  if (view.is === "failed")
    return (
      <p role="alert" className="text-sm">
        {showHiddenChars(view.problems[0]?.text ?? "Could not load what this step was given.")}
      </p>
    );
  const given = view.value;
  if (given.type === "script") {
    return (
      <div className="card min-w-0 space-y-3 p-4 text-sm">
        <Facts
          rows={[
            ["Image", given.image],
            ["Environment variables", given.env.join(", ") || "None"],
            ["Secrets", given.secrets.join(", ") || "None"],
          ]}
        />
        <RunText name="Command" text={given.command} device={device} />
      </div>
    );
  }
  const { text } = given;
  const rows: [string, string][] = [
    ["Agent", given.agent ?? "Unknown"],
    ["Requested model", given.model ?? "Agent default"],
    ["Requested effort", given.effort ?? "Agent default"],
    ["Actual model", given.actualModel ?? "Not reported"],
    ["Time limit", given.timeout],
    ["Tool call limit", String(given.callLimit)],
  ];
  if (given.saved)
    rows.splice(1, 0, ["Saved agent", `${given.saved.name} · version ${given.saved.version}`]);
  return (
    <div className="card min-w-0 space-y-3 p-4 text-sm">
      <Facts rows={rows} />
      {given.pickReasons?.length ? (
        <section className="space-y-1 [overflow-wrap:anywhere]" aria-label="Model selection">
          <h3 className="font-semibold">
            {given.model ? "How the model was picked" : "No model picked yet"}
          </h3>
          <ul className="list-disc pl-5 space-y-1">
            {given.pickReasons.map((reason) => (
              <li key={reason}>{showHiddenChars(reason)}</li>
            ))}
          </ul>
        </section>
      ) : null}
      {text.state === "removed" ? (
        <p>The text was removed after 14 days</p>
      ) : (
        <>
          {text.state === "template" && <p>Not filled in yet</p>}
          {text.state === "skipped" && <p>This step was skipped.</p>}
          <RunText name="Prompt" text={text.prompt} device={device} />
          {text.state === "recorded" &&
            text.messages.map(({ id, kind, text }) => (
              <RunText key={id} name={labels[kind]} text={text} device={device} />
            ))}
        </>
      )}
    </div>
  );
}
