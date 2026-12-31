import type { Client } from "@runvo/client";
import type { LoginId, OnModelLimit } from "@runvo/core";
import { type Field, showHiddenChars } from "@runvo/screens";
import { useId } from "react";
import { ProblemsList } from "./components";
import { ModelLevels, ModelLimit } from "./ModelLevels";
import { useWatch } from "./useScreen";

export function AutomaticModel({
  client,
  field,
  onChange,
  onDraft,
  refreshUsage,
  onMode,
  onLimit,
  onOpenAgents,
}: {
  client: Client;
  field: Extract<Field, { kind: "model-pick" }>;
  onChange: (value: string) => void;
  onDraft: (draft: NonNullable<Extract<Field, { kind: "model-pick" }>["draft"]>) => void;
  refreshUsage: (login: LoginId) => void;
  onMode: (mode: string) => void;
  onLimit: (value: OnModelLimit) => void;
  onOpenAgents?: () => void;
}) {
  const listId = useId();
  const { value, choices } = field;
  const automatic = value !== undefined;
  const agents = useWatch(
    () => (automatic ? client.watch("agent.list", {}) : undefined),
    [client, automatic],
  );
  const lists = choices.is === "ready" ? choices.value : [];
  const { draft } = field;
  const named = typeof value === "string" && lists.some(({ name }) => name === value);
  return (
    <div className="ed-field space-y-2">
      <label className="block space-y-1">
        <span className="ed-label">Model</span>
        <select
          aria-label="Model mode"
          className="input ed-input"
          value={automatic ? "automatic" : "one"}
          onChange={(event) => onMode(event.target.value)}
        >
          <option value="one">One model</option>
          <option value="automatic" disabled={!automatic && !field.canEnable}>
            Automatic
          </option>
        </select>
      </label>
      {choices.is === "failed" ? (
        <ProblemsList problems={choices.problems} title="Could not load model lists" />
      ) : null}
      {!automatic && !field.canEnable && choices.is === "ready" ? (
        <p className="ed-help">
          Add a model list on{" "}
          {onOpenAgents ? (
            <button type="button" className="underline min-h-[44px]" onClick={onOpenAgents}>
              Agents
            </button>
          ) : (
            "the Agents page"
          )}{" "}
          to use Automatic.
        </p>
      ) : null}
      {automatic ? (
        <>
          <div className="space-y-1">
            <label htmlFor={listId} className="ed-label">
              Model list
            </label>
            <select
              id={listId}
              className="input ed-input"
              value={typeof value === "string" ? value : ""}
              onChange={(event) => onChange(event.target.value)}
            >
              <option value="" disabled>
                This step’s choices
              </option>
              {typeof value === "string" && !named ? (
                <option value={value}>{showHiddenChars(value)}</option>
              ) : null}
              {lists.map(({ name }) => (
                <option key={name} value={name}>
                  {showHiddenChars(name)}
                </option>
              ))}
            </select>
          </div>
          {choices.is === "loading" && !draft ? <p role="status">Loading model lists…</p> : null}
          {choices.is === "ready" && !draft ? (
            <p role="alert">This model list is missing. Choose another list.</p>
          ) : null}
          {draft ? (
            <ModelLevels
              client={client}
              levels={draft.levels}
              agents={agents.is === "ready" ? agents.value : []}
              onChange={(levels) => onDraft({ ...draft, levels })}
              unchecked={draft.unchecked}
              onToggle={(key) =>
                onDraft({
                  ...draft,
                  unchecked: draft.unchecked.includes(key)
                    ? draft.unchecked.filter((item) => item !== key)
                    : [...draft.unchecked, key],
                })
              }
              refreshUsage={refreshUsage}
            />
          ) : null}
          {Array.isArray(value) ? <ModelLimit value={field.onLimit} onChange={onLimit} /> : null}
        </>
      ) : null}
      {field.problem ? (
        <p role="alert" className="ed-field-err">
          {showHiddenChars(field.problem)}
        </p>
      ) : null}
    </div>
  );
}
