import type { z } from "zod";
import {
  type Group,
  ok,
  type Pipeline,
  type PipelineEdit,
  type Place,
  type Problem,
  pipeline as pipelineSchema,
  type Result,
  refuse,
  type Step,
  type StepName,
  stepName,
  step as stepSchema,
} from "../types";
import { explain } from "./explain";
import { parseRef } from "./expr";

function isGroup(item: Step | Group): item is Group {
  return "parallel" in item;
}

function clone<T>(value: T): T {
  if (Array.isArray(value)) return value.map(clone) as T;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = clone(v);
    }
    return out as T;
  }
  return value;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.hasOwn(objB, k) && deepEqual(objA[k], objB[k]));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function allIds(pipeline: Pipeline): Set<StepName> {
  const ids = new Set<StepName>();
  for (const item of pipeline.steps) {
    ids.add(item.id);
    if (isGroup(item)) {
      for (const member of item.parallel) ids.add(member.id);
    }
  }
  return ids;
}

function countSteps(pipeline: Pipeline): number {
  let count = 0;
  for (const item of pipeline.steps) {
    count += isGroup(item) ? item.parallel.length : 1;
  }
  return count;
}

type FoundStep =
  | { rowIndex: number; inGroup: false; step: Step }
  | { rowIndex: number; inGroup: true; groupIndex: number; group: Group; step: Step };

function findStep(pipeline: Pipeline, id: StepName): FoundStep | undefined {
  for (let rowIndex = 0; rowIndex < pipeline.steps.length; rowIndex++) {
    const item = pipeline.steps[rowIndex];
    if (!item) continue;
    if (isGroup(item)) {
      const groupIndex = item.parallel.findIndex((m) => m.id === id);
      const step = groupIndex >= 0 ? item.parallel[groupIndex] : undefined;
      if (step) return { rowIndex, inGroup: true, groupIndex, group: item, step };
    } else if (item.id === id) {
      return { rowIndex, inGroup: false, step: item };
    }
  }
  return undefined;
}

function hasGroupId(pipeline: Pipeline, id: StepName): boolean {
  return pipeline.steps.some((item) => isGroup(item) && item.id === id);
}

function makeGroupId(members: StepName[], used: Set<StepName>): StepName {
  const raw = members
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = (/^[a-z]/.test(raw) ? raw : `g-${raw || "group"}`).slice(0, 40).replace(/-+$/, "");
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 40 - suffix.length).replace(/-+$/, "")}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}

function problemsOf(error: z.ZodError, step?: StepName): Problem[] {
  return explain(error.issues).map(({ text, path }) => {
    const field = path.map(String).join(".") || undefined;
    const at =
      step || field ? { ...(step ? { step } : {}), ...(field ? { field } : {}) } : undefined;
    return { code: "invalid", text, ...(at ? { at } : {}) };
  });
}

function removeFromLocation(pipeline: Pipeline, id: StepName): Result<Step> {
  const found = findStep(pipeline, id);
  if (!found) return refuse("not_found", `Step "${id}" does not exist`, { step: id });

  if (!found.inGroup) {
    pipeline.steps.splice(found.rowIndex, 1);
    return ok(found.step);
  }

  const { group, groupIndex, rowIndex, step } = found;
  group.parallel.splice(groupIndex, 1);

  if (group.parallel.length === 0) {
    pipeline.steps.splice(rowIndex, 1);
    return ok(step);
  }

  if (group.parallel.length === 1 && !group.fix) {
    const last = group.parallel[0];
    if (!last) {
      pipeline.steps.splice(rowIndex, 1);
      return ok(step);
    }
    if (group.when !== undefined) {
      if (last.when === undefined) {
        last.when = clone(group.when);
      } else {
        for (const [k, v] of Object.entries(group.when)) {
          if (Object.hasOwn(last.when, k) && !deepEqual(last.when[k], v)) {
            return refuse(
              "invalid",
              `Cannot unwrap group "${group.id}": its "when" conflicts with step "${last.id}" on "${k}". Remove one of the two conditions first`,
              {
                step: last.id,
                field: "when",
              },
            );
          }
        }
        last.when = { ...clone(group.when), ...clone(last.when) };
      }
    }
    pipeline.steps[rowIndex] = last;
  }

  return ok(step);
}

function insertAt(pipeline: Pipeline, step: Step, at: Place): Result<void> {
  if (at === "first") {
    pipeline.steps.unshift(step);
    return ok(undefined);
  }
  if (at === "last") {
    pipeline.steps.push(step);
    return ok(undefined);
  }

  if ("before" in at) {
    const target = findStep(pipeline, at.before);
    if (!target)
      return refuse("not_found", `Step "${at.before}" does not exist`, { step: at.before });
    pipeline.steps.splice(target.rowIndex, 0, step);
    return ok(undefined);
  }

  if ("after" in at) {
    const target = findStep(pipeline, at.after);
    if (!target)
      return refuse("not_found", `Step "${at.after}" does not exist`, { step: at.after });
    pipeline.steps.splice(target.rowIndex + 1, 0, step);
    return ok(undefined);
  }

  const target = findStep(pipeline, at.beside);
  if (!target)
    return refuse("not_found", `Step "${at.beside}" does not exist`, { step: at.beside });

  if (target.inGroup) {
    target.group.parallel.splice(target.groupIndex + 1, 0, step);
  } else {
    const groupId = makeGroupId([target.step.id, step.id], allIds(pipeline));
    const group: Group = { id: groupId, parallel: [target.step, step] };
    pipeline.steps[target.rowIndex] = group;
  }
  return ok(undefined);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `from` and `to` are the beginning of a lookup: "steps.build" or "inputs.branch". */
function replaceRefInTemplate(text: string, from: string, to: string): string {
  const ref = new RegExp(`(?<![a-zA-Z0-9_.-])${escapeRegExp(from)}(?![a-zA-Z0-9_-])`, "g");
  return text.replace(/\$\{\{[\s\S]*?\}\}/g, (expr) => expr.replace(ref, to));
}

function renameConditionKeys(
  when: Record<string, unknown>,
  from: string,
  to: string,
): Record<string, unknown> {
  const keyRef = new RegExp(`^(\\s*)${escapeRegExp(from)}(?![a-zA-Z0-9_-])`);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(when)) {
    out[k.replace(keyRef, `$1${to}`)] = v;
  }
  return out;
}

function renameMaker(item: Step | Group, from: StepName, to: StepName): void {
  const setting =
    isGroup(item) || item.type === "script" ? item.fix : item.type === "agent" ? item : undefined;
  if (setting?.other_maker_than === from) setting.other_maker_than = to;
}

function renameRefsInStep(step: Step, from: string, to: string): void {
  if (step.when) {
    step.when = renameConditionKeys(step.when, from, to) as Step["when"];
  }
  if (step.type === "agent") {
    if (step.prompt) step.prompt = replaceRefInTemplate(step.prompt, from, to);
    if (step.env) {
      for (const [k, v] of Object.entries(step.env)) {
        step.env[k] = replaceRefInTemplate(v, from, to);
      }
    }
    return;
  }
  if (step.type === "script") {
    if (step.fix?.prompt) step.fix.prompt = replaceRefInTemplate(step.fix.prompt, from, to);
    if (step.env) {
      for (const [k, v] of Object.entries(step.env)) {
        step.env[k] = replaceRefInTemplate(v, from, to);
      }
    }
    return;
  }
  step.message = replaceRefInTemplate(step.message, from, to);
  if (step.show) {
    const showRef = new RegExp(`^(\\s*)${escapeRegExp(from)}(?![a-zA-Z0-9_-])`);
    step.show = step.show.map((entry) => entry.replace(showRef, `$1${to}`));
  }
}

function renameRefsInPipeline(pipeline: Pipeline, from: string, to: string): void {
  if (pipeline.title) pipeline.title = replaceRefInTemplate(pipeline.title, from, to);
  if (pipeline.workspace) {
    pipeline.workspace.repo = replaceRefInTemplate(pipeline.workspace.repo, from, to);
    pipeline.workspace.ref = replaceRefInTemplate(pipeline.workspace.ref, from, to);
  }
  if (pipeline.concurrency) {
    pipeline.concurrency.key = replaceRefInTemplate(pipeline.concurrency.key, from, to);
  }
  for (const item of pipeline.steps) {
    if (isGroup(item)) {
      if (item.fix?.prompt) item.fix.prompt = replaceRefInTemplate(item.fix.prompt, from, to);
      if (item.when) {
        item.when = renameConditionKeys(item.when, from, to) as Group["when"];
      }
      for (const member of item.parallel) renameRefsInStep(member, from, to);
    } else {
      renameRefsInStep(item, from, to);
    }
  }
}

function applyFieldPath(
  target: Record<string, unknown>,
  path: string,
  value: unknown,
  stepId: StepName,
): Result<void> {
  const parts = path.split(".");
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    return refuse("invalid", `Invalid field path "${path}"`, { step: stepId, field: path });
  }

  const rootKey = parts[0];
  if (rootKey === "id") {
    return refuse("invalid", 'Use "rename" to change a step\'s id', { step: stepId, field: path });
  }
  if (rootKey === "type") {
    return refuse("invalid", "Cannot change the type of a step", { step: stepId, field: path });
  }

  const lastIndex = parts.length - 1;
  const leafKey = parts[lastIndex];
  if (!leafKey) {
    return refuse("invalid", `Invalid field path "${path}"`, { step: stepId, field: path });
  }

  if (value === undefined) {
    const parents: { obj: Record<string, unknown>; key: string }[] = [];
    let current: Record<string, unknown> = target;
    for (let i = 0; i < lastIndex; i++) {
      const seg = parts[i];
      if (!seg) return ok(undefined);
      const next = current[seg];
      if (next === undefined) return ok(undefined);
      if (!isPlainObject(next)) {
        return refuse("invalid", `Field "${parts.slice(0, i + 1).join(".")}" is not an object`, {
          step: stepId,
          field: path,
        });
      }
      parents.push({ obj: current, key: seg });
      current = next;
    }
    delete current[leafKey];
    for (let i = parents.length - 1; i >= 0; i--) {
      const entry = parents[i];
      if (!entry) continue;
      const child = entry.obj[entry.key];
      if (isPlainObject(child) && Object.keys(child).length === 0) {
        delete entry.obj[entry.key];
      } else {
        break;
      }
    }
    return ok(undefined);
  }

  let current: Record<string, unknown> = target;
  for (let i = 0; i < lastIndex; i++) {
    const seg = parts[i];
    if (!seg) continue;
    const next = current[seg];
    if (next === undefined) {
      const created: Record<string, unknown> = {};
      current[seg] = created;
      current = created;
    } else if (isPlainObject(next)) {
      current = next;
    } else {
      return refuse("invalid", `Field "${parts.slice(0, i + 1).join(".")}" is not an object`, {
        step: stepId,
        field: path,
      });
    }
  }
  current[leafKey] = clone(value);
  return ok(undefined);
}

function validatePipeline(candidate: Pipeline): Result<Pipeline> {
  const parsed = pipelineSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      problems: problemsOf(parsed.error),
    };
  }
  return ok(candidate);
}

function layoutSignature(pipeline: Pipeline): string {
  return JSON.stringify(
    pipeline.steps.map((item) => (isGroup(item) ? item.parallel.map((m) => m.id) : item.id)),
  );
}

function applyEdit(
  pipeline: Pipeline,
  edit: Parameters<PipelineEdit["apply"]>[1],
): Result<Pipeline> {
  const next = clone(pipeline);

  switch (edit.do) {
    case "add": {
      const parsedStep = stepSchema.safeParse(edit.step);
      if (!parsedStep.success) {
        return {
          ok: false,
          problems: problemsOf(parsedStep.error, edit.step.id),
        };
      }
      if (allIds(next).has(edit.step.id)) {
        return refuse("invalid", `A step or group named "${edit.step.id}" already exists`, {
          step: edit.step.id,
          field: "id",
        });
      }
      const inserted = insertAt(next, clone(parsedStep.data), edit.at);
      if (!inserted.ok) return inserted;
      return validatePipeline(next);
    }

    case "move": {
      const source = findStep(next, edit.step);
      if (!source) {
        return refuse("not_found", `Step "${edit.step}" does not exist`, { step: edit.step });
      }
      if (typeof edit.at === "object") {
        const refId =
          "before" in edit.at
            ? edit.at.before
            : "after" in edit.at
              ? edit.at.after
              : edit.at.beside;
        if (refId === edit.step) {
          return refuse("invalid", `Cannot move step "${edit.step}" relative to itself`, {
            step: edit.step,
          });
        }
        const target = findStep(next, refId);
        if (!target) {
          return refuse("not_found", `Step "${refId}" does not exist`, { step: refId });
        }
        // Moving a step beside another member of the same group keeps the group unchanged.
        if (
          "beside" in edit.at &&
          source.inGroup &&
          target.inGroup &&
          source.rowIndex === target.rowIndex
        ) {
          const group = source.group;
          group.parallel.splice(source.groupIndex, 1);
          const newTargetIdx = group.parallel.findIndex((m) => m.id === refId);
          group.parallel.splice(newTargetIdx + 1, 0, source.step);
          return validatePipeline(next);
        }
      }

      const removed = removeFromLocation(next, edit.step);
      if (!removed.ok) return removed;
      const inserted = insertAt(next, removed.value, edit.at);
      if (!inserted.ok) return inserted;
      return validatePipeline(next);
    }

    case "remove": {
      if (!findStep(next, edit.step)) {
        return refuse("not_found", `Step "${edit.step}" does not exist`, { step: edit.step });
      }
      if (countSteps(next) <= 1) {
        return refuse("invalid", "A pipeline needs at least one step", { step: edit.step });
      }
      const removed = removeFromLocation(next, edit.step);
      if (!removed.ok) return removed;
      return validatePipeline(next);
    }

    case "rename": {
      const found = findStep(next, edit.step);
      if (!found) {
        return refuse("not_found", `Step "${edit.step}" does not exist`, { step: edit.step });
      }
      const validName = stepName.safeParse(edit.to);
      if (!validName.success) {
        return refuse(
          "invalid",
          validName.error.issues[0]?.message ?? `Invalid step name "${edit.to}"`,
          {
            step: edit.step,
            field: "id",
          },
        );
      }
      if (edit.to === edit.step) return ok(next);
      if (allIds(next).has(edit.to)) {
        return refuse("invalid", `A step or group named "${edit.to}" already exists`, {
          step: edit.step,
          field: "id",
        });
      }
      found.step.id = edit.to;
      renameRefsInPipeline(next, `steps.${edit.step}`, `steps.${edit.to}`);
      for (const item of next.steps)
        for (const step of isGroup(item) ? [item, ...item.parallel] : [item])
          renameMaker(step, edit.step, edit.to);
      return validatePipeline(next);
    }

    case "rename_input": {
      const inputs = Object.entries(next.inputs ?? {});
      const refused = (text: string) => refuse("invalid", text, { field: "inputs" });
      if (!inputs.some(([name]) => name === edit.input))
        return refused(`Input "${edit.input}" does not exist`);
      if (!parseRef(`inputs.${edit.to}`).ok)
        return refused(`"${edit.to}" can't be the name of an input. Use letters, digits, - and _`);
      if (edit.to === edit.input) return ok(next);
      if (inputs.some(([name]) => name === edit.to))
        return refused(`An input named "${edit.to}" already exists`);
      next.inputs = Object.fromEntries(
        inputs.map(([name, rule]) => [name === edit.input ? edit.to : name, rule]),
      );
      renameRefsInPipeline(next, `inputs.${edit.input}`, `inputs.${edit.to}`);
      return validatePipeline(next);
    }

    case "change": {
      if (hasGroupId(next, edit.step)) {
        return refuse("invalid", `"${edit.step}" is a parallel group, not a step`, {
          step: edit.step,
        });
      }
      const found = findStep(next, edit.step);
      if (!found) {
        return refuse("not_found", `Step "${edit.step}" does not exist`, { step: edit.step });
      }
      const mutable = found.step as Record<string, unknown>;
      for (const [path, value] of Object.entries(edit.fields)) {
        const applied = applyFieldPath(mutable, path, value, edit.step);
        if (!applied.ok) return applied;
      }
      const parsedStep = stepSchema.safeParse(found.step);
      if (!parsedStep.success) {
        return {
          ok: false,
          problems: problemsOf(parsedStep.error, edit.step),
        };
      }
      if (found.inGroup) {
        found.group.parallel[found.groupIndex] = parsedStep.data;
      } else {
        next.steps[found.rowIndex] = parsedStep.data;
      }
      return validatePipeline(next);
    }

    case "settings": {
      const mutable = next as Record<string, unknown>;
      for (const [key, value] of Object.entries(edit.fields)) {
        if (key === "steps" || key === "version") {
          return refuse("invalid", `Cannot change "${key}" through settings`, { field: key });
        }
        if (value === undefined) {
          delete mutable[key];
        } else {
          mutable[key] = clone(value);
        }
      }
      return validatePipeline(next);
    }
  }
}

function candidatePlaces(pipeline: Pipeline): Place[] {
  const out: Place[] = ["first"];
  for (const item of pipeline.steps) {
    if (isGroup(item)) {
      const firstMember = item.parallel[0];
      const lastMember = item.parallel[item.parallel.length - 1];
      if (firstMember) out.push({ before: firstMember.id });
      for (const member of item.parallel) {
        out.push({ beside: member.id });
      }
      if (lastMember) out.push({ after: lastMember.id });
    } else {
      out.push({ before: item.id }, { beside: item.id }, { after: item.id });
    }
  }
  out.push("last");
  return out;
}

type DiffEntry = { step?: StepName; field: string; before: unknown; after: unknown };

type StepEntry = {
  step: Step;
  rowIndex: number;
  parallel: boolean;
  groupIndex: number;
};

function flattenSteps(pipeline: Pipeline): StepEntry[] {
  const out: StepEntry[] = [];
  pipeline.steps.forEach((item, rowIndex) => {
    if (isGroup(item)) {
      item.parallel.forEach((member, groupIndex) => {
        out.push({ step: member, rowIndex, parallel: true, groupIndex });
      });
    } else {
      out.push({ step: item, rowIndex, parallel: false, groupIndex: 0 });
    }
  });
  return out;
}

function stripId(step: Step): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(step)) {
    if (k !== "id" && v !== undefined) out[k] = v;
  }
  return out;
}

function diffObjects(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  prefix: string,
  step: StepName | undefined,
  out: DiffEntry[],
): void {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (step !== undefined && key === "id" && prefix === "") continue;
    const b = before[key];
    const a = after[key];
    if (b === undefined && a === undefined) continue;
    const field = prefix ? `${prefix}.${key}` : key;
    if (deepEqual(b, a)) continue;
    if (
      (isPlainObject(b) && isPlainObject(a)) ||
      (b === undefined && isPlainObject(a) && Object.keys(a).length > 0) ||
      (a === undefined && isPlainObject(b) && Object.keys(b).length > 0)
    ) {
      diffObjects(isPlainObject(b) ? b : {}, isPlainObject(a) ? a : {}, field, step, out);
    } else {
      out.push({ ...(step !== undefined ? { step } : {}), field, before: b, after: a });
    }
  }
}

function describePlace(pipeline: Pipeline, entry: StepEntry): string {
  const row = pipeline.steps[entry.rowIndex];
  if (entry.parallel && row && isGroup(row)) {
    const companion = entry.groupIndex > 0 ? row.parallel[entry.groupIndex - 1] : row.parallel[1];
    if (companion) return `beside ${companion.id}`;
  }
  if (entry.rowIndex === 0) return "first";
  const prev = pipeline.steps[entry.rowIndex - 1];
  if (!prev) return "first";
  if (isGroup(prev)) {
    const lastMember = prev.parallel[prev.parallel.length - 1];
    return `after ${lastMember ? lastMember.id : prev.id}`;
  }
  return `after ${prev.id}`;
}

function rowNeighbours(
  pipeline: Pipeline,
  entry: StepEntry,
): { prev: string | null; next: string | null } {
  const rowKey = (index: number): string | null => {
    const item = pipeline.steps[index];
    if (!item) return null;
    if (isGroup(item)) {
      return item.parallel
        .map((m) => m.id)
        .sort()
        .join(",");
    }
    return item.id;
  };
  return { prev: rowKey(entry.rowIndex - 1), next: rowKey(entry.rowIndex + 1) };
}

function normalizeStepRefs(step: Step, renamedIds: Map<StepName, StepName>): Step {
  if (renamedIds.size === 0) return step;
  const copy = clone(step);
  for (const [oldId, newId] of renamedIds) {
    renameRefsInStep(copy, `steps.${oldId}`, `steps.${newId}`);
    renameMaker(copy, oldId, newId);
  }
  return copy;
}

function normalizeConditionRefs(
  when: Record<string, unknown> | undefined,
  renamedIds: Map<StepName, StepName>,
): Record<string, unknown> | undefined {
  if (!when || renamedIds.size === 0) return when;
  let current = clone(when);
  for (const [oldId, newId] of renamedIds) {
    current = renameConditionKeys(current, `steps.${oldId}`, `steps.${newId}`);
  }
  return current;
}

function normalizeTemplateRefs(
  text: string | undefined,
  renamedIds: Map<StepName, StepName>,
): string | undefined {
  if (text === undefined || renamedIds.size === 0) return text;
  let current = text;
  for (const [oldId, newId] of renamedIds) {
    current = replaceRefInTemplate(current, `steps.${oldId}`, `steps.${newId}`);
  }
  return current;
}

type MatchedPair = { before: StepEntry; after: StepEntry; exactRename: boolean };

function findMovedPairs(pairs: MatchedPair[]): Set<MatchedPair> {
  if (pairs.length <= 1) return new Set();
  const ordered = [...pairs].sort(
    (a, b) => a.before.rowIndex - b.before.rowIndex || a.before.groupIndex - b.before.groupIndex,
  );
  const n = ordered.length;
  const dp = new Array<number>(n).fill(1);
  const prev = new Array<number>(n).fill(-1);

  for (let j = 0; j < n; j++) {
    const pj = ordered[j];
    if (!pj) continue;
    for (let i = 0; i < j; i++) {
      const pi = ordered[i];
      if (!pi) continue;
      // Preserve both row order and group membership: two kept steps share a row after iff they
      // shared one before.
      const sameBefore = pj.before.rowIndex === pi.before.rowIndex;
      const sameAfter = pj.after.rowIndex === pi.after.rowIndex;
      const follows = sameBefore
        ? sameAfter && pj.after.groupIndex > pi.after.groupIndex
        : pj.after.rowIndex > pi.after.rowIndex;
      if (follows && (dp[i] ?? 0) + 1 > (dp[j] ?? 0)) {
        dp[j] = (dp[i] ?? 0) + 1;
        prev[j] = i;
      }
    }
  }

  let best = 0;
  for (let i = 1; i < n; i++) {
    if ((dp[i] ?? 0) > (dp[best] ?? 0)) best = i;
  }

  const kept = new Set<number>();
  for (let k = best; k !== -1; k = prev[k] ?? -1) {
    kept.add(k);
  }

  const moved = new Set<MatchedPair>();
  for (let i = 0; i < n; i++) {
    if (!kept.has(i)) {
      const pair = ordered[i];
      if (pair) moved.add(pair);
    }
  }
  return moved;
}

export const pipelineEdit: PipelineEdit = {
  apply: applyEdit,

  places(pipeline, step) {
    if (step === "new") return candidatePlaces(pipeline);
    if (!findStep(pipeline, step)) return [];

    const currentSig = layoutSignature(pipeline);
    const valid: Place[] = [];
    for (const place of candidatePlaces(pipeline)) {
      const result = applyEdit(pipeline, { do: "move", step, at: place });
      if (!result.ok) continue;
      if (layoutSignature(result.value) === currentSig) continue;
      valid.push(place);
    }
    return valid;
  },

  difference(from, to) {
    if (deepEqual(from, to)) return [];
    const diffs: DiffEntry[] = [];

    const fromEntries = flattenSteps(from);
    const toEntries = flattenSteps(to);
    const fromById = new Map(fromEntries.map((e) => [e.step.id, e]));
    const toById = new Map(toEntries.map((e) => [e.step.id, e]));

    const removed = fromEntries.filter((e) => !toById.has(e.step.id));
    const added = toEntries.filter((e) => !fromById.has(e.step.id));

    const matchedPairs: MatchedPair[] = [];
    for (const f of fromEntries) {
      const t = toById.get(f.step.id);
      if (t) matchedPairs.push({ before: f, after: t, exactRename: false });
    }

    const renamedIds = new Map<StepName, StepName>();
    const usedAdded = new Set<StepName>();
    const unmatchedRemoved: StepEntry[] = [];

    // Pass 1: exact body match (ignoring id).
    for (const r of removed) {
      const body = stripId(r.step);
      const match = added.find(
        (a) => !usedAdded.has(a.step.id) && deepEqual(body, stripId(a.step)),
      );
      if (match) {
        usedAdded.add(match.step.id);
        renamedIds.set(r.step.id, match.step.id);
        matchedPairs.push({ before: r, after: match, exactRename: true });
        diffs.push({ step: match.step.id, field: "id", before: r.step.id, after: match.step.id });
      } else {
        unmatchedRemoved.push(r);
      }
    }

    // Pass 2: rename + change in one go (same neighbours and type).
    const remainingRemoved: StepEntry[] = [];
    for (const r of unmatchedRemoved) {
      const rn = rowNeighbours(from, r);
      const match = added.find((a) => {
        if (usedAdded.has(a.step.id) || a.step.type !== r.step.type) return false;
        const an = rowNeighbours(to, a);
        return rn.prev === an.prev && rn.next === an.next;
      });
      if (match) {
        usedAdded.add(match.step.id);
        renamedIds.set(r.step.id, match.step.id);
        matchedPairs.push({ before: r, after: match, exactRename: false });
        diffs.push({ step: match.step.id, field: "id", before: r.step.id, after: match.step.id });
      } else {
        remainingRemoved.push(r);
      }
    }
    const remainingAdded = added.filter((a) => !usedAdded.has(a.step.id));

    // Settings diffs, ignoring references that only followed a rename.
    const settingsKeys = new Set([...Object.keys(from), ...Object.keys(to)]);
    for (const key of settingsKeys) {
      if (key === "version" || key === "steps") continue;
      let b = (from as Record<string, unknown>)[key];
      const a = (to as Record<string, unknown>)[key];
      if (key === "title") b = normalizeTemplateRefs(from.title, renamedIds);
      else if (key === "workspace" && isPlainObject(b) && renamedIds.size > 0) {
        b = {
          ...b,
          repo: normalizeTemplateRefs(typeof b.repo === "string" ? b.repo : undefined, renamedIds),
          ref: normalizeTemplateRefs(typeof b.ref === "string" ? b.ref : undefined, renamedIds),
        };
      } else if (key === "concurrency" && isPlainObject(b) && renamedIds.size > 0) {
        b = {
          ...b,
          key: normalizeTemplateRefs(typeof b.key === "string" ? b.key : undefined, renamedIds),
        };
      }
      if (!deepEqual(b, a)) {
        diffs.push({ field: key, before: b, after: a });
      }
    }

    for (const r of remainingRemoved) {
      diffs.push({ step: r.step.id, field: "step", before: r.step.id, after: undefined });
    }
    for (const a of remainingAdded) {
      diffs.push({ step: a.step.id, field: "step", before: undefined, after: a.step.id });
    }

    const movedPairs = findMovedPairs(matchedPairs);
    for (const pair of matchedPairs) {
      if (movedPairs.has(pair)) {
        diffs.push({
          step: pair.after.step.id,
          field: "position",
          before: describePlace(from, pair.before),
          after: describePlace(to, pair.after),
        });
      }
      if (!pair.exactRename) {
        const normalizedBefore = normalizeStepRefs(pair.before.step, renamedIds);
        diffObjects(
          normalizedBefore as Record<string, unknown>,
          pair.after.step as Record<string, unknown>,
          "",
          pair.after.step.id,
          diffs,
        );
      }
    }

    // Group-level settings for groups present in both pipelines.
    const fromGroups = new Map(from.steps.filter(isGroup).map((g) => [g.id, g]));
    for (const item of to.steps) {
      if (!isGroup(item)) continue;
      const oldGroup = fromGroups.get(item.id);
      if (!oldGroup) continue;
      const oldWhen = normalizeConditionRefs(oldGroup.when, renamedIds);
      if (!deepEqual(oldWhen, item.when)) {
        diffs.push({ step: item.id, field: "when", before: oldGroup.when, after: item.when });
      }
      const oldFix = oldGroup.fix?.prompt
        ? { ...oldGroup.fix, prompt: normalizeTemplateRefs(oldGroup.fix.prompt, renamedIds) }
        : oldGroup.fix;
      if (!deepEqual(oldFix, item.fix)) {
        diffs.push({ step: item.id, field: "fix", before: oldGroup.fix, after: item.fix });
      }
      if (!deepEqual(oldGroup.fail_fast, item.fail_fast)) {
        diffs.push({
          step: item.id,
          field: "fail_fast",
          before: oldGroup.fail_fast,
          after: item.fail_fast,
        });
      }
    }

    return diffs;
  },
};
