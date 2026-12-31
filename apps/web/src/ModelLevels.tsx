import type { AgentView } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { OnModelLimit } from "@runvo/core";
import {
  type ModelLevels as Levels,
  type LoginId,
  type ModelChoice,
  modelChoiceKey,
  usageForModel,
} from "@runvo/core";
import { showHiddenChars } from "@runvo/screens";
import { useEffect, useState } from "react";
import { AgentModelFields, type ModelCatalog } from "./AgentModelFields";
import { useWatch } from "./useScreen";

export function choiceLabel({ agent, model, effort }: ModelChoice, agents: AgentView[]) {
  return showHiddenChars(
    [agents.find((cli) => cli.agent === agent)?.name ?? agent, model, effort]
      .filter(Boolean)
      .join(" · "),
  );
}

function Remaining({
  client,
  choice,
  agents,
  refresh,
}: {
  client: Client;
  choice: ModelChoice;
  agents: AgentView[];
  refresh: (login: LoginId) => void;
}) {
  const login = agents.find(
    ({ agent, state }) => agent === choice.agent && (state === "ready" || state === "quota"),
  )?.login;
  const usage = useWatch(
    () => (login ? client.watch("agent.usage", { login }) : undefined),
    [client, login],
  );
  const [now, setNow] = useState(Date.now);
  const answer = usage.is === "ready" ? usage.value : undefined;
  const windows = answer?.failed ? undefined : answer?.windows;
  useEffect(() => {
    if (login) refresh(login);
  }, [login, refresh]);
  useEffect(() => {
    if (!windows?.length) return;
    const reset = Math.min(
      now + 60_000,
      ...windows.flatMap(({ resetsAt }) =>
        resetsAt !== undefined && resetsAt > now ? [resetsAt] : [],
      ),
    );

    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(2_147_483_647, Math.max(0, reset - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [windows, now]);
  const used = usageForModel(login ? (windows ?? []) : [], choice.model, now).flatMap(({ used }) =>
    used === undefined ? [] : [used],
  );
  const age = answer?.at === undefined ? 0 : Math.floor((now - answer.at) / 60_000);
  return (
    <span className="text-xs">
      {used.length
        ? `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(Math.max(0, 100 - Math.max(...used)))}% left`
        : "Unknown"}
      {used.length && age >= 10
        ? ` · checked ${age >= 1440 ? `${Math.floor(age / 1440)} d` : age >= 60 ? `${Math.floor(age / 60)} h` : `${age} min`} ago`
        : ""}
    </span>
  );
}

export function ModelLevels({
  client,
  catalog,
  levels,
  agents,
  onChange,
  unchecked = [],
  onToggle,
  refreshUsage,
}: {
  client: Client;
  catalog?: ModelCatalog;
  levels: Levels;
  agents: AgentView[];
  onChange?: (levels: Levels) => void;
  unchecked?: string[];
  onToggle?: (key: string) => void;
  refreshUsage?: (login: LoginId) => void;
}) {
  const [draft, setDraft] = useState<{ agent: string; model?: string; effort?: string }>({
    agent: "",
  });
  const choices = levels.flat();
  const active = choices.filter((choice) => !unchecked.includes(modelChoiceKey(choice)));
  const rows = levels.flatMap((level, rank) =>
    level.map((choice, index) => ({ choice, rank, index })),
  );
  const change = (
    level: number,
    index: number,
    action: "up" | "down" | "tie" | "split" | "remove",
  ) => {
    const next = levels.map((choices) => [...choices]);
    const row = next[level];
    const choice = row?.[index];
    if (!row || !choice) return;
    row.splice(index, 1);
    if (action === "up") {
      if (index > 0) row.splice(index - 1, 0, choice);
      else next.splice(level - 1, 0, [choice]);
    }
    if (action === "down") {
      if (index < row.length) row.splice(index + 1, 0, choice);
      else next.splice(level + 2, 0, [choice]);
    }
    if (action === "tie") next[level - 1]?.push(choice);
    if (action === "split") next.splice(index === 0 ? level : level + 1, 0, [choice]);
    onChange?.(next.filter((choices) => choices.length));
  };
  return (
    <div className="space-y-2 min-w-0">
      {active.length ? (
        <ol className="list-none p-0 space-y-1">
          {rows.map(({ choice, rank, index }) => {
            const label = choiceLabel(choice, agents);
            const level = levels[rank];
            const key = modelChoiceKey(choice);
            const checked = !unchecked.includes(key);
            const last = checked && active.length === 1;
            const actions =
              !checked || !level
                ? []
                : ([
                    { action: "up", label: "Move up", available: rank > 0 || index > 0 },
                    {
                      action: "down",
                      label: "Move down",
                      available: rank < levels.length - 1 || index < level.length - 1,
                    },
                    { action: "tie", label: "Tie with level above", available: rank > 0 },
                    { action: "split", label: "Give own level", available: level.length > 1 },
                    { action: "remove", label: "Remove", available: true },
                  ] as const);
            return (
              <li key={key} className="min-w-0 [overflow-wrap:anywhere]">
                {index === 0 ? (
                  <p
                    className="font-semibold text-xs pt-2 border-t"
                    style={{ borderColor: "var(--line)" }}
                  >
                    Level {rank + 1}
                    {rank === 0 ? " (best)" : ""}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-x-2 text-sm">
                  {onToggle ? (
                    <label className="flex items-center gap-2 min-h-[44px] min-w-0">
                      <input
                        type="checkbox"
                        className="shrink-0"
                        checked={checked}
                        aria-disabled={last}
                        onChange={() => {
                          if (!last) onToggle(key);
                        }}
                      />
                      <span>{label}</span>
                    </label>
                  ) : (
                    <span>{label}</span>
                  )}
                  {refreshUsage ? (
                    <Remaining
                      client={client}
                      choice={choice}
                      agents={agents}
                      refresh={refreshUsage}
                    />
                  ) : null}
                </div>
                {onChange && checked ? (
                  <div className="flex flex-wrap gap-1">
                    {actions
                      .filter(({ action }) => !onToggle || action !== "remove")
                      .map(({ action, label: text, available }) => (
                        <button
                          key={action}
                          type="button"
                          className="btn min-h-[44px] text-xs aria-disabled:opacity-50"
                          aria-label={`${text} ${label}`}
                          aria-disabled={!available}
                          onClick={() => {
                            if (available) change(rank, index, action);
                          }}
                        >
                          {text}
                        </button>
                      ))}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
      {onToggle && active.length === 1 ? (
        <p className="text-xs">Keep at least one choice.</p>
      ) : null}
      {onChange ? (
        <fieldset className="min-w-0 space-y-2 text-sm">
          <legend className="font-semibold pt-2">Add a model choice</legend>
          <AgentModelFields
            client={client}
            catalog={catalog}
            choice={draft}
            onChange={setDraft}
            label="CLI"
            used={choices}
            onAdd={(choice) => {
              onChange([...levels, [choice]]);
              setDraft({ agent: "" });
            }}
          />
        </fieldset>
      ) : null}
    </div>
  );
}

export function ModelLimit({
  value,
  onChange,
}: {
  value?: OnModelLimit;
  onChange: (value: OnModelLimit) => void;
}) {
  return (
    <label className="block space-y-1 min-w-0 text-sm">
      <span>When the limit is reached in the middle of a step</span>
      <select
        className="input w-full min-w-0"
        value={value ?? "wait"}
        onChange={(event) => onChange(event.target.value === "next" ? "next" : "wait")}
      >
        <option value="wait">Wait for the reset</option>
        <option value="next">Start the step again with the next model</option>
      </select>
    </label>
  );
}
