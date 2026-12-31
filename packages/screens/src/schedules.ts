import type * as api from "@runvo/api";
import type { Client, Loaded } from "@runvo/client";
import type * as c from "@runvo/core";
import { nextScheduleTimes, ok, refuse } from "@runvo/core";
import { box } from "./box";
import type { Screen } from "./interfaces";

export type ScheduleMode = "every_hour" | "every_day" | "every_week" | "every_month" | "advanced";

export type ScheduleDraft = {
  id?: c.TriggerId;
  name: string;
  mode: ScheduleMode;
  minute: number;
  hour: number;
  daysOfWeek: number[];
  dayOfMonth: number;
  cron: string;
  /** Preserves the raw cron text when toggling Advanced -> Simple -> Advanced. */
  lastAdvancedCron: string;
  timeZone: string;
  saved: string;
  inputs: Record<string, string | boolean>;
  missed: "skip" | "run_once";
  overlap: "skip" | "queue" | "allow";
  on: boolean;
};

export type SchedulesState = {
  items: Loaded<api.TriggerView[]>;
  projectPaused: boolean;
  editing?: ScheduleDraft;
  previewTimes: c.Time[];
  previewProblem?: string;
  confirmDelete?: api.TriggerView;
  saving: boolean;
  problems: c.Problem[];
};

export interface SchedulesScreen extends Screen<SchedulesState> {
  startNew(defaultTimeZone: string): void;
  startEdit(item: api.TriggerView): void;
  cancelEdit(): void;
  updateDraft(patch: Partial<ScheduleDraft>): void;
  save(): Promise<c.Result<null>>;
  toggle(id: c.TriggerId, on: boolean): Promise<void>;
  askDelete(item?: api.TriggerView): void;
  confirmDelete(): Promise<void>;
}

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function buildCronFromDraft(
  draft: Pick<ScheduleDraft, "mode" | "minute" | "hour" | "daysOfWeek" | "dayOfMonth" | "cron">,
): string {
  const min = Math.max(0, Math.min(59, Math.trunc(draft.minute || 0)));
  const hr = Math.max(0, Math.min(23, Math.trunc(draft.hour || 0)));
  const dom = Math.max(1, Math.min(31, Math.trunc(draft.dayOfMonth || 1)));
  switch (draft.mode) {
    case "every_hour":
      return `${min} * * * *`;
    case "every_day":
      return `${min} ${hr} * * *`;
    case "every_week": {
      const days = [...new Set(draft.daysOfWeek.filter((d) => d >= 0 && d <= 6))].sort(
        (a, b) => a - b,
      );
      if (days.length === 0) return "";
      return `${min} ${hr} * * ${days.join(",")}`;
    }
    case "every_month":
      return `${min} ${hr} ${dom} * *`;
    case "advanced":
      return draft.cron.trim();
  }
}

export function parseCronToDraft(
  cron: string,
): Pick<ScheduleDraft, "mode" | "minute" | "hour" | "daysOfWeek" | "dayOfMonth" | "cron"> {
  const parts = cron.trim().split(/\s+/);
  if (parts.length === 5) {
    const [min, hr, dom, mon, dow] = parts;
    const isNum = (s: string | undefined) => s !== undefined && /^\d+$/.test(s);
    if (isNum(min) && hr === "*" && dom === "*" && mon === "*" && dow === "*") {
      return {
        mode: "every_hour",
        minute: Number(min),
        hour: 9,
        daysOfWeek: [1],
        dayOfMonth: 1,
        cron,
      };
    }
    if (isNum(min) && isNum(hr) && dom === "*" && mon === "*" && dow === "*") {
      return {
        mode: "every_day",
        minute: Number(min),
        hour: Number(hr),
        daysOfWeek: [1],
        dayOfMonth: 1,
        cron,
      };
    }
    if (
      isNum(min) &&
      isNum(hr) &&
      dom === "*" &&
      mon === "*" &&
      dow &&
      /^[0-6](,[0-6])*$/.test(dow)
    ) {
      return {
        mode: "every_week",
        minute: Number(min),
        hour: Number(hr),
        daysOfWeek: dow.split(",").map(Number),
        dayOfMonth: 1,
        cron,
      };
    }
    if (isNum(min) && isNum(hr) && isNum(dom) && mon === "*" && dow === "*") {
      return {
        mode: "every_month",
        minute: Number(min),
        hour: Number(hr),
        daysOfWeek: [1],
        dayOfMonth: Number(dom),
        cron,
      };
    }
  }
  return { mode: "advanced", minute: 0, hour: 9, daysOfWeek: [1], dayOfMonth: 1, cron };
}

export function formatScheduleTime(ms: c.Time, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  }
}

export function describeSchedule(settings: Record<string, unknown>): string {
  const cron = typeof settings.cron === "string" ? settings.cron : "";
  const parsed = parseCronToDraft(cron);
  const hh = String(parsed.hour).padStart(2, "0");
  const mm = String(parsed.minute).padStart(2, "0");
  switch (parsed.mode) {
    case "every_hour":
      return `Every hour at :${mm}`;
    case "every_day":
      return `Every day at ${hh}:${mm}`;
    case "every_week":
      return `Every ${parsed.daysOfWeek.map((d) => WEEKDAY_NAMES[d] ?? String(d)).join(", ")} at ${hh}:${mm}`;
    case "every_month":
      return `Every month on day ${parsed.dayOfMonth} at ${hh}:${mm}`;
    case "advanced":
      return cron || "Schedule";
  }
}

function toDraftInputs(raw: unknown): Record<string, string | boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "boolean") out[key] = value;
    else if (value !== undefined && value !== null) out[key] = String(value);
  }
  return out;
}

function collectDraftInputs(
  rules: Record<string, c.InputRule>,
  draftInputs: Record<string, string | boolean>,
  savedPreset?: Record<string, c.Value>,
): c.Result<Record<string, c.Value>> {
  const out: Record<string, c.Value> = {};
  const problems: c.Problem[] = [];
  for (const [key, rule] of Object.entries(rules)) {
    const raw = draftInputs[key];
    const hasOwn = raw !== undefined && (rule.type === "boolean" || String(raw) !== "");
    if (!hasOwn) {
      if (savedPreset && savedPreset[key] !== undefined) continue;
      if (rule.default !== undefined) continue;
      if (rule.required)
        problems.push({ code: "invalid", text: `Input "${key}" is required.`, at: { field: key } });
      continue;
    }
    if (rule.type === "boolean") {
      out[key] = Boolean(raw);
    } else if (rule.type === "number") {
      const num = Number(String(raw).trim());
      if (Number.isNaN(num))
        problems.push({
          code: "invalid",
          text: `Input "${key}" must be a number.`,
          at: { field: key },
        });
      else out[key] = num;
    } else {
      out[key] = String(raw);
    }
  }
  // Keep any extra keys that weren't in current rules so edits don't silently drop them.
  for (const [key, raw] of Object.entries(draftInputs)) {
    if (key in rules) continue;
    if (typeof raw === "boolean" || String(raw) !== "") out[key] = raw;
  }
  return problems.length > 0 ? { ok: false, problems } : ok(out);
}

export type SchedulesTarget = {
  project: c.ProjectId;
  pipeline: c.PipelineId;
  inputRules?: Record<string, c.InputRule>;
  savedInputs?: { name: string; values: Record<string, c.Value>; complete: boolean }[];
};

export function openSchedules(
  client: Client,
  target: SchedulesTarget,
  now: () => number = Date.now,
): SchedulesScreen {
  const triggersWatch = client.watch("trigger.list", { project: target.project });
  const projectsWatch = client.watch("project.list", {});
  let extraItems: api.TriggerView[] = [];
  let loadedAllPages = false;
  let lastPageCursor: string | undefined;
  let editing: ScheduleDraft | undefined;
  let confirmDelete: api.TriggerView | undefined;
  let saving = false;
  let problems: c.Problem[] = [];
  let closed = false;

  const loadRemainingPages = async (cursor: string | undefined) => {
    if (!cursor || cursor === lastPageCursor) return;
    lastPageCursor = cursor;
    const collected: api.TriggerView[] = [];
    let next: string | undefined = cursor;
    const seen = new Set<string>();
    while (next && !seen.has(next) && !closed) {
      seen.add(next);
      const page: c.Result<api.Page<api.TriggerView>> = await client.call("trigger.list", {
        project: target.project,
        next,
      });
      if (!page.ok) break;
      collected.push(...page.value.items);
      next = page.value.next;
    }
    if (!closed) {
      extraItems = collected;
      loadedAllPages = true;
      update();
    }
  };

  const currentItems = (): api.TriggerView[] => {
    const raw = triggersWatch.now();
    if (raw.is !== "ready") return [];
    const seen = new Set<string>();
    const merged: api.TriggerView[] = [];
    for (const item of [...raw.value.items, ...extraItems]) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (item.kind === "schedule" && item.pipeline === target.pipeline) merged.push(item);
    }
    return merged;
  };

  const computeState = (): SchedulesState => {
    const raw = triggersWatch.now();
    if (raw.is === "ready" && raw.value.next && !loadedAllPages) {
      void loadRemainingPages(raw.value.next);
    }
    const items: Loaded<api.TriggerView[]> =
      raw.is === "ready" ? { is: "ready", value: currentItems(), old: raw.old } : raw;
    const projects = projectsWatch.now();
    const projectPaused =
      projects.is === "ready" &&
      Boolean(projects.value.find((p) => p.id === target.project)?.paused);
    let previewTimes: c.Time[] = [];
    let previewProblem: string | undefined;
    if (editing) {
      if (editing.mode === "every_week" && editing.daysOfWeek.length === 0) {
        previewProblem = "Pick at least one day of the week.";
      } else {
        const cron = buildCronFromDraft(editing);
        const next = nextScheduleTimes(cron, editing.timeZone, now(), 3);
        if (next.ok) previewTimes = next.value;
        else previewProblem = next.problems[0]?.text;
      }
    }
    return {
      items,
      projectPaused,
      ...(editing && { editing }),
      previewTimes,
      ...(previewProblem && { previewProblem }),
      ...(confirmDelete && { confirmDelete }),
      saving,
      problems,
    };
  };

  const state = box(computeState());
  const update = () => {
    if (!closed) state.set(computeState());
  };

  const stopTriggers = triggersWatch.changed(() => {
    extraItems = [];
    loadedAllPages = false;
    lastPageCursor = undefined;
    update();
  });
  const stopProjects = projectsWatch.changed(update);

  return {
    now: state.now,
    changed: state.changed,
    startNew(defaultTimeZone) {
      editing = {
        name: "",
        mode: "every_day",
        minute: 0,
        hour: 9,
        daysOfWeek: [1, 2, 3, 4, 5],
        dayOfMonth: 1,
        cron: "0 9 * * *",
        lastAdvancedCron: "0 9 * * *",
        timeZone: defaultTimeZone || "UTC",
        saved: "",
        inputs: {},
        missed: "skip",
        overlap: "skip",
        on: true,
      };
      problems = [];
      update();
    },
    startEdit(item) {
      const s = item.settings;
      const cron = typeof s.cron === "string" ? s.cron : "0 9 * * *";
      const parsed = parseCronToDraft(cron);
      editing = {
        id: item.id,
        name: typeof s.name === "string" ? s.name : "",
        ...parsed,
        lastAdvancedCron: cron,
        timeZone: typeof s.timeZone === "string" ? s.timeZone : "UTC",
        saved: typeof s.saved === "string" ? s.saved : "",
        inputs: toDraftInputs(s.inputs),
        missed: s.missed === "run_once" ? "run_once" : "skip",
        overlap: s.overlap === "queue" || s.overlap === "allow" ? s.overlap : "skip",
        on: item.on,
      };
      problems = [];
      update();
    },
    cancelEdit() {
      editing = undefined;
      problems = [];
      update();
    },
    updateDraft(patch) {
      if (!editing) return;
      const next: ScheduleDraft = { ...editing, ...patch };
      if (patch.mode === "advanced" && editing.mode !== "advanced") {
        next.cron = patch.cron ?? (editing.lastAdvancedCron || buildCronFromDraft(editing));
        if (next.cron.trim()) next.lastAdvancedCron = next.cron.trim();
      } else if (patch.mode && patch.mode !== "advanced") {
        if (editing.mode === "advanced" && editing.cron.trim())
          next.lastAdvancedCron = editing.cron.trim();
        next.cron = buildCronFromDraft(next);
      } else if (next.mode === "advanced" && patch.cron !== undefined) {
        next.lastAdvancedCron = patch.cron;
      } else if (
        patch.minute !== undefined ||
        patch.hour !== undefined ||
        patch.daysOfWeek !== undefined ||
        patch.dayOfMonth !== undefined
      ) {
        if (next.mode !== "advanced") next.cron = buildCronFromDraft(next);
      }
      editing = next;
      problems = [];
      update();
    },
    async save() {
      if (!editing) return ok(null);
      if (editing.mode === "every_week" && editing.daysOfWeek.length === 0) {
        const res = refuse("invalid", "Pick at least one day of the week.");
        problems = res.problems;
        update();
        return res;
      }
      const cron = buildCronFromDraft(editing);
      const savedName = editing.saved.trim();
      const preset = savedName
        ? target.savedInputs?.find((entry) => entry.name === savedName)
        : undefined;
      if (savedName && target.savedInputs && !preset) {
        const res = refuse("invalid", `Saved inputs "${savedName}" are missing.`);
        problems = res.problems;
        update();
        return res;
      }
      const checkedInputs = collectDraftInputs(
        target.inputRules ?? {},
        editing.inputs,
        preset?.values,
      );
      if (!checkedInputs.ok) {
        problems = checkedInputs.problems;
        update();
        return checkedInputs;
      }
      const currentOn = editing.id
        ? (currentItems().find((item) => item.id === editing?.id)?.on ?? editing.on)
        : editing.on;
      const settings: Record<string, unknown> = {
        cron,
        timeZone: editing.timeZone.trim(),
        missed: editing.missed,
        overlap: editing.overlap,
        ...(editing.name.trim() && { name: editing.name.trim() }),
        ...(savedName && { saved: savedName }),
        ...(Object.keys(checkedInputs.value).length > 0 && { inputs: checkedInputs.value }),
      };
      saving = true;
      problems = [];
      update();
      try {
        const res = await client.call("trigger.save", {
          ...(editing.id && { id: editing.id }),
          pipeline: target.pipeline,
          kind: "schedule",
          on: currentOn,
          settings,
        });
        if (!res.ok) {
          problems = res.problems;
          return res;
        }
        editing = undefined;
        return ok(null);
      } finally {
        saving = false;
        update();
      }
    },
    async toggle(id, on) {
      problems = [];
      update();
      const res = await client.call("trigger.switch", { id, on });
      if (!res.ok) {
        problems = res.problems;
        update();
      }
    },
    askDelete(item) {
      confirmDelete = item;
      update();
    },
    async confirmDelete() {
      const item = confirmDelete;
      confirmDelete = undefined;
      if (!item) {
        update();
        return;
      }
      saving = true;
      problems = [];
      update();
      try {
        const res = await client.call("trigger.delete", { id: item.id });
        if (!res.ok) problems = res.problems;
      } finally {
        saving = false;
        update();
      }
    },
    close() {
      closed = true;
      stopTriggers();
      stopProjects();
      triggersWatch.close();
      projectsWatch.close();
    },
  };
}
