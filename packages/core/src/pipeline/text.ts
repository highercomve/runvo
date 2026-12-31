import {
  Document,
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  type Node,
  parseDocument,
  Scalar,
  type YAMLMap,
} from "yaml";
import type { z } from "zod";
import {
  type AgentStep,
  type Compiled,
  type Condition,
  type Group,
  ok,
  type Pipeline,
  type PipelineText,
  type Problem,
  pipeline as pipelineSchema,
  type Result,
  refuse,
  type SavedAgentDefinition,
  type Step,
  type StepName,
  savedAgentFields,
  type Value,
} from "../types";
import { envFits, MAX_RUN_BYTES, parseDuration, utf8Length } from "./duration";
import { deepEqual } from "./edit";
import { explain } from "./explain";
import { extractRefs, fillKnown, fillTemplate, matchesCondition, parseRef, type Ref } from "./expr";

import { expandFixes } from "./fix";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const APPROVAL_FIELDS = new Set(["answer", "comment", "by", "at"]);
const MAX_ALIAS_COUNT = 100;

type Locate = (path: (string | number)[]) => { step?: string; field?: string; line?: number };

type CheckContext = {
  locate: Locate;
  declaredInputs: Record<string, unknown>;
  earlierSteps: Set<StepName>;
  allSteps: Map<StepName, Step>;
  groupMembers: Set<StepName>;
  allGroupIds: Set<StepName>;
  problems: Problem[];
  draft?: boolean;
};

function createLocator(raw: unknown, doc?: Document, lineCounter?: LineCounter): Locate {
  const root = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
  const stepsArr = Array.isArray(root?.steps) ? (root.steps as unknown[]) : undefined;

  return (path) => {
    let step: string | undefined;
    let field: string | undefined;

    if (path[0] === "steps" && typeof path[1] === "number" && stepsArr) {
      const item = stepsArr[path[1]] as Record<string, unknown> | undefined;
      if (path[2] === "parallel" && typeof path[3] === "number" && Array.isArray(item?.parallel)) {
        const sub = item.parallel[path[3]] as Record<string, unknown> | undefined;
        step =
          typeof sub?.id === "string" ? sub.id : typeof item?.id === "string" ? item.id : undefined;
        field = path.slice(4).join(".") || undefined;
      } else {
        step = typeof item?.id === "string" ? item.id : undefined;
        field = path.slice(2).join(".") || undefined;
      }
    } else if (path.length > 0) {
      field = path.join(".");
    }

    let line: number | undefined;
    if (doc && lineCounter) {
      const offset = findNodeAtPath(doc, path)?.range?.[0];
      if (offset !== undefined) line = lineCounter.linePos(offset).line;
    }

    return {
      ...(step !== undefined && { step }),
      ...(field !== undefined && { field }),
      ...(line !== undefined && { line }),
    };
  };
}

function findNodeAtPath(doc: Document, path: (string | number)[]): Node | undefined {
  let current: unknown = doc.contents;
  let lastValid: Node | undefined = doc.contents ?? undefined;
  for (const segment of path) {
    if (isMap(current)) {
      const pair = current.items.find((p) => isScalar(p.key) && p.key.value === segment);
      if (!pair) return lastValid;
      current = pair.value ?? pair.key;
      if (isPair(pair) && pair.value && typeof pair.value === "object") {
        lastValid = pair.value as Node;
      } else if (isScalar(pair.key)) {
        lastValid = pair.key;
      }
    } else if (isSeq(current) && typeof segment === "number") {
      const item = current.items[segment];
      if (!item) return lastValid;
      current = item;
      lastValid = item as Node;
    } else {
      return lastValid;
    }
  }
  return lastValid;
}

function checkJsonSafe(value: unknown, ancestors: Set<object> = new Set()): string | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? undefined
      : "Value must be a finite number (NaN and Infinity aren't allowed)";
  }
  if (typeof value !== "object") {
    return "Value can't be stored as JSON";
  }
  if (ancestors.has(value)) {
    return "YAML anchors can't refer to themselves";
  }
  if (Array.isArray(value)) {
    ancestors.add(value);
    for (const item of value) {
      const err = checkJsonSafe(item, ancestors);
      if (err) return err;
    }
    ancestors.delete(value);
    return undefined;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    return "Value can't be stored as JSON";
  }
  ancestors.add(value);
  for (const v of Object.values(value as Record<string, unknown>)) {
    if (v === undefined) continue;
    const err = checkJsonSafe(v, ancestors);
    if (err) return err;
  }
  ancestors.delete(value);
  return undefined;
}

function problemsAt(error: z.ZodError, locate: ReturnType<typeof createLocator>): Problem[] {
  return explain(error.issues).map(({ text, path }) => ({
    code: "invalid",
    text,
    at: locate(path.map((part) => (typeof part === "number" ? part : String(part)))),
  }));
}

function checkRefs(
  ctx: CheckContext,
  refs: Ref[],
  at: Problem["at"],
  checkOutputField: boolean,
): void {
  for (const ref of refs) {
    if (ref.kind === "input") {
      if (!Object.hasOwn(ctx.declaredInputs, ref.name)) {
        ctx.problems.push({
          code: "invalid",
          text: `Unknown input "${ref.name}"`,
          ...(at && { at }),
        });
      }
      continue;
    }
    if (ctx.allGroupIds.has(ref.step)) {
      ctx.problems.push({
        code: "invalid",
        text: `"${ref.step}" is a parallel group, not a step`,
        ...(at && { at }),
      });
      continue;
    }
    if (!ctx.allSteps.has(ref.step)) {
      ctx.problems.push({ code: "invalid", text: `Unknown step "${ref.step}"`, ...(at && { at }) });
      continue;
    }
    if (ctx.groupMembers.has(ref.step)) {
      ctx.problems.push({
        code: "invalid",
        text: `Can't refer to "${ref.step}" in the same parallel group`,
        ...(at && { at }),
      });
      continue;
    }
    if (!ctx.earlierSteps.has(ref.step)) {
      ctx.problems.push({
        code: "invalid",
        text: `Step "${ref.step}" isn't finished yet at this point`,
        ...(at && { at }),
      });
      continue;
    }
    const referenced = ctx.allSteps.get(ref.step);
    if (ref.kind === "output" && referenced?.type === "script" && referenced.reuse) {
      ctx.problems.push({
        code: "invalid",
        text: `Step "${ref.step}" uses reuse and cannot provide output.`,
        at,
      });
    }
    if (checkOutputField && ref.kind === "output" && ref.path.length > 0) {
      const target = ctx.allSteps.get(ref.step);
      const topField = ref.path[0] ?? "";
      if (target?.type === "agent") {
        // Steps with `use` reference a saved agent whose schema isn't available here.
        if (target.output_schema) {
          const required = Array.isArray(target.output_schema.required)
            ? (target.output_schema.required as unknown[])
            : [];
          if (!required.includes(topField)) {
            ctx.problems.push({
              code: "invalid",
              text: `Field "${topField}" isn't required by "${ref.step}" output_schema`,
              ...(at && { at }),
            });
          }
        } else if ((target.agent || target.pick_from) && !target.use) {
          ctx.problems.push({
            code: "invalid",
            text: `Agent step "${ref.step}" has no output_schema, so it promises no field "${topField}"`,
            ...(at && { at }),
          });
        }
      } else if (target?.type === "approval" && !APPROVAL_FIELDS.has(topField)) {
        ctx.problems.push({
          code: "invalid",
          text: `Approval step "${ref.step}" has no field "${topField}". Use answer, comment, by or at`,
          ...(at && { at }),
        });
      }
    }
  }
}

function checkTemplate(ctx: CheckContext, text: string, path: (string | number)[]): void {
  const at = ctx.locate(path);
  const extracted = extractRefs(text);
  if (!extracted.ok) {
    for (const p of extracted.problems) ctx.problems.push({ ...p, at });
    return;
  }
  checkRefs(ctx, extracted.value, at, false);
}

function checkTitle(ctx: CheckContext, title: string): void {
  checkTemplate(ctx, title, ["title"]);
  const refs = extractRefs(title);
  if (refs.ok && refs.value.some(({ kind }) => kind === "status"))
    ctx.problems.push({
      code: "invalid",
      text: "A title can use inputs and the output of steps, not their status",
      at: ctx.locate(["title"]),
    });
}

function checkCondition(ctx: CheckContext, when: Condition, path: (string | number)[]): void {
  for (const rawRef of Object.keys(when)) {
    const at = ctx.locate([...path, rawRef]);
    const parsed = parseRef(rawRef);
    if (!parsed.ok) {
      for (const p of parsed.problems) ctx.problems.push({ ...p, at });
      continue;
    }
    const ref = parsed.value;
    if (ref.kind === "output" && ref.path.length === 0) {
      ctx.problems.push({
        code: "invalid",
        text: `Condition "${rawRef}" must name a field of output`,
        at,
      });
      continue;
    }
    checkRefs(ctx, [ref], at, true);
  }
}

function checkTimeout(ctx: CheckContext, raw: string | undefined, path: (string | number)[]): void {
  if (raw !== undefined && parseDuration(raw) === undefined) {
    ctx.problems.push({
      code: "invalid",
      text: `Invalid timeout "${raw}". Use a duration up to 365d like "30s", "5m", "2h" or "7d"`,
      at: ctx.locate(path),
    });
  }
}

function checkEnv(
  ctx: CheckContext,
  env: Record<string, string> | undefined,
  basePath: (string | number)[],
): void {
  if (!env) return;
  for (const [key, val] of Object.entries(env)) {
    if (!ENV_NAME.test(key)) {
      ctx.problems.push({
        code: "invalid",
        text: `Invalid environment variable name "${key}"`,
        at: ctx.locate([...basePath, "env", key]),
      });
    }
    checkTemplate(ctx, val, [...basePath, "env", key]);
  }
  const fits = envFits(env);
  if (!fits.ok) {
    for (const p of fits.problems) {
      const subPath = p.at?.field ? p.at.field.split(".") : ["env"];
      ctx.problems.push({ ...p, at: ctx.locate([...basePath, ...subPath]) });
    }
  }
}

function checkPick(
  ctx: CheckContext,
  step: Pick<
    AgentStep,
    "other_maker_than" | "pick_from" | "on_limit" | "agent" | "model" | "effort" | "use"
  >,
  path: (string | number)[],
) {
  if (
    step.pick_from !== undefined &&
    (step.agent !== undefined ||
      step.model !== undefined ||
      step.effort !== undefined ||
      step.use !== undefined)
  ) {
    ctx.problems.push({
      code: "invalid",
      text: "Use pick_from by itself, or choose an agent or saved agent.",
      at: ctx.locate([...path, "pick_from"]),
    });
  }
  if (step.on_limit !== undefined && !Array.isArray(step.pick_from)) {
    ctx.problems.push({
      code: "invalid",
      text: "Use on_limit with this step’s own model levels.",
      at: ctx.locate([...path, "on_limit"]),
    });
  }
  if (step.other_maker_than && !ctx.earlierSteps.has(step.other_maker_than)) {
    ctx.problems.push({
      code: "invalid",
      text: `"${step.other_maker_than}" must be an earlier step.`,
      at: ctx.locate([...path, "other_maker_than"]),
    });
  }
  if (step.other_maker_than && !step.pick_from && !step.use) {
    ctx.problems.push({
      code: "invalid",
      text: "Use other_maker_than with a model list.",
      at: ctx.locate([...path, "other_maker_than"]),
    });
  }
}

function checkStep(
  ctx: CheckContext,
  s: Step,
  basePath: (string | number)[],
  inGroup: boolean,
): void {
  if (s.when) checkCondition(ctx, s.when, [...basePath, "when"]);

  if (s.type !== "approval" && s.publish !== undefined && !inGroup) {
    ctx.problems.push({
      code: "invalid",
      text: '"publish" is only allowed on a step inside a parallel group',
      at: ctx.locate([...basePath, "publish"]),
    });
  }
  if (s.type !== "approval" && s.publish && s.workspace === "read_only") {
    ctx.problems.push({
      code: "invalid",
      text: 'A step with "workspace: read_only" cannot publish a workspace',
      at: ctx.locate([...basePath, "publish"]),
    });
  }

  if (s.type === "script") {
    if (s.reuse) {
      const invalid = (text: string) =>
        ctx.problems.push({ code: "invalid", text, at: ctx.locate([...basePath, "reuse"]) });
      if (s.secrets?.length || s.tools?.length)
        invalid("A step with reuse cannot use secrets or tool logins.");
      if (s.workspace) invalid("A step with reuse needs a writable workspace.");
    }
    if (s.fix) checkPick(ctx, s.fix, [...basePath, "fix"]);
    if (s.fix?.prompt) checkTemplate(ctx, s.fix.prompt, [...basePath, "fix", "prompt"]);
    if (s.run.includes("${{")) {
      ctx.problems.push({
        code: "invalid",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: refers to pipeline YAML syntax
        text: "${{ }} is not allowed inside run. Pass values through env instead",
        at: ctx.locate([...basePath, "run"]),
      });
    }
    if (utf8Length(s.run) > MAX_RUN_BYTES) {
      ctx.problems.push({
        code: "invalid",
        text: "Script run is larger than 100 KB",
        at: ctx.locate([...basePath, "run"]),
      });
    }
    checkTimeout(ctx, s.timeout, [...basePath, "timeout"]);
    checkEnv(ctx, s.env, basePath);
    return;
  }

  if (s.type === "agent") {
    checkPick(ctx, s, basePath);
    if (!ctx.draft && !s.agent && !s.use && !s.pick_from) {
      ctx.problems.push({
        code: "invalid",
        text: "Choose an agent, a saved agent or pick_from",
        at: ctx.locate(basePath),
      });
    }
    if (s.use !== undefined) {
      for (const field of savedAgentFields) {
        if (field !== "pick_from" && s[field] !== undefined)
          ctx.problems.push({
            code: "invalid",
            text: `Agent step can't specify both ${field} and use`,
            at: ctx.locate([...basePath, "use"]),
          });
      }
    } else if (!s.prompt) {
      ctx.problems.push({
        code: "invalid",
        text: '"prompt" is missing',
        at: ctx.locate([...basePath, "prompt"]),
      });
    }
    if (s.prompt) checkTemplate(ctx, s.prompt, [...basePath, "prompt"]);
    checkTimeout(ctx, s.timeout, [...basePath, "timeout"]);
    checkTimeout(ctx, s.interaction?.timeout, [...basePath, "interaction", "timeout"]);
    checkEnv(ctx, s.env, basePath);
    return;
  }

  checkTemplate(ctx, s.message, [...basePath, "message"]);
  checkTimeout(ctx, s.interaction?.timeout, [...basePath, "interaction", "timeout"]);
  if (s.interaction?.on_timeout === "continue") {
    ctx.problems.push({
      code: "invalid",
      text: 'on_timeout "continue" is not allowed on an approval step',
      at: ctx.locate([...basePath, "interaction", "on_timeout"]),
    });
  }
  s.show?.forEach((entry, i) => {
    const at = ctx.locate([...basePath, "show", i]);
    const parsed = parseRef(entry);
    if (!parsed.ok) {
      for (const p of parsed.problems) ctx.problems.push({ ...p, at });
      return;
    }
    checkRefs(ctx, [parsed.value], at, false);
  });
}

function isGroup(item: Step | Group): item is Group {
  return "parallel" in item;
}

function validateAndCompile(data: Pipeline, locate: Locate, draft?: boolean): Result<Compiled> {
  const problems: Problem[] = [];
  const declaredInputs: Record<string, unknown> = data.inputs ?? {};

  if (data.inputs) {
    for (const [name, rule] of Object.entries(data.inputs)) {
      if (rule.default !== undefined && typeof rule.default !== rule.type) {
        problems.push({
          code: "invalid",
          text: `Default for input "${name}" must be a ${rule.type}`,
          at: locate(["inputs", name, "default"]),
        });
      }
    }
  }

  const seenIds = new Set<StepName>();
  const allSteps = new Map<StepName, Step>();
  const allGroupIds = new Set<StepName>();
  const stepPaths = new Map<string, (string | number)[]>();
  const compiledSteps: Compiled["steps"] = [];
  let prevLayer: StepName[] = [];

  data.steps.forEach((item, i) => {
    stepPaths.set(item.id, ["steps", i]);
    if (seenIds.has(item.id)) {
      problems.push({
        code: "invalid",
        text: `Duplicate id "${item.id}"`,
        at: locate(["steps", i, "id"]),
      });
    } else {
      seenIds.add(item.id);
    }
    if (isGroup(item)) {
      allGroupIds.add(item.id);
      item.parallel.forEach((sub, j) => {
        stepPaths.set(sub.id, ["steps", i, "parallel", j]);
        if (seenIds.has(sub.id)) {
          problems.push({
            code: "invalid",
            text: `Duplicate id "${sub.id}"`,
            at: locate(["steps", i, "parallel", j, "id"]),
          });
        } else {
          seenIds.add(sub.id);
        }
        allSteps.set(sub.id, sub);
        compiledSteps.push({ step: sub, after: prevLayer, group: item.id });
      });
      prevLayer = item.parallel.map(({ id }) => id);
    } else {
      allSteps.set(item.id, item);
      compiledSteps.push({ step: item, after: prevLayer });
      prevLayer = [item.id];
    }
  });

  const expanded = expandFixes({ pipeline: data, steps: compiledSteps }, draft);
  const repairSteps = new Map<string, StepName[]>();
  if (expanded.ok) {
    for (const { step, repair } of expanded.value.steps) {
      if (!repair) continue;
      allSteps.set(step.id, step);
      const repairs = repairSteps.get(repair.of) ?? [];
      repairs.push(step.id);
      repairSteps.set(repair.of, repairs);
    }
  }

  const emptySet = new Set<StepName>();
  const topCtx: CheckContext = {
    locate,
    declaredInputs,
    earlierSteps: emptySet,
    allSteps,
    groupMembers: emptySet,
    allGroupIds,
    problems,
    draft,
  };
  if (data.workspace) {
    checkTemplate(topCtx, data.workspace.repo, ["workspace", "repo"]);
    checkTemplate(topCtx, data.workspace.ref, ["workspace", "ref"]);
  }
  if (data.concurrency) {
    checkTemplate(topCtx, data.concurrency.key, ["concurrency", "key"]);
  }

  const earlierSteps = new Set<StepName>();
  const finished = (id: StepName) => {
    earlierSteps.add(id);
    for (const repair of repairSteps.get(id) ?? []) earlierSteps.add(repair);
  };
  data.steps.forEach((item, i) => {
    if (isGroup(item)) {
      const members = new Set<StepName>(item.parallel.map((s) => s.id));
      const groupCtx: CheckContext = {
        locate,
        declaredInputs,
        earlierSteps,
        allSteps,
        groupMembers: members,
        allGroupIds,
        problems,
        draft,
      };
      if (item.when) checkCondition(groupCtx, item.when, ["steps", i, "when"]);
      if (item.fix) checkPick(groupCtx, item.fix, ["steps", i, "fix"]);
      if (item.fix?.prompt) checkTemplate(groupCtx, item.fix.prompt, ["steps", i, "fix", "prompt"]);

      let publishCount = 0;
      item.parallel.forEach((sub, j) => {
        if (sub.type !== "approval" && sub.publish === true) {
          publishCount += 1;
          if (publishCount > 1) {
            problems.push({
              code: "invalid",
              text: `Only one step in group "${item.id}" may set publish: true`,
              at: locate(["steps", i, "parallel", j, "publish"]),
            });
          }
        }
        checkStep(groupCtx, sub, ["steps", i, "parallel", j], true);
      });
      for (const m of members) finished(m);
      for (const repair of repairSteps.get(item.id) ?? []) earlierSteps.add(repair);
    } else {
      const stepCtx: CheckContext = {
        locate,
        declaredInputs,
        earlierSteps,
        allSteps,
        groupMembers: emptySet,
        allGroupIds,
        problems,
        draft,
      };
      checkStep(stepCtx, item, ["steps", i], false);
      finished(item.id);
    }
  });
  if (data.title !== undefined) checkTitle({ ...topCtx, earlierSteps }, data.title);

  if (problems.length > 0) return { ok: false, problems };
  if (expanded.ok) return expanded;
  return {
    ok: false,
    problems: expanded.problems.map((problem) => {
      const path = problem.at?.step && stepPaths.get(problem.at.step);
      return path
        ? { ...problem, at: locate([...path, ...(problem.at?.field?.split(".") ?? [])]) }
        : problem;
    }),
  };
}

function collectCommentsFromDoc(doc: Document): string[] {
  const comments: string[] = [];
  const add = (c?: string | null) => {
    if (!c) return;
    for (const line of c.split("\n")) {
      const trimmed = line.trim();
      if (trimmed) comments.push(trimmed);
    }
  };
  add(doc.commentBefore);
  add(doc.comment);
  const visit = (node: unknown) => {
    if (isMap(node)) {
      add(node.commentBefore);
      add(node.comment);
      for (const pair of node.items) {
        visit(pair.key);
        visit(pair.value);
      }
    } else if (isSeq(node)) {
      add(node.commentBefore);
      add(node.comment);
      for (const item of node.items) visit(item);
    } else if (isScalar(node) || isAlias(node)) {
      add(node.commentBefore);
      add(node.comment);
    }
  };
  visit(doc.contents);
  return comments;
}

function plainValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(plainValue);
  if (typeof v === "object" && v !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (val !== undefined) out[k] = plainValue(val);
    }
    return out;
  }
  return v;
}

/**
 * A new key with the value and the place of one that is gone is the same one renamed, so it keeps
 * its place and comments.
 */
function renameKeys(
  doc: Document,
  existing: YAMLMap,
  next: Record<string, unknown>,
  keys: string[],
) {
  if (existing.items.length !== keys.length) return;
  const old = new Set(existing.items.map(({ key }) => (isScalar(key) ? key.value : undefined)));
  for (const [i, { key, value }] of existing.items.entries()) {
    const to = keys[i];
    if (
      to === undefined ||
      old.has(to) ||
      !isScalar(key) ||
      typeof key.value !== "string" ||
      keys.includes(key.value)
    )
      continue;
    if (
      deepEqual(
        isNode(value) ? value.toJS(doc, { maxAliasCount: MAX_ALIAS_COUNT }) : value,
        next[to],
      )
    )
      key.value = to;
  }
}

function updateNodeInPlace(doc: Document, existing: unknown, next: unknown): Node {
  if (isAlias(existing)) {
    const node = doc.createNode(next);
    node.commentBefore = existing.commentBefore;
    node.comment = existing.comment;
    node.spaceBefore = existing.spaceBefore;
    return node;
  }
  if (next === null || typeof next !== "object") {
    if (isScalar(existing)) {
      if (!Object.is(existing.value, next)) existing.value = next;
      return existing;
    }
    return doc.createNode(next);
  }

  if (Array.isArray(next)) {
    if (isSeq(existing)) {
      const isStepSeq = next.every(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          "id" in item &&
          typeof (item as { id: unknown }).id === "string",
      );
      const oldById = new Map<string, Node>();
      let firstOldId: string | undefined;
      if (isStepSeq) {
        existing.items.forEach((oldItem, idx) => {
          if (isMap(oldItem)) {
            const idVal = oldItem.get("id");
            if (typeof idVal === "string") {
              if (idx === 0) firstOldId = idVal;
              oldById.set(idVal, oldItem);
            }
          }
        });
      }

      // In yaml v2, a comment right above the first sequence item attaches to the seq node itself.
      if (isStepSeq && firstOldId !== undefined && existing.commentBefore) {
        const nextIds = new Set(next.map((item) => (item as { id: string }).id));
        if (!nextIds.has(firstOldId)) {
          existing.commentBefore = null;
        } else if ((next[0] as { id: string }).id !== firstOldId) {
          const movedNode = oldById.get(firstOldId);
          if (movedNode && !movedNode.commentBefore) {
            movedNode.commentBefore = existing.commentBefore;
          }
          existing.commentBefore = null;
        }
      }

      existing.items = next.map((item, idx) => {
        const match = isStepSeq ? oldById.get((item as { id: string }).id) : existing.items[idx];
        return updateNodeInPlace(doc, match, item);
      });
      return existing;
    }
    return doc.createNode(next);
  }

  const nextObj = next as Record<string, unknown>;
  const keys = Object.keys(nextObj).filter((k) => nextObj[k] !== undefined);
  const keySet = new Set(keys);

  if (isMap(existing)) {
    renameKeys(doc, existing, nextObj, keys);
    const kept = existing.items.filter(
      (pair) =>
        isScalar(pair.key) && typeof pair.key.value === "string" && keySet.has(pair.key.value),
    );
    const seen = new Set<string>();
    for (const pair of kept) {
      if (!isScalar(pair.key) || typeof pair.key.value !== "string") continue;
      const k = pair.key.value;
      seen.add(k);
      pair.value = updateNodeInPlace(doc, pair.value, nextObj[k]);
    }
    for (const k of keys) {
      if (seen.has(k)) continue;
      kept.push(doc.createPair(new Scalar(k), doc.createNode(nextObj[k])));
    }
    existing.items = kept;
    return existing;
  }

  return doc.createNode(nextObj);
}

export function withSavedAgent(
  step: AgentStep,
  { cli, instructions, ...fields }: SavedAgentDefinition,
): AgentStep {
  const { use: _use, ...local } = step;
  const prompt = [instructions, step.prompt].filter((part) => part?.trim()).join("\n\n");
  return { ...fields, ...local, agent: cli, prompt: prompt || undefined };
}

export const pipelineText: PipelineText = {
  read(yaml, options) {
    const lineCounter = new LineCounter();
    let doc: Document;
    try {
      doc = parseDocument(yaml, { lineCounter, keepSourceTokens: false });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not read YAML";
      return refuse("invalid", msg, { line: 1 });
    }

    if (doc.errors.length > 0) {
      return {
        ok: false,
        problems: doc.errors.map((err) => {
          const line = err.linePos?.[0]?.line;
          return {
            code: "invalid",
            text: err.message,
            ...(line !== undefined && { at: { line } }),
          };
        }),
      };
    }

    let raw: unknown;
    try {
      raw = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid YAML alias or anchor";
      const lineMatch = /line (\d+)/i.exec(msg);
      const line = lineMatch ? Number(lineMatch[1]) : undefined;
      return refuse("invalid", msg, line !== undefined ? { line } : undefined);
    }

    const unsafeReason = checkJsonSafe(raw);
    if (unsafeReason) {
      return refuse("invalid", unsafeReason);
    }

    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return refuse("invalid", "Pipeline YAML must be a mapping at the top level", { line: 1 });
    }

    const locate = createLocator(raw, doc, lineCounter);
    const parsed = pipelineSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        problems: problemsAt(parsed.error, locate),
      };
    }

    const compiled = validateAndCompile(parsed.data, locate, options?.draft);
    if (!compiled.ok) return compiled;
    return ok(parsed.data);
  },

  write(data, previous) {
    const clean = plainValue(data) as Record<string, unknown>;
    if (!previous) {
      return { yaml: new Document(clean).toString({ lineWidth: 120 }), lostComments: [] };
    }

    const fallbackYaml = () => {
      const lostComments = previous
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("#"))
        .map((line) => line.slice(1).trim())
        .filter(Boolean);
      return { yaml: new Document(clean).toString({ lineWidth: 120 }), lostComments };
    };

    let prevDoc: Document;
    try {
      prevDoc = parseDocument(previous);
    } catch {
      return fallbackYaml();
    }

    if (prevDoc.errors.length > 0) {
      return fallbackYaml();
    }

    try {
      if (deepEqual(prevDoc.toJS({ maxAliasCount: MAX_ALIAS_COUNT }), clean)) {
        return { yaml: previous, lostComments: [] };
      }
    } catch {
      return fallbackYaml();
    }

    const before = collectCommentsFromDoc(prevDoc);
    const updatedRoot = updateNodeInPlace(prevDoc, prevDoc.contents, clean);
    const outDoc = new Document();
    outDoc.commentBefore = prevDoc.commentBefore;
    outDoc.comment = prevDoc.comment;
    outDoc.contents = updatedRoot;
    const after = collectCommentsFromDoc(outDoc);
    const afterCounts = new Map<string, number>();
    for (const c of after) afterCounts.set(c, (afterCounts.get(c) ?? 0) + 1);
    const lostComments: string[] = [];
    for (const c of before) {
      const left = afterCounts.get(c) ?? 0;
      if (left > 0) afterCounts.set(c, left - 1);
      else lostComments.push(c);
    }

    return { yaml: outDoc.toString({ lineWidth: 120 }), lostComments };
  },

  compile(data) {
    const locate = createLocator(data);
    const parsed = pipelineSchema.safeParse(data);
    if (!parsed.success) {
      return {
        ok: false,
        problems: problemsAt(parsed.error, locate),
      };
    }

    return validateAndCompile(parsed.data, locate);
  },

  inputs(data, given) {
    const rules = data.inputs ?? {};
    const problems: Problem[] = [];
    const resolved: Record<string, Value> = {};

    for (const name of Object.keys(given)) {
      if (!Object.hasOwn(rules, name)) {
        problems.push({
          code: "invalid",
          text: `Unknown input "${name}"`,
          at: { field: `inputs.${name}` },
        });
      }
    }

    for (const [name, rule] of Object.entries(rules)) {
      if (Object.hasOwn(given, name)) {
        const val = given[name];
        if (val === undefined || typeof val !== rule.type) {
          problems.push({
            code: "invalid",
            text: `Input "${name}" must be a ${rule.type}`,
            at: { field: `inputs.${name}` },
          });
        } else {
          resolved[name] = val;
        }
      } else if (rule.default !== undefined) {
        if (typeof rule.default !== rule.type) {
          problems.push({
            code: "invalid",
            text: `Default for input "${name}" must be a ${rule.type}`,
            at: { field: `inputs.${name}` },
          });
        } else {
          resolved[name] = rule.default;
        }
      } else if (rule.required) {
        problems.push({
          code: "invalid",
          text: `Input "${name}" is required`,
          at: { field: `inputs.${name}` },
        });
      }
    }

    return problems.length > 0 ? { ok: false, problems } : ok(resolved);
  },

  fill: fillTemplate,
  fillKnown,
  matches: matchesCondition,
};
