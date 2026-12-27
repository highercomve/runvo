import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type Device, openHome, showHiddenChars } from "@runvo/screens";
import { type FormEvent, useState } from "react";
import { browserTimers, PageShell, ProblemsList } from "./components";
import { useScreen, useWatch } from "./useScreen";

export function HomePage({
  client,
  device,
  onOpenProject,
  onOpenRun,
  onOpenKeys,
  onOpenSecrets,
  onOpenRecovery,
}: {
  client: Client;
  device: Device;
  onOpenProject: (id: c.ProjectId) => void;
  onOpenRun: (id: c.RunId) => void;
  onOpenKeys: () => void;
  onOpenSecrets: () => void;
  onOpenRecovery: () => void;
}) {
  const { screen, state } = useScreen(() => openHome(client, device, null, browserTimers), [client, device]);
  const inbox = useWatch(() => client.watch("inbox.list", {}), [client]);
  const status = useWatch(() => client.watch("system.status", {}), [client]);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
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
        onOpenProject(result.value.id);
      } else {
        setProblems(result.problems);
      }
    } finally {
      setCreating(false);
    }
  };

  const signOut = async () => {
    setProblems([]);
    const result = await client.session.signOut();
    if (!result.ok) setProblems(result.problems);
  };

  const connection = state?.connection ?? "connecting";
  const paused = state?.paused;
  const openAsks = state?.openAsks ?? 0;
  const runningCount = state?.runningCount ?? 0;
  const isOffline = connection !== "connected" || (state?.projects.is === "ready" && state.projects.old);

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
    await screen.pause(true, undefined, { ...(trimmedNote && { note: trimmedNote }), ...(until !== undefined && { until }) });
    setShowPauseForm(false);
    setPauseNote("");
    setPauseUntil("");
  };

  return (
    <PageShell
      onHome={() => {}}
      offline={Boolean(state) && isOffline}
      right={
        <>
          <span
            className="text-xs font-medium px-2 py-1 rounded-full border hidden sm:inline-flex items-center gap-1.5"
            style={{
              borderColor: "var(--line)",
              color: connection === "connected" ? "var(--good)" : connection === "offline" ? "var(--bad)" : "var(--muted)",
            }}
          >
            <span
              className="inline-block w-2 h-2 rounded-full"
              style={{
                backgroundColor: connection === "connected" ? "var(--good)" : connection === "offline" ? "var(--bad)" : "var(--asks)",
              }}
            />
            {connection === "connected" ? "Live" : connection === "offline" ? "Offline" : "Connecting"}
          </span>
          <button type="button" className="btn text-sm min-h-[44px]" onClick={onOpenKeys}>
            Keys
          </button>
          <button type="button" className="btn text-sm min-h-[44px]" onClick={() => void signOut()}>
            Sign out
          </button>
        </>
      }
    >
      <div className="space-y-6">
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn text-sm min-h-11" onClick={onOpenSecrets}>
            Connections and secrets
          </button>
          <button type="button" className="btn text-sm min-h-11" onClick={onOpenRecovery}>
            Recovery key
          </button>
        </div>
        {status.is === "ready" && !status.value.recoveryConfirmed ? (
          <button type="button" className="text-sm underline text-left" onClick={onOpenRecovery}>
            Save a recovery key to protect your secrets.
          </button>
        ) : null}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold tracking-tight m-0">Projects</h1>
            <p className="text-sm m-0 mt-0.5" style={{ color: "var(--muted)" }}>
              {openAsks > 0 ? `${openAsks} waiting for your answer` : "All clear"}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!paused ? (
              <button type="button" className="btn min-h-[44px] sm:min-h-[36px]" onClick={() => setShowPauseForm((open) => !open)} disabled={!screen}>
                Pause everything
              </button>
            ) : null}
            <button type="button" className="btn btn-danger min-h-[44px] sm:min-h-[36px]" onClick={() => setConfirmStop(true)} disabled={!screen}>
              Stop everything
            </button>
          </div>
        </div>

        {showPauseForm && !paused ? (
          <form onSubmit={(e) => void submitPause(e)} className="card p-4 space-y-3" aria-label="Pause everything">
            <p className="text-sm font-semibold m-0">Pause everything</p>
            <p className="text-xs m-0" style={{ color: "var(--muted)" }}>
              Starts you tap yourself still work. Everything else waits until you go on or the end time passes.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="pause-all-note" className="block text-xs font-semibold">
                  Note (optional)
                </label>
                <input id="pause-all-note" type="text" className="input text-sm" placeholder="Holiday, maintenance…" value={pauseNote} onChange={(e) => setPauseNote(e.target.value)} />
              </div>
              <div className="space-y-1">
                <label htmlFor="pause-all-until" className="block text-xs font-semibold">
                  Until (optional)
                </label>
                <input id="pause-all-until" type="datetime-local" className="input text-sm" value={pauseUntil} onChange={(e) => setPauseUntil(e.target.value)} />
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="submit" className="btn btn-primary min-h-[44px] sm:min-h-[36px]" disabled={!screen}>
                Pause
              </button>
              <button type="button" className="btn min-h-[44px] sm:min-h-[36px]" onClick={() => setShowPauseForm(false)}>
                Cancel
              </button>
            </div>
          </form>
        ) : null}

        {confirmStop ? (
          <div role="alertdialog" aria-label="Confirm stop everything" className="rounded-lg border p-4 space-y-3" style={{ backgroundColor: "var(--bad-soft)", borderColor: "var(--bad)" }}>
            <p className="text-sm font-semibold m-0" style={{ color: "var(--bad)" }}>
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
              <button type="button" className="btn min-h-[44px] sm:min-h-[36px]" onClick={() => setConfirmStop(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        <ProblemsList problems={[...(state?.problems ?? []), ...problems]} />

        {inbox.is === "ready" && inbox.value.items.some((ask) => ask.kind === "approval" && ask.run) ? (
          <section className="card p-4 space-y-2" aria-label="Waiting for you">
            <h2 className="text-lg font-semibold m-0">Waiting for you</h2>
            <ul className="m-0 p-0 list-none space-y-2">
              {inbox.value.items
                .filter((ask) => ask.kind === "approval" && ask.run)
                .map((ask) => (
                  <li key={ask.id}>
                    <button type="button" className="btn min-h-11 w-full text-left break-all min-w-0" onClick={() => ask.run && onOpenRun(ask.run)}>
                      {showHiddenChars(ask.title)} · {showHiddenChars(ask.text.split("\n")[0] ?? "Approval")}
                    </button>
                  </li>
                ))}
            </ul>
          </section>
        ) : null}

        {!state || state.projects.is === "loading" ? (
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            Loading projects...
          </p>
        ) : state.projects.is === "failed" ? (
          <ProblemsList problems={state.projects.problems} title="Could not load projects" />
        ) : state.projects.value.length === 0 ? (
          <div className="card p-6 text-center space-y-2">
            <p className="font-semibold m-0">No projects yet</p>
            <p className="text-sm m-0" style={{ color: "var(--muted)" }}>
              Create your first project below to add a pipeline.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {state.projects.value.map((project) => (
              <button key={project.id} type="button" onClick={() => onOpenProject(project.id)} className="card p-4 text-left flex flex-col gap-3 cursor-pointer hover:opacity-95">
                <div className="flex items-start justify-between gap-2">
                  <span className="font-semibold text-base truncate">{showHiddenChars(project.name)}</span>
                  {project.paused ? (
                    <span
                      className="text-xs font-semibold px-2 py-0.5 rounded-full border shrink-0"
                      style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}
                    >
                      Paused
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-3 text-xs" style={{ color: "var(--muted)" }}>
                  <span>{project.running} running</span>
                  {project.asks > 0 ? (
                    <span className="font-semibold px-2 py-0.5 rounded-full" style={{ backgroundColor: "var(--asks-soft)", color: "var(--asks-ink)" }}>
                      {project.asks} waiting for you
                    </span>
                  ) : (
                    <span>0 waiting</span>
                  )}
                </div>
              </button>
            ))}
          </div>
        )}

        <form onSubmit={addProject} className="card p-4 flex flex-col sm:flex-row gap-2">
          <label htmlFor="new-project-name" className="sr-only">
            New project name
          </label>
          <input id="new-project-name" type="text" className="input flex-1" placeholder="New project name" value={newName} onChange={(e) => setNewName(e.target.value)} disabled={creating} />
          <button type="submit" className="btn btn-primary shrink-0" disabled={creating || !newName.trim()}>
            {creating ? "Creating..." : "New project"}
          </button>
        </form>
      </div>
    </PageShell>
  );
}
