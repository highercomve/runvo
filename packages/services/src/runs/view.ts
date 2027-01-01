import type { RunDrawing, RunLine, RunView, StepLine, StepView } from "@runvo/api";
import {
  type Actor,
  type Attempt,
  type Caller,
  type Compiled,
  fixAnswer,
  id,
  isCommitSha,
  knownValues,
  pipelineText,
  repairPlan,
  resolveTools,
  runRules,
  type Step,
  stalledRepair,
} from "@runvo/core";
import type { AgentCatalog, Ports, ReadTx, Row, Vault } from "@runvo/ports";
import { callLimitOf } from "../agents/steps";
import { explainerMask, maskRunText } from "../connections";
import { unfinished } from "../projects";
import { newerStart, waitingForOf } from "../queue";
import { spaceToFree } from "../retention";
import { formatStartedBy } from "../triggers";
import { canReadOutside } from "../triggers/text-review";
import { approvalResults, lastThatRan } from "./change";
import { runEnding, runStopText, stopText } from "./ending";
import { explanationView, knownFailure, repairDefault } from "./explainer";

/** Characters of each approval text in the view of a run, which is sent again with every change. */
const SHOWN = 20_000;

/** Characters of a title or a reason in a list of runs. */
const IN_LIST = 200;

type Run = Row<"runs">;

export function runLineFor(
  who: Caller,
  tx: ReadTx,
  run: Run,
  vault: Vault | undefined,
  knownHolders?: Map<string, { id: Run["id"]; name: string }>,
): RunLine {
  const line = runLine(tx, run, vault, knownHolders, undefined, who);
  if (
    run.trust === "trusted" ||
    (who.entry !== "main_agent" &&
      (canReadOutside(who) ||
        (run.trust === "run_as_trusted" && who.key?.may !== "use_everything")))
  )
    return line;
  const { title: _title, waitingFor: _waiting, stop: _stop, ...state } = line;
  return { ...state, progress: line.progress.map(({ name, state }) => ({ name, state })) };
}

const oneLine = (text: string) => text.trim().split("\n", 1)[0]?.slice(0, IN_LIST) ?? "";

/** What the pipeline calls its runs, as soon as everything in it is known. Until then the first text that was given: a commit id says nothing to a person. */
export function titleOf(facts: Run["facts"], mask: (text: string) => string): string | undefined {
  const { compiled, inputs } = facts;
  const { title } = compiled.pipeline;
  const made = title && pipelineText.fillKnown(title, knownValues(facts));
  if (made?.trim())
    return oneLine(
      mask(made)
        .trim()
        .replace(/\s*[\r\n]\s*/g, " "),
    );
  for (const name of ["title", ...Object.keys(compiled.pipeline.inputs ?? {})]) {
    const text = inputs[name];
    if (typeof text === "string" && text.trim() && !isCommitSha(text.trim().toLowerCase()))
      return oneLine(mask(text));
  }
  return undefined;
}

/** What this person or program sees a run called. */
export function runNameFor(
  who: Caller,
  tx: ReadTx,
  { id, facts, trust }: Run,
  vault: Vault | undefined,
): string {
  const title =
    (trust === "untrusted" || (trust === "run_as_trusted" && who.key?.may === "use_everything")) &&
    !canReadOutside(who)
      ? undefined
      : titleOf(facts, (text) => maskRunText(tx, vault, id)(text));
  return title ?? facts.compiled.pipeline.name;
}

const wordsOf = (attempt: Attempt | undefined) =>
  attempt?.state === "failed" ? attempt.words : undefined;

/** Every id is a UUIDv7, which begins with the time it was made. */
const madeAt = (id: string) => Number.parseInt(id.replace("-", "").slice(0, 12), 16);

function checkIssue(attempts: Attempt[], attempt: Attempt | undefined) {
  if (attempt?.couldntCheck) return { reason: attempt.reason };
  if (attempt?.state === "waiting_input" && attempt.agent?.checkReason)
    return { reason: attempt.agent.checkReason, retryAt: attempt.agent.tryAt };
  if (attempt?.state !== "pending" || attempt.nextTryAt === undefined || !attempt.checkRetries)
    return;
  const previous = attempts.findLast(
    (old) => old.step === attempt.step && old.epoch === attempt.epoch && old.id !== attempt.id,
  );
  if (previous?.couldntCheck) return { reason: previous.reason, retryAt: attempt.nextTryAt };
}

function stepLine(
  tx: ReadTx,
  { step, group }: Compiled["steps"][number],
  attempts: Attempt[],
  executions: Row<"executions">[],
  asks: Row<"asks">[],
  mask: (text: string) => string,
): StepLine {
  const attempt = attempts.findLast((entry) => entry.step === step.id);
  const issue = checkIssue(attempts, attempt);
  const reason =
    attempt &&
    ((attempt.state === "stopped" ? stopText(tx, attempt.stoppedBy) : undefined) ??
      issue?.reason ??
      attempt.reason ??
      pauseOf(attempt, undefined));
  const words = wordsOf(attempt);
  const own = executions
    .filter((entry) => entry.attempt === attempt?.id)
    .sort((a, b) => a.begin - b.begin);
  const end = own.at(-1)?.end;
  const ask = asks.find((entry) => entry.attempt === attempt?.id);
  return {
    name: step.id,
    ...(group && { group }),
    state: stateOf(attempt),
    ...(issue && { couldntCheck: true as const, retryAt: issue.retryAt }),
    ...(attempt?.toleratedBy && { continuedAnyway: true as const }),
    ...(reason && { reason: attempt?.state === "stopped" ? mask(reason) : oneLine(mask(reason)) }),
    ...(words && { words: mask(words) }),
    ...(attempt?.state === "running" &&
      attempt.agent && {
        attempt: attempt.id,
        ...(attempt.agent.lastActivity && {
          doing: { title: oneLine(attempt.agent.lastActivity), ...attempt.agent.lastTold },
        }),
      }),
    ...(own[0] && { begin: own[0].begin }),
    ...(end !== undefined && { end }),
    ...(ask && { ask: { id: ask.id, text: oneLine(ask.text), since: madeAt(ask.id) } }),
  };
}

const stateOf = (attempt: Attempt | undefined): StepView["state"] =>
  !attempt || attempt.state === "pending" ? "waiting" : attempt.state;

export function runLine(
  tx: ReadTx,
  run: Run,
  vault: Vault | undefined,
  knownHolders?: Map<string, { id: Run["id"]; name: string }>,
  mask?: (text: string) => string,
  who?: Caller,
): RunLine {
  const { id, project, pipeline, facts, state, by, begin, end, trust } = run;
  const executions = unfinished(state) ? tx.table("executions").find({ run: id }) : [];
  const asks = unfinished(state) ? tx.table("asks").find({ run: id, state: "open" }) : [];
  const startedBy = formatStartedBy(tx, by, begin);
  const waitingFor = waitingForOf(
    tx,
    run,
    vault,
    knownHolders,
    who?.key?.may === "use_everything" || who?.entry === "main_agent",
  );
  const runMask = mask ?? maskRunText(tx, vault, id);
  const hide = explainerMask(tx, vault);
  const safe = (text: string) => hide(runMask(text));
  const title = titleOf(facts, runMask);
  const stop = runStopText(tx, run);
  return {
    id,
    project,
    pipeline,
    name: facts.compiled.pipeline.name,
    state,
    startedBy,
    ending: runEnding(run),
    stop: stop && safe(stop),
    begin,
    ...(end !== undefined && { end }),
    trust,
    ...(waitingFor && { waitingFor }),
    ...(title && { title }),
    progress: progressOf(tx, facts, executions, asks, safe),
  };
}

function progressOf(
  tx: ReadTx,
  { compiled, attempts }: Run["facts"],
  executions: Row<"executions">[],
  asks: Row<"asks">[],
  mask: (text: string) => string,
) {
  const latest = new Map<string, string>();
  const states = new Map(attempts.map(({ step, state }) => [step, state]));
  for (const { step, recheck } of compiled.steps) {
    const state = states.get(step.id);
    if (recheck && state && state !== "skipped" && state !== "pending")
      latest.set(recheck.original, step.id);
  }
  return compiled.steps.flatMap((entry) => {
    const { step, recheck, repair, fixResult } = entry;
    const state = states.get(step.id);
    const newer = latest.get(recheck?.original ?? step.id);
    if (
      (newer && newer !== step.id) ||
      (recheck && !newer) ||
      (repair && state === "skipped") ||
      (fixResult && state === "skipped")
    )
      return [];
    return [
      {
        ...stepLine(tx, entry, attempts, executions, asks, mask),
        ...(fixResult && { fixResult: true as const }),
      },
    ];
  });
}

function decidedBy(by: Actor | undefined, users: Row<"users">[]): string | undefined {
  if (!by) return undefined;
  return "user" in by ? (users.find((user) => user.id === by.user)?.name ?? by.user) : by.id;
}

/** What only an agent step has. */
function agentView(
  step: Compiled["steps"][number]["step"],
  { agent, state }: Attempt,
  calls: number,
  moreWork: number,
  mask: (text: string) => string,
): Partial<StepView> {
  if (step.type !== "agent" || !agent) return {};
  const waitsFor = agent.waits.flatMap(({ for: kind, ask, until, decision }) =>
    decision || (kind === "quota" && !ask)
      ? []
      : [{ kind: kind === "quota" ? ("work_limit" as const) : kind, ...(ask && { ask }), until }],
  );
  const quotaDeadlines =
    state === "waiting_input"
      ? agent.waits.flatMap((wait) => (wait.for === "quota" && !wait.ask ? [wait.until] : []))
      : [];
  const reset = quotaDeadlines.length ? Math.max(...quotaDeadlines) : undefined;
  const quotaUntil =
    reset === undefined || waitsFor.length ? reset : Math.max(reset, agent.tryAt ?? reset);
  const deadline = agent.quota?.deadline;
  const quotaExpiresAt =
    reset !== undefined && deadline !== undefined && deadline <= reset ? deadline : undefined;
  const answers = agent.messages
    .filter((message) => message.state === "in_doubt")
    .map(() => ({ kind: "answer" as const }));
  const inDoubt = [
    ...answers,
    ...agent.inDoubt.map(({ kind, text }) => ({
      kind: kind === "turn" ? ("call" as const) : kind,
      text: mask(text),
    })),
  ];
  return {
    ...(agent.model && { model: agent.model }),
    calls,
    callLimit: callLimitOf(step) * (1 + moreWork),
    ...(quotaExpiresAt !== undefined
      ? { quotaExpiresAt }
      : quotaUntil !== undefined && { quotaUntil }),
    ...(waitsFor.length && { waitsFor }),
    ...(inDoubt.length && { inDoubt }),
  };
}

/** Why an agent step stands still although nobody has to answer. */
function pauseOf({ state, agent }: Attempt, notStarted: string | undefined): string | undefined {
  if (state !== "waiting_input" || !agent) return undefined;
  const quota = agent.waits.find((wait) => wait.for === "quota");
  if (quota) return quota.ask ? quota.text : `The usage limit is reached. ${quota.text}`.trim();
  return agent.tryAt === undefined
    ? undefined
    : `${notStarted ?? "The agent couldn't go on."} Runvo tries again by itself.`;
}

function skipReason(entry: Compiled["steps"][number], { compiled, attempts }: Run["facts"]) {
  const round = entry.repair ?? entry.recheck;
  if (round) {
    const lastAnswer = compiled.steps
      .flatMap(({ step, repair }) =>
        repair?.of === round.of && repair.round <= round.round
          ? [fixAnswer(attempts.findLast((attempt) => attempt.step === step.id)?.output)]
          : [],
      )
      .findLast((answer) => answer !== undefined);
    if (lastAnswer?.fixed === false) return "The agent made no fix.";
  }
  if (entry.repair) return "No fix needed";
  if (entry.fixResult) return "No required check failed.";
  if (!round) return undefined;
  const fixer = compiled.steps.find(
    ({ repair }) => repair?.of === round.of && repair.round === round.round,
  )?.step;
  const attempt = fixer && attempts.findLast(({ step }) => step === fixer.id);
  if (attempt?.state === "skipped") return "No fix needed";
}

function stepView(
  tx: ReadTx,
  entry: Compiled["steps"][number],
  run: Run,
  executions: Row<"executions">[],
  asks: Row<"asks">[],
  users: Row<"users">[],
  mask: (text: string) => string,
  agents?: AgentCatalog,
): StepView {
  const { step } = entry;
  const { facts, project } = run;
  const attempt = facts.attempts.findLast((entry) => entry.step === step.id);
  const ask = asks.find((item) => item.attempt === attempt?.id);
  const own = executions.filter((entry) => !entry.explanation && entry.step === step.id);
  const current = own.findLast((entry) => entry.attempt === attempt?.id);
  // While a check waits to be tried again, or was stopped then, its last try is what there is to read.
  const before =
    attempt &&
    !current &&
    facts.attempts.findLast(
      (old) =>
        old.step === step.id &&
        old.epoch === attempt.epoch &&
        old.id !== attempt.id &&
        old.couldntCheck,
    );
  const shown =
    current ?? (before ? own.findLast((entry) => entry.attempt === before.id) : undefined);
  const used = own.findLast(
    (entry) =>
      entry.attempt === attempt?.id && entry.facts && entry.facts.state !== "never_started",
  );
  const configured =
    !current?.tools && step.type !== "approval" && step.tools?.length
      ? resolveTools(
          step.tools,
          project,
          tx.table("tool_logins").find(),
          step.id,
          tx.table("tool_definitions").find(),
        )
      : undefined;
  const tools = (current?.tools ?? (configured?.ok ? configured.value : [])).map(
    ({ tool, name }) => ({ name: tool, ...(name && { login: name }) }),
  );
  const state = stateOf(attempt);
  const fix = entry.repair ? fixAnswer(attempt?.output) : undefined;
  const signIn =
    state === "starting" &&
    asks.find(
      (item) => item.attempt === attempt?.id && item.kind === "sign_in" && item.state === "open",
    );
  const plain = attempt && knownFailure(attempt, current);
  const explain = attempt
    ? explanationView(tx, run, attempt, executions, agents, plain)
    : undefined;
  const choice = attempt?.modelPick?.choice;
  const cli = choice?.agent ?? (step.type === "agent" ? step.agent : undefined);
  const quotaChanges = facts.attempts.flatMap((next) => {
    if (next.step !== step.id || !next.quotaFrom) return [];
    const old = facts.attempts.find(({ id }) => id === next.quotaFrom);
    const from = old?.agent?.model ?? old?.modelPick?.choice?.model;
    const to = next.agent?.model ?? next.modelPick?.choice?.model;
    if (!old || !from || !to) return [];
    const execution = lastThatRan(tx, old.id);
    const files =
      step.type === "agent" &&
      step.workspace !== "none" &&
      step.workspace !== "read_only" &&
      old.resumeUntil !== undefined &&
      !old.filesReleased &&
      execution &&
      !execution.filesGone &&
      !execution.facts?.filesUnsafe;
    return [
      {
        attempt: old.id,
        execution: execution?.id,
        ...(files && { files: true as const }),
        from: mask(from),
        to: mask(to),
        started: own.some(({ attempt, observedRunning }) => attempt === next.id && observedRunning),
      },
    ];
  });
  const issue = checkIssue(facts.attempts, attempt);
  const words = wordsOf(attempt);
  const repair = entry.repair;
  const noProgress =
    repair && state === "succeeded" && !repair.manual
      ? stalledRepair(facts, repair.of, repair.round)
      : undefined;
  const reason =
    (signIn && signIn.tool ? signIn.text : undefined) ??
    (signIn && cli
      ? `Sign in to ${agents?.facts(cli).name ?? cli}. Then this step starts.`
      : undefined) ??
    (state === "stopped" ? stopText(tx, attempt?.stoppedBy) : undefined) ??
    issue?.reason ??
    attempt?.reason ??
    noProgress ??
    (state === "skipped" ? skipReason(entry, facts) : undefined) ??
    (attempt && pauseOf(attempt, current?.notStarted)) ??
    (state === "starting" || state === "waiting"
      ? (current?.waitReason ?? (current ?? own.at(-1))?.notStarted)
      : undefined);
  return {
    name: step.id,
    ...(attempt && { attempt: attempt.id }),
    ...(quotaChanges.length > 0 && { quotaChanges }),
    ...(attempt?.modelPick && {
      modelPick: {
        choice: choice && {
          agent: mask(choice.agent),
          model: mask(choice.model),
          effort: choice.effort && mask(choice.effort),
        },
        reasons: attempt.modelPick.reasons.map(mask),
      },
    }),
    ...(attempt?.state === "waiting_input" &&
      attempt.modelPick?.quota && {
        quotaUntil: attempt.modelPickAt,
        ...(attempt.modelPickAt === undefined && { quotaExpiresAt: attempt.modelPickDeadline }),
      }),
    ...(explain && { explain }),
    ...(plain && { failureHelp: plain }),
    ...(fix && { fix: { fixed: fix.fixed, why: mask(fix.why).slice(0, SHOWN) } }),
    state,
    ...(issue && { couldntCheck: true as const, retryAt: issue.retryAt }),
    ...(tools.length && { tool: tools[0], tools }),
    ...(reason && { reason: mask(reason) }),
    ...(words && { words }),
    ...(current && {
      begin: (own.find((entry) => entry.attempt === attempt?.id) ?? current).begin,
    }),
    ...(current?.end !== undefined && { end: current.end }),
    continuedAnyway: attempt?.toleratedBy !== undefined,
    executions: own.map((entry) => entry.id),
    ...(shown && { currentExecution: shown.id }),
    ...((used?.memories?.entries.length || used?.fittingKnowledge?.length) && {
      memories: [
        ...new Set(
          [...(used?.memories?.entries ?? []), ...(used?.fittingKnowledge ?? [])].map(
            ({ title }) => title,
          ),
        ),
      ],
    }),
    ...(used?.skills?.entries.length && { skills: used.skills.entries.map(({ name }) => name) }),
    ...(attempt &&
      agentView(
        step,
        attempt,
        current?.activity?.calls ?? 0,
        asks.filter(
          (item) =>
            item.attempt === attempt.id &&
            item.kind === "work_limit" &&
            !item.choices &&
            item.state === "answered",
        ).length,
        mask,
      )),
    ...(attempt?.when && {
      when: {
        run: attempt.when.run,
        saw: Object.fromEntries(
          Object.entries(attempt.when.saw).map(([key, value]) => [key, summarizeSeen(value, mask)]),
        ),
      },
    }),
    ...(attempt?.approval && {
      approval: {
        id: id<"ask">().parse(attempt.id),
        message: attempt.approval.message.slice(0, SHOWN),
        shown: approvalResults(attempt.approval.shown).map(({ name, value }) => ({
          name,
          value: value.slice(0, SHOWN),
        })),
        ...([attempt.approval.message, ...attempt.approval.shown.map((item) => item.value)].some(
          (text) => text.length > SHOWN,
        ) && { shortened: true }),
        facts: ask?.parts?.facts ?? [],
        ...(attempt.approval.until !== undefined && { until: attempt.approval.until }),
        ...(attempt.approval.answer && { answer: attempt.approval.answer }),
        ...(attempt.approval.comment !== undefined && { comment: attempt.approval.comment }),
        ...(decidedBy(attempt.approval.by, users) && { by: decidedBy(attempt.approval.by, users) }),
        ...(attempt.approval.at !== undefined && { at: attempt.approval.at }),
        ...(ask?.basis && { basis: ask.basis }),
      },
    }),
  };
}

function groupsOf(compiled: Compiled, steps: StepView[]): RunView["groups"] {
  const byName = new Map(steps.map((step) => [step.name, step]));
  const groups: NonNullable<RunView["groups"]> = {};
  let hasAny = false;
  for (const item of compiled.pipeline.steps) {
    if (!("parallel" in item)) continue;
    hasAny = true;
    const members = item.parallel.flatMap((member) => {
      const view = byName.get(member.id);
      return view ? [view] : [];
    });
    const failures = members.filter(
      (member) => member.state === "failed" && !member.continuedAnyway,
    );
    const failed = failures.find((member) => !member.couldntCheck);
    const unavailable = failures.find((member) => member.couldntCheck);
    const lost = members.find((member) => member.state === "lost" && !member.continuedAnyway);
    const stopped = members.find((member) => member.state === "stopped");
    let state: StepView["state"];
    let reason: string | undefined;
    if (
      members.some(
        (member) =>
          member.state === "starting" ||
          member.state === "running" ||
          member.state === "collecting",
      )
    ) {
      state = "running";
    } else if (members.length > 0 && members.every((member) => member.state === "skipped")) {
      state = "skipped";
    } else if (failed) {
      state = "failed";
      reason = failed.reason;
    } else if (lost) {
      state = "lost";
      reason = lost.reason;
    } else if (unavailable) {
      state = "failed";
      reason = unavailable.reason;
    } else if (stopped) {
      state = "stopped";
      reason = stopped.reason;
    } else if (
      members.every(
        (member) =>
          member.state === "succeeded" || member.state === "skipped" || member.continuedAnyway,
      )
    ) {
      state = "succeeded";
    } else {
      state = "waiting";
    }
    groups[item.id] = {
      state,
      ...(reason && { reason }),
      ...(state === "failed" && !failed && unavailable && { couldntCheck: true }),
    };
  }
  return hasAny ? groups : undefined;
}

function maskSeen(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((item) => maskSeen(item, mask));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, maskSeen(item, mask)]),
    );
  if (typeof value === "number" || typeof value === "boolean") {
    const safe = mask(String(value));
    return safe === String(value) ? value : safe;
  }
  return value;
}

function summarizeSeen(value: unknown, mask: (text: string) => string): unknown {
  const safe = maskSeen(value, mask);
  const text = typeof safe === "string" ? safe : JSON.stringify(safe);
  return text && text.length > IN_LIST ? `${text.slice(0, IN_LIST)}…` : safe;
}

function drawingOf(compiled: Compiled): RunDrawing {
  const drawStep = (step: Step) => ({
    id: step.id,
    type: step.type,
    ...(step.type !== "approval" && step.continue_on_error && { continue_on_error: true }),
  });
  return {
    pipeline: {
      steps: compiled.pipeline.steps.map((item) =>
        "parallel" in item
          ? {
              id: item.id,
              parallel: item.parallel.map(drawStep),
              ...(item.fail_fast && { fail_fast: true }),
            }
          : drawStep(item),
      ),
    },
    steps: compiled.steps.map(({ step, group, repair, recheck, fixResult }) => ({
      step: drawStep(step),
      ...(group && { group }),
      ...(repair && { repair: { of: repair.of, round: repair.round } }),
      ...(recheck && { recheck }),
      ...(fixResult && { fixResult }),
    })),
  };
}

function maskInputs(inputs: Run["facts"]["inputs"], mask: (text: string) => string) {
  return Object.fromEntries(
    Object.entries(inputs).map(([name, value]) => {
      const safe = mask(String(value));
      return [name, safe === String(value) ? value : safe];
    }),
  );
}

/** Another check that couldn't run keeps a real failure from being repaired. */
function gapBeside({ attempts }: Run["facts"], step: Attempt["step"]) {
  const current = new Map(attempts.map((attempt) => [attempt.step, attempt]));
  const own = current.get(step);
  if (own?.couldntCheck) return undefined;
  return [...current.values()].find(({ couldntCheck, toleratedBy }) => couldntCheck && !toleratedBy)
    ?.step;
}

export function runView(
  tx: ReadTx,
  run: Run,
  { agents, vault, clock }: Pick<Ports, "agents" | "vault" | "clock">,
  who?: Caller,
): RunView {
  if (who?.key?.may === "use_everything" && run.trust !== "trusted") {
    const { id, project, pipeline, state, begin, end, trust, version, facts } = run;
    return {
      id,
      project,
      pipeline,
      state,
      begin,
      end,
      trust,
      version,
      name: facts.compiled.pipeline.name,
      startedBy: "Outside event",
      progress: [],
      compiled: { pipeline: { steps: [] }, steps: [] },
      inputs: {},
      steps: [],
      buttons: [],
      basis: String(facts.basis),
    };
  }
  const { compiled, inputs, basis } = run.facts;
  const executions = tx.table("executions").find({ run: run.id }).reverse();
  const asks = tx.table("asks").find({ run: run.id });
  const users = tx.table("users").find();
  const runMask = maskRunText(tx, vault, run.id);
  const hide = explainerMask(tx, vault);
  const mask = (text: string) => hide(runMask(text));
  const safeInputs = maskInputs(inputs, mask);
  const showRepair =
    run.trust === "trusted" &&
    run.state !== "queued" &&
    !executions.some((row) => row.explanation && !row.cleaned);
  const buttons = runButtons(run);
  const space = spaceToFree(tx, clock.now(), run.id);
  const steps = compiled.steps.map((entry) => {
    const view = stepView(tx, entry, run, executions, asks, users, mask, agents);
    if (!showRepair || view.state !== "failed" || entry.step.type !== "script") return view;
    const repair = repairPlan(run.facts, entry.step.id);
    if (!repair.ok) {
      const gap = gapBeside(run.facts, entry.step.id);
      return gap
        ? {
            ...view,
            failureHelp: `An agent can fix this once ${gap} has run. It couldn’t check: restart it first.`,
          }
        : view;
    }
    const { runsAgain, warning, defaults } = repair.value;
    buttons.push({
      name: "fix_failure",
      step: entry.step.id,
      runsAgain,
      ...(warning && { warning }),
    });
    const choice = defaults ?? repairDefault(tx, agents);
    return choice ? { ...view, repairDefault: choice } : view;
  });
  const start = tx.table("start_requests").get(run.startKey);
  const newer = run.queueKey ? newerStart(tx, run.queueKey, run.startKey) : undefined;
  const ref = run.repo && start?.ref;
  const startedRuns = tx
    .table("start_requests")
    .find({ follows: run.id })
    .flatMap((row) => (row.run ? [row.run] : []));
  const groups = groupsOf(compiled, steps);
  return {
    ...runLine(tx, run, vault, undefined, mask, who),
    version: run.version,
    ...(newer && newer.at >= (start?.at ?? run.begin) && { replacedByStart: true }),
    ...(run.trust === "untrusted" && { outsideReason: start?.outside?.reason }),
    ...(start?.follows && { follows: start.follows }),
    ...(startedRuns.length && { startedRuns }),
    compiled: drawingOf(compiled),
    inputs: safeInputs,
    ...(run.repo && { repo: mask(run.repo) }),
    ...(ref && { ref: mask(ref) }),
    ...(run.commit && { commit: mask(run.commit) }),
    steps,
    ...(groups && { groups }),
    buttons,
    ...(space.ok && space.value.runs > 0 && { canFreeSpace: true }),
    ...(run.spaceFreedAt !== undefined
      ? { spaceFreedAt: run.spaceFreedAt }
      : run.facts.spaceReleasedAt !== undefined && !run.spaceCleanupEnded
        ? { spaceCleanupPending: true }
        : {}),
    basis: String(basis),
  };
}

export function runButtons(run: Run) {
  const buttons = runRules
    .buttons(run.facts)
    .filter(({ name }) => run.trust !== "run_as_trusted" || name !== "restart_step");
  // A new run isn't a change of this one, so the rules don't know this button.
  if (
    run.trust !== "run_as_trusted" &&
    !unfinished(run.state) &&
    run.facts.spaceReleasedAt === undefined
  )
    buttons.push({ name: "restart_run", runsAgain: [] });
  return buttons;
}

export function previewOf(name: string): "text" | "image" | "none" {
  if (/\.(png|jpe?g|gif|webp)$/i.test(name)) return "image";
  return /\.(txt|log|md|json|ya?ml|csv|xml|diff|patch)$/i.test(name) ? "text" : "none";
}
