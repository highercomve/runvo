import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import {
  describeLive,
  endedRuns,
  isRunOver,
  openTrustedRepos,
  setupInventory,
  showHiddenChars,
} from "@runvo/screens";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { LiveSign, PageShell, ProblemsList, ProjectName, ProjectPauseBanner } from "./components";
import { ProjectFooter } from "./ProjectFooter";
import { ProjectWebhooks } from "./ProjectWebhooks";
import {
  InLine,
  LastRun,
  RecentRuns,
  RunningNow,
  useBigMonitor,
  useNow,
  WaitingForYou,
} from "./RunCards";
import { useScreen, useWatch, useWatched } from "./useScreen";
import { WaitingStarts } from "./WaitingStarts";

function TrustedReposSection({ client, projectId }: { client: Client; projectId: c.ProjectId }) {
  const { screen, state } = useScreen(
    () => openTrustedRepos(client, projectId),
    [client, projectId],
  );
  const [draft, setDraft] = useState("");
  const sectionRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash === "#trusted-repos") {
      sectionRef.current?.scrollIntoView({ block: "start" });
    }
  }, []);

  const handleAdd = async (event: FormEvent) => {
    event.preventDefault();
    if (!screen) return;
    const ok = await screen.add(draft);
    if (ok) setDraft("");
  };

  const repos = state?.repos ?? [];

  return (
    <section
      ref={sectionRef}
      id="trusted-repos"
      aria-labelledby="trusted-repos-heading"
      className="space-y-3 scroll-mt-16"
    >
      <div className="space-y-1">
        <h2 id="trusted-repos-heading" className="text-lg font-bold tracking-tight">
          Repositories Runvo may use
        </h2>
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          Pipelines of this project may only get code from these. Public repositories only for now.
        </p>
      </div>

      <div className="card p-4 space-y-4">
        {state?.note ? (
          <div
            role="status"
            className="rounded-lg border px-3 py-2 text-xs font-medium"
            style={{
              backgroundColor: "var(--asks-soft)",
              borderColor: "var(--asks)",
              color: "var(--asks-ink)",
            }}
          >
            {state.note}
          </div>
        ) : null}

        {state?.loadProblem ? (
          <p role="alert" className="text-sm font-medium" style={{ color: "var(--bad)" }}>
            {showHiddenChars(state.loadProblem)}
          </p>
        ) : null}

        {!state || state.loading ? (
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Loading repositories...
          </p>
        ) : repos.length === 0 ? (
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            No repositories listed yet.
          </p>
        ) : (
          <ul className="p-0 list-none divide-y max-w-xl" style={{ borderColor: "var(--line)" }}>
            {repos.map((repo) => (
              <li
                key={repo}
                className="py-2.5 flex items-center justify-between gap-2"
                style={{ borderColor: "var(--line)" }}
              >
                <span className="font-mono text-sm break-all min-w-0">{showHiddenChars(repo)}</span>
                <button
                  type="button"
                  className="btn text-xs py-1 px-2.5 shrink-0"
                  disabled={state.saving}
                  aria-label={`Remove ${repo}`}
                  onClick={() => void screen?.remove(repo)}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}

        <form onSubmit={(e) => void handleAdd(e)} className="space-y-2 max-w-xl">
          <label htmlFor="trusted-repo-input" className="block text-sm font-semibold">
            Repository address
          </label>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              id="trusted-repo-input"
              type="url"
              className="input flex-1 text-sm"
              placeholder="https://github.com/owner/name"
              value={draft}
              aria-invalid={Boolean(state?.problem)}
              aria-describedby={state?.problem ? "trusted-repo-problem" : undefined}
              disabled={state?.saving}
              onChange={(e) => setDraft(e.target.value)}
            />
            <button
              type="submit"
              className={`btn shrink-0 ${draft.trim() ? "btn-primary" : ""}`}
              disabled={!screen || state?.saving}
            >
              Add
            </button>
          </div>
          {state?.problem ? (
            <p
              id="trusted-repo-problem"
              role="alert"
              className="text-xs font-medium break-words"
              style={{ color: "var(--bad)" }}
            >
              {showHiddenChars(state.problem)}
            </p>
          ) : null}
        </form>
      </div>
    </section>
  );
}

export function ProjectPage({
  client,
  projectId,
  onHome,
  onOpenPipeline,
  onNewPipeline,
  onOpenMemories,
  onOpenRun,
}: {
  client: Client;
  projectId: c.ProjectId;
  onHome: () => void;
  onOpenPipeline: (id: c.PipelineId) => void;
  onNewPipeline: () => void;
  onOpenMemories?: () => void;
  onOpenRun: (id: c.RunId, step?: c.StepName) => void;
}) {
  const projectsView = useWatch(() => client.watch("project.list", {}), [client]);
  const setupView = useWatch(
    () => client.watch("project.setup", { project: projectId }),
    [client, projectId],
  );
  const setupUrl = `/projects/${projectId}/setup`;
  const pipelinesView = useWatch(
    () => client.watch("pipeline.list", { project: projectId }),
    [client, projectId],
  );
  const runsView = useWatch(
    () => client.watch("run.list", { project: projectId }),
    [client, projectId],
  );
  const liveState = useWatched(client.live.state);
  const offline =
    liveState !== "connected" ||
    (pipelinesView.is === "ready" && pipelinesView.old) ||
    (runsView.is === "ready" && runsView.old);
  const project =
    projectsView.is === "ready"
      ? projectsView.value.find((entry) => entry.id === projectId)
      : undefined;
  const projectPause =
    project?.pause && (project.pause.until === undefined || Date.now() < project.pause.until)
      ? project.pause
      : undefined;

  const now = useNow(30_000);
  const runs = runsView.is === "ready" ? runsView.value.items : [];
  const live = runs.filter((run) => !isRunOver(run));
  const finished = endedRuns(runs);
  const bigMonitor = useBigMonitor();
  const isNew = pipelinesView.is === "ready" && pipelinesView.value.items.length === 0;

  const [showPauseForm, setShowPauseForm] = useState(false);
  const [pauseNote, setPauseNote] = useState("");
  const [pauseUntil, setPauseUntil] = useState("");
  const [pauseProblems, setPauseProblems] = useState<c.Problem[]>([]);
  const [pausing, setPausing] = useState(false);

  const submitProjectPause = async (event: FormEvent) => {
    event.preventDefault();
    if (pausing) return;
    setPauseProblems([]);
    const trimmedNote = pauseNote.trim();
    const until = pauseUntil ? new Date(pauseUntil).getTime() : undefined;
    if (until !== undefined && Number.isNaN(until)) {
      setPauseProblems([{ code: "invalid", text: "Choose a valid end time." }]);
      return;
    }
    setPausing(true);
    try {
      const result = await client.call("system.pause", {
        project: projectId,
        on: true,
        ...(trimmedNote && { note: trimmedNote }),
        ...(until !== undefined && { until }),
      });
      if (!result.ok) {
        setPauseProblems(result.problems);
        return;
      }
      setShowPauseForm(false);
      setPauseNote("");
      setPauseUntil("");
    } finally {
      setPausing(false);
    }
  };

  const waitingForYou = <WaitingForYou client={client} runs={live} onOpenRun={onOpenRun} />;
  const runningNow = <RunningNow client={client} runs={live} onOpenRun={onOpenRun} />;
  const inLine = <InLine runs={live} onOpenRun={onOpenRun} />;
  const repositories = (
    <>
      <TrustedReposSection client={client} projectId={projectId} />
      {project && <ProjectFooter key={project.id} client={client} project={project} />}
      {project && (
        <ProjectWebhooks key={`webhooks/${project.id}`} client={client} project={project.id} />
      )}
    </>
  );
  const pipelines = (
    <section className="space-y-3">
      <h2 className="text-lg font-bold tracking-tight">Pipelines</h2>
      {pipelinesView.is === "loading" ? (
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          Loading pipelines...
        </p>
      ) : pipelinesView.is === "failed" ? (
        <ProblemsList problems={pipelinesView.problems} title="Could not load pipelines" />
      ) : pipelinesView.value.items.length === 0 ? (
        <div data-testid="project-empty" className="card p-6 text-center space-y-3">
          <p className="font-semibold">No pipelines yet</p>
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Build features, check pull requests and fix failed checks.
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <a className="btn btn-primary min-h-11" href={setupUrl}>
              Set up
            </a>
            <button type="button" className="btn min-h-11" onClick={onNewPipeline}>
              New pipeline
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-2 gap-3">
          {pipelinesView.value.items.map((pipeline) => (
            <button
              key={pipeline.id}
              type="button"
              onClick={() => onOpenPipeline(pipeline.id)}
              className="card card-open p-4 text-left flex flex-col gap-2 items-stretch justify-start"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold truncate">{showHiddenChars(pipeline.name)}</span>
                <span className="text-xs shrink-0" style={{ color: "var(--muted)" }}>
                  v{pipeline.version}
                </span>
              </div>
              <LastRun
                last={pipeline.lastRun}
                live={live.filter((run) => run.pipeline === pipeline.id)}
                now={now}
                none="No runs yet"
              />
              <span className="text-sm font-semibold mt-auto" style={{ color: "var(--brand)" }}>
                Start a run ›
              </span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
  const recentRuns = isNew ? null : (
    <section className="space-y-3">
      <h2 className="text-lg font-bold tracking-tight">Recent runs</h2>
      {runsView.is === "loading" ? (
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          Loading runs...
        </p>
      ) : runsView.is === "failed" ? (
        <ProblemsList problems={runsView.problems} title="Could not load runs" />
      ) : finished.length === 0 ? (
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          {runs.length === 0 ? "No runs yet." : "No finished runs yet."}
        </p>
      ) : (
        <RecentRuns runs={finished} now={now} onOpenRun={onOpenRun} />
      )}
    </section>
  );

  return (
    <PageShell
      wide
      onHome={onHome}
      offline={offline}
      breadcrumbs={
        <>
          <span>/</span>
          <span className="font-semibold" style={{ color: "var(--ink)" }}>
            <ProjectName client={client} id={projectId} />
          </span>
        </>
      }
      right={
        isNew ? undefined : (
          <button type="button" className="btn text-sm btn-primary" onClick={onNewPipeline}>
            New pipeline
          </button>
        )
      }
    >
      <div className="space-y-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-2xl font-bold tracking-tight break-words">
              <ProjectName client={client} id={projectId} />
            </h1>
            {runsView.is === "ready" ? (
              <p
                className="text-sm flex flex-wrap items-center gap-x-4"
                style={{ color: "var(--muted)" }}
              >
                {describeLive(runs)}
                <LiveSign state={liveState} />
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!projectPause && !isNew ? (
              <button
                type="button"
                className="btn text-sm min-h-[44px] sm:min-h-[36px]"
                onClick={() => setShowPauseForm((open) => !open)}
              >
                Pause this project
              </button>
            ) : null}
            {onOpenMemories ? (
              <button
                type="button"
                className="btn text-sm min-h-[44px] sm:min-h-[36px]"
                onClick={onOpenMemories}
              >
                Knowledge
              </button>
            ) : null}
          </div>
        </div>

        {!isNew && pipelinesView.is === "ready" && (
          <section className="card p-4 space-y-3" aria-label="Project setup">
            {setupView.is === "ready" && (
              <ul className="grid gap-2 sm:grid-cols-3 text-sm">
                {setupInventory(setupView.value).map(({ part, label, status }) => (
                  <li key={part}>
                    <strong>{label}</strong>
                    <p>{status}</p>
                  </li>
                ))}
              </ul>
            )}
            <a className="btn min-h-11" href={setupUrl}>
              Set up
            </a>
          </section>
        )}
        <ProjectPauseBanner client={client} projectId={projectId} />
        <WaitingStarts client={client} project={projectId} />

        {showPauseForm && !projectPause ? (
          <form
            onSubmit={(e) => void submitProjectPause(e)}
            className="card p-4 space-y-3"
            aria-label="Pause this project"
          >
            <p className="text-sm font-semibold">Pause this project</p>
            <p className="text-xs" style={{ color: "var(--muted)" }}>
              Starts you tap yourself still work. Automatic starts in this project wait until you go
              on or the end time passes.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="pause-project-note" className="block text-xs font-semibold">
                  Note (optional)
                </label>
                <input
                  id="pause-project-note"
                  type="text"
                  className="input text-sm"
                  placeholder="Release freeze…"
                  value={pauseNote}
                  onChange={(e) => setPauseNote(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="pause-project-until" className="block text-xs font-semibold">
                  Until (optional)
                </label>
                <input
                  id="pause-project-until"
                  type="datetime-local"
                  className="input text-sm"
                  value={pauseUntil}
                  onChange={(e) => setPauseUntil(e.target.value)}
                />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="submit"
                className="btn btn-primary min-h-[44px] sm:min-h-[36px]"
                disabled={pausing}
              >
                Pause
              </button>
              <button
                type="button"
                className="btn min-h-[44px] sm:min-h-[36px]"
                onClick={() => setShowPauseForm(false)}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : null}

        <ProblemsList problems={pauseProblems} />

        {bigMonitor ? (
          <div className="grid grid-cols-[minmax(0,5fr)_minmax(0,3fr)] gap-6 items-start">
            <div className="space-y-8">
              {waitingForYou}
              {runningNow}
              {recentRuns}
            </div>
            <div className="space-y-8">
              {inLine}
              {pipelines}
              {repositories}
            </div>
          </div>
        ) : (
          <>
            {waitingForYou}
            {runningNow}
            {inLine}
            {pipelines}
            {recentRuns}
            {repositories}
          </>
        )}
      </div>
    </PageShell>
  );
}
