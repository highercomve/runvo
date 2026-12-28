import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { formatDuration, openTrustedRepos, showHiddenChars, words } from "@runvo/screens";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { PageShell, ProblemsList, ProjectName, ProjectPauseBanner, StateBadge } from "./components";
import { useScreen, useWatch, useWatched } from "./useScreen";

function TrustedReposSection({ client, projectId }: { client: Client; projectId: c.ProjectId }) {
  const { screen, state } = useScreen(() => openTrustedRepos(client, projectId), [client, projectId]);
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
    <section ref={sectionRef} id="trusted-repos" aria-labelledby="trusted-repos-heading" className="space-y-3 scroll-mt-16">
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
          <div role="status" className="rounded-lg border px-3 py-2 text-xs font-medium" style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}>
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
          <ul className="p-0 list-none divide-y" style={{ borderColor: "var(--line)" }}>
            {repos.map((repo) => (
              <li key={repo} className="py-2.5 flex items-center justify-between gap-2" style={{ borderColor: "var(--line)" }}>
                <span className="font-mono text-sm break-all min-w-0">{showHiddenChars(repo)}</span>
                <button type="button" className="btn text-xs py-1 px-2.5 shrink-0" disabled={state.saving} aria-label={`Remove ${repo}`} onClick={() => void screen?.remove(repo)}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}

        <form onSubmit={(e) => void handleAdd(e)} className="space-y-2">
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
            <button type="submit" className="btn btn-primary shrink-0" disabled={!screen || state?.saving}>
              Add
            </button>
          </div>
          {state?.problem ? (
            <p id="trusted-repo-problem" role="alert" className="text-xs font-medium break-words" style={{ color: "var(--bad)" }}>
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
  onOpenRun: (id: c.RunId) => void;
}) {
  const projectsView = useWatch(() => client.watch("project.list", {}), [client]);
  const pipelinesView = useWatch(() => client.watch("pipeline.list", { project: projectId }), [client, projectId]);
  const runsView = useWatch(() => client.watch("run.list", { project: projectId }), [client, projectId]);
  const liveState = useWatched(client.live.state);
  const offline = liveState !== "connected" || (pipelinesView.is === "ready" && pipelinesView.old) || (runsView.is === "ready" && runsView.old);
  const project = projectsView.is === "ready" ? projectsView.value.find((entry) => entry.id === projectId) : undefined;
  const projectPause = project?.pause && (project.pause.until === undefined || Date.now() < project.pause.until) ? project.pause : undefined;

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
        <button type="button" className="btn btn-primary text-sm" onClick={onNewPipeline}>
          New pipeline
        </button>
      }
    >
      <div className="space-y-8">
        <ProjectPauseBanner client={client} projectId={projectId} />

        {showPauseForm && !projectPause ? (
          <form onSubmit={(e) => void submitProjectPause(e)} className="card p-4 space-y-3" aria-label="Pause this project">
            <p className="text-sm font-semibold">Pause this project</p>
            <p className="text-xs" style={{ color: "var(--muted)" }}>
              Starts you tap yourself still work. Automatic starts in this project wait until you go on or the end time passes.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="pause-project-note" className="block text-xs font-semibold">
                  Note (optional)
                </label>
                <input id="pause-project-note" type="text" className="input text-sm" placeholder="Release freeze…" value={pauseNote} onChange={(e) => setPauseNote(e.target.value)} />
              </div>
              <div className="space-y-1">
                <label htmlFor="pause-project-until" className="block text-xs font-semibold">
                  Until (optional)
                </label>
                <input id="pause-project-until" type="datetime-local" className="input text-sm" value={pauseUntil} onChange={(e) => setPauseUntil(e.target.value)} />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="submit" className="btn btn-primary min-h-[44px] sm:min-h-[36px]" disabled={pausing}>
                Pause
              </button>
              <button type="button" className="btn min-h-[44px] sm:min-h-[36px]" onClick={() => setShowPauseForm(false)}>
                Cancel
              </button>
            </div>
          </form>
        ) : null}

        <ProblemsList problems={pauseProblems} />

        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="text-2xl font-bold tracking-tight">Pipelines</h1>
            <div className="flex flex-wrap items-center gap-2">
              {!projectPause ? (
                <button type="button" className="btn text-sm min-h-[44px] sm:min-h-[36px]" onClick={() => setShowPauseForm((open) => !open)}>
                  Pause this project
                </button>
              ) : null}
              {onOpenMemories ? (
                <button type="button" className="btn text-sm min-h-[44px] sm:min-h-[36px]" onClick={onOpenMemories}>
                  Memories
                </button>
              ) : null}
              <button type="button" className="btn text-sm min-h-[44px] sm:min-h-[36px]" onClick={onHome}>
                All projects
              </button>
            </div>
          </div>
          {pipelinesView.is === "loading" ? (
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              Loading pipelines...
            </p>
          ) : pipelinesView.is === "failed" ? (
            <ProblemsList problems={pipelinesView.problems} title="Could not load pipelines" />
          ) : pipelinesView.value.items.length === 0 ? (
            <div className="card p-6 text-center space-y-3">
              <p className="font-semibold">No pipelines yet</p>
              <p className="text-sm" style={{ color: "var(--muted)" }}>
                Write a YAML pipeline to get started.
              </p>
              <button type="button" className="btn btn-primary" onClick={onNewPipeline}>
                New pipeline
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5 gap-3">
              {pipelinesView.value.items.map((pipeline) => (
                <button key={pipeline.id} type="button" onClick={() => onOpenPipeline(pipeline.id)} className="card p-4 text-left space-y-2 cursor-pointer hover:opacity-95">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold truncate">{showHiddenChars(pipeline.name)}</span>
                    <span className="text-xs shrink-0" style={{ color: "var(--muted)" }}>
                      v{pipeline.version}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-xs" style={{ color: "var(--muted)" }}>
                    {pipeline.lastRun ? (
                      <>
                        <StateBadge state={pipeline.lastRun.state} />
                        <span>{words.time(pipeline.lastRun.begin, Date.now())}</span>
                      </>
                    ) : (
                      <span>No runs yet</span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-bold tracking-tight">Recent runs</h2>
          {runsView.is === "loading" ? (
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              Loading runs...
            </p>
          ) : runsView.is === "failed" ? (
            <ProblemsList problems={runsView.problems} title="Could not load runs" />
          ) : runsView.value.items.length === 0 ? (
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              No runs yet.
            </p>
          ) : (
            <div className="card divide-y" style={{ borderColor: "var(--line)" }}>
              {runsView.value.items.map((run) => (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => onOpenRun(run.id)}
                  className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left cursor-pointer hover:opacity-90"
                  style={{ borderColor: "var(--line)" }}
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold text-sm truncate">{showHiddenChars(run.name)}</div>
                    <div className="text-xs flex flex-wrap items-center gap-x-1.5 gap-y-0.5" style={{ color: "var(--muted)" }}>
                      <span>{run.startedBy.startsWith("schedule ") ? `by the ${showHiddenChars(run.startedBy)}` : `by ${showHiddenChars(run.startedBy)}`}</span>
                      <span>·</span>
                      <span>{words.time(run.begin, Date.now())}</span>
                      <span>·</span>
                      <span>{run.end !== undefined ? `took ${formatDuration(run.begin, run.end)}` : `running ${formatDuration(run.begin, Date.now())}`}</span>
                    </div>
                    {run.waitingFor ? (
                      <div className="text-xs font-medium" style={{ color: "var(--asks-ink)" }}>
                        Waiting in line for {showHiddenChars(run.waitingFor.name)}
                      </div>
                    ) : null}
                  </div>
                  <StateBadge state={run.state} />
                </button>
              ))}
            </div>
          )}
        </section>

        <TrustedReposSection client={client} projectId={projectId} />
      </div>
    </PageShell>
  );
}
