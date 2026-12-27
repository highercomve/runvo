import { type Condition, type Known, ok, type Problem, type Result, refuse, type Value } from "../types";

export type Ref = { kind: "input"; name: string } | { kind: "status"; step: string } | { kind: "output"; step: string; path: string[] };

const IDENT = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;
const STEP_ID = /^[a-z][a-z0-9_-]{0,39}$/;

/** Parses a lookup reference such as `inputs.repo`, `steps.build.status`, or `steps.review.output.verdict`. */
export function parseRef(raw: string): Result<Ref> {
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
    const step = parts[1];
    const prop = parts[2];
    if (!step || !STEP_ID.test(step) || !prop) {
      return refuse("invalid", `Invalid step reference "${expr}"`);
    }
    if (prop === "status") {
      if (parts.length !== 3) return refuse("invalid", `Invalid step status reference "${expr}"`);
      return ok({ kind: "status", step });
    }
    if (prop === "output") {
      const path = parts.slice(3);
      if (path.some((segment) => !segment || !IDENT.test(segment))) {
        return refuse("invalid", `Invalid step output reference "${expr}"`);
      }
      return ok({ kind: "output", step, path });
    }
    return refuse("invalid", `Unknown step property "${prop}" in "${expr}". Use "output" or "status"`);
  }

  if (root === "event" || root === "trigger") {
    return refuse("invalid", `Pipelines read "inputs", not "${expr}". Map the trigger event to an input`);
  }

  return refuse("invalid", `Unknown reference "${expr}". Only "inputs.<name>" and "steps.<id>.output" or "steps.<id>.status" are allowed`);
}

export type ExprToken = { kind: "text"; value: string } | { kind: "expr"; raw: string; start: number };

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

function readJsonObject(raw: string): Record<string, unknown> | undefined {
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

function readPath(obj: Record<string, unknown>, path: string[]): { found: true; value: unknown } | { found: false } {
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

/** Replaces every `${{ }}` expression in `text` using `known`. */
export function fillTemplate(text: string, known: Known): Result<string> {
  const scanned = scanTemplate(text);
  if (!scanned.ok) return scanned;
  let out = "";
  const problems: Problem[] = [];

  for (const token of scanned.value) {
    if (token.kind === "text") {
      out += token.value;
      continue;
    }
    const parsed = parseRef(token.raw);
    if (!parsed.ok) {
      problems.push(...parsed.problems);
      continue;
    }
    const ref = parsed.value;
    if (ref.kind === "input") {
      // Optional inputs not given resolve to empty text.
      if (Object.hasOwn(known.inputs, ref.name)) {
        out += String(known.inputs[ref.name]);
      }
      continue;
    }
    const st = Object.hasOwn(known.steps, ref.step) ? known.steps[ref.step] : undefined;
    if (!st) {
      problems.push({ code: "invalid", text: `Unknown step "${ref.step}"` });
      continue;
    }
    if (ref.kind === "status") {
      out += st.status;
      continue;
    }
    // Every output of a step whose status isn't `succeeded` is empty text.
    if (st.status !== "succeeded") {
      continue;
    }
    if (ref.path.length === 0) {
      out += st.output;
      continue;
    }
    const obj = readJsonObject(st.output);
    if (!obj) continue;
    const hit = readPath(obj, ref.path);
    if (hit.found) out += formatValue(hit.value);
  }

  return problems.length > 0 ? { ok: false, problems } : ok(out);
}

type Matcher = Value | Value[] | { not: Value };

function matchesValue(actual: unknown, matcher: Matcher): boolean {
  if (Array.isArray(matcher)) return matcher.some((item) => actual === item);
  if (typeof matcher === "object" && matcher !== null && "not" in matcher) return actual !== matcher.not;
  return actual === matcher;
}

/** Evaluates every line of a `when` condition against `known` before returning `false`, so missing fields are always reported. */
export function matchesCondition(when: Condition, known: Known): Result<boolean> {
  const problems: Problem[] = [];
  let matched = true;

  for (const [rawRef, matcher] of Object.entries(when)) {
    const parsed = parseRef(rawRef);
    if (!parsed.ok) {
      problems.push({ code: "invalid", text: parsed.problems[0]?.text ?? `Invalid condition "${rawRef}"`, at: { field: `when.${rawRef}` } });
      continue;
    }
    const ref = parsed.value;

    if (ref.kind === "input") {
      // Optional inputs not given compare as "".
      const val = Object.hasOwn(known.inputs, ref.name) ? known.inputs[ref.name] : "";
      if (!matchesValue(val, matcher)) matched = false;
      continue;
    }

    const st = Object.hasOwn(known.steps, ref.step) ? known.steps[ref.step] : undefined;
    if (!st) {
      problems.push({ code: "invalid", text: `Step "${ref.step}" hasn't finished yet`, at: { field: `when.${rawRef}` } });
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
