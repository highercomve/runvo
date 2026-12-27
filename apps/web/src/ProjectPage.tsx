import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { formatDuration, showHiddenChars, words } from "@runvo/screens";
import { PageShell, ProblemsList, StateBadge } from "./components";
import { useWatch, useWatched } from "./useScreen";

export function ProjectPage({
  client,
  projectId,
  onHome,
  onOpenPipeline,
  onNewPipeline,
  onOpenRun,
}: {
  client: Client;
  projectId: c.ProjectId;
  onHome: () => void;
  onOpenPipeline: (id: c.PipelineId) => void;
  onNewPipeline: () => void;
  onOpenRun: (id: c.RunId) => void;
}) {
  const pipelinesView = useWatch(() => client.watch("pipeline.list", { project: projectId }), [client, projectId]);
  const runsView = useWatch(() => client.watch("run.list", { project: projectId }), [client, projectId]);
  const liveState = useWatched(client.live.state);
  const offline = liveState !== "connected" || (pipelinesView.is === "ready" && pipelinesView.old) || (runsView.is === "ready" && runsView.old);

  return (
    <PageShell
      onHome={onHome}
      offline={offline}
      breadcrumbs={
        <>
          <span>/</span>
          <span className="font-semibold" style={{ color: "var(--ink)" }}>
            Project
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
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-2xl font-bold tracking-tight m-0">Pipelines</h1>
            <button type="button" className="btn text-sm" onClick={onHome}>
              All projects
            </button>
          </div>
          {pipelinesView.is === "loading" ? (
            <p className="text-sm" style={{ color: "var(--muted)" }}>
              Loading pipelines...
            </p>
          ) : pipelinesView.is === "failed" ? (
            <ProblemsList problems={pipelinesView.problems} title="Could not load pipelines" />
          ) : pipelinesView.value.items.length === 0 ? (
            <div className="card p-6 text-center space-y-3">
              <p className="font-semibold m-0">No pipelines yet</p>
              <p className="text-sm m-0" style={{ color: "var(--muted)" }}>
                Write a YAML pipeline to get started.
              </p>
              <button type="button" className="btn btn-primary" onClick={onNewPipeline}>
                New pipeline
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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
          <h2 className="text-lg font-bold tracking-tight m-0">Recent runs</h2>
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
                      <span>by {showHiddenChars(run.startedBy)}</span>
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
      </div>
    </PageShell>
  );
}
