import {
  type Compiled,
  ok,
  type RepairChoice,
  type RunFacts,
  refuse,
  type Step,
  stepName,
} from "../types";
import { continuedOnError, ranInEpoch } from "./attempts";
import { fixReferences, fixRound, resultStep } from "./fix";

type Entry = Compiled["steps"][number];
type Item = Compiled["pipeline"]["steps"][number];
const members = (item: Item) => ("parallel" in item ? item.parallel : [item]);
const script = (step: Step) => step.type === "script";

function requiredHistory(entry: Entry | undefined, id: string) {
  const failed = entry?.step.when?.["@failed"];
  return Array.isArray(failed)
    ? failed.find(
        (history): history is string => typeof history === "string" && history.split("|")[0] === id,
      )
    : undefined;
}

export function repairPlan(facts: RunFacts, target: string | undefined, choice?: RepairChoice) {
  const { compiled } = facts;
  const { steps } = compiled;
  const items = compiled.pipeline.steps;
  const byId = new Map(steps.map((entry) => [entry.step.id, entry]));
  const latest = new Map(facts.attempts.map((attempt) => [attempt.step, attempt]));
  const entry = target && byId.get(target);
  const attempt = entry ? latest.get(entry.step.id) : undefined;
  if (!entry || entry.step.type !== "script" || attempt?.state !== "failed" || attempt.couldntCheck)
    return refuse("not_allowed", "Choose a failed script check.");
  if (facts.restartsExpired) return refuse("not_allowed", "The files for this run have expired.");
  if (
    facts.restart ||
    facts.restarting ||
    ["queued", "running", "waiting"].includes(facts.state) ||
    facts.attempts.some(({ quiet, publication }) => !quiet || publication)
  )
    return refuse("not_allowed", "Wait until the run is quiet.");

  const base = entry.recheck?.original ?? entry.fixResult ?? entry.step.id;
  const original = items.find(
    (item) => item.id === base || members(item).some(({ id }) => id === base),
  );
  if (!original) return refuse("not_allowed", "The original check is missing.");
  const previousChecks = members(original);
  const wholeGroup = "parallel" in original && previousChecks.every(script);
  const item = wholeGroup ? original : previousChecks.find(({ id }) => id === base);
  if (!item) return refuse("not_allowed", "The original check is missing.");
  const scope = item.id;
  const checks = members(item).filter(script);
  const checkIds = new Set(checks.map(({ id }) => id));
  const rounds = steps.filter(
    ({ repair, recheck }) => repair?.of === scope || (recheck && checkIds.has(recheck.original)),
  );
  const histories = new Map(
    checks.map(({ id }) => [
      id,
      [id, ...rounds.flatMap(({ step, recheck }) => (recheck?.original === id ? [step.id] : []))],
    ]),
  );
  const lastCheck = (id: string) =>
    histories.get(id)?.findLast((name) => {
      const state = latest.get(name)?.state;
      return state !== undefined && state !== "skipped" && state !== "pending";
    }) ?? id;
  const previous = checks.map(({ id }) => lastCheck(id));
  if (
    (!entry.fixResult && !previous.includes(entry.step.id)) ||
    !previous.some((id) => latest.get(id)?.state === "failed" && !latest.get(id)?.couldntCheck)
  )
    return refuse("not_allowed", "Choose the latest failed check.");

  const resultFor = (id: string) => steps.find(({ fixResult }) => fixResult === id);
  const previousResult = resultFor(scope);
  const groupScopes = new Set([original.id, ...previousChecks.map(({ id }) => id)]);
  const originalIndex = items.indexOf(original);
  // YAML puts all member rounds before their result gates. A pending round is not a blocker.
  const roundItems: Item[] = [];
  for (const item of items.slice(originalIndex + 1)) {
    const entry = byId.get(members(item)[0]?.id ?? "");
    if (!groupScopes.has(entry?.repair?.of ?? entry?.recheck?.of ?? "")) break;
    roundItems.push(item);
  }
  const index =
    originalIndex +
    1 +
    roundItems.findLastIndex((item) =>
      members(item).some(({ id }) => latest.get(id)?.state !== "pending"),
    );
  const barrier = members(items[index] ?? original);
  const settled = new Set([
    ...previousChecks.map(({ id }) => id),
    ...previous,
    ...barrier.map(({ id }) => id),
  ]);
  for (const id of settled) {
    const attempt = latest.get(id);
    if (
      !attempt ||
      attempt.held ||
      attempt.approval?.answer === "rejected" ||
      (attempt.state !== "succeeded" &&
        attempt.state !== "skipped" &&
        !attempt.toleratedBy &&
        !(
          attempt.state === "failed" &&
          !attempt.couldntCheck &&
          byId.get(id)?.step.type === "script"
        ))
    )
      return refuse("not_allowed", `Settle the step ${id} first.`);
  }

  const round =
    1 + Math.max(0, ...rounds.map(({ repair, recheck }) => repair?.round ?? recheck?.round ?? 0));
  if (round > 5) return refuse("not_allowed", "This check has used all five fix rounds.");
  const configured = [base, scope]
    .map((id) => steps.find(({ repair }) => repair && !repair.manual && repair.of === id))
    .find((entry) => entry);
  const defaults = configured?.step.type === "agent" ? configured.step : undefined;
  const keepsAgent = choice === undefined || choice.agent === defaults?.agent;
  const used = new Set(items.flatMap((item) => [item.id, ...members(item).map(({ id }) => id)]));
  let badName = "";
  const name = (id: string) => {
    if (used.has(id) || !stepName.safeParse(id).success) badName ||= id;
    used.add(id);
    return id;
  };
  const settings = {
    agent: choice?.agent,
    model: choice?.model,
    effort: choice?.effort,
    timeout: defaults?.timeout,
    max_tool_calls: defaults?.max_tool_calls,
    ...(keepsAgent && { knowledge: defaults?.knowledge, tools: defaults?.tools }),
  };
  const { fixer, next, repeat, recheck } = fixRound(item, checks, round, previous, settings, name);

  const requiredSiblings = previousChecks.filter(script).filter((check) => {
    if (checkIds.has(check.id)) return false;
    const attempt = latest.get(check.id);
    if (attempt?.toleratedBy && !continuedOnError(attempt)) return false;
    return (
      requiredHistory(previousResult, check.id) ||
      (!resultFor(check.id) && !check.continue_on_error && attempt?.state === "failed")
    );
  });
  const resultChecks = [...checks, ...requiredSiblings];
  const required = resultChecks
    .filter(
      ({ id, continue_on_error }) =>
        !continue_on_error ||
        requiredHistory(previousResult, id) ||
        requiredHistory(resultFor(id), id),
    )
    .map(({ id }) => id);
  const aliases = new Map<string, string>();
  const gateAliases = new Map<string, string>();
  const nextHistories = new Map(
    requiredSiblings.map(({ id }) => [id, requiredHistory(previousResult, id) ?? id]),
  );
  const pending = new Set(
    items
      .slice(index + 1, originalIndex + 1 + roundItems.length)
      .flatMap((item) => members(item).map(({ id }) => id)),
  );
  for (const check of repeat) {
    const original = recheck(check).recheck.original;
    const history = histories.get(original);
    if (!history) continue;
    const done = history.filter((id) => !pending.has(id));
    const extended = [...done, check.id, ...history.filter((id) => pending.has(id))].join("|");
    aliases.set(history.join("|"), extended);
    const last = lastCheck(original);
    gateAliases.set(last, `${last}|${check.id}`);
    nextHistories.set(original, extended);
  }
  const result = required.length
    ? resultStep(
        previousResult?.step.id ?? name(`${scope}-result`),
        resultChecks,
        required,
        nextHistories,
      )
    : undefined;
  if (badName)
    return refuse("not_allowed", `The fix step name "${badName}" is already used or too long.`);
  if (!next || steps.length + 1 + repeat.length + Number(!!result && !previousResult) > 100)
    return refuse("not_allowed", "A run with fixes can have at most 100 steps.");

  const { remap, remapWhen, template } = fixReferences(aliases);
  const gate = fixReferences(gateAliases);
  const remapStep = (step: Step) => {
    const next = remap(step);
    return pending.has(step.id) && byId.get(step.id)?.repair
      ? { ...next, when: gate.remapWhen(step.when) }
      : next;
  };

  const remapItem = (item: Item) =>
    "parallel" in item
      ? { ...item, when: remapWhen(item.when), parallel: item.parallel.map(remapStep) }
      : remapStep(item);
  const suffix = items.slice(index + 1);
  const tolerating = new Set(resultChecks.map(({ id }) => id));
  const allowFailure = (step: Step): Step =>
    step.type === "script" && tolerating.has(step.id) ? { ...step, continue_on_error: true } : step;
  const prefix = items
    .slice(0, index + 1)
    .map((item) =>
      "parallel" in item
        ? { ...item, parallel: item.parallel.map(allowFailure) }
        : allowFailure(item),
    );
  const tail = suffix.map((item) =>
    item.id === previousResult?.step.id && result ? result : remapItem(item),
  );
  if (result && !previousResult)
    tail.splice(roundItems.length - (index - originalIndex), 0, result);
  const newItems = [...prefix, fixer, next, ...tail];
  const newSteps: Entry[] = steps
    .slice(0, steps.findIndex(({ step }) => step.id === barrier.at(-1)?.id) + 1)
    .map((entry) => ({ ...entry, step: allowFailure(entry.step) }));
  let after = barrier.map(({ id }) => id);
  for (const item of newItems.slice(index + 1)) {
    const batch = members(item);
    for (const step of batch) {
      const old = byId.get(step.id);
      newSteps.push({
        ...old,
        step,
        after,
        ...("parallel" in item && { group: item.id }),
        ...(step.id === fixer.id && {
          repair: {
            of: scope,
            round,
            checks: previous,
            prompt: configured?.repair?.prompt,
            note: choice?.note,
            manual: true,
            savedAgentOf: keepsAgent ? configured?.repair?.of : undefined,
          },
        }),
        ...(repeat.some(({ id }) => id === step.id) && recheck(step)),
        ...(step.id === result?.id && { fixResult: scope }),
        ...(old?.repair && {
          repair: {
            ...old.repair,
            ...(pending.has(step.id) && {
              checks: old.repair.checks.map((id) => gateAliases.get(id) ?? id),
            }),
            ...(old.repair.prompt && { prompt: template(old.repair.prompt) }),
          },
        }),
      });
    }
    after = batch.map(({ id }) => id);
  }

  const { title } = compiled.pipeline;
  const affected = new Set([
    ...previous,
    ...suffix.flatMap((item) => members(item).map(({ id }) => id)),
  ]);
  const runsAgain = steps
    .filter(
      ({ step }) =>
        affected.has(step.id) && ranInEpoch(facts.attempts, step.id, latest.get(step.id)?.epoch),
    )
    .map(({ step }) => step.id);
  const risky = [...checks, ...suffix.flatMap(members)]
    .filter(
      (step) =>
        step.type !== "approval" &&
        (step.secrets?.length ||
          step.type === "agent" ||
          step.network?.length !== 0 ||
          step.publish),
    )
    .map(({ id }) => id);
  return ok({
    compiled: {
      ...compiled,
      pipeline: {
        ...compiled.pipeline,
        ...(title !== undefined && { title: template(title) }),
        steps: newItems,
      },
      steps: newSteps,
    },
    fixer: fixer.id,
    tolerate: [...settled].filter(
      (id) =>
        latest.get(id)?.state === "failed" &&
        !latest.get(id)?.toleratedBy &&
        byId.get(id)?.step.type === "script",
    ),
    runsAgain,
    ...(risky.length && {
      warning: `${risky.join(", ")} ${risky.length === 1 ? "uses" : "use"} secrets, network or publish and may do something outside this run twice.`,
    }),
    ...(defaults?.agent && {
      defaults: { agent: defaults.agent, model: defaults.model, effort: defaults.effort },
    }),
  });
}
