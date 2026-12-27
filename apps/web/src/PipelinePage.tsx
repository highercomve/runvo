import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type Device, drawPipelineYaml, findHiddenChars, isRepoListedError, openPipelineView, showHiddenChars } from "@runvo/screens";
import { useBlocker } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckingBanner, DrawingView, PageShell, ProblemsList, ProjectName, useStartChecking } from "./components";
import { useScreen, useWatched } from "./useScreen";

export function PipelinePage({
  client,
  device,
  projectId,
  pipelineId,
  initialSavedNote,
  onHome,
  onBackToProject,
  onOpenTrustedRepos,
  onSaved,
  onStartedRun,
}: {
  client: Client;
  device: Device;
  projectId: c.ProjectId;
  pipelineId?: c.PipelineId;
  initialSavedNote?: string;
  onHome: () => void;
  onBackToProject: () => void;
  onOpenTrustedRepos?: () => void;
  onSaved: (id: c.PipelineId, note?: string) => void;
  onStartedRun: (id: c.RunId) => void;
}) {
  const [reloadKey, setReloadKey] = useState(0);
  const [carriedSavedNote, setCarriedSavedNote] = useState<string | undefined>(initialSavedNote);
  const startProblemRef = useRef<HTMLDivElement>(null);
  const onStartedRunRef = useRef(onStartedRun);
  onStartedRunRef.current = onStartedRun;
  const allowNextNavigateRef = useRef(false);

  const handleStarted = useCallback((runId: c.RunId) => {
    allowNextNavigateRef.current = true;
    onStartedRunRef.current(runId);
  }, []);
  const startCheck = useStartChecking(client, handleStarted);

  const { screen, state } = useScreen(
    () =>
      openPipelineView(
        client,
        device,
        { project: projectId, ...(pipelineId && { pipeline: pipelineId }) },
        {
          onChecking: (id) => startCheck.start(id),
        },
      ),
    [client, device, projectId, pipelineId, reloadKey],
  );
  const liveState = useWatched(client.live.state);
  const offline = liveState !== "connected";
  const dirty = state?.dirty ?? false;
  const checking = startCheck.checking;
  const hiddenYamlLines = useMemo(() => findHiddenChars(state?.yaml ?? ""), [state?.yaml]);

  useBlocker({
    shouldBlockFn: () => {
      if (!dirty || allowNextNavigateRef.current) {
        allowNextNavigateRef.current = false;
        return false;
      }
      return !window.confirm("You have unsaved changes. Leave without saving?");
    },
    enableBeforeUnload: dirty,
  });

  const hasProblems = (state?.problems.length ?? 0) > 0;
  useEffect(() => {
    if (hasProblems) {
      startProblemRef.current?.scrollIntoView({ block: "nearest" });
      startProblemRef.current?.focus();
    }
  }, [hasProblems]);
  const lastValidDrawingRef = useRef<ReturnType<typeof drawPipelineYaml>["drawing"]>(undefined);
  const yamlDrawing = useMemo(() => drawPipelineYaml(state?.yaml ?? ""), [state?.yaml]);
  if (yamlDrawing.drawing) lastValidDrawingRef.current = yamlDrawing.drawing;
  const shownDrawing = yamlDrawing.drawing ?? lastValidDrawingRef.current;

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
    allowNextNavigateRef.current = true;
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
              <ProjectName client={client} id={projectId} />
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
    if (result.ok && !pipelineId) {
      allowNextNavigateRef.current = true;
      const note = screen.now().savedNote;
      onSaved(result.value, note);
    }
  };

  const handleStart = async () => {
    if (startCheck.waitingStopped) return startCheck.lookAgain();
    if (!screen || checking) return;
    startCheck.clearError();
    setCarriedSavedNote(undefined);
    const result = await screen.start();
    if (result.ok && result.value.run) onStartedRun(result.value.run);
  };

  const handleLoadNewVersion = () => {
    confirmLeave(() => {
      allowNextNavigateRef.current = false;
      startCheck.stop();
      startCheck.clearError();
      setCarriedSavedNote(undefined);
      setReloadKey((k) => k + 1);
    });
  };

  const shownSavedNote = state.dirty ? undefined : (state.savedNote ?? carriedSavedNote);

  return (
    <PageShell
      onHome={() => confirmLeave(onHome)}
      offline={offline}
      breadcrumbs={
        <>
          <span>/</span>
          <button type="button" onClick={() => confirmLeave(onBackToProject)} className="cursor-pointer hover:underline">
            <ProjectName client={client} id={projectId} />
          </button>
          <span>/</span>
          <span className="font-semibold truncate" style={{ color: "var(--ink)" }}>
            {showHiddenChars(state.name)}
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
            <h1 className="text-2xl font-bold tracking-tight m-0">{showHiddenChars(state.name)}</h1>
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

        {shownSavedNote ? (
          <div role="status" className="rounded-lg border px-3 py-2 text-sm font-medium" style={{ backgroundColor: "var(--good-soft)", borderColor: "var(--good)", color: "var(--good)" }}>
            {shownSavedNote}
          </div>
        ) : null}

        {state.waitsFor ? (
          <div role="status" className="rounded-lg border px-3 py-2 text-sm font-semibold" style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}>
            Waiting for your approval before it starts
          </div>
        ) : null}

        <CheckingBanner
          checking={checking}
          offline={startCheck.offline}
          reason={startCheck.reason}
          waitingStopped={startCheck.waitingStopped}
          error={startCheck.error}
          action={
            startCheck.error && isRepoListedError(startCheck.error) && onOpenTrustedRepos ? (
              <button type="button" className="btn text-xs py-1 px-2.5 shrink-0" onClick={() => confirmLeave(onOpenTrustedRepos)}>
                Manage trusted repositories
              </button>
            ) : undefined
          }
          onStop={() => startCheck.stop()}
          onRetry={() => startCheck.clearError()}
        />

        {state.changedMeanwhile ? (
          <div
            role="alert"
            className="rounded-lg border px-3 py-2.5 text-sm flex flex-wrap items-center justify-between gap-2"
            style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}
          >
            <span className="font-semibold">This pipeline was changed elsewhere.</span>
            <button type="button" className="btn text-xs py-1 px-2.5" onClick={handleLoadNewVersion}>
              Load new version
            </button>
          </div>
        ) : null}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <section className="lg:col-span-5 space-y-2">
            <label htmlFor="pipeline-yaml" className="block text-sm font-semibold">
              Pipeline YAML
            </label>
            <textarea
              id="pipeline-yaml"
              className="textarea textarea-code"
              rows={Math.min(30, Math.max(12, state.yaml.split("\n").length + 2))}
              spellCheck={false}
              aria-invalid={state.checkProblems.length > 0}
              value={state.yaml}
              onChange={(e) => screen?.typeYaml(e.target.value)}
            />
            {hiddenYamlLines.length > 0 ? (
              <div role="alert" className="rounded-lg border px-3 py-2 text-xs font-medium" style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}>
                Hidden or direction-changing characters found on {hiddenYamlLines.map((h) => `line ${h.line} (${h.codes.join(", ")})`).join("; ")}.
              </div>
            ) : null}
            {state.checkProblems.length > 0 ? (
              <ProblemsList problems={state.checkProblems} title="YAML errors" />
            ) : (
              <p className="text-xs m-0 font-medium" style={{ color: "var(--good)" }}>
                Valid YAML
              </p>
            )}
          </section>

          <section className="lg:col-span-4 space-y-2" aria-label="Pipeline drawing">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold m-0">Drawing</h2>
              <span className="text-xs" style={{ color: "var(--muted)" }}>
                {yamlDrawing.drawing ? "Read-only preview" : "Last valid"}
              </span>
            </div>
            {shownDrawing && shownDrawing.rows.length > 0 ? (
              <DrawingView drawing={shownDrawing} />
            ) : (
              <div className="card p-4 text-sm text-center" style={{ color: "var(--muted)" }}>
                Write valid YAML to see the pipeline drawing.
              </div>
            )}
          </section>

          <section className="lg:col-span-3 card p-4 space-y-4 h-fit">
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

            {!state.changedMeanwhile && state.problems.length > 0 ? (
              <div ref={startProblemRef} tabIndex={-1}>
                <ProblemsList problems={state.problems} title="Could not start run" />
              </div>
            ) : null}

            <button type="button" className="btn btn-primary w-full" onClick={() => void handleStart()} disabled={checking || (!startCheck.waitingStopped && !state.canStart)}>
              {checking ? "Checking the code…" : startCheck.waitingStopped ? "Look again" : state.starting ? "Starting..." : state.dirty ? "Save first" : "Start run"}
            </button>
          </section>
        </div>
      </div>
    </PageShell>
  );
}
