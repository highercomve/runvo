import type { Client } from "@runvo/client";
import type {
  ExecutionId,
  LearningResult,
  LearningSettings,
  LearningView,
  LogLine,
  Problem,
  ProjectId,
} from "@runvo/core";
import { showHiddenChars } from "@runvo/screens";
import { useState } from "react";
import { PageShell, ProblemsList } from "./components";
import { HelperLogLines } from "./HelperLogLines";
import { useWatch } from "./useScreen";

type Choice = LearningSettings["choice"];

const timeOf = (value: number, timeZone?: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone }).format(
    value,
  );

const labelOf = (choice: Choice) =>
  choice.kind === "default"
    ? "default"
    : choice.kind === "agent"
      ? `agent:${choice.agent}`
      : `${choice.kind}:${choice.name}`;

function LearningResultText({
  result,
  zone,
  lastRunAt,
  lastRun,
}: {
  result: LearningResult;
  zone?: string;
  lastRunAt?: number;
  lastRun?: LearningResult;
}) {
  const summary = result.state === "skipped" ? (lastRun ?? result) : result;
  return (
    <div className="space-y-2 break-words" role="status">
      <p>
        {timeOf(result.at, zone)} ·{" "}
        {result.state === "running"
          ? "Learning in progress"
          : result.state === "done"
            ? "Finished learning"
            : result.state === "failed"
              ? "Learning failed"
              : "Learning skipped"}
      </p>
      {result.state === "skipped" && lastRunAt !== undefined && (
        <p>Last learning run {timeOf(lastRunAt, zone)}</p>
      )}
      {result.reason && <p>{result.reason}</p>}
      <p>
        Read {summary.runs} {summary.runs === 1 ? "run" : "runs"}.
        {summary.state === "done" && !summary.suggestions.length && " No suggestions."}
      </p>
      {summary.suggestions.length > 0 && (
        <ul className="list-disc pl-5" aria-label="Suggestions">
          {summary.suggestions.map(({ id, title }) => (
            <li key={id}>{showHiddenChars(title)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function LearningForm({
  client,
  project,
  view,
  onLog,
}: {
  client: Client;
  project: ProjectId;
  view: LearningView;
  onLog: (execution: ExecutionId) => void;
}) {
  const [edit, setEdit] = useState<LearningSettings>();
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Problem[]>([]);
  const settings = edit ?? view.settings;
  const lists = useWatch(() => client.watch("agent.model_lists", {}), [client]);
  const saved = useWatch(() => client.watch("agent.saved", {}), [client]);
  const agents = useWatch(() => client.watch("agent.list", {}), [client]);
  const available =
    agents.is === "ready"
      ? agents.value.filter(({ agent }) => agent === "claude" || agent === "codex")
      : [];
  const choice = settings.choice;
  const login =
    choice.kind === "agent"
      ? available.find(({ agent }) => agent === choice.agent)?.login
      : undefined;
  const models = useWatch(
    () => (login ? client.watch("agent.choices", { login }) : undefined),
    [client, login],
  );
  const choices: { choice: Choice; label: string }[] = [
    {
      choice: { kind: "default" },
      label: view.defaultList ? `Default model list (${view.defaultList})` : "Default agent",
    },
    ...(lists.is === "ready"
      ? lists.value.map(({ name }) => ({
          choice: { kind: "list" as const, name },
          label: `Model list · ${name}`,
        }))
      : []),
    ...(saved.is === "ready"
      ? saved.value
          .filter(({ archived }) => !archived)
          .map(({ name }) => ({
            choice: { kind: "saved" as const, name },
            label: `Saved agent · ${name}`,
          }))
      : []),
    ...available.map(({ agent, name }) => ({
      choice: { kind: "agent" as const, agent },
      label: name,
    })),
  ];
  const selected = labelOf(choice);
  const offered = models.is === "ready" ? models.value.models : [];
  const { last } = view;
  async function write(save: boolean) {
    setBusy(true);
    setProblems([]);
    try {
      const result = save
        ? await client.call("knowledge.learning_save", { project, settings })
        : await client.call("knowledge.learning_start", { project });
      if (!result.ok) setProblems(result.problems);
      else if (save) setEdit(undefined);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void write(true);
        }}
      >
        <label className="flex items-center gap-2 min-h-11">
          <input
            type="checkbox"
            checked={settings.on}
            onChange={(event) => setEdit({ ...settings, on: event.target.checked })}
          />
          Enable daily learning
        </label>
        <div className="flex flex-wrap items-end gap-3">
          <label className="block min-w-0 max-w-full">
            Learner
            <select
              className="input block max-w-full min-h-11"
              value={selected}
              onChange={(event) => {
                const next = choices.find(({ choice }) => labelOf(choice) === event.target.value);
                if (next) setEdit({ ...settings, choice: next.choice });
              }}
            >
              {!choices.some(({ choice }) => labelOf(choice) === selected) && (
                <option value={selected}>{selected}</option>
              )}
              {choices.map(({ choice, label }) => (
                <option key={labelOf(choice)} value={labelOf(choice)}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {choice.kind === "agent" && (
            <label className="block min-w-0 max-w-full">
              Model
              <select
                className="input block max-w-full min-h-11"
                value={choice.model ?? ""}
                onChange={(event) =>
                  setEdit({
                    ...settings,
                    choice: { ...choice, model: event.target.value || undefined },
                  })
                }
              >
                <option value="">Provider default</option>
                {choice.model && !offered.some(({ id }) => id === choice.model) && (
                  <option value={choice.model}>{choice.model}</option>
                )}
                {offered.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="block">
            Time of day
            <input
              className="input block min-h-11"
              type="time"
              required
              value={settings.time}
              onChange={(event) => setEdit({ ...settings, time: event.target.value })}
            />
          </label>
          <label className="block min-w-0 max-w-full">
            Time zone
            <input
              className="input block max-w-full min-h-11"
              required
              maxLength={100}
              value={settings.zone}
              onChange={(event) => setEdit({ ...settings, zone: event.target.value })}
            />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="submit" className="btn btn-primary min-h-11" disabled={!edit || busy}>
            Save learning settings
          </button>
          <button
            type="button"
            className="btn min-h-11"
            disabled={!view.settings.on || !!edit || busy || last?.state === "running"}
            onClick={() => void write(false)}
          >
            Learn now
          </button>
        </div>
      </form>
      {problems.length > 0 && <ProblemsList problems={problems} />}
      {view.nextAt !== undefined && (
        <p className="text-sm">Next scheduled time {timeOf(view.nextAt, view.settings.zone)}</p>
      )}
      {last && (
        <LearningResultText
          result={last}
          zone={view.settings.zone}
          lastRunAt={view.lastRunAt}
          lastRun={view.lastRun}
        />
      )}
      {last?.id && (
        <button
          type="button"
          className="btn min-h-11"
          onClick={() => {
            if (last.id) onLog(last.id);
          }}
        >
          Open learning log
        </button>
      )}
    </>
  );
}

export function LearningCard({
  client,
  project,
  onLog,
}: {
  client: Client;
  project: ProjectId;
  onLog: (execution: ExecutionId) => void;
}) {
  const view = useWatch(() => client.watch("knowledge.learning", { project }), [client, project]);
  return (
    <section className="card p-4 min-w-0 space-y-3" aria-label="Learn from runs">
      <h2 className="text-lg font-bold">Learn from runs</h2>
      {view.is === "ready" && (
        <LearningForm client={client} project={project} view={view.value} onLog={onLog} />
      )}
      {view.is === "failed" && <ProblemsList problems={view.problems} />}
      {view.is === "loading" && <p role="status">Loading learning settings…</p>}
    </section>
  );
}

function logLines(log: LogLine[]) {
  const lines: { key: number; text: string }[] = [];
  let line: (typeof lines)[number] | undefined;
  for (const { position, text, lineEnd } of log) {
    if (line) line.text += text;
    else {
      line = { key: position, text };
      lines.push(line);
    }
    if (lineEnd !== false) line = undefined;
  }
  return lines;
}

export function LearningPage({
  client,
  project,
  execution,
  onBack,
  onHome,
}: {
  client: Client;
  project: ProjectId;
  execution: ExecutionId;
  onBack: () => void;
  onHome: () => void;
}) {
  const log = useWatch(
    () => client.watch("knowledge.learning_log", { project, execution }),
    [client, project, execution],
  );
  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <button type="button" className="btn" onClick={onBack}>
          Knowledge
        </button>
      }
    >
      <section className="space-y-3 min-w-0">
        <h1 className="text-2xl font-bold">Learning log</h1>
        {log.is === "failed" && <ProblemsList problems={log.problems} />}
        {log.is === "loading" && <p role="status">Loading learning log…</p>}
        {log.is === "ready" && (
          <>
            <LearningResultText result={log.value.result} zone={log.value.zone} />
            {log.value.note && <p>{log.value.note}</p>}
            {log.value.log.length ? (
              <div className="card p-3 max-h-96 overflow-auto text-sm">
                <HelperLogLines label="Log lines" lines={logLines(log.value.log)} />
              </div>
            ) : (
              <p>No log lines yet.</p>
            )}
          </>
        )}
      </section>
    </PageShell>
  );
}
