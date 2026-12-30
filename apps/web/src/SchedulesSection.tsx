import type { Client } from "@runvo/client";
import {
  type InputRule,
  nextScheduleTimes,
  type PipelineId,
  type ProjectId,
  type Value,
} from "@runvo/core";
import {
  describeSchedule,
  formatScheduleTime,
  openSchedules,
  type ScheduleMode,
  showHiddenChars,
} from "@runvo/screens";
import { useEffect, useState } from "react";
import { ProblemsList, useTriggerTarget } from "./components";
import { useScreen } from "./useScreen";

const WEEKDAYS = [
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
  { value: 0, label: "Sun" },
];

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function SchedulesSection({
  client,
  projectId,
  pipelineId,
  inputRules,
  savedInputs,
  hasConcurrencyKey = false,
  offerWeekly = false,
}: {
  client: Client;
  projectId: ProjectId;
  pipelineId: PipelineId;
  inputRules: Record<string, InputRule>;
  savedInputs: { name: string; values: Record<string, Value>; complete: boolean }[];
  hasConcurrencyKey?: boolean;
  offerWeekly?: boolean;
}) {
  const { screen, state } = useScreen(
    () =>
      openSchedules(client, { project: projectId, pipeline: pipelineId, inputRules, savedInputs }),
    [client, projectId, pipelineId, inputRules, savedInputs],
  );
  const [showAdvanced, setShowAdvanced] = useState(false);

  useEffect(() => {
    if (state?.editing?.mode === "advanced") setShowAdvanced(true);
  }, [state?.editing?.mode]);

  const readyItems = state?.items.is === "ready" ? state.items.value : undefined;
  useTriggerTarget(readyItems);
  if (!state) return null;

  const editing = state.editing;
  const items = readyItems ?? [];
  const weekly = offerWeekly && state.items.is === "ready" && items.length === 0;
  const savedInputNames = savedInputs.map((entry) => entry.name);
  const inputEntries = Object.entries(inputRules);
  const showMissingSaved = editing?.saved ? !savedInputNames.includes(editing.saved) : false;

  return (
    <section
      id="pipeline-schedules"
      className="card p-5 flex flex-col gap-4 mt-6"
      aria-label="Schedules"
      tabIndex={-1}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-base font-bold">Schedules</h2>
          <p className="text-xs" style={{ color: "var(--muted)" }}>
            Start this pipeline automatically at planned times.
          </p>
        </div>
        {!editing ? (
          <button
            type="button"
            className="btn text-xs min-h-[44px] sm:min-h-[34px]"
            onClick={() => {
              setShowAdvanced(false);
              screen?.startNew(browserTimeZone());
              if (weekly)
                screen?.updateDraft({
                  name: "Weekly improvements",
                  mode: "every_week",
                  daysOfWeek: [1],
                  on: false,
                });
            }}
          >
            {weekly ? "Add weekly schedule (off)" : "Add schedule"}
          </button>
        ) : null}
      </div>

      {state.projectPaused ? (
        <p
          className="text-xs rounded-lg border px-3 py-2.5"
          style={{
            borderColor: "var(--asks)",
            backgroundColor: "var(--asks-soft)",
            color: "var(--asks-ink)",
          }}
          role="status"
        >
          This project is paused. Schedules start nothing, and skip these times, until you go on.
        </p>
      ) : null}

      <ProblemsList problems={state.problems} />

      {state.confirmDelete ? (
        <div
          className="rounded-lg border p-4 space-y-3 text-sm"
          style={{ borderColor: "var(--bad)", backgroundColor: "var(--bad-soft)" }}
          role="alertdialog"
          aria-label="Confirm delete schedule"
        >
          <p className="font-semibold" style={{ color: "var(--bad)" }}>
            Delete schedule "
            {showHiddenChars(
              typeof state.confirmDelete.settings.name === "string" &&
                state.confirmDelete.settings.name
                ? state.confirmDelete.settings.name
                : describeSchedule(state.confirmDelete.settings),
            )}
            "?
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-danger text-xs min-h-[44px] sm:min-h-[34px]"
              disabled={state.saving}
              onClick={() => void screen?.confirmDelete()}
            >
              Delete
            </button>
            <button
              type="button"
              className="btn text-xs min-h-[44px] sm:min-h-[34px]"
              onClick={() => screen?.askDelete(undefined)}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {editing ? (
        <form
          className="rounded-lg border p-4 space-y-4"
          style={{ borderColor: "var(--line)", backgroundColor: "var(--surface-alt)" }}
          onSubmit={(e) => {
            e.preventDefault();
            void screen?.save();
          }}
          aria-label={editing.id ? "Edit schedule" : "New schedule"}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor="schedule-name" className="block text-xs font-semibold">
                Name (optional)
              </label>
              <input
                id="schedule-name"
                type="text"
                className="input text-sm"
                placeholder="Morning check"
                value={editing.name}
                onChange={(e) => screen?.updateDraft({ name: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="schedule-tz" className="block text-xs font-semibold">
                Time zone
              </label>
              <input
                id="schedule-tz"
                type="text"
                className="input text-sm font-mono"
                value={editing.timeZone}
                onChange={(e) => screen?.updateDraft({ timeZone: e.target.value })}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-1 flex-1 min-w-[180px]">
              <label htmlFor="schedule-mode" className="block text-xs font-semibold">
                Repeats
              </label>
              <select
                id="schedule-mode"
                className="input text-sm"
                value={showAdvanced ? "advanced" : editing.mode}
                onChange={(e) => {
                  const mode = e.target.value as ScheduleMode;
                  setShowAdvanced(mode === "advanced");
                  screen?.updateDraft({ mode });
                }}
              >
                <option value="every_hour">Every hour</option>
                <option value="every_day">Every day at…</option>
                <option value="every_week">Every week on days at…</option>
                <option value="every_month">Every month on day at…</option>
                <option value="advanced">Advanced (cron)</option>
              </select>
            </div>
            <button
              type="button"
              className="btn text-xs min-h-[44px] sm:min-h-[34px] self-end"
              onClick={() => {
                const next = !showAdvanced;
                setShowAdvanced(next);
                screen?.updateDraft({ mode: next ? "advanced" : "every_day" });
              }}
            >
              {showAdvanced ? "Simple" : "Advanced"}
            </button>
          </div>

          {showAdvanced ? (
            <div className="space-y-1">
              <label htmlFor="schedule-cron" className="block text-xs font-semibold">
                Cron expression
              </label>
              <input
                id="schedule-cron"
                type="text"
                className="input text-sm font-mono"
                placeholder="0 9 * * *"
                value={editing.cron}
                onChange={(e) => screen?.updateDraft({ cron: e.target.value, mode: "advanced" })}
              />
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-3">
                {editing.mode !== "every_hour" ? (
                  <div className="space-y-1">
                    <label htmlFor="schedule-hour" className="block text-xs font-semibold">
                      Hour (0–23)
                    </label>
                    <input
                      id="schedule-hour"
                      type="number"
                      min={0}
                      max={23}
                      className="input text-sm w-24"
                      value={editing.hour}
                      onChange={(e) => screen?.updateDraft({ hour: Number(e.target.value) })}
                    />
                  </div>
                ) : null}
                <div className="space-y-1">
                  <label htmlFor="schedule-minute" className="block text-xs font-semibold">
                    Minute (0–59)
                  </label>
                  <input
                    id="schedule-minute"
                    type="number"
                    min={0}
                    max={59}
                    className="input text-sm w-24"
                    value={editing.minute}
                    onChange={(e) => screen?.updateDraft({ minute: Number(e.target.value) })}
                  />
                </div>
                {editing.mode === "every_month" ? (
                  <div className="space-y-1">
                    <label htmlFor="schedule-dom" className="block text-xs font-semibold">
                      Day of month (1–31)
                    </label>
                    <input
                      id="schedule-dom"
                      type="number"
                      min={1}
                      max={31}
                      className="input text-sm w-28"
                      value={editing.dayOfMonth}
                      onChange={(e) => screen?.updateDraft({ dayOfMonth: Number(e.target.value) })}
                    />
                  </div>
                ) : null}
              </div>

              {editing.mode === "every_week" ? (
                <fieldset className="space-y-1.5 border-0 p-0">
                  <legend className="text-xs font-semibold">Days</legend>
                  <div className="flex flex-wrap gap-2">
                    {WEEKDAYS.map((day) => {
                      const active = editing.daysOfWeek.includes(day.value);
                      return (
                        <button
                          key={day.value}
                          type="button"
                          aria-pressed={active}
                          className={`btn text-xs px-2.5 min-h-[44px] sm:min-h-[34px] ${active ? "btn-primary" : ""}`}
                          onClick={() => {
                            const next = active
                              ? editing.daysOfWeek.filter((d) => d !== day.value)
                              : [...editing.daysOfWeek, day.value];
                            screen?.updateDraft({ daysOfWeek: next });
                          }}
                        >
                          {day.label}
                        </button>
                      );
                    })}
                  </div>
                </fieldset>
              ) : null}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {savedInputNames.length > 0 || showMissingSaved ? (
              <div className="space-y-1">
                <label htmlFor="schedule-saved" className="block text-xs font-semibold">
                  Saved inputs
                </label>
                <select
                  id="schedule-saved"
                  className="input text-sm"
                  value={editing.saved}
                  onChange={(e) => screen?.updateDraft({ saved: e.target.value })}
                >
                  <option value="">None (use defaults)</option>
                  {showMissingSaved ? (
                    <option value={editing.saved}>
                      {showHiddenChars(editing.saved)} (missing)
                    </option>
                  ) : null}
                  {savedInputNames.map((n) => (
                    <option key={n} value={n}>
                      {showHiddenChars(n)}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
            <div className="space-y-1">
              <label htmlFor="schedule-missed" className="block text-xs font-semibold">
                If Runvo was off
              </label>
              <select
                id="schedule-missed"
                className="input text-sm"
                value={editing.missed}
                onChange={(e) =>
                  screen?.updateDraft({ missed: e.target.value as "skip" | "run_once" })
                }
              >
                <option value="skip">Skip missed times</option>
                <option value="run_once">Run once for all missed</option>
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="schedule-overlap" className="block text-xs font-semibold">
                If previous run still active
              </label>
              <select
                id="schedule-overlap"
                className="input text-sm"
                value={editing.overlap}
                onChange={(e) =>
                  screen?.updateDraft({ overlap: e.target.value as "skip" | "queue" | "allow" })
                }
              >
                <option value="skip">Skip</option>
                <option value="queue">Queue</option>
                <option value="allow">Allow</option>
              </select>
              {hasConcurrencyKey ? (
                <p className="text-xs" style={{ color: "var(--muted)" }}>
                  This pipeline has its own concurrency rule, which stays in charge.
                </p>
              ) : null}
            </div>
          </div>

          {inputEntries.length > 0 ? (
            <div className="space-y-2 pt-1">
              <div className="text-xs font-semibold">Inputs</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {inputEntries.map(([key, rule]) => {
                  const id = `schedule-input-${key}`;
                  const value = editing.inputs[key] ?? (rule.type === "boolean" ? false : "");
                  return (
                    <div key={key} className="space-y-1">
                      <label
                        htmlFor={id}
                        className="flex items-center justify-between text-xs font-semibold"
                      >
                        <span>
                          {showHiddenChars(key)}
                          {rule.required && !editing.saved && rule.default === undefined ? (
                            <span className="ml-1" style={{ color: "var(--bad)" }}>
                              *
                            </span>
                          ) : null}
                        </span>
                        <span className="font-normal" style={{ color: "var(--muted)" }}>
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
                            onChange={(e) =>
                              screen?.updateDraft({
                                inputs: { ...editing.inputs, [key]: e.target.checked },
                              })
                            }
                          />
                          <span>{value ? "On" : "Off"}</span>
                        </label>
                      ) : (
                        <input
                          id={id}
                          type={rule.type === "number" ? "number" : "text"}
                          className="input text-sm"
                          placeholder={
                            editing.saved
                              ? "From saved inputs"
                              : rule.default !== undefined
                                ? String(rule.default)
                                : undefined
                          }
                          value={String(value)}
                          onChange={(e) =>
                            screen?.updateDraft({
                              inputs: { ...editing.inputs, [key]: e.target.value },
                            })
                          }
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div
            className="rounded border px-3 py-2.5 text-xs space-y-1"
            style={{ borderColor: "var(--line)" }}
          >
            <div className="font-semibold">Next 3 times ({showHiddenChars(editing.timeZone)})</div>
            {state.previewProblem ? (
              <p style={{ color: "var(--bad)" }}>{showHiddenChars(state.previewProblem)}</p>
            ) : !editing.on ? (
              <p style={{ color: "var(--muted)" }}>Switched off.</p>
            ) : state.previewTimes.length === 0 ? (
              <p style={{ color: "var(--muted)" }}>This schedule will never run.</p>
            ) : (
              <ul className="pl-4 space-y-0.5" style={{ color: "var(--muted)" }}>
                {state.previewTimes.map((t) => (
                  <li key={t}>{formatScheduleTime(t, editing.timeZone)}</li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              className="btn btn-primary text-xs min-h-[44px] sm:min-h-[34px]"
              disabled={state.saving || Boolean(state.previewProblem)}
            >
              {state.saving ? "Saving..." : "Save schedule"}
            </button>
            <button
              type="button"
              className="btn text-xs min-h-[44px] sm:min-h-[34px]"
              onClick={() => screen?.cancelEdit()}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {state.items.is === "loading" ? (
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          Loading schedules...
        </p>
      ) : state.items.is === "failed" ? (
        <ProblemsList problems={state.items.problems} title="Could not load schedules" />
      ) : items.length === 0 && !editing ? (
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          No schedules yet.
        </p>
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            const name = typeof item.settings.name === "string" ? item.settings.name : "";
            const cron = typeof item.settings.cron === "string" ? item.settings.cron : "";
            const timeZone =
              typeof item.settings.timeZone === "string" ? item.settings.timeZone : "UTC";
            const nextThree = item.on ? nextScheduleTimes(cron, timeZone, Date.now(), 3) : null;
            return (
              <div
                key={item.id}
                id={`trigger-${item.id}`}
                tabIndex={-1}
                className="rounded-lg border p-3.5 space-y-2.5 scroll-mt-20"
                style={{ borderColor: "var(--line)" }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold text-sm truncate">
                      {name ? showHiddenChars(name) : describeSchedule(item.settings)}
                    </div>
                    <div className="text-xs" style={{ color: "var(--muted)" }}>
                      {describeSchedule(item.settings)} · {showHiddenChars(timeZone)}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="inline-flex items-center justify-center gap-2 text-xs min-h-[44px] min-w-[44px] px-2 sm:min-h-[34px] cursor-pointer">
                      <input
                        type="checkbox"
                        className="w-5 h-5"
                        checked={item.on}
                        aria-label={`Switch ${name || describeSchedule(item.settings)} ${item.on ? "off" : "on"}`}
                        onChange={(e) => void screen?.toggle(item.id, e.target.checked)}
                      />
                      <span>{item.on ? "On" : "Off"}</span>
                    </label>
                    <button
                      type="button"
                      className="btn text-xs px-2.5 min-h-[44px] sm:min-h-[34px]"
                      onClick={() => screen?.startEdit(item)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger text-xs px-2.5 min-h-[44px] sm:min-h-[34px]"
                      onClick={() => screen?.askDelete(item)}
                    >
                      Delete
                    </button>
                  </div>
                </div>

                {nextThree?.ok && nextThree.value.length > 0 ? (
                  <div className="text-xs" style={{ color: "var(--muted)" }}>
                    Next: {nextThree.value.map((t) => formatScheduleTime(t, timeZone)).join(" · ")}
                  </div>
                ) : null}

                {item.lastResult ? (
                  <div
                    className="text-xs"
                    style={{
                      color:
                        item.lastResult.outcome === "failed"
                          ? "var(--bad)"
                          : item.lastResult.outcome === "skipped"
                            ? "var(--asks-ink)"
                            : "var(--muted)",
                    }}
                  >
                    Last: {showHiddenChars(item.lastResult.reason)}
                  </div>
                ) : null}

                {item.problem && item.problem !== item.lastResult?.reason ? (
                  <div className="text-xs" style={{ color: "var(--bad)" }}>
                    {showHiddenChars(item.problem)}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
