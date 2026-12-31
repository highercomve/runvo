import {
  type Condition,
  type Known,
  ok,
  type Problem,
  type Result,
  refuse,
  type Value,
} from "../types";

export type Ref =
  | { kind: "input"; name: string }
  | { kind: "status"; step: string; rounds?: string[] }
  | { kind: "output"; step: string; path: string[]; rounds?: string[] };

const IDENT = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;
const STEP_ID = /^[a-z][a-z0-9_-]{0,39}$/;

/**
 * Parses a lookup reference such as `inputs.repo`, `steps.build.status`, or
 * `steps.review.output.verdict`.
 */
export function parseRef(raw: string, compiled = false): Result<Ref> {
  const expr = raw.trim();
  if (!expr) return refuse("invalid", "Empty expression");

  const parts = expr.split(".");
  const root = parts[0];

  if (root === "inputs") {
    const name = parts[1];
    if (parts.length !== 2 || !name || !IDENT.test(name)) {
      return refuse("invalid", `Invalid input reference "${expr}"`);
    }
    return ok({ kind: "input", name });
  }

  if (root === "steps") {
    const [step, ...rounds] = (parts[1] ?? "").split("|");
    const prop = parts[2];
    if (
      !step ||
      !STEP_ID.test(step) ||
      (rounds.length > 0 && (!compiled || rounds.some((id) => !STEP_ID.test(id)))) ||
      !prop
    ) {
      return refuse("invalid", `Invalid step reference "${expr}"`);
    }
    if (prop === "status") {
      if (parts.length !== 3) return refuse("invalid", `Invalid step status reference "${expr}"`);
      return ok({ kind: "status", step, ...(rounds.length && { rounds }) });
    }
    if (prop === "output") {
      const path = parts.slice(3);
      if (path.some((segment) => !segment || !IDENT.test(segment))) {
        return refuse("invalid", `Invalid step output reference "${expr}"`);
      }
      return ok({ kind: "output", step, path, ...(rounds.length && { rounds }) });
    }
    return refuse(
      "invalid",
      `Unknown step property "${prop}" in "${expr}". Use "output" or "status"`,
    );
  }

  if (root === "event" || root === "trigger") {
    return refuse(
      "invalid",
      `Pipelines read "inputs", not "${expr}". Map the trigger event to an input`,
    );
  }

  return refuse(
    "invalid",
    `Unknown reference "${expr}". Only "inputs.<name>" and "steps.<id>.output" or "steps.<id>.status" are allowed`,
  );
}

export type ExprToken =
  { kind: "text"; value: string } | { kind: "expr"; raw: string; start: number };

/** Splits a string into literal text and `${{ ... }}` expressions. Reports unclosed tags. */
export function scanTemplate(text: string): Result<ExprToken[]> {
  const tokens: ExprToken[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf("${{", cursor);
    if (open === -1) {
      tokens.push({ kind: "text", value: text.slice(cursor) });
      break;
    }
    if (open > cursor) tokens.push({ kind: "text", value: text.slice(cursor, open) });
    const close = text.indexOf("}}", open + 3);
    if (close === -1) {
      return refuse("invalid", "Unclosed ${{ expression");
    }
    tokens.push({ kind: "expr", raw: text.slice(open + 3, close), start: open });
    cursor = close + 2;
  }
  return ok(tokens);
}

/** Extracts all parsed references from a `${{ }}` template string. */
export function extractRefs(text: string): Result<Ref[]> {
  const scanned = scanTemplate(text);
  if (!scanned.ok) return scanned;
  const refs: Ref[] = [];
  const problems: Problem[] = [];
  for (const token of scanned.value) {
    if (token.kind !== "expr") continue;
    const parsed = parseRef(token.raw);
    if (parsed.ok) refs.push(parsed.value);
    else problems.push(...parsed.problems);
  }
  return problems.length > 0 ? { ok: false, problems } : ok(refs);
}

export function readJsonObject(raw: string): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

export function readPath(
  obj: Record<string, unknown>,
  path: string[],
): { found: true; value: unknown } | { found: false } {
  let current: unknown = obj;
  for (const segment of path) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) {
      return { found: false };
    }
    const record = current as Record<string, unknown>;
    if (!Object.hasOwn(record, segment) || record[segment] === undefined) {
      return { found: false };
    }
    current = record[segment];
  }
  return { found: true, value: current };
}

function formatValue(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return JSON.stringify(val);
}

function stepValue(ref: Exclude<Ref, { kind: "input" }>, known: Known) {
  for (const round of ref.rounds?.toReversed() ?? []) {
    const value = Object.hasOwn(known.steps, round) ? known.steps[round] : undefined;
    if (value && value.status !== "skipped") return value;
  }
  return Object.hasOwn(known.steps, ref.step) ? known.steps[ref.step] : undefined;
}

function failedCheck(history: string, known: Known) {
  const [step = "", ...rounds] = history.split("|");
  return stepValue({ kind: "status", step, rounds }, known)?.status === "failed";
}

function refValue(ref: Ref, known: Known): Result<string> {
  // Optional inputs not given resolve to empty text.
  if (ref.kind === "input")
    return ok(Object.hasOwn(known.inputs, ref.name) ? String(known.inputs[ref.name]) : "");
  const st = stepValue(ref, known);
  if (!st) return refuse("invalid", `Unknown step "${ref.step}"`);
  if (ref.kind === "status") return ok(st.status);
  // Every output of a step whose status isn't `succeeded` is empty text.
  if (st.status !== "succeeded") return ok("");
  if (ref.path.length === 0) return ok(st.output);
  const obj = readJsonObject(st.output);
  const hit = obj && readPath(obj, ref.path);
  return ok(hit?.found ? formatValue(hit.value) : "");
}

/**
 * Replaces every `${{ }}` expression in `text` using `known`. `empty` stands where a value is
 * missing or empty.
 */
export function fillTemplate(text: string, known: Known, empty = ""): Result<string> {
  const scanned = scanTemplate(text);
  if (!scanned.ok) return scanned;
  let out = "";
  const problems: Problem[] = [];
  for (const token of scanned.value) {
    if (token.kind === "text") {
      out += token.value;
      continue;
    }
    const parsed = parseRef(token.raw, true);
    const value = parsed.ok ? refValue(parsed.value, known) : parsed;
    if (value.ok) out += value.value || empty;
    else problems.push(...value.problems);
  }
  return problems.length > 0 ? { ok: false, problems } : ok(out);
}

function knownValue(raw: string, known: Known): string | undefined {
  const parsed = parseRef(raw, true);
  if (!parsed.ok || parsed.value.kind === "status") return undefined;
  const ref = parsed.value;
  if (ref.kind === "input")
    return Object.hasOwn(known.inputs, ref.name) ? String(known.inputs[ref.name]) : undefined;
  const step = stepValue(ref, known);
  if (step?.status !== "succeeded") return undefined;
  // A step that wrote no output has an empty one.
  if (ref.path.length === 0) return step.output || undefined;
  const fields = readJsonObject(step.output);
  const hit = fields && readPath(fields, ref.path);
  return hit?.found && hit.value !== null ? formatValue(hit.value) : undefined;
}

/**
 * Like `fillTemplate`, but only once every value is there. A step that failed or was skipped has
 * none.
 */
export function fillKnown(text: string, known: Known): string | undefined {
  const scanned = scanTemplate(text);
  if (!scanned.ok) return undefined;
  let out = "";
  for (const token of scanned.value) {
    const value = token.kind === "text" ? token.value : knownValue(token.raw, known);
    if (value === undefined) return undefined;
    out += value;
  }
  return out;
}

type Matcher = Value | Value[] | { not: Value };

function matchesValue(actual: unknown, matcher: Matcher): boolean {
  if (Array.isArray(matcher)) return matcher.some((item) => actual === item);
  if (typeof matcher === "object" && matcher !== null && "not" in matcher)
    return actual !== matcher.not;
  return actual === matcher;
}

/**
 * Evaluates every line of a `when` condition against `known` before returning `false`, so missing
 * fields are always reported.
 */
export function matchesCondition(when: Condition, known: Known): Result<boolean> {
  const problems: Problem[] = [];
  let matched = true;

  for (const [rawRef, matcher] of Object.entries(when)) {
    if (rawRef === "@failed" && Array.isArray(matcher)) {
      if (!matcher.some((name) => typeof name === "string" && failedCheck(name, known)))
        matched = false;
      continue;
    }
    const parsed = parseRef(rawRef, true);
    if (!parsed.ok) {
      problems.push({
        code: "invalid",
        text: parsed.problems[0]?.text ?? `Invalid condition "${rawRef}"`,
        at: { field: `when.${rawRef}` },
      });
      continue;
    }
    const ref = parsed.value;

    if (ref.kind === "input") {
      // Optional inputs not given compare as "".
      const val = Object.hasOwn(known.inputs, ref.name) ? known.inputs[ref.name] : "";
      if (!matchesValue(val, matcher)) matched = false;
      continue;
    }

    const st = stepValue(ref, known);
    if (!st) {
      problems.push({
        code: "invalid",
        text: `Step "${ref.step}" hasn't finished yet`,
        at: { field: `when.${rawRef}` },
      });
      continue;
    }

    if (ref.kind === "status") {
      if (!matchesValue(st.status, matcher)) matched = false;
      continue;
    }

    // Skipped, lost, or failed steps never match output field conditions (not even with `not`).
    if (st.status !== "succeeded") {
      matched = false;
      continue;
    }

    if (ref.path.length === 0) {
      if (!matchesValue(st.output, matcher)) matched = false;
      continue;
    }

    const obj = readJsonObject(st.output);
    const hit = obj ? readPath(obj, ref.path) : { found: false as const };
    if (!hit.found) {
      problems.push({
        code: "invalid",
        text: `Step "${ref.step}" succeeded but output has no field "${ref.path.join(".")}"`,
        at: { field: `when.${rawRef}` },
      });
      continue;
    }
    if (!matchesValue(hit.value, matcher)) matched = false;
  }

  return problems.length > 0 ? { ok: false, problems } : ok(matched);
}
