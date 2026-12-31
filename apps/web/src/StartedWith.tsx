import type { RunView } from "@runvo/api";
import { type Device, showHiddenChars } from "@runvo/screens";
import { useState } from "react";
import { RunText } from "./RunText";

export function StartedWith({ run, device }: { run: RunView; device: Device }) {
  const [open, setOpen] = useState(false);
  const inputs = Object.entries(run.inputs);
  if (!inputs.length && !run.repo && !run.commit) return null;
  const preview = inputs.slice(0, 3).map(([name, value]) => {
    const text = String(value);
    return ` · ${showHiddenChars(name)} ${text.length > 40 || /[\r\n]/.test(text) ? `${text.length.toLocaleString()} characters` : showHiddenChars(text)}`;
  });
  return (
    <details
      className="card min-w-0 px-4 py-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer truncate">
        <strong>Started with</strong>
        <span style={{ color: "var(--muted)" }}>
          {inputs.length
            ? ` · ${inputs.length} ${inputs.length === 1 ? "input" : "inputs"}`
            : run.repo
              ? " · Repository"
              : " · Commit"}
          {preview.join("")}
        </span>
      </summary>
      {open && (
        <div className="mt-3 space-y-3">
          {inputs.map(([name, value]) => (
            <RunText key={name} name={name} text={String(value)} device={device} />
          ))}
          {run.repo !== undefined && <RunText name="Repository" text={run.repo} device={device} />}
          {run.ref !== undefined && run.ref !== run.commit && (
            <RunText name="Branch or ref" text={run.ref} device={device} />
          )}
          {run.commit !== undefined && <RunText name="Commit" text={run.commit} device={device} />}
          <a
            className="underline [overflow-wrap:anywhere]"
            href={`/projects/${run.project}/pipelines/${run.pipeline}`}
          >
            {showHiddenChars(run.name)} · version {run.version}
          </a>
        </div>
      )}
    </details>
  );
}
