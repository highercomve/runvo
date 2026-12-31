import type * as api from "@runvo/api";
import type * as c from "@runvo/core";
import { pipelineText } from "@runvo/core";
import type { Drawing } from "./interfaces";
import { words } from "./words";

const ACTIVE_STATES = new Set<api.StepView["state"]>([
  "starting",
  "running",
  "waiting_input",
  "collecting",
]);

const PASSED_STATES = new Set<api.StepView["state"]>(["succeeded", "skipped"]);
const BLOCKING_STATES = new Set<api.StepView["state"]>(["failed", "lost", "stopped"]);

export const checkRoundTitle = (round: number) =>
  [
    "Checks, second time",
    "Checks, third time",
    "Checks, fourth time",
    "Checks, fifth time",
    "Checks, sixth time",
  ][round - 1] ?? "Checks again";

/** Builds the shared read-only drawing from a compiled pipeline and optional live step views. */
export function buildDrawing(compiled: api.RunView["compiled"], steps?: api.StepView[]): Drawing {
  const stepMap = new Map(steps?.map((step) => [step.name, step]));
  const rows: Drawing["rows"] = [];
  const notices = new Set<string>();
  const ranRounds = new Set(
    compiled.steps.flatMap(({ step, recheck }) =>
      recheck && stepMap.get(step.id)?.state !== "skipped"
        ? [`${recheck.of}/${recheck.round}`]
        : [],
    ),
  );
  for (const entry of compiled.steps) {
    const view = stepMap.get(entry.step.id);
    const state = view?.state;
    const repairOf = entry.repair?.of ?? entry.recheck?.of ?? entry.fixResult;
    if (
      state === "skipped" &&
      repairOf &&
      !(entry.recheck && ranRounds.has(`${entry.recheck.of}/${entry.recheck.round}`))
    ) {
      if (entry.repair && !notices.has(repairOf)) {
        notices.add(repairOf);
        rows.push({ repairOf, steps: [], note: view?.reason ?? "No fix needed" });
      }
      continue;
    }
    const title = entry.recheck ? checkRoundTitle(entry.recheck.round) : undefined;
    const item = {
      name: entry.step.id,
      type: entry.step.type,
      title: entry.repair
        ? ["Fix", entry.repair.round].join(" ")
        : entry.fixResult
          ? "Check result"
          : (entry.recheck?.original ?? entry.step.id),
      problems: [],
      ...(state !== undefined && { state }),
    };
    const last = rows.at(-1);
    if (entry.group && last?.group === entry.group) last.steps.push(item);
    else
      rows.push({
        ...(entry.group && { group: entry.group }),
        ...(repairOf && { repairOf }),
        ...(title && { title }),
        steps: [item],
      });
  }
  return { rows };
}

/** Parses YAML locally and returns its read-only drawing plus any syntax/compile problems. */
export function drawPipelineYaml(yaml: string): { drawing?: Drawing; problems: c.Problem[] } {
  if (!yaml.trim()) return { problems: [] };
  const read = pipelineText.read(yaml);
  if (!read.ok) return { problems: read.problems };
  const compiled = pipelineText.compile(read.value);
  if (!compiled.ok) return { problems: compiled.problems };
  return { drawing: buildDrawing(compiled.value), problems: [] };
}

export type GroupSummary = {
  state: api.StepView["state"];
  reason?: string;
  couldntCheck?: true;
  failFast: boolean;
  barrier: "waiting" | "passed" | "blocked" | "unchecked" | "skipped";
  barrierText: string;
  blockedBy: c.StepName[];
};

/** Checks whether a group's `fail_fast` option is turned on in the compiled pipeline. */
export function groupFailFast(compiled: api.RunView["compiled"], groupName: c.StepName): boolean {
  for (const item of compiled.pipeline.steps) {
    if ("parallel" in item && item.id === groupName) return Boolean(item.fail_fast);
  }
  return false;
}

/**
 * Summarizes a parallel group's state and the barrier after it from its members (or server
 * override).
 */
export function summarizeGroup(
  memberNames: c.StepName[],
  stepMap: Map<c.StepName, api.StepView>,
  compiled: api.RunView["compiled"],
  serverGroup?: NonNullable<api.RunView["groups"]>[string],
): GroupSummary {
  const firstMember = memberNames[0];
  const failFast =
    firstMember !== undefined
      ? groupFailFast(compiled, findGroupName(compiled, firstMember) ?? firstMember)
      : false;
  const members = memberNames
    .map((name) => stepMap.get(name))
    .filter((s): s is api.StepView => s !== undefined);
  const memberContinues = new Set<c.StepName>();
  for (const entry of compiled.steps) {
    if (entry.step.type !== "approval" && entry.step.continue_on_error) {
      memberContinues.add(entry.step.id);
    }
  }

  const blockedBy: c.StepName[] = [];
  let anyActive = false;
  let allSkipped = members.length > 0;
  let allCleared = members.length > 0;

  for (const m of members) {
    if (ACTIVE_STATES.has(m.state)) anyActive = true;
    if (m.state !== "skipped") allSkipped = false;
    const tolerated = m.continuedAnyway || (m.state === "failed" && memberContinues.has(m.name));
    const cleared = PASSED_STATES.has(m.state) || tolerated;
    if (!cleared) {
      allCleared = false;
      if (BLOCKING_STATES.has(m.state)) blockedBy.push(m.name);
    }
  }

  let barrier: GroupSummary["barrier"];
  let barrierText: string;
  if (members.length === 0) {
    barrier = "waiting";
    barrierText = "Waits for all steps in this group";
  } else if (allSkipped) {
    barrier = "skipped";
    barrierText = "All skipped · the next step can go on";
  } else if (allCleared) {
    barrier = "passed";
    barrierText = anyActive ? "Waiting for active steps" : "All done · the next step can go on";
  } else if (blockedBy.length > 0) {
    const blockers = members.filter((m) => blockedBy.includes(m.name));
    // A stopped neighbor of a check that couldn't run is no failure either.
    const unchecked =
      blockers.some((m) => m.couldntCheck) &&
      blockers.every((m) => m.couldntCheck || m.state === "stopped");
    barrier = unchecked ? "unchecked" : "blocked";
    barrierText = `Blocked by ${blockedBy.join(", ")}`;
  } else {
    barrier = "waiting";
    barrierText = anyActive ? "Waiting for all running steps" : "Waits for all steps in this group";
  }

  if (serverGroup) {
    return {
      state: serverGroup.state,
      ...(serverGroup.couldntCheck && { couldntCheck: true }),
      ...(serverGroup.reason !== undefined && { reason: serverGroup.reason }),
      failFast,
      barrier,
      barrierText,
      blockedBy,
    };
  }

  let state: api.StepView["state"] = "waiting";
  if (anyActive)
    state = members.some((m) => m.state === "waiting_input") ? "waiting_input" : "running";
  else if (members.some((m) => m.state === "lost")) state = "lost";
  else if (blockedBy.length > 0)
    state = members.some((m) => m.state === "failed") ? "failed" : "stopped";
  else if (allSkipped) state = "skipped";
  else if (allCleared) state = "succeeded";

  const failures = members.filter((m) => m.state === "failed" && blockedBy.includes(m.name));
  return {
    state,
    failFast,
    barrier,
    barrierText,
    blockedBy,
    ...(state === "failed" &&
      failures.length > 0 &&
      failures.every((m) => m.couldntCheck) && {
        couldntCheck: true,
      }),
  };
}

function findGroupName(
  compiled: api.RunView["compiled"],
  stepName: c.StepName | undefined,
): c.StepName | undefined {
  if (!stepName) return undefined;
  return compiled.steps.find((s) => s.step.id === stepName)?.group;
}

/**
 * Names every step that a button will run again, including the group name for steps in parallel
 * groups.
 */
export function describeRunsAgain(
  runsAgain: c.StepName[],
  compiled: api.RunView["compiled"],
): string[] {
  const groups = new Map<c.StepName, c.StepName>();
  for (const entry of compiled.steps) {
    if (entry.group) groups.set(entry.step.id, entry.group);
  }
  return runsAgain.map((name) => {
    const group = groups.get(name);
    return group ? `${name} (in ${group})` : name;
  });
}

/**
 * Plain-words explanation of a button, naming steps in other groups clearly when they run again.
 */
export function explainButton(
  button: c.Button,
  compiled: api.RunView["compiled"],
): { label: string; explains?: string } {
  const base = words.button(button);
  const parts: string[] = [];
  if (button.runsAgain.length > 0) {
    parts.push(`Runs again: ${describeRunsAgain(button.runsAgain, compiled).join(", ")}.`);
  }
  if (button.warning) parts.push(button.warning);
  return {
    label: base.label,
    ...(parts.length > 0 && { explains: parts.join(" ") }),
  };
}

/** Formats a plain-words reason and the condition values a skipped step saw. */
export function describeSkip(step: api.StepView): {
  summary: string;
  seen: { key: string; value: string }[];
} {
  const seen: { key: string; value: string }[] = [];
  if (step.when?.saw) {
    for (const [key, value] of Object.entries(step.when.saw)) {
      const text =
        value === undefined
          ? "(not set)"
          : typeof value === "string"
            ? value
            : JSON.stringify(value);
      seen.push({ key, value: text });
    }
  }
  const summary =
    step.reason ??
    (seen.length > 0
      ? "Skipped because its condition did not match what it saw."
      : "Skipped because its condition did not match.");
  return { summary, seen };
}

/** Formats a duration between two timestamps in short plain text. */
export function formatDuration(from: c.Time, to: c.Time): string {
  const seconds = Math.max(0, Math.floor((to - from) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60) return remSeconds > 0 ? `${minutes}m ${remSeconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

/** Formats byte counts for artifacts and disk use. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return idx === 0
    ? `${Math.round(value)} B`
    : `${value.toFixed(value >= 10 ? 0 : 1)} ${units[idx]}`;
}

export const MAX_TEXT_PREVIEW_BYTES = 1024 * 1024;

const UNSAFE_PREVIEW_EXTENSIONS = [
  ".html",
  ".htm",
  ".xhtml",
  ".svg",
  ".svgz",
  ".xml",
  ".js",
  ".mjs",
  ".css",
];

const SAFE_IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp"];

/**
 * Decides whether an artifact may be previewed inline.
 * HTML and SVG are never rendered as a page or image, even if the server labels them as previewable.
 * Text previews are limited to 1 MB; images are limited to PNG, JPEG and WebP.
 */
export function artifactPreviewKind(file: {
  name: string;
  preview: "text" | "image" | "none";
  size?: number;
}): "text" | "image" | "none" {
  const lower = file.name.toLowerCase();
  if (UNSAFE_PREVIEW_EXTENSIONS.some((ext) => lower.endsWith(ext))) return "none";
  if (file.preview === "image") {
    return SAFE_IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext)) ? "image" : "none";
  }
  if (file.preview === "text") {
    if (file.size !== undefined && file.size > MAX_TEXT_PREVIEW_BYTES) return "none";
    return "text";
  }
  return "none";
}

/** Returns the safe download URL for a run artifact. */
export function artifactUrl(fileId: c.FileId): string {
  return `/api/files/${encodeURIComponent(fileId)}`;
}

export function workspaceUrl(run: c.RunId, attempt: c.AttemptId): string {
  return `/api/workspace/${encodeURIComponent(run)}/${encodeURIComponent(attempt)}`;
}
