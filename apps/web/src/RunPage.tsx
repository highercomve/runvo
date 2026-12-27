import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type Device, openLog, openRun, words } from "@runvo/screens";
import { useEffect, useRef, useState } from "react";
import { PageShell, ProblemsList, StateBadge } from "./components";
import { useScreen } from "./useScreen";

function LogPanel({ client, device, executionId }: { client: Client; device: Device; executionId: c.ExecutionId }) {
  const { screen, state } = useScreen(() => openLog(client, device, executionId), [client, device, executionId]);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const linesCount = state?.lines.length ?? 0;
  const firstPosition = state?.lines[0]?.position;
  const hasEarlier = firstPosition !== undefined && firstPosition > 0;

  useEffect(() => {
    const el = containerRef.current;
    if (state?.follow && el && linesCount > 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, [linesCount, state?.follow]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el || !state?.follow || !screen) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 32) {
      screen.follow(false);
    }
  };

  const foundSet = new Set(state?.found ?? []);

  return (
    <div className="card overflow-hidden flex flex-col">
      <div className="p-3 border-b flex flex-col sm:flex-row sm:items-center gap-2" style={{ borderColor: "var(--line)" }}>
        <input
          type="search"
          aria-label="Search log"
          className="input text-sm flex-1 py-1"
          placeholder="Search log..."
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            screen?.search(e.target.value);
          }}
        />
        <div className="flex items-center gap-2 shrink-0">
          {query.trim() ? (
            <span className="text-xs" style={{ color: "var(--muted)" }}>
              {state?.found.length ?? 0} match{state?.found.length === 1 ? "" : "es"}
            </span>
          ) : null}
          <button type="button" className="btn text-xs py-1 px-2.5" onClick={() => screen?.follow(!(state?.follow ?? true))}>
            {state?.follow ? "Following" : "Follow"}
          </button>
          {hasEarlier ? (
            <button type="button" className="btn text-xs py-1 px-2.5" onClick={() => screen?.earlier()}>
              Load earlier ({firstPosition} before)
            </button>
          ) : null}
        </div>
      </div>

      {state?.missing ? (
        <div role="alert" className="px-3 py-2 text-sm border-b font-medium" style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}>
          {state.missing}
        </div>
      ) : null}

      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="p-3 font-mono text-xs overflow-x-auto max-h-[420px] overflow-y-auto space-y-0.5"
        style={{ backgroundColor: "var(--surface-alt)" }}
        role="log"
        aria-live={state?.follow ? "polite" : "off"}
      >
        {firstPosition === 0 && linesCount > 0 ? (
          <div className="pb-1 mb-1 border-b text-[11px]" style={{ borderColor: "var(--line)", color: "var(--muted)" }}>
            Start of log
          </div>
        ) : null}
        {state && state.lines.length === 0 ? <div style={{ color: "var(--muted)" }}>{state.over ? "No log output." : "Waiting for output..."}</div> : null}
        {state?.lines.map((line, index) => (
          <div
            key={line.position}
            className={`whitespace-pre-wrap break-words px-1.5 py-0.5 rounded ${foundSet.has(index) ? "log-line-match" : ""}`}
            style={line.stream === "err" && !foundSet.has(index) ? { color: "var(--bad)" } : undefined}
          >
            <span className="select-none mr-3" style={{ color: "var(--muted)" }}>
              {line.position + 1}
            </span>
            <span>{line.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ActionButton({ button, onPress }: { button: c.Button; onPress: (button: c.Button) => void }) {
  const info = words.button(button);
  const isDanger = button.name === "stop_run" || button.name === "stop_step";
  return (
    <button type="button" className={`btn ${isDanger ? "btn-danger" : ""}`} title={info.explains} onClick={() => onPress(button)}>
      {info.label}
    </button>
  );
}

export function RunPage({ client, device, runId, onHome }: { client: Client; device: Device; runId: c.RunId; onHome: () => void }) {
  const { screen, state } = useScreen(() => openRun(client, device, runId), [client, device, runId]);

  if (!state || state.run.is === "loading") {
    return (
      <PageShell onHome={onHome}>
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          Loading run...
        </p>
      </PageShell>
    );
  }

  if (state.run.is === "failed") {
    return (
      <PageShell onHome={onHome}>
        <ProblemsList problems={state.run.problems} title="Could not load run" />
      </PageShell>
    );
  }

  const run = state.run.value;
  const pickedName = state.picked ?? run.steps.find((s) => s.state === "running" || s.state === "waiting_input" || s.state === "lost")?.name ?? run.steps[0]?.name;
  const pickedStep = run.steps.find((s) => s.name === pickedName);
  const executionId = pickedStep?.executions.at(-1);

  const runButtons = run.buttons.filter((b) => !b.step);
  const stepButtons = pickedStep ? run.buttons.filter((b) => b.step === pickedStep.name) : [];

  return (
    <PageShell
      onHome={onHome}
      breadcrumbs={
        <>
          <span>/</span>
          <span className="font-semibold truncate" style={{ color: "var(--ink)" }}>
            {run.name}
          </span>
        </>
      }
      right={
        <button type="button" className="btn text-sm" onClick={onHome}>
          Projects
        </button>
      }
    >
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-2xl font-bold tracking-tight m-0">{run.name}</h1>
              <StateBadge state={run.state} />
            </div>
            <p className="text-sm m-0" style={{ color: "var(--muted)" }}>
              Started by {run.startedBy} · {words.time(run.begin, Date.now())} · v{run.version}
              {run.trust !== "trusted" ? ` · ${run.trust}` : ""}
            </p>
          </div>
          {runButtons.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {runButtons.map((button) => (
                <ActionButton key={button.name} button={button} onPress={(b) => screen?.press(b)} />
              ))}
            </div>
          ) : null}
        </div>

        {state.confirm ? (
          <div
            role="alertdialog"
            aria-label="Confirm action"
            className="rounded-lg border p-4 space-y-3"
            style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}
          >
            <p className="text-sm font-semibold m-0">{state.confirm.text}</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn btn-primary" onClick={() => void screen?.confirm(true)}>
                Confirm: {words.button(state.confirm.button).label}
              </button>
              <button type="button" className="btn" onClick={() => void screen?.confirm(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        <ProblemsList problems={state.problems} title="Action refused" />

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <section className="space-y-2.5" aria-label="Steps">
            <h2 className="text-sm font-bold uppercase tracking-wide m-0" style={{ color: "var(--muted)" }}>
              Steps
            </h2>
            <div className="space-y-2">
              {state.drawing.rows.map((row, rowIndex) => (
                <div key={row.group ?? `row-${rowIndex}`} className={`grid gap-2 ${row.steps.length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
                  {row.steps.map((step) => {
                    const selected = step.name === pickedName;
                    return (
                      <button
                        key={step.name}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => screen?.pick(step.name)}
                        className="card p-3 text-left flex items-center justify-between gap-2 cursor-pointer"
                        style={selected ? { borderColor: "var(--brand)", boxShadow: "0 0 0 2px var(--brand-soft)" } : undefined}
                      >
                        <div className="min-w-0">
                          <div className="font-semibold text-sm truncate">{step.title}</div>
                          <div className="text-xs" style={{ color: "var(--muted)" }}>
                            {step.type}
                          </div>
                        </div>
                        {step.state ? <StateBadge state={step.state} /> : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </section>

          <section className="lg:col-span-2 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold uppercase tracking-wide m-0" style={{ color: "var(--muted)" }}>
                  {pickedStep ? pickedStep.name : "Log"}
                </h2>
                {pickedStep ? <StateBadge state={pickedStep.state} /> : null}
              </div>
              {stepButtons.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {stepButtons.map((button) => (
                    <ActionButton key={`${button.name}-${button.step ?? ""}`} button={button} onPress={(b) => screen?.press(b)} />
                  ))}
                </div>
              ) : null}
            </div>

            {stepButtons.some((b) => b.warning) ? (
              <div className="rounded-lg border px-3 py-2 text-xs font-medium" style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}>
                {stepButtons
                  .map((b) => b.warning)
                  .filter(Boolean)
                  .join(" ")}
              </div>
            ) : null}

            {pickedStep?.reason ? (
              <p className="text-sm m-0" style={{ color: "var(--bad)" }}>
                {pickedStep.reason}
              </p>
            ) : null}
            {executionId ? (
              <LogPanel client={client} device={device} executionId={executionId} />
            ) : (
              <div className="card p-6 text-center text-sm" style={{ color: "var(--muted)" }}>
                This step has not started yet.
              </div>
            )}
          </section>
        </div>
      </div>
    </PageShell>
  );
}
