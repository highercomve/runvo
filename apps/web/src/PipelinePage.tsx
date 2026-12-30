import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { pipelineText } from "@runvo/core";
import {
  type Device,
  drawPipelineYaml,
  isRepoListedError,
  openPipelineView,
  showHiddenChars,
} from "@runvo/screens";
import { useBlocker } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckingBanner,
  DrawingView,
  PageShell,
  ProblemsList,
  ProjectName,
  ProjectPauseBanner,
  useStartChecking,
} from "./components";
import { PipelineProposals } from "./PipelineProposals";
import { RepositoryTriggerSection } from "./RepositoryTriggerSection";
import { RunTriggersSection } from "./RunTriggersSection";
import { SchedulesSection } from "./SchedulesSection";
import { useScreen, useWatched } from "./useScreen";
import { WebCallsSection } from "./WebCallsSection";

export function PipelinePage({
  client,
  device,
  projectId,
  pipelineId,
  initialSavedNote,
  exampleOffer,
  onHome,
  onBackToProject,
  onEdit,
  onCopy,
  onOpenTrustedRepos,
  onSaved: _onSaved,
  onStartedRun,
}: {
  client: Client;
  device: Device;
  projectId: c.ProjectId;
  pipelineId?: c.PipelineId;
  initialSavedNote?: string;
  exampleOffer?: "weekly" | "pull_request" | undefined;
  onHome: () => void;
  onBackToProject: () => void;
  onEdit?: () => void;
  onCopy?: () => void;
  onOpenTrustedRepos?: () => void;
  onSaved: (id: c.PipelineId, note?: string) => void;
  onStartedRun: (id: c.RunId) => void;
}) {
  const [reloadKey, setReloadKey] = useState(0);
  const [carriedSavedNote, setCarriedSavedNote] = useState<string | undefined>(initialSavedNote);
  const [showSaveAs, setShowSaveAs] = useState(false);
  const [saveAsName, setSaveAsName] = useState("");
  const [confirmDeletePreset, setConfirmDeletePreset] = useState<string | undefined>(undefined);
  const startProblemRef = useRef<HTMLDivElement>(null);
  const onStartedRunRef = useRef(onStartedRun);
  onStartedRunRef.current = onStartedRun;
  const allowNextNavigateRef = useRef(false);

  const handleStarted = useCallback((runId: c.RunId) => {
    allowNextNavigateRef.current = true;
    onStartedRunRef.current(runId);
  }, []);
  const startCheck = useStartChecking(client, handleStarted);

  const [deleting, setDeleting] = useState(false);
  const [deleteProblems, setDeleteProblems] = useState<c.Problem[]>([]);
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
  const reviewOrigins = useMemo(() => {
    if (exampleOffer !== "pull_request" || !state?.yaml) return {};
    const parsed = pipelineText.read(state.yaml);
    const address = parsed.ok
      ? parsed.value.steps.find((step) => step.id === "address")
      : undefined;
    if (!address || !("type" in address) || address.type !== "script") return {};
    const { GITHUB_HOST, GITLAB_HOST } = address.env ?? {};
    return {
      github: GITHUB_HOST ? `https://${GITHUB_HOST}` : undefined,
      gitlab: GITLAB_HOST ? `https://${GITLAB_HOST}` : undefined,
    };
  }, [exampleOffer, state?.yaml]);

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
        wide
        onHome={() => confirmLeave(onHome)}
        offline={offline}
        breadcrumbs={
          <>
            <span>/</span>
            <button
              type="button"
              onClick={() => confirmLeave(onBackToProject)}
              className="cursor-pointer hover:underline"
            >
              <ProjectName client={client} id={projectId} />
            </button>
          </>
        }
        right={
          <button
            type="button"
            className="btn text-sm"
            onClick={() => confirmLeave(onBackToProject)}
          >
            Back
          </button>
        }
      >
        <div className="space-y-4" role="status" aria-busy="true" aria-label="Loading pipeline">
          <div
            className="h-8 w-48 rounded-md animate-pulse"
            style={{ backgroundColor: "var(--surface-alt)" }}
          />
          <div
            className="h-[340px] w-full rounded-xl animate-pulse"
            style={{ backgroundColor: "var(--surface-alt)" }}
          />
        </div>
      </PageShell>
    );
  }

  if (state.loadProblems.length > 0) {
    return (
      <PageShell
        wide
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

  const handleDelete = async (id: c.PipelineId) => {
    if (
      !window.confirm(
        `Delete "${showHiddenChars(state.name)}"? Its triggers, schedules and saved inputs go too. Its past runs stay. This can't be undone.`,
      )
    )
      return;
    setDeleting(true);
    setDeleteProblems([]);
    try {
      const result = await client.call("pipeline.delete", { id });
      if (!result.ok) return setDeleteProblems(result.problems);
      allowNextNavigateRef.current = true;
      onBackToProject();
    } finally {
      setDeleting(false);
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
      wide
      onHome={() => confirmLeave(onHome)}
      offline={offline}
      breadcrumbs={
        <>
          <span>/</span>
          <button
            type="button"
            onClick={() => confirmLeave(onBackToProject)}
            className="cursor-pointer hover:underline"
          >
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
        <ProjectPauseBanner client={client} projectId={projectId} />
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">{showHiddenChars(state.name)}</h1>
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              {state.version !== undefined ? `Version ${state.version}` : "Not saved yet"}
              {state.dirty ? " · Unsaved changes" : ""}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onEdit ? (
              <button type="button" className="btn" onClick={() => confirmLeave(onEdit)}>
                Edit
              </button>
            ) : null}
            {onCopy ? (
              <button type="button" className="btn" onClick={() => confirmLeave(onCopy)}>
                Copy
              </button>
            ) : null}
            {pipelineId ? (
              <button
                type="button"
                className="btn btn-danger"
                disabled={deleting}
                onClick={() => void handleDelete(pipelineId)}
              >
                Delete
              </button>
            ) : null}
          </div>
        </div>

        <ProblemsList problems={deleteProblems} title="Could not delete the pipeline" />
        <PipelineProposals client={client} pipeline={pipelineId} />

        {shownSavedNote ? (
          <div
            role="status"
            className="rounded-lg border px-3 py-2 text-sm font-medium"
            style={{
              backgroundColor: "var(--good-soft)",
              borderColor: "var(--good)",
              color: "var(--good)",
            }}
          >
            {shownSavedNote}
            {exampleOffer === "weekly" ? (
              <a className="ml-2 underline" href="#pipeline-schedules">
                Set up the weekly schedule
              </a>
            ) : null}
            {reviewOrigins.github || reviewOrigins.gitlab ? (
              <span className="ml-2 inline-flex flex-wrap gap-x-3">
                {reviewOrigins.github ? (
                  <a className="underline" href="#pipeline-github-trigger">
                    Set up a GitHub trigger
                  </a>
                ) : null}
                {reviewOrigins.gitlab ? (
                  <a className="underline" href="#pipeline-gitlab-trigger">
                    Set up a GitLab trigger
                  </a>
                ) : null}
              </span>
            ) : null}
          </div>
        ) : null}

        {state.waitsFor ? (
          <div
            role="status"
            className="rounded-lg border px-3 py-2 text-sm font-semibold"
            style={{
              backgroundColor: "var(--asks-soft)",
              borderColor: "var(--asks)",
              color: "var(--asks-ink)",
            }}
          >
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
              <button
                type="button"
                className="btn text-xs py-1 px-2.5 shrink-0"
                onClick={() => confirmLeave(onOpenTrustedRepos)}
              >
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
            style={{
              backgroundColor: "var(--asks-soft)",
              borderColor: "var(--asks)",
              color: "var(--asks-ink)",
            }}
          >
            <span className="font-semibold">This pipeline was changed elsewhere.</span>
            <button
              type="button"
              className="btn text-xs py-1 px-2.5"
              onClick={handleLoadNewVersion}
            >
              Load new version
            </button>
          </div>
        ) : null}

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] 2xl:grid-cols-[minmax(0,1fr)_640px] gap-6">
          <section className="space-y-2 min-w-0" aria-label="Pipeline drawing">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">Drawing</h2>
              <span className="text-xs" style={{ color: "var(--muted)" }}>
                Read-only preview
              </span>
            </div>
            {shownDrawing && shownDrawing.rows.length > 0 ? (
              <DrawingView drawing={shownDrawing} />
            ) : (
              <div className="card p-4 text-sm text-center" style={{ color: "var(--muted)" }}>
                No steps in this pipeline yet.
              </div>
            )}
          </section>

          <section className="min-w-0 card p-4 space-y-4 h-fit">
            <div>
              <h2 className="text-base font-bold">Start with inputs</h2>
              <p className="text-xs mt-0.5" style={{ color: "var(--muted)" }}>
                {state.dirty
                  ? "Save your changes before starting a run."
                  : state.pipelineId
                    ? "Set input values from the saved version and start a run."
                    : "Save this pipeline first before starting a run."}
              </p>
            </div>

            {state.savedInputs.length > 0 ? (
              <fieldset className="space-y-2 border-0 p-0 mb-4 min-w-0" aria-label="Saved inputs">
                <div className="flex flex-wrap gap-1.5">
                  {state.savedInputs.map((preset) => (
                    <div
                      key={preset.name}
                      className="inline-flex items-center rounded-lg border overflow-hidden"
                      style={{ borderColor: preset.complete ? "var(--line)" : "var(--asks)" }}
                    >
                      <button
                        type="button"
                        className="px-2.5 py-1 text-xs font-medium min-h-[44px] sm:min-h-[32px] cursor-pointer hover:opacity-85 flex items-center gap-1.5"
                        style={{ backgroundColor: "var(--surface)", color: "var(--ink)" }}
                        onClick={() => screen?.pickPreset(preset.name)}
                        aria-label={
                          preset.complete
                            ? `Use saved inputs ${preset.name}`
                            : `Use saved inputs ${preset.name} (incomplete)`
                        }
                      >
                        <span>{showHiddenChars(preset.name)}</span>
                        {!preset.complete ? (
                          <span
                            className="text-[11px] font-semibold px-1.5 py-0.5 rounded"
                            style={{
                              backgroundColor: "var(--asks-soft)",
                              color: "var(--asks-ink)",
                            }}
                          >
                            Incomplete
                          </span>
                        ) : null}
                      </button>
                      <button
                        type="button"
                        className="px-2 py-1 text-xs min-h-[44px] sm:min-h-[32px] border-l cursor-pointer hover:opacity-85"
                        style={{
                          borderColor: "var(--line)",
                          backgroundColor: "var(--surface-alt)",
                          color: "var(--muted)",
                        }}
                        disabled={state.savingInputs}
                        aria-label={`Delete saved inputs ${preset.name}`}
                        onClick={() => setConfirmDeletePreset(preset.name)}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>

                {confirmDeletePreset !== undefined ? (
                  <div
                    role="alertdialog"
                    aria-label="Confirm delete saved inputs"
                    className="rounded-lg border p-3 space-y-2 text-xs"
                    style={{ backgroundColor: "var(--bad-soft)", borderColor: "var(--bad)" }}
                  >
                    <p className="font-semibold" style={{ color: "var(--bad)" }}>
                      Delete saved inputs "{showHiddenChars(confirmDeletePreset)}"?
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className="btn btn-danger text-xs py-1 px-2.5 min-h-[44px] sm:min-h-[32px]"
                        disabled={state.savingInputs}
                        onClick={() => {
                          const targetName = confirmDeletePreset;
                          setConfirmDeletePreset(undefined);
                          void screen?.deleteInputs(targetName);
                        }}
                      >
                        Delete
                      </button>
                      <button
                        type="button"
                        className="btn text-xs py-1 px-2.5 min-h-[44px] sm:min-h-[32px]"
                        onClick={() => setConfirmDeletePreset(undefined)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : null}
              </fieldset>
            ) : null}

            {inputEntries.length === 0 ? (
              <p className="text-sm mb-3 mt-0" style={{ color: "var(--muted)" }}>
                This pipeline has no inputs.
              </p>
            ) : (
              <div className="space-y-3">
                {inputEntries.map(([key, rule]) => {
                  const id = `input-${key}`;
                  const value =
                    state.inputValues[key] ??
                    (rule.type === "boolean"
                      ? Boolean(rule.default)
                      : rule.default !== undefined
                        ? String(rule.default)
                        : "");
                  return (
                    <div key={key} className="space-y-1">
                      <label
                        htmlFor={id}
                        className="flex items-center justify-between text-sm font-semibold"
                      >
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
                          <input
                            id={id}
                            type="checkbox"
                            className="w-5 h-5"
                            checked={Boolean(value)}
                            onChange={(e) => screen?.setInput(key, e.target.checked)}
                          />
                          <span>{value ? "On" : "Off"}</span>
                        </label>
                      ) : (
                        <input
                          id={id}
                          type={rule.type === "number" ? "number" : "text"}
                          className="input text-sm"
                          required={rule.required}
                          placeholder={
                            rule.default !== undefined ? String(rule.default) : undefined
                          }
                          value={String(value)}
                          onChange={(e) => screen?.setInput(key, e.target.value)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {state.pipelineId && inputEntries.length > 0 ? (
              showSaveAs ? (
                <form
                  className="rounded-lg border p-3 space-y-2"
                  style={{ borderColor: "var(--line)", backgroundColor: "var(--surface-alt)" }}
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!screen) return;
                    void screen.saveInputs(saveAsName).then((res) => {
                      if (res.ok) {
                        setSaveAsName("");
                        setShowSaveAs(false);
                      }
                    });
                  }}
                >
                  <label htmlFor="save-inputs-name" className="block text-xs font-semibold">
                    Name for these inputs
                  </label>
                  <input
                    id="save-inputs-name"
                    type="text"
                    className="input text-sm"
                    placeholder="website, api…"
                    value={saveAsName}
                    onChange={(e) => setSaveAsName(e.target.value)}
                    disabled={state.savingInputs}
                  />
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="submit"
                      className="btn text-xs py-1 px-2.5 min-h-[44px] sm:min-h-[32px]"
                      disabled={state.savingInputs || !saveAsName.trim()}
                    >
                      {state.savingInputs ? "Saving..." : "Save"}
                    </button>
                    <button
                      type="button"
                      className="btn text-xs py-1 px-2.5 min-h-[44px] sm:min-h-[32px]"
                      onClick={() => {
                        setShowSaveAs(false);
                        setSaveAsName("");
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              ) : (
                <button
                  type="button"
                  className="btn text-xs py-1 px-2.5 min-h-[44px] sm:min-h-[32px]"
                  onClick={() => setShowSaveAs(true)}
                  disabled={state.savingInputs}
                >
                  Save these inputs as…
                </button>
              )
            ) : null}

            {!state.changedMeanwhile && state.problems.length > 0 ? (
              <div ref={startProblemRef} tabIndex={-1}>
                <ProblemsList problems={state.problems} title="Could not start run" />
              </div>
            ) : null}

            <button
              type="button"
              className="btn btn-primary w-full"
              onClick={() => void handleStart()}
              disabled={checking || (!startCheck.waitingStopped && !state.canStart)}
            >
              {checking
                ? "Checking the code…"
                : startCheck.waitingStopped
                  ? "Look again"
                  : state.starting
                    ? "Starting..."
                    : state.dirty
                      ? "Save first"
                      : "Start run"}
            </button>
          </section>
        </div>

        {state.pipelineId ? (
          <RunTriggersSection
            key={`run-triggers:${state.pipelineId}`}
            client={client}
            project={projectId}
            pipeline={state.pipelineId}
            inputRules={state.inputRules}
          />
        ) : null}
        {state.pipelineId ? (
          <WebCallsSection
            key={state.pipelineId}
            client={client}
            project={projectId}
            pipeline={state.pipelineId}
            inputRules={state.inputRules}
          />
        ) : null}
        {state.pipelineId ? (
          <>
            <RepositoryTriggerSection
              kind="github"
              key={`github:${state.pipelineId}`}
              client={client}
              project={projectId}
              pipeline={state.pipelineId}
              inputRules={state.inputRules}
              reviewOrigin={reviewOrigins.github}
            />
            <RepositoryTriggerSection
              kind="gitlab"
              key={`gitlab:${state.pipelineId}`}
              client={client}
              project={projectId}
              pipeline={state.pipelineId}
              inputRules={state.inputRules}
              reviewOrigin={reviewOrigins.gitlab}
            />
          </>
        ) : null}
        {state.pipelineId ? (
          <SchedulesSection
            client={client}
            projectId={projectId}
            pipelineId={state.pipelineId}
            inputRules={state.inputRules}
            savedInputs={state.savedInputs}
            offerWeekly={exampleOffer === "weekly"}
            hasConcurrencyKey={/^concurrency:/m.test(state.yaml)}
          />
        ) : null}
      </div>
    </PageShell>
  );
}
