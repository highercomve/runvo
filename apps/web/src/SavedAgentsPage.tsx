import type { SavedAgentView } from "@runvo/api";
import type { Client } from "@runvo/client";
import {
  deepEqual,
  type PipelineId,
  type Problem,
  type ProjectId,
  type Result,
  type SavedAgentDefinition,
  type SavedAgentVersion,
  savedAgentDefinition,
} from "@runvo/core";
import { showHiddenChars } from "@runvo/screens";
import { useState } from "react";
import { AgentModelFields } from "./AgentModelFields";
import { Badge, PageShell, ProblemsList } from "./components";
import { ToolField } from "./EditorFields";
import { useWatch } from "./useScreen";

const templates = [
  {
    name: "code-reviewer",
    purpose: "Code reviewer",
    instructions:
      "Review the changes for bugs, regressions, and missing tests. Report actionable findings with file and line references.",
  },
  {
    name: "security-reviewer",
    purpose: "Security reviewer",
    instructions:
      "Review the changes for security risks. Describe each finding, its impact, and how to fix it.",
  },
  {
    name: "summary-writer",
    purpose: "Summary writer",
    instructions:
      "Summarize the work and results. Note what changed, what was verified, and what still needs attention.",
  },
  {
    name: "failure-explainer",
    purpose: "Failure explainer",
    instructions:
      "Find the most likely cause of the failure. Base the explanation on the evidence and suggest one small fix if you can.",
  },
];

const labels: Record<keyof SavedAgentDefinition, string> = {
  cli: "CLI",
  pick_from: "Model choices",
  model: "Model",
  knowledge: "Knowledge",
  effort: "Effort",
  instructions: "Instructions",
  tools: "Command-line tools",
  output_schema: "Output schema",
  timeout: "Timeout",
  max_tool_calls: "Tool calls at most",
};

const fields = Object.keys(labels).filter((key): key is keyof SavedAgentDefinition =>
  Object.hasOwn(labels, key),
);

function fact(value: unknown) {
  return showHiddenChars(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

export function AgentDefinition({ version }: { version: SavedAgentVersion }) {
  return (
    <dl className="grid gap-2 text-sm" aria-label="Saved definition">
      <div>
        <dt className="font-semibold">Purpose</dt>
        <dd className="break-words">{showHiddenChars(version.purpose)}</dd>
      </div>
      {fields
        .filter((key) => version.definition[key] !== undefined)
        .map((key) => (
          <div key={key}>
            <dt className="font-semibold">{labels[key]}</dt>
            <dd className="whitespace-pre-wrap break-words">{fact(version.definition[key])}</dd>
          </div>
        ))}
    </dl>
  );
}

type Navigation = { onHome: () => void; onBack: () => void };

function SavedAgentsShell({
  onHome,
  onBack,
  from,
  title,
  badge,
  about,
  children,
}: Navigation & {
  from: string;
  title: string;
  badge?: string;
  about?: string;
  children: React.ReactNode;
}) {
  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <button type="button" onClick={onBack} className="cursor-pointer hover:underline">
            {from}
          </button>
          <span>/</span>
          <span className="font-semibold" style={{ color: "var(--ink)" }}>
            {showHiddenChars(title)}
          </span>
        </>
      }
      right={
        <button className="btn min-h-[44px]" type="button" onClick={onBack}>
          Back to {from}
        </button>
      }
    >
      <div className="space-y-4 min-w-0">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-bold tracking-tight break-words">
              {showHiddenChars(title)}
            </h1>
            {badge ? <Badge tone="quiet">{badge}</Badge> : null}
          </div>
          {about ? (
            <p className="text-sm mt-0.5 break-words" style={{ color: "var(--muted)" }}>
              {showHiddenChars(about)}
            </p>
          ) : null}
        </div>
        {children}
      </div>
    </PageShell>
  );
}

export function SavedAgentsPage({
  client,
  onNew,
  onOpen,
  ...navigation
}: Navigation & { client: Client; onNew: () => void; onOpen: (name: string) => void }) {
  const agents = useWatch(() => client.watch("agent.saved", {}), [client]);
  return (
    <SavedAgentsShell
      {...navigation}
      from="Agents"
      title="Saved agents"
      about="Set up an agent once and use it in many pipelines."
    >
      <button className="btn btn-primary min-h-[44px]" type="button" onClick={onNew}>
        New saved agent
      </button>
      {agents.is === "loading" ? <p role="status">Loading saved agents…</p> : null}
      {agents.is === "failed" ? <ProblemsList problems={agents.problems} /> : null}
      {agents.is === "ready" && agents.value.length === 0 ? <p>No saved agents yet.</p> : null}
      {agents.is === "ready" &&
        agents.value.map((agent) => (
          <section className="card p-4 space-y-1" key={agent.name}>
            <div className="flex flex-wrap items-center gap-2">
              <button
                className="text-lg font-bold hover:underline break-all text-left cursor-pointer"
                type="button"
                onClick={() => onOpen(agent.name)}
              >
                {agent.name}
              </button>
              {agent.archived ? <Badge tone="quiet">Archived</Badge> : null}
            </div>
            <p className="break-words">{showHiddenChars(agent.versions[0]?.purpose ?? "")}</p>
            <div
              className="facts flex flex-wrap items-center text-sm"
              style={{ color: "var(--muted)" }}
            >
              <span>
                {showHiddenChars(
                  [agent.versions[0]?.definition.cli, agent.versions[0]?.definition.model]
                    .filter(Boolean)
                    .join(" "),
                )}
              </span>
              <span>version {agent.versions[0]?.version}</span>
              <span>
                {agent.pipelines.length === 0
                  ? "not used yet"
                  : `used in ${agent.pipelines.length} ${agent.pipelines.length === 1 ? "pipeline" : "pipelines"}`}
              </span>
            </div>
          </section>
        ))}
    </SavedAgentsShell>
  );
}

function AgentForm({
  client,
  name,
  latest,
  onSaved,
}: {
  client: Client;
  name?: string;
  latest?: SavedAgentVersion;
  onSaved: (name: string) => void;
}) {
  const agents = useWatch(() => client.watch("agent.list", {}), [client]);
  const tools = useWatch(() => client.watch("tool.list", {}), [client]);
  const definitions = useWatch(() => client.watch("tool.definitions", {}), [client]);
  const [basis, setBasis] = useState(latest?.version);
  const [agentName, setName] = useState(name ?? "");
  const [purpose, setPurpose] = useState(latest?.purpose ?? "");
  const [definition, setDefinition] = useState<SavedAgentDefinition>(
    latest?.definition ?? { cli: "" },
  );
  const [schema, setSchema] = useState(
    latest?.definition.output_schema
      ? JSON.stringify(latest.definition.output_schema, null, 2)
      : "",
  );
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);
  const clis = agents.is === "ready" ? agents.value : [];
  const templateCli =
    clis.find((agent) => agent.agent === definition.cli && agent.state === "ready") ??
    clis.find((agent) => agent.state === "ready");
  const set = <K extends keyof SavedAgentDefinition>(key: K, value: SavedAgentDefinition[K]) =>
    setDefinition((before) => ({ ...before, [key]: value }));
  return (
    <form
      className="card p-4 space-y-3"
      onSubmit={async (event) => {
        event.preventDefault();
        let output_schema: unknown;
        try {
          if (schema.trim()) output_schema = JSON.parse(schema);
        } catch {
          setProblems([{ code: "invalid", text: "Output schema must be a JSON object." }]);
          return;
        }
        const parsed = savedAgentDefinition.safeParse({ ...definition, output_schema });
        if (!parsed.success) {
          setProblems([
            { code: "invalid", text: "Check the CLI, tool call limit and output schema." },
          ]);
          return;
        }
        setBusy(true);
        try {
          const result = await client.call("agent.save", {
            name: agentName,
            purpose,
            basedOn: basis,
            definition: parsed.data,
          });
          if (result.ok) {
            setProblems([]);
            setBasis(result.value.version);
            onSaved(result.value.name);
          } else setProblems(result.problems);
        } finally {
          setBusy(false);
        }
      }}
    >
      {!name ? (
        <label className="block space-y-1">
          <span>Start from</span>
          <select
            className="input w-full"
            defaultValue=""
            disabled={agents.is === "loading"}
            onChange={(event) => {
              const template = templates.find((item) => item.name === event.target.value);
              if (!template) return;
              setName(template.name);
              setPurpose(template.purpose);
              const supported = (agent: string | undefined) =>
                agent === "claude" || agent === "codex";
              const chosen =
                template.name === "failure-explainer" && !supported(templateCli?.agent)
                  ? (clis.find((agent) => agent.state === "ready" && supported(agent.agent)) ??
                    clis.find((agent) => supported(agent.agent)))
                  : templateCli;
              setDefinition({ cli: chosen?.agent ?? "", instructions: template.instructions });
              setSchema("");
            }}
          >
            <option value="">Empty form</option>
            {templates.map((template) => (
              <option key={template.name} value={template.name}>
                {template.purpose}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {!name ? (
        <label className="block space-y-1">
          <span>Name</span>
          <input
            className="input w-full"
            required
            pattern="[a-z][a-z0-9_\-]{0,39}"
            maxLength={40}
            value={agentName}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
      ) : null}
      <label className="block space-y-1">
        <span>Purpose</span>
        <input
          className="input w-full"
          required
          maxLength={100}
          value={purpose}
          onChange={(event) => setPurpose(event.target.value)}
        />
      </label>
      {definition.pick_from ? null : (
        <AgentModelFields
          client={client}
          label="CLI"
          choice={{
            agent: definition.cli ?? "",
            model: definition.model,
            effort: definition.effort,
          }}
          onChange={({ agent, model, effort }) =>
            setDefinition({ ...definition, cli: agent, model, effort })
          }
        />
      )}
      <label className="block space-y-1">
        <span>Knowledge</span>
        <select
          className="input w-full"
          value={definition.knowledge ?? "read"}
          onChange={(event) =>
            set("knowledge", savedAgentDefinition.shape.knowledge.parse(event.target.value))
          }
        >
          <option value="off">Off</option>
          <option value="read">Read</option>
          <option value="suggest">Read and suggest</option>
        </select>
      </label>
      <label className="block space-y-1">
        <span>Instructions</span>
        <textarea
          className="textarea w-full"
          rows={5}
          value={definition.instructions ?? ""}
          onChange={(event) => set("instructions", event.target.value || undefined)}
        />
      </label>
      <div className="space-y-1">
        <label htmlFor="saved-agent-tools">Command-line tools</label>
        <ToolField
          id="saved-agent-tools"
          value={definition.tools}
          names={tools.is === "ready" ? tools.value : []}
          definitions={definitions.is === "ready" ? definitions.value : []}
          invalid={false}
          onSet={(value) => set("tools", savedAgentDefinition.shape.tools.safeParse(value).data)}
        />
      </div>
      <label className="block space-y-1">
        <span>Output schema</span>
        <textarea
          className="textarea w-full font-mono"
          rows={3}
          spellCheck={false}
          value={schema}
          onChange={(event) => setSchema(event.target.value)}
        />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1">
          <span>Timeout</span>
          <input
            className="input w-full"
            placeholder="5m"
            value={definition.timeout ?? ""}
            onChange={(event) => set("timeout", event.target.value || undefined)}
          />
        </label>
        <label className="block space-y-1">
          <span>Tool calls at most</span>
          <input
            className="input w-full"
            type="number"
            min={1}
            value={definition.max_tool_calls ?? ""}
            onChange={(event) => set("max_tool_calls", event.target.valueAsNumber || undefined)}
          />
        </label>
      </div>
      {problems.length > 0 ? <ProblemsList problems={problems} /> : null}
      <button className="btn btn-primary min-h-[44px]" type="submit" disabled={busy}>
        {latest ? "Save new version" : "Save agent"}
      </button>
    </form>
  );
}

function Differences({ before, after }: { before: SavedAgentVersion; after: SavedAgentVersion }) {
  const values = [
    { label: "Purpose", from: before.purpose, to: after.purpose },
    ...fields.map((key) => ({
      label: labels[key],
      from: before.definition[key],
      to: after.definition[key],
    })),
  ].filter(({ from, to }) => !deepEqual(from, to));
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer">
        Version {before.version} → {after.version}
      </summary>
      {values.length ? (
        values.map(({ label, from, to }) => (
          <dl className="grid sm:grid-cols-2 gap-2 p-2 text-sm" key={label}>
            <div>
              <dt className="font-semibold">{label} before</dt>
              <dd className="whitespace-pre-wrap break-words">
                {from === undefined ? "Unset" : fact(from)}
              </dd>
            </div>
            <div>
              <dt className="font-semibold">{label} after</dt>
              <dd className="whitespace-pre-wrap break-words">
                {to === undefined ? "Unset" : fact(to)}
              </dd>
            </div>
          </dl>
        ))
      ) : (
        <p>The definition is the same.</p>
      )}
    </details>
  );
}

function AgentUses({
  client,
  agent,
  latest,
  onPipeline,
}: {
  client: Client;
  agent: SavedAgentView;
  latest: SavedAgentVersion;
  onPipeline: (project: ProjectId, pipeline: PipelineId) => void;
}) {
  const projects = useWatch(() => client.watch("project.list", {}), [client]);
  const [selected, setSelected] = useState<{ id: PipelineId; basedOn: number; name: string }[]>([]);
  const [outcomes, setOutcomes] = useState<
    { id: PipelineId; name: string; result: Result<unknown> }[]
  >([]);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);
  const older = (row: SavedAgentView["pipelines"][number]) =>
    row.uses.some((version) => version < latest.version);
  return (
    <section className="card p-4 space-y-3">
      <h2 className="font-semibold">Pipelines that use this agent</h2>
      {!agent.pipelines.length ? <p>No current pipelines use this agent.</p> : null}
      {agent.pipelines.map((row) => {
        const projectList = projects.is === "ready" ? projects.value : [];
        const projectName = projectList.find(({ id }) => id === row.project)?.name;
        const sameProjectName = projectList.some(
          ({ id, name }) => id !== row.project && name === projectName,
        );
        const project = projectName
          ? `${projectName}${sameProjectName ? ` (${row.project})` : ""}`
          : row.project;
        const duplicate = agent.pipelines.some(
          (other) =>
            other.id !== row.id && other.name === row.name && other.project === row.project,
        );
        const label = `${project} / ${row.name}${duplicate ? ` (${row.id})` : ""}`;
        return (
          <div className="border-t pt-2 space-y-1" key={row.id}>
            <div className="flex flex-wrap items-center gap-2">
              {!agent.archived && older(row) ? (
                <input
                  type="checkbox"
                  aria-label={`Update ${showHiddenChars(label)}`}
                  className="m-2"
                  checked={selected.some(({ id }) => id === row.id)}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setSelected((before) =>
                      checked
                        ? [...before, { id: row.id, name: label, basedOn: row.version }]
                        : before.filter(({ id }) => id !== row.id),
                    );
                  }}
                />
              ) : null}
              <button
                type="button"
                className="underline break-all text-left"
                onClick={() => onPipeline(row.project, row.id)}
              >
                {showHiddenChars(label)}
              </button>
              <span className="text-sm">Using {row.uses.join(", ")}</span>
            </div>
            {agent.versions
              .filter(
                (version) => row.uses.includes(version.version) && version.version < latest.version,
              )
              .map((version) => (
                <Differences key={version.version} before={version} after={latest} />
              ))}
          </div>
        );
      })}
      {!agent.archived && (selected.length > 0 || agent.pipelines.some(older)) ? (
        <button
          className="btn min-h-[44px]"
          type="button"
          disabled={busy || !selected.length}
          onClick={async () => {
            setBusy(true);
            try {
              const result = await client.call("agent.update_pipelines", {
                name: agent.name,
                version: latest.version,
                pipelines: selected.map(({ id, basedOn }) => ({ id, basedOn })),
              });
              if (result.ok) {
                setOutcomes(
                  result.value.map((outcome) => ({
                    ...outcome,
                    name: selected.find((row) => row.id === outcome.id)?.name ?? outcome.id,
                  })),
                );
                setSelected([]);
                setProblems([]);
              } else setProblems(result.problems);
            } finally {
              setBusy(false);
            }
          }}
        >
          Update selected pipelines{selected.length ? ` (${selected.length})` : ""}
        </button>
      ) : null}
      {problems.length ? <ProblemsList problems={problems} /> : null}
      {outcomes.length ? (
        <ul aria-live="polite" className="space-y-1">
          {outcomes.map(({ id, name, result }) => (
            <li key={id} className="break-words">
              {showHiddenChars(name)} ·{" "}
              {result.ok
                ? "Updated"
                : result.problems.map((problem) => showHiddenChars(problem.text)).join(" ")}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function SavedAgentPage({
  client,
  name,
  onSaved,
  onPipeline,
  ...navigation
}: Navigation & {
  client: Client;
  name?: string;
  onSaved: (name: string) => void;
  onPipeline: (project: ProjectId, pipeline: PipelineId) => void;
}) {
  const agents = useWatch(() => client.watch("agent.saved", {}), [client]);
  const agent = agents.is === "ready" ? agents.value.find((item) => item.name === name) : undefined;
  const latest = agent?.versions[0];
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);
  return (
    <SavedAgentsShell
      {...navigation}
      from="Saved agents"
      title={name ?? "New saved agent"}
      badge={agent?.archived ? "Archived" : undefined}
      about={latest?.purpose}
    >
      {!name ? <AgentForm client={client} onSaved={onSaved} /> : null}
      {name && agents.is === "loading" ? <p role="status">Loading saved agent…</p> : null}
      {name && agents.is === "failed" ? <ProblemsList problems={agents.problems} /> : null}
      {name && agents.is === "ready" && !agent ? <p>This saved agent could not be found.</p> : null}
      {agent && latest ? (
        <>
          {agent.archived ? null : (
            <AgentForm
              key={name}
              client={client}
              name={agent.name}
              latest={latest}
              onSaved={onSaved}
            />
          )}
          <section className="card p-4 space-y-3">
            <h2 className="font-semibold">Versions</h2>
            {agent.versions.map((version) => (
              <details className="space-y-2" key={version.version}>
                <summary className="cursor-pointer">Version {version.version}</summary>
                <AgentDefinition version={version} />
              </details>
            ))}
          </section>
          <AgentUses
            key={latest.version}
            client={client}
            agent={agent}
            latest={latest}
            onPipeline={onPipeline}
          />
          {problems.length ? <ProblemsList problems={problems} /> : null}
          <div className="flex flex-wrap gap-2">
            {(["agent.archive", "agent.delete"] as const)
              .filter((action) =>
                action === "agent.archive" ? !agent.archived : !agent.pipelines.length,
              )
              .map((action) => (
                <button
                  key={action}
                  className={`btn min-h-[44px] ${action === "agent.delete" ? "btn-danger" : ""}`}
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if (
                      action === "agent.delete" &&
                      !window.confirm(`Delete ${agent.name} and its saved versions?`)
                    )
                      return;
                    setBusy(true);
                    try {
                      const result = await client.call(action, { name: agent.name });
                      if (!result.ok) setProblems(result.problems);
                      else if (action === "agent.delete") navigation.onBack();
                      else setProblems([]);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {action === "agent.archive" ? "Archive agent" : "Delete agent"}
                </button>
              ))}
          </div>
        </>
      ) : null}
    </SavedAgentsShell>
  );
}
