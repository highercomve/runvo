import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import {
  type Device,
  describeLive,
  endedRuns,
  liveRuns,
  openHome,
  showHiddenChars,
} from "@runvo/screens";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { browserTimers, LiveSign, PageShell, ProblemsList, useStartChecking } from "./components";
import { FreeUpSpace } from "./FreeUpSpace";
import {
  Arrow,
  InLine,
  LastRun,
  RecentRuns,
  RunningNow,
  useBigMonitor,
  useNow,
  WaitingForYou,
} from "./RunCards";
import { useScreen, useWatch } from "./useScreen";
import { WaitingStarts } from "./WaitingStarts";

export function HomePage({
  client,
  device,
  onOpenProject,
  onSetupProject,
  onOpenRun,
  onOpenKeys,
  onOpenSecrets,
  onOpenRecovery,
  onOpenNotifications,
}: {
  client: Client;
  device: Device;
  onSetupProject: (id: c.ProjectId) => void;
  onOpenProject: (id: c.ProjectId) => void;
  onOpenRun: (id: c.RunId, step?: c.StepName) => void;
  onOpenKeys: () => void;
  onOpenSecrets: () => void;
  onOpenRecovery: () => void;
  onOpenNotifications: () => void;
}) {
  const { screen, state } = useScreen(
    () => openHome(client, device, null, browserTimers),
    [client, device],
  );
  const running = useWatch(() => client.watch("run.list", { state: "running" }), [client]);
  const waiting = useWatch(() => client.watch("run.list", { state: "waiting" }), [client]);
  const queued = useWatch(() => client.watch("run.list", { state: "queued" }), [client]);
  const listed = [running, waiting, queued].flatMap((view) =>
    view.is === "ready" ? view.value.items : [],
  );
  // A run that changes its state can be in two of the lists for a moment.
  const live = [...new Map(listed.map((run) => [run.id, run])).values()];
  // The live ones are asked for by themselves above: here they could be on a later page.
  const newest = useWatch(() => client.watch("run.list", {}), [client]);
  const ended = newest.is === "ready" ? endedRuns(newest.value.items) : [];
  const now = useNow(30_000);
  const liveOf = (project: c.ProjectId) => live.filter((run) => run.project === project);
  const projects = new Map(
    state?.projects.is === "ready" ? state.projects.value.map(({ id, name }) => [id, name]) : [],
  );
  const bigMonitor = useBigMonitor();
  const startChecking = useStartChecking(client, onOpenRun);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [firstProjectName, setFirstProjectName] = useState("");
  const [creatingFirst, setCreatingFirst] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [showPauseForm, setShowPauseForm] = useState(false);
  const [pauseNote, setPauseNote] = useState("");
  const [pauseUntil, setPauseUntil] = useState("");
  const [problems, setProblems] = useState<c.Problem[]>([]);

  const addProject = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    setProblems([]);
    try {
      const result = await client.call("project.save", { name: trimmed });
      if (result.ok) {
        setNewName("");
        onSetupProject(result.value.id);
      } else {
        setProblems(result.problems);
      }
    } finally {
      setCreating(false);
    }
  };

  const addFirstProject = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = firstProjectName.trim();
    if (!trimmed || creatingFirst) return;
    setCreatingFirst(true);
    setProblems([]);
    try {
      const result = await client.call("project.save", { name: trimmed });
      if (result.ok) {
        setFirstProjectName("");
        onSetupProject(result.value.id);
      } else {
        setProblems(result.problems);
      }
    } finally {
      setCreatingFirst(false);
    }
  };

  const onRunExample = async () => {
    if (!screen || state?.runningExample || startChecking.checking) return;
    setProblems([]);
    const result = await screen.runExample();
    // The screen shows its own problems.
    if (!result.ok) return;
    if (result.value.run) {
      onOpenRun(result.value.run);
    } else if (result.value.checking) {
      startChecking.start(result.value.checking);
    } else if (result.value.waitsFor) {
      setProblems([{ code: "paused", text: "The example run is waiting for approval." }]);
    }
  };

  const signOut = async () => {
    setProblems([]);
    const result = await client.session.signOut(device.push ? { device: device.push.id() } : {});
    if (!result.ok) setProblems(result.problems);
  };

  const connection = state?.connection ?? "connecting";
  const paused = state?.paused;
  const openAsks = state?.openAsks ?? 0;
  /** Questions that no run waits for, such as a memory to approve. */
  const otherAsks = Math.max(
    0,
    openAsks - live.flatMap((run) => run.progress).filter(({ ask }) => ask).length,
  );
  const runningCount = state?.runningCount ?? 0;
  const isOffline =
    connection !== "connected" || (state?.projects.is === "ready" && state.projects.old);
  const gettingStarted = state?.gettingStarted;
  const showGettingStarted = Boolean(
    gettingStarted && !gettingStarted.allDone && !gettingStarted.blocked && !gettingStarted.hidden,
  );
  const showGettingStartedToggle = Boolean(
    gettingStarted && !gettingStarted.allDone && !gettingStarted.blocked && gettingStarted.hidden,
  );
  const firstProject = state?.projects.is === "ready" ? state.projects.value[0] : undefined;
  const recoveryMissing = gettingStarted?.steps.some(
    (step) => step.id === "recovery" && !step.done,
  );
  /** The list has its own form for the first project. */
  const firstProjectInList = showGettingStarted && !firstProject;
  const doneCount = gettingStarted ? gettingStarted.steps.filter((s) => s.done).length : 0;

  const submitPause = async (event: FormEvent) => {
    event.preventDefault();
    if (!screen) return;
    setProblems([]);
    const trimmedNote = pauseNote.trim();
    const until = pauseUntil ? new Date(pauseUntil).getTime() : undefined;
    if (until !== undefined && Number.isNaN(until)) {
      setProblems([{ code: "invalid", text: "Choose a valid end time." }]);
      return;
    }
    await screen.pause(true, undefined, {
      ...(trimmedNote && { note: trimmedNote }),
      ...(until !== undefined && { until }),
    });
    setShowPauseForm(false);
    setPauseNote("");
    setPauseUntil("");
  };

  const waitingForYou = (
    <WaitingForYou client={client} runs={live} projects={projects} onOpenRun={onOpenRun} />
  );
  const runningNow = (
    <RunningNow client={client} runs={live} projects={projects} onOpenRun={onOpenRun} />
  );
  const inLine = <InLine runs={live} projects={projects} onOpenRun={onOpenRun} />;

  const recentRuns =
    ended.length > 0 ? (
      <section className="space-y-3" aria-labelledby="recent-runs">
        <h2 id="recent-runs" className="text-lg font-bold tracking-tight">
          Recent runs
        </h2>
        <RecentRuns runs={ended.slice(0, 5)} projects={projects} now={now} onOpenRun={onOpenRun} />
      </section>
    ) : null;
  const projectList = (
    <section className="space-y-3">
      <h2 className="text-lg font-bold tracking-tight">Projects</h2>
      {!state || state.projects.is === "loading" ? (
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          Loading projects...
        </p>
      ) : state.projects.is === "failed" ? (
        <ProblemsList problems={state.projects.problems} title="Could not load projects" />
      ) : firstProjectInList ? null : state.projects.value.length === 0 ? (
        <div className="card p-6 text-center space-y-2">
          <p className="font-semibold">No projects yet</p>
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Create your first project below to add a pipeline.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-2 gap-3">
          {state.projects.value.map((project) => (
            <button
              key={project.id}
              type="button"
              onClick={() => onOpenProject(project.id)}
              className="card card-open p-4 text-left flex flex-col gap-3 justify-start"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="font-semibold text-base truncate">
                  {showHiddenChars(project.name)}
                </span>
                {project.paused ? (
                  <span
                    className="text-xs font-semibold px-2 py-0.5 rounded-full border shrink-0"
                    style={{
                      backgroundColor: "var(--asks-soft)",
                      borderColor: "var(--asks)",
                      color: "var(--asks-ink)",
                    }}
                  >
                    Paused
                  </span>
                ) : (
                  <Arrow />
                )}
              </div>
              {liveOf(project.id).length ? (
                <LastRun last={undefined} live={liveOf(project.id)} now={now} none="" />
              ) : null}
              <LastRun
                last={ended.find((run) => run.project === project.id)}
                live={[]}
                now={now}
                none={
                  newest.is === "ready" && newest.value.next
                    ? "No finished runs lately"
                    : "No finished runs yet"
                }
              />
            </button>
          ))}
        </div>
      )}

      {firstProjectInList ? null : (
        <form
          onSubmit={addProject}
          className="grid sm:grid-cols-[minmax(0,1fr)_auto] gap-2 max-w-xl"
        >
          <label htmlFor="new-project-name" className="sm:col-span-2 text-sm font-semibold">
            New project name
          </label>
          <input
            id="new-project-name"
            type="text"
            className="input flex-1"
            placeholder="Website"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            disabled={creating}
          />
          <button
            type="submit"
            className={`btn shrink-0 ${newName.trim() ? "btn-primary" : ""}`}
            disabled={creating}
          >
            {creating ? "Creating..." : "New project"}
          </button>
        </form>
      )}
    </section>
  );
  const settings = (
    <section className="space-y-3" aria-labelledby="settings">
      <h2 id="settings" className="text-lg font-bold tracking-tight">
        Settings
      </h2>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn text-sm min-h-11" onClick={onOpenSecrets}>
          Connections and secrets
        </button>
        <button type="button" className="btn text-sm min-h-11" onClick={onOpenRecovery}>
          Recovery key
        </button>
        <Link className="btn text-sm min-h-11 inline-flex items-center" to="/backups">
          Backups
        </Link>
        <button type="button" className="btn text-sm min-h-11" onClick={onOpenKeys}>
          Keys for programs
        </button>
        <button type="button" className="btn text-sm min-h-11" onClick={onOpenNotifications}>
          Notifications
        </button>
        <Link className="btn text-sm min-h-11 inline-flex items-center" to="/about">
          About
        </Link>
        {showGettingStartedToggle ? (
          <button
            type="button"
            className="btn text-sm min-h-11"
            onClick={() => void screen?.setGettingStartedHidden(false)}
          >
            Show getting started
          </button>
        ) : null}
        <button type="button" className="btn text-sm min-h-11" onClick={() => void signOut()}>
          Sign out
        </button>
      </div>
      <FreeUpSpace client={client} disabled={isOffline} />
    </section>
  );

  return (
    <PageShell wide onHome={() => {}} offline={Boolean(state) && isOffline}>
      <div className="space-y-6">
        {state?.backupProblem && (
          <p role="alert">
            {state.backupProblem}{" "}
            <Link className="underline" to="/backups">
              Open Backups
            </Link>
          </p>
        )}
        {state?.updating && <p role="status">Runvo is being updated.</p>}
        <WaitingStarts client={client} />
        {showGettingStarted && gettingStarted ? (
          <section className="card p-4 sm:p-5 space-y-4" aria-labelledby="getting-started-title">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 id="getting-started-title" className="text-lg font-bold tracking-tight">
                  Getting started
                </h2>
                <p className="text-xs mt-0.5" style={{ color: "var(--muted)" }}>
                  {doneCount} of {gettingStarted.steps.length} done
                </p>
              </div>
              <button
                type="button"
                className="btn text-xs min-h-[44px] sm:min-h-[36px]"
                aria-label="Hide getting started"
                onClick={() => void screen?.setGettingStartedHidden(true)}
              >
                Hide this
              </button>
            </div>
            <ol className="space-y-2.5 list-none p-0">
              {gettingStarted.steps.map((step, index) => {
                const isNext = step.next;
                const disabledExample =
                  step.id === "example" &&
                  (!firstProject || state?.runningExample || startChecking.checking);
                return (
                  <li
                    key={step.id}
                    className="rounded-lg border p-3.5 sm:p-4 flex flex-col gap-3"
                    style={{
                      borderColor: isNext ? "var(--brand)" : "var(--line)",
                      backgroundColor: isNext
                        ? "var(--brand-soft)"
                        : step.done
                          ? "var(--surface-alt)"
                          : "var(--surface)",
                    }}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <span
                          className="inline-flex items-center justify-center w-7 h-7 rounded-full text-xs font-bold shrink-0 border"
                          aria-hidden="true"
                          style={{
                            borderColor: step.done
                              ? "var(--good)"
                              : isNext
                                ? "var(--brand)"
                                : "var(--line)",
                            backgroundColor: step.done
                              ? "var(--good-soft)"
                              : isNext
                                ? "var(--brand)"
                                : "var(--surface)",
                            color: step.done
                              ? "var(--good)"
                              : isNext
                                ? "var(--brand-ink)"
                                : "var(--muted)",
                          }}
                        >
                          {step.done ? "✓" : index + 1}
                        </span>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-sm sm:text-base">{step.title}</span>
                            <span
                              className="text-xs font-semibold px-2 py-0.5 rounded-full"
                              style={{
                                backgroundColor: step.done
                                  ? "var(--good-soft)"
                                  : "var(--quiet-soft)",
                                color: step.done ? "var(--good)" : "var(--muted)",
                              }}
                            >
                              {step.done ? "Done" : "Not done"}
                            </span>
                          </div>
                          <p className="text-sm mt-0.5" style={{ color: "var(--muted)" }}>
                            {step.why}
                          </p>
                        </div>
                      </div>
                      {step.id === "recovery" ? (
                        <button
                          type="button"
                          className={
                            isNext
                              ? "btn btn-primary shrink-0 min-h-[44px]"
                              : "btn shrink-0 min-h-[44px]"
                          }
                          onClick={onOpenRecovery}
                        >
                          {step.button}
                        </button>
                      ) : step.id === "project" && step.done && firstProject ? (
                        <button
                          type="button"
                          className="btn shrink-0 min-h-[44px]"
                          onClick={() => onOpenProject(firstProject.id)}
                        >
                          {step.button}
                        </button>
                      ) : step.id === "example" ? (
                        <button
                          type="button"
                          className={
                            isNext
                              ? "btn btn-primary shrink-0 min-h-[44px]"
                              : "btn shrink-0 min-h-[44px]"
                          }
                          disabled={disabledExample}
                          onClick={() => void onRunExample()}
                        >
                          {state?.runningExample || startChecking.checking
                            ? "Starting..."
                            : step.button}
                        </button>
                      ) : null}
                    </div>
                    {step.id === "project" && !step.done ? (
                      <form
                        onSubmit={(e) => void addFirstProject(e)}
                        className="flex flex-col sm:flex-row gap-2 sm:pl-10"
                      >
                        <label htmlFor="getting-started-project-name" className="sr-only">
                          First project name
                        </label>
                        <input
                          id="getting-started-project-name"
                          type="text"
                          className="input flex-1 min-h-[44px]"
                          placeholder="Project name"
                          value={firstProjectName}
                          onChange={(e) => setFirstProjectName(e.target.value)}
                          disabled={creatingFirst}
                        />
                        <button
                          type="submit"
                          className={
                            isNext
                              ? "btn btn-primary shrink-0 min-h-[44px]"
                              : "btn shrink-0 min-h-[44px]"
                          }
                          disabled={creatingFirst || !firstProjectName.trim()}
                        >
                          {creatingFirst ? "Creating..." : step.button}
                        </button>
                      </form>
                    ) : null}
                  </li>
                );
              })}
            </ol>
            {startChecking.error ? (
              <ProblemsList problems={[{ code: "unavailable", text: startChecking.error }]} />
            ) : null}
          </section>
        ) : recoveryMissing ? (
          <button
            type="button"
            className="text-sm underline text-left min-h-11"
            onClick={onOpenRecovery}
          >
            Save a recovery key to protect your secrets.
          </button>
        ) : null}

        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Overview</h1>
            <p
              className="text-sm mt-0.5 flex flex-wrap items-center gap-x-4"
              style={{ color: "var(--muted)" }}
            >
              {otherAsks > 0 ? <span>{otherAsks} more in the Inbox</span> : null}
              <span>{live.length > 0 || otherAsks > 0 ? describeLive(live) : "All clear"}</span>
              <LiveSign state={connection} />
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!paused ? (
              <button
                type="button"
                className="btn min-h-[44px] sm:min-h-[36px]"
                onClick={() => setShowPauseForm((open) => !open)}
                disabled={!screen}
              >
                Pause everything
              </button>
            ) : null}
            <button
              type="button"
              data-testid="open-stop-dialog"
              className="btn btn-danger min-h-[44px] sm:min-h-[36px]"
              onClick={() => setConfirmStop(true)}
              disabled={!screen}
            >
              Stop everything
            </button>
          </div>
        </div>

        {showPauseForm && !paused ? (
          <form
            onSubmit={(e) => void submitPause(e)}
            className="card p-4 space-y-3"
            aria-label="Pause everything"
          >
            <p className="text-sm font-semibold">Pause everything</p>
            <p className="text-xs" style={{ color: "var(--muted)" }}>
              Starts you tap yourself still work. Everything else waits until you go on or the end
              time passes.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="pause-all-note" className="block text-xs font-semibold">
                  Note (optional)
                </label>
                <input
                  id="pause-all-note"
                  type="text"
                  className="input text-sm"
                  placeholder="Holiday, maintenance…"
                  value={pauseNote}
                  onChange={(e) => setPauseNote(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="pause-all-until" className="block text-xs font-semibold">
                  Until (optional)
                </label>
                <input
                  id="pause-all-until"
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
                disabled={!screen}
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

        {confirmStop ? (
          <div
            role="alertdialog"
            aria-label="Confirm stop everything"
            className="rounded-lg border p-4 space-y-3"
            style={{ backgroundColor: "var(--bad-soft)", borderColor: "var(--bad)" }}
          >
            <p className="text-sm font-semibold" style={{ color: "var(--bad)" }}>
              {runningCount > 0
                ? `Stop ${runningCount} running ${runningCount === 1 ? "run" : "runs"} and all checks right now? This also pauses everything until you go on.`
                : "Stop all live work right now? No runs are running, and everything will be paused until you go on."}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn btn-danger min-h-[44px] sm:min-h-[36px]"
                onClick={() => {
                  setConfirmStop(false);
                  void screen?.stopEverything();
                }}
              >
                Yes, stop everything
              </button>
              <button
                type="button"
                className="btn min-h-[44px] sm:min-h-[36px]"
                onClick={() => setConfirmStop(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        <ProblemsList problems={[...(state?.problems ?? []), ...problems]} />

        {bigMonitor && (live.length > 0 || ended.length > 0) ? (
          <div className="grid grid-cols-[minmax(0,5fr)_minmax(0,3fr)] gap-6 items-start">
            <div className="space-y-8">
              {waitingForYou}
              {runningNow}
              {recentRuns}
            </div>
            <div className="space-y-8">
              {inLine}
              {projectList}
              {settings}
            </div>
          </div>
        ) : (
          <>
            {waitingForYou}
            {runningNow}
            {inLine}
            {recentRuns}
            {projectList}
            {settings}
          </>
        )}
      </div>
    </PageShell>
  );
}
