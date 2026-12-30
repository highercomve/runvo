import type { AgentView } from "@runvo/api";
import type { Client, Loaded } from "@runvo/client";
import type { ModelChoice } from "@runvo/core";
import { type AgentChoicesState, showHiddenChars } from "@runvo/screens";
import { useId } from "react";
import { ProblemsList } from "./components";
import { useWatch } from "./useScreen";

export type ModelCatalog = {
  agents: Loaded<AgentView[]>;
  models: Record<string, AgentChoicesState>;
};

type Choice = { agent: string; model?: string; effort?: string };

export function AgentModelFields({
  client,
  catalog,
  choice,
  onChange,
  label,
  onAdd,
  used = [],
}: {
  client: Client;
  catalog?: ModelCatalog;
  choice: Choice;
  onChange: (choice: Choice) => void;
  label: string;
  onAdd?: (choice: ModelChoice) => void;
  used?: ModelChoice[];
}) {
  const fieldId = useId();
  const watchedAgents = useWatch(
    () => (catalog ? undefined : client.watch("agent.list", {})),
    [client, Boolean(catalog)],
  );
  const agents = catalog?.agents ?? watchedAgents;
  const signedIn = (state: string) => state === "ready" || state === "quota";
  const clis =
    agents.is === "ready" ? agents.value.filter(({ state }) => !onAdd || signedIn(state)) : [];
  const cli = clis.find(({ agent }) => agent === choice.agent);
  const login = cli && signedIn(cli.state) ? cli.login : undefined;
  const watchedModels = useWatch(
    () => (!catalog && login ? client.watch("agent.choices", { login }) : undefined),
    [client, login, Boolean(catalog)],
  );
  const models = (login ? catalog?.models[login] : undefined) ?? watchedModels;
  const choices = login && models.is === "ready" ? models.value.models : [];
  const offered = choices.find(({ id }) => id === choice.model);
  const efforts = offered?.efforts ?? [];
  const duplicate = used.some(
    ({ agent, model, effort }) =>
      agent === choice.agent && model === choice.model && effort === choice.effort,
  );
  return (
    <>
      <div className="space-y-1">
        <label htmlFor={`${fieldId}-cli`} className="block">
          {label}
        </label>
        <select
          id={`${fieldId}-cli`}
          className="input w-full"
          required={!onAdd}
          value={cli || !onAdd ? choice.agent : ""}
          onChange={(event) => onChange({ agent: event.target.value })}
        >
          <option value="">{onAdd ? "Choose a CLI" : "Choose an agent"}</option>
          {!onAdd && !cli && choice.agent ? (
            <option value={choice.agent}>{showHiddenChars(choice.agent)}</option>
          ) : null}
          {clis.map((agent) => (
            <option key={agent.agent} value={agent.agent}>
              {showHiddenChars(agent.name)}
              {!signedIn(agent.state) ? " (not signed in)" : ""}
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1">
        <label htmlFor={`${fieldId}-model`} className="block">
          Model
        </label>
        <select
          id={`${fieldId}-model`}
          className="input w-full"
          disabled={Boolean(onAdd && !choices.length)}
          value={onAdd ? (offered?.id ?? "") : (choice.model ?? "")}
          onChange={(event) =>
            onChange({ agent: choice.agent, model: event.target.value || undefined })
          }
        >
          <option value="">{onAdd ? "Choose a model" : "Default"}</option>
          {!onAdd && choice.model && !offered ? (
            <option value={choice.model}>{showHiddenChars(choice.model)}</option>
          ) : null}
          {choices.map(({ id, name }) => (
            <option key={id} value={id}>
              {showHiddenChars(name)}
            </option>
          ))}
        </select>
      </div>
      {onAdd && offered?.description ? (
        <p className="text-sm break-words">{showHiddenChars(offered.description)}</p>
      ) : null}
      {login && models.is === "failed" ? <ProblemsList problems={models.problems} /> : null}
      {efforts.length || (!onAdd && choice.effort) ? (
        <div className="space-y-1">
          <label htmlFor={`${fieldId}-effort`} className="block">
            Effort
          </label>
          <select
            id={`${fieldId}-effort`}
            className="input w-full"
            value={choice.effort ?? ""}
            onChange={(event) => onChange({ ...choice, effort: event.target.value || undefined })}
          >
            <option value="">Default</option>
            {!onAdd && choice.effort && !efforts.includes(choice.effort) ? (
              <option value={choice.effort}>{showHiddenChars(choice.effort)}</option>
            ) : null}
            {efforts.map((effort) => (
              <option key={effort} value={effort}>
                {showHiddenChars(effort)}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {onAdd ? (
        <>
          {agents.is === "ready" && clis.length === 0 ? (
            <p role="status">Sign in to a CLI on the Agents page to add a choice.</p>
          ) : null}
          {login && models.is === "loading" ? (
            <p role="status">Asking the CLI for models…</p>
          ) : null}
          {duplicate ? <p role="status">This choice is already in the list.</p> : null}
          <button
            type="button"
            className="btn min-h-[44px]"
            disabled={
              !login ||
              !offered ||
              Boolean(choice.effort && !efforts.includes(choice.effort)) ||
              duplicate
            }
            onClick={() => {
              if (offered)
                onAdd({
                  agent: choice.agent,
                  model: offered.id,
                  ...(choice.effort && { effort: choice.effort }),
                });
            }}
          >
            Add choice
          </button>
        </>
      ) : null}
    </>
  );
}
