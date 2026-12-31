import type { RunDrawing, StepView } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { Button, RepairChoice, Result } from "@runvo/core";
import { describeRunsAgain, showHiddenChars } from "@runvo/screens";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AgentModelFields } from "./AgentModelFields";

export function FailureRepair({
  client,
  step,
  basis,
  button,
  compiled,
  disabled,
  onPress,
  children,
}: {
  client: Client;
  step: StepView;
  basis: string;
  button?: Button;
  compiled: RunDrawing;
  disabled: boolean;
  onPress: (basis: string, choice: RepairChoice) => Promise<Result<null>>;
  children: (button?: ReactNode, dialog?: ReactNode) => ReactNode;
}) {
  const [shown, setShown] = useState<{ basis: string; runsAgain: string[]; warning?: string }>();
  const [choice, setChoice] = useState<RepairChoice>({ agent: "" });
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string>();
  const opener = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLElement>(null);
  useEffect(() => {
    if (shown) dialog.current?.focus();
  }, [shown]);

  const close = () => {
    setShown(undefined);
    opener.current?.focus();
  };
  const trigger = button && (
    <button
      ref={opener}
      type="button"
      className="btn min-h-11"
      aria-expanded={!!shown}
      disabled={disabled}
      onClick={() => {
        setChoice(step.repairDefault ?? { agent: "" });
        setNote("");
        setProblem(undefined);
        setShown({
          basis,
          runsAgain: describeRunsAgain(button.runsAgain, compiled),
          warning: button.warning,
        });
      }}
    >
      Fix this failure
    </button>
  );
  const form = shown && (
    <section
      ref={dialog}
      role="dialog"
      tabIndex={-1}
      aria-label="Fix this failure"
      className="card p-4 min-w-0 break-words"
    >
      <form
        className="space-y-3 text-sm"
        onSubmit={async (event) => {
          event.preventDefault();
          if (disabled) return;
          setProblem(undefined);
          const result = await onPress(shown.basis, {
            ...choice,
            ...(note.trim() && { note: note.trim() }),
          });
          if (result.ok) close();
          else setProblem(result.problems[0]?.text ?? "Could not start a fix.");
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") close();
        }}
      >
        {shown.runsAgain.length > 0 ? (
          <div>
            <p>Will run again</p>
            <ul className="list-disc pl-5">
              {shown.runsAgain.map((name) => (
                <li key={name}>{showHiddenChars(name)}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {shown.warning ? <p>{showHiddenChars(shown.warning)}</p> : null}
        <AgentModelFields client={client} label="Agent" choice={choice} onChange={setChoice} />
        <label className="block space-y-1">
          <span>Note for the agent (optional)</span>
          <textarea
            className="input w-full"
            value={note}
            maxLength={16_000}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        {problem ? <p role="alert">{showHiddenChars(problem)}</p> : null}
        <div className="flex flex-wrap gap-2">
          <button
            type="submit"
            className="btn btn-primary min-h-11"
            disabled={disabled || !choice.agent}
          >
            Start fix
          </button>
          <button type="button" className="btn min-h-11" onClick={close}>
            Cancel
          </button>
        </div>
      </form>
    </section>
  );
  return children(trigger, form);
}
