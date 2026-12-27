import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type Device, openPipeline } from "@runvo/screens";
import { useEffect } from "react";
import { PageShell, ProblemsList } from "./components";
import { useScreen, useWatched } from "./useScreen";

export function PipelinePage({
  client,
  device,
  projectId,
  pipelineId,
  onHome,
  onBackToProject,
  onSaved,
  onStartedRun,
}: {
  client: Client;
  device: Device;
  projectId: c.ProjectId;
  pipelineId?: c.PipelineId;
  onHome: () => void;
  onBackToProject: () => void;
  onSaved: (id: c.PipelineId) => void;
  onStartedRun: (id: c.RunId) => void;
}) {
  const { screen, state } = useScreen(() => openPipeline(client, device, { project: projectId, ...(pipelineId && { pipeline: pipelineId }) }), [client, device, projectId, pipelineId]);
  const liveState = useWatched(client.live.state);
  const offline = liveState !== "connected";
  const dirty = state?.dirty ?? false;

  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  const confirmLeave = (next: () => void) => {
    if (dirty && !window.confirm("You have unsaved changes. Leave without saving?")) return;
    next();
  };

  if (!state || state.loading) {
    return (
      <PageShell
        onHome={() => confirmLeave(onHome)}
        offline={offline}
        breadcrumbs={
          <>
            <span>/</span>
            <button type="button" onClick={() => confirmLeave(onBackToProject)} className="cursor-pointer hover:underline">
              Project
            </button>
          </>
        }
        right={
          <button type="button" className="btn text-sm" onClick={() => confirmLeave(onBackToProject)}>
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

  if (state.loadProblems.length > 0) {
    return (
      <PageShell
        onHome={onHome}
        offline={offline}
        right={
          <button type="button" className="btn text-sm" onClick={onBackToProject}>
            Back
          </button>
        }
      >
        <ProblemsList problems={state.loadProblems} title="Could not load pipeline" />
      </PageShell>
    );
  }

  const inputEntries = Object.entries(state.inputRules);

  const handleSave = async () => {
    if (!screen) return;
    const result = await screen.save();
    if (result.ok && !pipelineId) onSaved(result.value);
  };

  const handleStart = async () => {
    if (!screen) return;
    const result = await screen.start();
    if (result.ok && result.value.run) onStartedRun(result.value.run);
  };

  return (
    <PageShell
      onHome={() => confirmLeave(onHome)}
      offline={offline}
      breadcrumbs={
        <>
          <span>/</span>
          <button type="button" onClick={() => confirmLeave(onBackToProject)} className="cursor-pointer hover:underline">
            Project
          </button>
          <span>/</span>
          <span className="font-semibold truncate" style={{ color: "var(--ink)" }}>
            {state.name}
          </span>
        </>
      }
      right={
        <button type="button" className="btn text-sm" onClick={() => confirmLeave(onBackToProject)}>
          Back
        </button>
      }
    >
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h1 className="text-2xl font-bold tracking-tight m-0">{state.name}</h1>
            <p className="text-sm m-0" style={{ color: "var(--muted)" }}>
              {state.version !== undefined ? `Version ${state.version}` : "Not saved yet"}
              {state.dirty ? " · Unsaved changes" : ""}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className="btn btn-primary" onClick={() => void handleSave()} disabled={!state.canSave}>
              {state.saving ? "Saving..." : "Save"}
            </button>
          </div>
        </div>

        {state.savedNote ? (
          <div role="status" className="rounded-lg border px-3 py-2 text-sm font-medium" style={{ backgroundColor: "var(--good-soft)", borderColor: "var(--good)", color: "var(--good)" }}>
            {state.savedNote}
          </div>
        ) : null}

        {state.waitsFor ? (
          <div role="status" className="rounded-lg border px-3 py-2 text-sm font-semibold" style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}>
            Waiting for your approval before it starts
          </div>
        ) : null}

        <ProblemsList problems={state.problems} title={state.changedMeanwhile ? "Changed meanwhile" : "Could not continue"} />

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <section className="lg:col-span-2 space-y-2">
            <label htmlFor="pipeline-yaml" className="block text-sm font-semibold">
              Pipeline YAML
            </label>
            <textarea
              id="pipeline-yaml"
              className="textarea textarea-code"
              rows={Math.min(30, Math.max(12, state.yaml.split("\n").length + 2))}
              spellCheck={false}
              value={state.yaml}
              onChange={(e) => screen?.typeYaml(e.target.value)}
            />
            {state.checkProblems.length > 0 ? (
              <ProblemsList problems={state.checkProblems} title="YAML errors" />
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
                {state.dirty
                  ? "Save your changes before starting a run."
                  : state.pipelineId
                    ? "Set input values from the saved version and start a run."
                    : "Save this pipeline first before starting a run."}
              </p>
            </div>

            {state.savedInputs.length > 0 && inputEntries.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {state.savedInputs.map((preset) => (
                  <button key={preset.name} type="button" className="btn text-xs py-1 px-2.5" onClick={() => screen?.pickPreset(preset.name)}>
                    {preset.name}
                  </button>
                ))}
              </div>
            ) : null}

            {inputEntries.length === 0 ? (
              <p className="text-sm m-0" style={{ color: "var(--muted)" }}>
                This pipeline has no inputs.
              </p>
            ) : (
              <div className="space-y-3">
                {inputEntries.map(([key, rule]) => {
                  const id = `input-${key}`;
                  const value = state.inputValues[key] ?? (rule.type === "boolean" ? Boolean(rule.default) : rule.default !== undefined ? String(rule.default) : "");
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
                          <input id={id} type="checkbox" className="w-5 h-5" checked={Boolean(value)} onChange={(e) => screen?.setInput(key, e.target.checked)} />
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
                          onChange={(e) => screen?.setInput(key, e.target.value)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <button type="button" className="btn btn-primary w-full" onClick={() => void handleStart()} disabled={!state.canStart}>
              {state.starting ? "Starting..." : state.dirty ? "Save first" : "Start run"}
            </button>
          </section>
        </div>
      </div>
    </PageShell>
  );
}
