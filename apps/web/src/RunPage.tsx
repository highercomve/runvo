import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { type Device, openLog, openRun, words } from "@runvo/screens";
import { useEffect, useRef, useState } from "react";
import { PageShell, ProblemsList, StateBadge } from "./components";
import { useScreen, useWatched } from "./useScreen";

const ROW_HEIGHT = 20;
const OVERSCAN = 20;
const FINAL_STATES = new Set(["succeeded", "failed", "stopped", "replaced", "lost", "skipped"]);

function LogPanel({ client, device, executionId, ended }: { client: Client; device: Device; executionId: c.ExecutionId; ended: boolean }) {
  const { screen, state } = useScreen(() => openLog(client, device, executionId), [client, device, executionId]);
  const [query, setQuery] = useState("");
  const [scrollTop, setScrollTop] = useState(0);
  const [viewHeight, setViewHeight] = useState(420);
  const containerRef = useRef<HTMLDivElement>(null);
  const lines = state?.lines ?? [];
  const linesCount = lines.length;
  const firstPosition = lines[0]?.position;
  const hasEarlier = firstPosition !== undefined && firstPosition > 0;
  const found = state?.found ?? [];
  const matchIndex = state?.matchIndex ?? -1;
  const activeLineIndex = matchIndex >= 0 ? found[matchIndex] : undefined;

  useEffect(() => {
    screen?.setEnded(ended);
  }, [screen, ended]);

  useEffect(() => {
    const el = containerRef.current;
    if (el) setViewHeight(el.clientHeight || 420);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (state?.follow && el && linesCount > 0) {
      el.scrollTop = el.scrollHeight;
      setScrollTop(el.scrollTop);
    }
  }, [linesCount, state?.follow]);

  useEffect(() => {
    const el = containerRef.current;
    if (activeLineIndex === undefined || !el) return;
    const targetTop = Math.max(0, activeLineIndex * ROW_HEIGHT - Math.floor(el.clientHeight / 2));
    el.scrollTop = targetTop;
    setScrollTop(targetTop);
  }, [activeLineIndex]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    if (!state?.follow || !screen) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 32) {
      screen.follow(false);
    }
  };

  const totalHeight = linesCount * ROW_HEIGHT;
  const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const endIndex = Math.min(linesCount, Math.ceil((scrollTop + viewHeight) / ROW_HEIGHT) + OVERSCAN);
  const visibleLines = lines.slice(startIndex, endIndex);
  const foundSet = new Set(found);

  return (
    <div className="card overflow-hidden flex flex-col">
      <div className="p-3 border-b flex flex-col gap-2" style={{ borderColor: "var(--line)" }}>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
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
          <div className="flex flex-wrap items-center gap-2 shrink-0">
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
        {query.trim() ? (
          <div className="flex items-center gap-2 text-xs" style={{ color: "var(--muted)" }}>
            <span>{found.length > 0 ? `${matchIndex + 1} of ${found.length}` : "0 matches"}</span>
            {found.length > 0 ? (
              <>
                <button type="button" className="btn text-xs py-0.5 px-2" aria-label="Previous match" onClick={() => screen?.prevMatch()}>
                  Prev
                </button>
                <button type="button" className="btn text-xs py-0.5 px-2" aria-label="Next match" onClick={() => screen?.nextMatch()}>
                  Next
                </button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      {state?.missing ? (
        <div role="alert" className="px-3 py-2 text-sm border-b font-medium" style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}>
          {state.missing}
        </div>
      ) : null}

      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="px-3 py-2 font-mono text-xs overflow-x-auto max-h-[420px] overflow-y-auto"
        style={{ backgroundColor: "var(--surface-alt)" }}
        role="log"
        aria-live={state?.follow ? "polite" : "off"}
      >
        {firstPosition === 0 && linesCount > 0 ? (
          <div className="pb-1 mb-1 border-b text-[11px]" style={{ borderColor: "var(--line)", color: "var(--muted)" }}>
            Start of log
          </div>
        ) : null}
        {state && linesCount === 0 ? (
          <div style={{ color: "var(--muted)" }}>{state.over || ended ? "This step ended without output." : state.loadedTail ? "Waiting for output..." : "Loading log..."}</div>
        ) : (
          <div style={{ height: totalHeight, position: "relative" }}>
            <div style={{ position: "absolute", top: startIndex * ROW_HEIGHT, left: 0, right: 0 }}>
              {visibleLines.map((line, offset) => {
                const index = startIndex + offset;
                const isActive = index === activeLineIndex;
                const isMatch = foundSet.has(index);
                return (
                  <div
                    key={line.position}
                    className={`whitespace-pre px-1.5 rounded ${isMatch ? "log-line-match" : ""}`}
                    style={{
                      height: ROW_HEIGHT,
                      lineHeight: `${ROW_HEIGHT}px`,
                      ...(isActive ? { outline: "2px solid var(--brand)" } : {}),
                      ...(line.stream === "err" && !isMatch ? { color: "var(--bad)" } : {}),
                    }}
                  >
                    <span className="select-none mr-3" style={{ color: "var(--muted)" }}>
                      {line.position + 1}
                    </span>
                    <span>{line.text}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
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

function ConfirmBox({ text, label, onConfirm, onCancel }: { text: string; label: string; onConfirm: () => void; onCancel: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: "nearest" });
    ref.current?.focus();
  }, []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="alertdialog"
      aria-label="Confirm action"
      className="rounded-lg border p-4 space-y-3"
      style={{ backgroundColor: "var(--asks-soft)", borderColor: "var(--asks)", color: "var(--asks-ink)" }}
    >
      <p className="text-sm font-semibold m-0">{text}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-primary" onClick={onConfirm}>
          Confirm: {label}
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

export function RunPage({ client, device, runId, onHome }: { client: Client; device: Device; runId: c.RunId; onHome: () => void }) {
  const { screen, state } = useScreen(() => openRun(client, device, runId), [client, device, runId]);
  const liveState = useWatched(client.live.state);
  const problemRef = useRef<HTMLDivElement>(null);
  const lastTargetRef = useRef<"run" | "step">("run");

  const hasProblems = (state?.problems.length ?? 0) > 0;
  useEffect(() => {
    if (hasProblems) {
      problemRef.current?.scrollIntoView({ block: "nearest" });
      problemRef.current?.focus();
    }
  }, [hasProblems]);

  const offline = liveState !== "connected" || (state?.run.is === "ready" && state.run.old);

  if (!state || state.run.is === "loading") {
    return (
      <PageShell onHome={onHome} offline={offline}>
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          Loading run...
        </p>
      </PageShell>
    );
  }

  if (state.run.is === "failed") {
    return (
      <PageShell onHome={onHome} offline={offline}>
        <ProblemsList problems={state.run.problems} title="Could not load run" />
      </PageShell>
    );
  }

  const run = state.run.value;
  const pickedName = state.picked;
  const pickedStep = run.steps.find((s) => s.name === pickedName);
  const executionId = pickedStep?.executions.at(-1);
  const stepEnded = pickedStep ? FINAL_STATES.has(pickedStep.state) : false;

  const runButtons = run.buttons.filter((b) => !b.step);
  const stepButtons = pickedStep ? run.buttons.filter((b) => b.step === pickedStep.name) : [];
  const confirmForRun = state.confirm && !state.confirm.button.step ? state.confirm : undefined;
  const confirmForStep = state.confirm && state.confirm.button.step === pickedStep?.name ? state.confirm : undefined;

  const pressButton = (b: c.Button) => {
    lastTargetRef.current = b.step ? "step" : "run";
    screen?.press(b);
  };

  const problemBox = hasProblems ? (
    <div ref={problemRef} tabIndex={-1}>
      <ProblemsList problems={state.problems} title="Action refused" />
    </div>
  ) : null;

  return (
    <PageShell
      onHome={onHome}
      offline={offline}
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
                <ActionButton key={button.name} button={button} onPress={pressButton} />
              ))}
            </div>
          ) : null}
        </div>

        {confirmForRun ? (
          <ConfirmBox text={confirmForRun.text} label={words.button(confirmForRun.button).label} onConfirm={() => void screen?.confirm(true)} onCancel={() => void screen?.confirm(false)} />
        ) : null}
        {lastTargetRef.current === "run" ? problemBox : null}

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
                    <ActionButton key={`${button.name}-${button.step ?? ""}`} button={button} onPress={pressButton} />
                  ))}
                </div>
              ) : null}
            </div>

            {confirmForStep ? (
              <ConfirmBox text={confirmForStep.text} label={words.button(confirmForStep.button).label} onConfirm={() => void screen?.confirm(true)} onCancel={() => void screen?.confirm(false)} />
            ) : null}
            {lastTargetRef.current === "step" ? problemBox : null}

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
              <LogPanel client={client} device={device} executionId={executionId} ended={stepEnded} />
            ) : (
              <div className="card p-6 text-center text-sm" style={{ color: "var(--muted)" }}>
                {stepEnded ? "This step ended without output." : "This step has not started yet."}
              </div>
            )}
          </section>
        </div>
      </div>
    </PageShell>
  );
}
