import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { pipelineText } from "@runvo/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { PageShell, ProblemsList } from "./components";

const starterYaml = `version: 1
name: Build the site
inputs:
  branch:
    type: string
    default: main
steps:
  - id: prepare
    type: script
    image: oven/bun:1
    run: bun install
  - id: test
    type: script
    image: oven/bun:1
    run: bun test
`;

function buildInitialValues(rules: Record<string, c.InputRule>, preset?: Record<string, c.Value>): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const [key, rule] of Object.entries(rules)) {
    const val = preset?.[key] ?? rule.default;
    if (rule.type === "boolean") out[key] = Boolean(val);
    else out[key] = val !== undefined ? String(val) : "";
  }
  return out;
}

export function PipelinePage({
  client,
  projectId,
  pipelineId,
  onHome,
  onBackToProject,
  onSaved,
  onStartedRun,
}: {
  client: Client;
  projectId: c.ProjectId;
  pipelineId?: c.PipelineId;
  onHome: () => void;
  onBackToProject: () => void;
  onSaved: (id: c.PipelineId) => void;
  onStartedRun: (id: c.RunId) => void;
}) {
  const [yaml, setYaml] = useState(pipelineId ? "" : starterYaml);
  const [version, setVersion] = useState<number | undefined>(undefined);
  const [name, setName] = useState(pipelineId ? "" : "New pipeline");
  const [loading, setLoading] = useState(Boolean(pipelineId));
  const [loadProblems, setLoadProblems] = useState<c.Problem[]>([]);
  const [serverProblems, setServerProblems] = useState<c.Problem[]>([]);
  const [saveProblems, setSaveProblems] = useState<c.Problem[]>([]);
  const [startProblems, setStartProblems] = useState<c.Problem[]>([]);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [savedNote, setSavedNote] = useState<string | undefined>(undefined);
  const [savedInputs, setSavedInputs] = useState<{ name: string; values: Record<string, c.Value>; complete: boolean }[]>([]);
  const [inputValues, setInputValues] = useState<Record<string, string | boolean>>({});
  const checkSeqRef = useRef(0);

  // Instant local check using @runvo/core pipelineText
  const localCheck = useMemo(() => {
    if (loading || !yaml) return { parsed: undefined as c.Pipeline | undefined, problems: [] as c.Problem[] };
    const read = pipelineText.read(yaml);
    if (!read.ok) return { parsed: undefined, problems: read.problems };
    const compiled = pipelineText.compile(read.value);
    if (!compiled.ok) return { parsed: read.value, problems: compiled.problems };
    return { parsed: read.value, problems: [] as c.Problem[] };
  }, [loading, yaml]);

  const inputRules = localCheck.parsed?.inputs ?? {};
  const inputEntries = Object.entries(inputRules);
  const checkProblems = localCheck.problems.length > 0 ? localCheck.problems : serverProblems;

  useEffect(() => {
    if (!pipelineId) {
      setLoading(false);
      setLoadProblems([]);
      setYaml(starterYaml);
      setName("New pipeline");
      setVersion(undefined);
      setSavedInputs([]);
      return;
    }
    let active = true;
    setLoading(true);
    setLoadProblems([]);
    setYaml("");
    setName("");
    setSavedInputs([]);
    setServerProblems([]);
    setSaveProblems([]);
    setStartProblems([]);
    void client.call("pipeline.get", { id: pipelineId }).then((result) => {
      if (!active) return;
      setLoading(false);
      if (result.ok) {
        setYaml(result.value.yaml);
        setVersion(result.value.version);
        setName(result.value.name);
        setSavedInputs(result.value.savedInputs);
        const read = pipelineText.read(result.value.yaml);
        if (read.ok && read.value.inputs) {
          setInputValues(buildInitialValues(read.value.inputs, result.value.savedInputs[0]?.values));
        } else {
          setInputValues({});
        }
      } else {
        setLoadProblems(result.problems);
      }
    });
    return () => {
      active = false;
    };
  }, [client, pipelineId]);

  // Only ask the server when local checks pass, and ignore stale responses
  useEffect(() => {
    const seq = ++checkSeqRef.current;
    if (loading || !yaml || localCheck.problems.length > 0) {
      setServerProblems([]);
      return;
    }
    const timer = setTimeout(() => {
      void client.call("pipeline.check", { project: projectId, yaml }).then((result) => {
        if (seq !== checkSeqRef.current) return;
        if (result.ok) setServerProblems(result.value.problems);
        else setServerProblems(result.problems);
      });
    }, 250);
    return () => clearTimeout(timer);
  }, [client, projectId, yaml, loading, localCheck.problems.length]);

  const save = async () => {
    setSaving(true);
    setSaveProblems([]);
    setSavedNote(undefined);
    try {
      const result = await client.call("pipeline.save", {
        project: projectId,
        ...(pipelineId && { id: pipelineId }),
        ...(version !== undefined && { basedOn: version }),
        yaml,
      });
      if (result.ok) {
        setVersion(result.value.version);
        setName(result.value.name);
        setSavedNote(`Saved version ${result.value.version}.`);
        if (!pipelineId) onSaved(result.value.id);
      } else {
        setSaveProblems(result.problems);
      }
    } finally {
      setSaving(false);
    }
  };

  const start = async () => {
    if (!pipelineId) return;
    setStarting(true);
    setStartProblems([]);
    try {
      const inputs: Record<string, c.Value> = {};
      const validationProblems: c.Problem[] = [];

      for (const [key, rule] of inputEntries) {
        const raw = inputValues[key] ?? (rule.type === "boolean" ? Boolean(rule.default) : rule.default !== undefined ? String(rule.default) : "");
        if (rule.type === "boolean") {
          inputs[key] = Boolean(raw);
        } else if (rule.type === "number") {
          const text = String(raw).trim();
          if (text === "") {
            if (rule.required && rule.default === undefined) {
              validationProblems.push({ code: "invalid", text: "This input is required.", at: { field: key } });
            }
          } else {
            const num = Number(text);
            if (Number.isNaN(num)) {
              validationProblems.push({ code: "invalid", text: "Must be a number.", at: { field: key } });
            } else {
              inputs[key] = num;
            }
          }
        } else {
          const text = String(raw);
          if (text === "") {
            if (rule.required && rule.default === undefined) {
              validationProblems.push({ code: "invalid", text: "This input is required.", at: { field: key } });
            } else if (rule.default !== undefined) {
              inputs[key] = rule.default;
            }
          } else {
            inputs[key] = text;
          }
        }
      }

      if (validationProblems.length > 0) {
        setStartProblems(validationProblems);
        return;
      }

      const result = await client.call("start.now", { pipeline: pipelineId, inputs });
      if (result.ok && result.value.run) {
        onStartedRun(result.value.run);
      } else if (!result.ok) {
        setStartProblems(result.problems);
      }
    } finally {
      setStarting(false);
    }
  };

  if (loading) {
    return (
      <PageShell
        onHome={onHome}
        breadcrumbs={
          <>
            <span>/</span>
            <button type="button" onClick={onBackToProject} className="cursor-pointer hover:underline">
              Project
            </button>
          </>
        }
        right={
          <button type="button" className="btn text-sm" onClick={onBackToProject}>
            Back
          </button>
        }
      >
        <div className="space-y-4" role="status" aria-busy="true" aria-label="Loading pipeline">
          <div className="h-8 w-48 rounded-md animate-pulse" style={{ backgroundColor: "var(--surface-alt)" }} />
          <div className="h-[340px] w-full rounded-xl animate-pulse" style={{ backgroundColor: "var(--surface-alt)" }} />
        </div>
      </PageShell>
    );
  }

  if (loadProblems.length > 0) {
    return (
      <PageShell
        onHome={onHome}
        right={
          <button type="button" className="btn text-sm" onClick={onBackToProject}>
            Back
          </button>
        }
      >
        <ProblemsList problems={loadProblems} title="Could not load pipeline" />
      </PageShell>
    );
  }

  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <button type="button" onClick={onBackToProject} className="cursor-pointer hover:underline">
            Project
          </button>
          <span>/</span>
          <span className="font-semibold truncate" style={{ color: "var(--ink)" }}>
            {name}
          </span>
        </>
      }
      right={
        <button type="button" className="btn text-sm" onClick={onBackToProject}>
          Back
        </button>
      }
    >
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h1 className="text-2xl font-bold tracking-tight m-0">{name}</h1>
            {version !== undefined ? (
              <p className="text-sm m-0" style={{ color: "var(--muted)" }}>
                Version {version}
              </p>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving || checkProblems.length > 0}>
              {saving ? "Saving..." : "Save"}
            </button>
          </div>
        </div>

        {savedNote ? (
          <div role="status" className="rounded-lg border px-3 py-2 text-sm font-medium" style={{ backgroundColor: "var(--good-soft)", borderColor: "var(--good)", color: "var(--good)" }}>
            {savedNote}
          </div>
        ) : null}

        <ProblemsList problems={saveProblems} title="Could not save" />

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <section className="lg:col-span-2 space-y-2">
            <label htmlFor="pipeline-yaml" className="block text-sm font-semibold">
              Pipeline YAML
            </label>
            <textarea
              id="pipeline-yaml"
              className="textarea textarea-code min-h-[340px]"
              spellCheck={false}
              value={yaml}
              onChange={(e) => {
                setYaml(e.target.value);
                setSavedNote(undefined);
              }}
            />
            {checkProblems.length > 0 ? (
              <ProblemsList problems={checkProblems} title="YAML errors" />
            ) : (
              <p className="text-xs m-0 font-medium" style={{ color: "var(--good)" }}>
                Valid YAML
              </p>
            )}
          </section>

          <section className="card p-4 space-y-4 h-fit">
            <div>
              <h2 className="text-base font-bold m-0">Start with inputs</h2>
              <p className="text-xs m-0 mt-0.5" style={{ color: "var(--muted)" }}>
                {pipelineId ? "Set input values and start a new run." : "Save this pipeline first before starting a run."}
              </p>
            </div>

            {savedInputs.length > 0 && inputEntries.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {savedInputs.map((preset) => (
                  <button key={preset.name} type="button" className="btn text-xs py-1 px-2.5" onClick={() => setInputValues(buildInitialValues(inputRules, preset.values))}>
                    {preset.name}
                  </button>
                ))}
              </div>
            ) : null}

            {inputEntries.length === 0 ? (
              <p className="text-sm m-0" style={{ color: "var(--muted)" }}>
                {localCheck.problems.length > 0 ? "Fix the YAML errors to see inputs." : "This pipeline has no inputs."}
              </p>
            ) : (
              <div className="space-y-3">
                {inputEntries.map(([key, rule]) => {
                  const id = `input-${key}`;
                  const value = inputValues[key] ?? (rule.type === "boolean" ? Boolean(rule.default) : rule.default !== undefined ? String(rule.default) : "");
                  return (
                    <div key={key} className="space-y-1">
                      <label htmlFor={id} className="flex items-center justify-between text-sm font-semibold">
                        <span>
                          {key}
                          {rule.required ? (
                            <span className="ml-1" style={{ color: "var(--bad)" }}>
                              *
                            </span>
                          ) : null}
                        </span>
                        <span className="text-xs font-normal" style={{ color: "var(--muted)" }}>
                          {rule.type}
                        </span>
                      </label>
                      {rule.type === "boolean" ? (
                        <label className="flex items-center gap-2 text-sm min-h-[44px] sm:min-h-[36px] cursor-pointer">
                          <input id={id} type="checkbox" className="w-5 h-5" checked={Boolean(value)} onChange={(e) => setInputValues((prev) => ({ ...prev, [key]: e.target.checked }))} />
                          <span>{value ? "On" : "Off"}</span>
                        </label>
                      ) : (
                        <input
                          id={id}
                          type={rule.type === "number" ? "number" : "text"}
                          className="input text-sm"
                          required={rule.required}
                          placeholder={rule.default !== undefined ? String(rule.default) : undefined}
                          value={String(value)}
                          onChange={(e) => setInputValues((prev) => ({ ...prev, [key]: e.target.value }))}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <ProblemsList problems={startProblems} title="Could not start run" />

            <button type="button" className="btn btn-primary w-full" onClick={() => void start()} disabled={!pipelineId || starting || localCheck.problems.length > 0}>
              {starting ? "Starting..." : "Start run"}
            </button>
          </section>
        </div>
      </div>
    </PageShell>
  );
}
