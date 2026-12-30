import { agentRules, agentText, quotaDelay, STEP_TIMEOUT } from "../agents";
import { parseDuration, pipelineText, ranInEpoch, repairPlan } from "../pipeline";
import {
  type AgentEvent,
  type AgentSettings,
  type AgentStep,
  type Attempt,
  type Button,
  type Given,
  id,
  type Known,
  type ModelPick,
  modelChoiceKey,
  ok,
  type RunEvent,
  type RunFacts,
  type RunJob,
  type RunRules,
  refuse,
  type ScriptStep,
} from "../types";

const attemptId = id<"attempt">();
const fileId = id<"file">();
const retention = 14 * 24 * 60 * 60 * 1000;
const tryLimit = (step: ScriptStep | undefined) => step?.retry ?? (step?.replay_safe ? 2 : 0);
const good = (attempt: Attempt) => attempt.state === "succeeded" || attempt.state === "skipped" || attempt.toleratedBy !== undefined;
const active = (attempt: Attempt) => attempt.state === "starting" || attempt.state === "running" || attempt.state === "waiting_input" || attempt.state === "collecting";
const failed = (attempt: Attempt) => attempt.state === "failed" || attempt.state === "lost";
const blocked = (attempt: Attempt) => !good(attempt) && (failed(attempt) || attempt.state === "stopped");
const current = (facts: RunFacts) =>
  facts.compiled.steps.flatMap(({ step }) => {
    const attempt = facts.attempts.findLast((entry) => entry.step === step.id);
    return attempt ? [attempt] : [];
  });
const entryOf = (facts: RunFacts, step: string) => facts.compiled.steps.find((entry) => entry.step.id === step);
const deps = (facts: RunFacts, step: string) => entryOf(facts, step)?.after ?? [];
const groupOf = (facts: RunFacts, groupId: string) => {
  const item = facts.compiled.pipeline.steps.find((entry) => "parallel" in entry && entry.id === groupId);
  return item && "parallel" in item ? item : undefined;
};
const membersOf = (facts: RunFacts, groupId: string) => facts.compiled.steps.filter((entry) => entry.group === groupId).map((entry) => entry.step.id);
const restartRoots = (request: NonNullable<RunFacts["restart"]>) => request.steps ?? [request.step];
const restartingRoots = (facts: RunFacts) => facts.restartingSteps ?? (facts.restarting ? [facts.restarting] : []);
const affected = (facts: RunFacts, steps: Attempt[], roots: string | string[]) => {
  const set = new Set(typeof roots === "string" ? [roots] : roots);
  for (const { step, after } of facts.compiled.steps) {
    if (after.some((dep) => set.has(dep))) set.add(step.id);
  }
  return steps.filter((entry) => set.has(entry.step));
};
const fresh = (step: string, given: Given, epoch = 1, tries = 0): Attempt => ({
  id: attemptId.parse(given.newId()),
  step,
  epoch,
  tries,
  state: "pending",
  quiet: true,
  held: false,
});
const ready = (facts: RunFacts, steps: Attempt[], attempt: Attempt) =>
  deps(facts, attempt.step).every((dep) => {
    const entry = steps.find((item) => item.step === dep);
    return entry !== undefined && good(entry) && !entry.held;
  });
const runningAgain = (facts: RunFacts, steps: Attempt[], roots: string | string[]) =>
  affected(facts, steps, roots)
    .filter((entry) => ranInEpoch(facts.attempts, entry.step, entry.epoch))
    .map((entry) => entry.step);
const resumeTargets = (facts: RunFacts, steps: Attempt[]) => {
  const blockedSteps = steps.filter(blocked);
  const blockedIds = new Set(blockedSteps.map((entry) => entry.step));
  return blockedSteps.filter((entry) => deps(facts, entry.step).every((dep) => !blockedIds.has(dep)));
};
const canResume = (attempt: Attempt) => attempt.resumeUntil !== undefined || (!attempt.mayHaveRun && !attempt.filesReleased);
const needsSendAgain = (attempt: Attempt) => attempt.agent?.messages.some((item) => item.state === "in_doubt");
const hasReadyPending = (facts: RunFacts, steps: Attempt[]) => !facts.wantStop && steps.some((entry) => entry.state === "pending" && !entry.held && ready(facts, steps, entry));
const quotaWaits = (attempt: Attempt) => (attempt.state === "waiting_input" ? (attempt.agent?.waits.filter((wait) => wait.for === "quota" && !wait.ask) ?? []) : []);

const quotaChangeLimit = 3;
const askId = id<"ask">();

export function canChangeModel(facts: RunFacts, attempt: Attempt) {
  return (
    attempt.quiet &&
    !!attempt.quotaReached &&
    attempt.quotaReached.launchVersion === attempt.launchVersion &&
    !facts.wantStop &&
    !willBeReplaced(facts, attempt) &&
    (!facts.restarting || !affected(facts, current(facts), restartingRoots(facts)).some(({ id }) => id === attempt.id)) &&
    !attempt.held &&
    !attempt.stopRequested &&
    !attempt.toleratedBy &&
    !facts.restartsExpired &&
    (attempt.state === "lost" || (attempt.state === "waiting_input" && attempt.agent?.waits.some((wait) => wait.for === "quota"))) &&
    facts.attempts.findLast(({ step }) => step === attempt.step)?.id === attempt.id &&
    facts.attempts.filter(({ step, quotaFrom }) => step === attempt.step && quotaFrom).length < quotaChangeLimit
  );
}

function hasPendingAnswer(attempt: Attempt) {
  return attempt.agent?.waits.some(({ for: kind }) => kind === "question" || kind === "finish") || attempt.agent?.messages.some(({ kind, state }) => kind === "answer" && state === "due");
}

export function automaticQuotaPick(facts: RunFacts, attempt: Attempt, now: number) {
  const quota = attempt.quotaReached;
  const step = entryOf(facts, attempt.step)?.step;
  return (
    !!quota &&
    !quota.declined &&
    !quota.offer &&
    quota.until > now &&
    canChangeModel(facts, attempt) &&
    step?.type === "agent" &&
    step.on_limit === "next" &&
    (quota.resetAt === undefined || quota.resetAt - now > 30 * 60_000) &&
    !hasPendingAnswer(attempt)
  );
}

function modelIsOffered(attempt: Attempt, pick: ModelPick | undefined) {
  const choice = pick?.choice;
  return choice && attempt.quotaReached?.choices?.some((item) => modelChoiceKey(item) === modelChoiceKey(choice));
}

function closeQuotaOffer(attempt: Attempt, outcome: "answered" | "expired" | "cancelled", jobs: RunJob[]) {
  const quota = attempt.quotaReached;
  if (!quota?.offer) return;
  jobs.push({ do: "agent_close", attempt: attempt.id, launchVersion: attempt.launchVersion ?? 0, ask: quota.offer.ask, outcome });
  attempt.quotaReached = { ...quota, offer: undefined };
}

function changeModel(facts: RunFacts, attempt: Attempt, pick: ModelPick, given: Given, jobs: RunJob[]) {
  const reason = "Replaced after the model reached its usage limit.";
  const next = fresh(attempt.step, given, attempt.epoch, attempt.tries);
  next.when = attempt.when;
  next.modelPick = pick;
  next.quotaFrom = attempt.id;
  closeQuotaOffer(attempt, "cancelled", jobs);
  updateAgent(facts, attempt, { is: "end", ending: { state: "replaced", reason } }, given, jobs);
  if (attempt.quotaReached) attempt.quotaReached = { ...attempt.quotaReached, groupPending: undefined };
  attempt.reason = reason;
  keep(attempt, given.now, jobs);
  facts.attempts.push(next);
}

function quotaChoices(facts: RunFacts, event: Extract<RunEvent, { is: "quota_choices" }>, given: Given, jobs: RunJob[]) {
  const attempt = facts.attempts.find(({ id }) => id === event.attempt);
  const quota = attempt?.quotaReached;
  if (!attempt || !quota || quota.offer || !canChangeModel(facts, attempt) || quota.until <= given.now) return;
  const step = entryOf(facts, attempt.step)?.step;
  if (step?.type !== "agent") return;
  const { choice } = event.pick;
  const automatic = automaticQuotaPick(facts, attempt, given.now);
  const reset = event.nextReset ?? event.pick.retryAt;
  const retryAt = attempt.state !== "lost" && reset !== undefined && reset > given.now && reset < quota.until ? reset : undefined;
  attempt.quotaReached = { ...quota, retryAt, choices: hasPendingAnswer(attempt) ? [] : event.choices };
  if (retryAt !== undefined) jobs.push({ do: "quota_pick", attempt: attempt.id, launchVersion: quota.launchVersion, at: retryAt });
  if (!automatic || !choice) {
    failQuotaGroup(facts, attempt, given, jobs);
    return;
  }
  const agent = attempt.agent;
  if (
    !step.secrets?.length &&
    !step.tools?.length &&
    !step.network?.length &&
    !agent?.inDoubt.length &&
    !agent?.doubtBefore?.length &&
    !agent?.messages.some(({ state }) => state === "in_doubt") &&
    attempt.state !== "lost"
  ) {
    changeModel(facts, attempt, event.pick, given, jobs);
    return;
  }
  const ask = askId.parse(given.newId());
  const until = Math.min(quota.until, quota.resetAt ?? quota.until);
  const summary = quota.summary?.replace(/\s+/g, " ").trim().slice(0, 200);
  const calls = `It made ${quota.calls} tool ${quota.calls === 1 ? "call" : "calls"} before the limit.`;
  const work = summary ? ` Its last recorded work was ${summary}.` : "";
  const wait = attempt.state === "lost" ? " If you wait, the step stays unclear and still needs your decision after the reset." : "";
  const text = `The first agent reached its usage limit. ${calls}${work} Another agent may repeat that work.${wait}`;
  attempt.quotaReached = { ...attempt.quotaReached, offer: { ask, until, choice } };
  jobs.push(
    {
      do: "agent_open",
      attempt: attempt.id,
      launchVersion: quota.launchVersion,
      wait: { for: "quota_switch", ask, until, text, choices: [`Go on with ${choice.model} on clean files`, "Wait"] },
    },
    { do: "agent_time", attempt: attempt.id, launchVersion: attempt.launchVersion ?? 0, at: until },
  );
}

function answerQuota(facts: RunFacts, event: Extract<RunEvent, { is: "quota_answer" }>, given: Given, jobs: RunJob[]) {
  const attempt = facts.attempts.find(({ id }) => id === event.attempt);
  const offer = attempt?.quotaReached?.offer;
  if (!attempt || !offer || offer.ask !== event.ask || offer.until <= given.now || !canChangeModel(facts, attempt) || hasPendingAnswer(attempt))
    return refuse("changed_meanwhile", "The quota wait has changed or ended.");
  if (event.pick && (!event.pick.choice || modelChoiceKey(event.pick.choice) !== modelChoiceKey(offer.choice))) return refuse("changed_meanwhile", "That model is no longer available.");
  closeQuotaOffer(attempt, "answered", jobs);
  if (event.pick) changeModel(facts, attempt, event.pick, given, jobs);
  else {
    if (attempt.quotaReached) attempt.quotaReached = { ...attempt.quotaReached, declined: true };
    failQuotaGroup(facts, attempt, given, jobs);
  }
  return ok(null);
}

function buttons(facts: RunFacts): Button[] {
  const steps = current(facts);
  const result: Button[] = [];
  const add = (name: Button["name"], attempt: Attempt | undefined, runsAgain: string[] = [], warning?: string, choose?: boolean) => {
    result.push({ name, ...(attempt && { step: attempt.step }), runsAgain, ...(warning && { warning }), ...(choose && { needsSendAgain: true }) });
  };
  const restartList = facts.restart ? restartRoots(facts.restart) : [];
  const restartingList = restartingRoots(facts);
  const restartingSteps = affected(facts, steps, [...restartList, ...restartingList]);
  const stoppable = (attempt: Attempt) =>
    active(attempt) ||
    !!attempt.quotaReached?.offer ||
    restartingList.includes(attempt.step) ||
    restartList.includes(attempt.step) ||
    (attempt.state === "pending" && !facts.wantStop && ready(facts, steps, attempt));
  if (!facts.wantStop && (facts.restart || steps.some(stoppable))) add("stop_run", undefined);

  const blockers = resumeTargets(facts, steps);
  // The files that a step needs to begin go together with these buttons.
  const mayBegin = !facts.restart && !facts.restartsExpired;
  if (
    mayBegin &&
    !facts.restarting &&
    !steps.some(active) &&
    !hasReadyPending(facts, steps) &&
    (facts.wantStop || blockers.length > 0 || steps.some((entry) => entry.held)) &&
    blockers.every((attempt) => !(entryOf(facts, attempt.step)?.step.type === "approval" && failed(attempt)) && canResume(attempt))
  ) {
    add(
      "resume_run",
      undefined,
      blockers.length > 0
        ? runningAgain(
            facts,
            steps,
            blockers.map((entry) => entry.step),
          )
        : [],
      blockers.some((entry) => entry.mayHaveRun && !entry.agent) ? "Runs again from the beginning on its saved files." : undefined,
      blockers.some(needsSendAgain),
    );
  }
  for (const attempt of steps) {
    if (attempt.state === "waiting_input" && canChangeModel(facts, attempt) && !hasPendingAnswer(attempt) && attempt.quotaReached?.choices?.length)
      result.push({ name: "next_model", step: attempt.step, runsAgain: [], models: attempt.quotaReached.choices });
    if ((!attempt.held || restartList.includes(attempt.step)) && stoppable(attempt)) add("stop_step", attempt);
    if (!facts.wantStop && !attempt.held && !restartingSteps.includes(attempt) && (quotaWaits(attempt).length || (attempt.state === "waiting_input" && attempt.modelPick && !attempt.modelPick.choice)))
      add("try_now", attempt);
    if (
      failed(attempt) &&
      entryOf(facts, attempt.step)?.step.type !== "approval" &&
      attempt.when?.run !== false &&
      !attempt.toleratedBy &&
      !attempt.held &&
      !facts.wantStop &&
      mayBegin &&
      !facts.restarting
    )
      add("continue_anyway", attempt);
    if (mayBegin && attempt.state !== "pending" && ready(facts, steps, attempt)) add("restart_step", attempt, runningAgain(facts, steps, attempt.step));
    const reruns = failed(attempt) || attempt.state === "stopped";
    const resumable = reruns ? (attempt.toleratedBy ? attempt.resumeUntil !== undefined : canResume(attempt)) : good(attempt) && attempt.held;
    if (mayBegin && !facts.restarting && resumable && entryOf(facts, attempt.step)?.step.type !== "approval" && ready(facts, steps, attempt)) {
      add(
        "resume_step",
        attempt,
        reruns ? runningAgain(facts, steps, attempt.step) : [],
        reruns && !attempt.agent && (attempt.mayHaveRun || attempt.resumeUntil !== undefined) ? "Runs again from the beginning on its saved files." : undefined,
        needsSendAgain(attempt),
      );
    }
  }
  return result;
}

function state(facts: RunFacts): RunFacts["state"] {
  const steps = current(facts);
  if (
    facts.restart ||
    facts.restarting ||
    facts.attempts.some((attempt) => !attempt.quiet && (!attempt.agent || attempt.state !== "waiting_input")) ||
    steps.some((attempt) => active(attempt) && attempt.state !== "waiting_input")
  )
    return "running";
  // A step that starts next: the run must not count as over in between, or it would give its concurrency key away.
  if (hasReadyPending(facts, steps)) return "running";
  if (steps.some((attempt) => attempt.state === "waiting_input")) return "waiting";
  if (facts.wantStop || steps.some((attempt) => attempt.held)) return "stopped";
  if (steps.some((attempt) => blocked(attempt) && attempt.state !== "stopped")) return "failed";
  if (steps.some((attempt) => attempt.state === "stopped")) return "stopped";
  return steps.every(good) ? "succeeded" : "running";
}

const isTerminal = (runState: RunFacts["state"]) => runState === "succeeded" || runState === "failed" || runState === "stopped" || runState === "interrupted";

const willBeReplaced = (facts: RunFacts, attempt: Attempt) => facts.restart !== undefined && affected(facts, current(facts), restartRoots(facts.restart)).some((entry) => entry.id === attempt.id);

const hasReader = (facts: RunFacts, attempt: Attempt) => {
  const entry = entryOf(facts, attempt.step);
  if (attempt.state === "succeeded" || (attempt.toleratedBy !== undefined && entry?.group !== undefined)) {
    const dependents = new Set(
      affected(facts, current(facts), attempt.step)
        .filter((item) => item.step !== attempt.step)
        .map((item) => item.step),
    );
    return facts.attempts.some(
      (other) => dependents.has(other.step) && other.epoch >= attempt.epoch && (other.state === "pending" || active(other) || !other.quiet || other.resumeFrom === attempt.id),
    );
  }
  return facts.attempts.some((other) => other.resumeFrom === attempt.id && (other.state === "pending" || active(other) || !other.quiet));
};

const needsFiles = (facts: RunFacts, attempt: Attempt) =>
  attempt.publication !== undefined || attempt.resumeUntil !== undefined || (facts.restart?.resume === true && restartRoots(facts.restart).includes(attempt.step)) || hasReader(facts, attempt);

function release(attempt: Attempt, jobs: RunJob[]) {
  if (attempt.filesReleased) return;
  attempt.filesReleased = true;
  delete attempt.resumeUntil;
  delete attempt.releaseWhenUnused;
  if (attempt.mayHaveRun || attempt.keptFiles) jobs.push({ do: "release_files", attempt: attempt.id });
}

function releaseSource(facts: RunFacts, attempt: Attempt, jobs: RunJob[]) {
  const source = facts.attempts.find((entry) => entry.id === attempt.resumeFrom);
  delete attempt.resumeFrom;
  if (source && needsFiles(facts, source)) {
    source.releaseWhenUnused = true;
    return;
  }
  if (source) release(source, jobs);
}

function releaseDeferred(facts: RunFacts, jobs: RunJob[]) {
  for (const attempt of facts.attempts) {
    if (attempt.releaseWhenUnused && !attempt.filesReleased && !needsFiles(facts, attempt)) {
      release(attempt, jobs);
      releaseSource(facts, attempt, jobs);
    }
  }
}

function keep(attempt: Attempt, now: number, jobs: RunJob[]) {
  attempt.resumeUntil = now + retention;
  jobs.push({ do: "expire_resume", attempt: attempt.id, at: attempt.resumeUntil });
}

function stopSiblings(facts: RunFacts, attempt: Attempt, groupId: string, given: Given, jobs: RunJob[]) {
  const group = groupOf(facts, groupId);
  if (!group?.fail_fast) return;
  const members = new Set(membersOf(facts, groupId));
  for (const sibling of current(facts)) {
    if (sibling.id === attempt.id || !members.has(sibling.step)) continue;
    if (sibling.agent && (active(sibling) || sibling.state === "pending")) {
      stopAgent(facts, sibling, given, jobs);
    } else if (sibling.state === "pending") {
      sibling.state = "stopped";
      delete sibling.nextTryAt;
      if (sibling.resumeFrom) keep(sibling, given.now, jobs);
    } else if (sibling.state === "waiting_input") {
      sibling.state = "stopped";
      sibling.reason = "Stopped.";
    } else if (active(sibling) && !sibling.quiet && !sibling.stopRequested) {
      sibling.stopRequested = true;
      jobs.push({ do: "stop", attempt: sibling.id });
    }
  }
}

function failQuotaGroup(facts: RunFacts, attempt: Attempt, given: Given, jobs: RunJob[]) {
  const quota = attempt.quotaReached;
  if (!quota?.groupPending) return;
  attempt.quotaReached = { ...quota, groupPending: undefined };
  const group = entryOf(facts, attempt.step)?.group;
  if (group && attempt.state === "lost" && !good(attempt) && !facts.wantStop && !willBeReplaced(facts, attempt)) stopSiblings(facts, attempt, group, given, jobs);
}

function finish(facts: RunFacts, attempt: Attempt, outcome: "failed" | "lost" | "stopped", reason: string, given: Given, jobs: RunJob[], filesUnsafe = false) {
  attempt.state = outcome;
  attempt.reason = attempt.failedAfterPublish ?? reason;
  delete attempt.failedAfterPublish;
  attempt.quiet = true;
  delete attempt.publication;
  delete attempt.publicationFile;
  const entry = entryOf(facts, attempt.step);
  const step = entry?.step;
  const replaySafe = step?.type === "script" && step.replay_safe;
  const limit = step?.type === "agent" && attempt.agent?.ending?.retry ? (step.retry ?? 0) : tryLimit(step?.type === "script" ? step : undefined);
  if (!facts.wantStop && !attempt.held && !attempt.stopRequested && !willBeReplaced(facts, attempt) && (outcome === "failed" || (outcome === "lost" && replaySafe)) && attempt.tries < limit) {
    release(attempt, jobs);
    const next = fresh(attempt.step, given, attempt.epoch, attempt.tries + 1);
    if (step?.type === "agent") releaseSource(facts, attempt, jobs);
    else next.resumeFrom = attempt.resumeFrom;
    next.when = attempt.when;
    if (attempt.refreshReuse) next.refreshReuse = true;
    delete attempt.resumeFrom;
    facts.attempts.push(next);
  } else {
    if (outcome === "failed" && step && step.type !== "approval" && step.continue_on_error && !willBeReplaced(facts, attempt)) {
      attempt.toleratedBy = { service: "app", id: "continue_on_error" };
    }
    // A script begins again on the files it got; an agent goes on with its own.
    if (attempt.mayHaveRun && (outcome !== "lost" || filesUnsafe || attempt.agent)) releaseSource(facts, attempt, jobs);
    if (filesUnsafe) release(attempt, jobs);
    else if (attempt.mayHaveRun || attempt.resumeFrom) keep(attempt, given.now, jobs);
    const mayFail = outcome === "failed" && step !== undefined && step.type !== "approval" && Boolean(step.continue_on_error);
    if (entry?.group && !good(attempt) && !mayFail && (outcome === "failed" || outcome === "lost")) {
      const quota = attempt.quotaReached;
      if (outcome === "lost" && quota && groupOf(facts, entry.group)?.fail_fast && automaticQuotaPick(facts, attempt, given.now)) {
        attempt.quotaReached = { ...quota, groupPending: true };
        jobs.push({ do: "agent_time", attempt: attempt.id, launchVersion: quota.launchVersion, at: quota.until });
      } else stopSiblings(facts, attempt, entry.group, given, jobs);
    }
  }
  if (attempt.mayHaveRun) jobs.push({ do: "cleanup", attempt: attempt.id });
  releaseDeferred(facts, jobs);
}

function requestStop(facts: RunFacts, steps: Attempt[], target: Attempt | undefined, given: Given, jobs: RunJob[]) {
  const { now } = given;
  if (!facts.restart && (target ? target.held : facts.wantStop)) return;
  const canceled = facts.restart;
  const canceledRoots = canceled ? restartRoots(canceled) : [];
  delete facts.restart;
  for (const attempt of steps) {
    if (canceled?.held?.includes(attempt.step)) {
      attempt.held = true;
      delete attempt.modelPickAt;
    }
    if (canceled?.resume && canceledRoots.includes(attempt.step) && attempt.resumeUntil !== undefined && attempt.resumeUntil <= now) {
      jobs.push({ do: "expire_resume", attempt: attempt.id, at: now });
    }
  }
  if (!target) facts.wantStop = true;
  else if (canceled && good(target)) {
    const following = affected(facts, steps, target.step).filter((entry) => entry.step !== target?.step);
    if (following.every((entry) => entry.state === "pending")) target.held = true;
    else target = following.find((entry) => active(entry) || entry.state === "pending") ?? target;
  } else if (good(target)) {
    const following = affected(facts, steps, target.step).filter((entry) => entry.step !== target?.step);
    if (following.length > 0 && following.every((entry) => entry.state === "pending")) target.held = true;
  }
  if (target && (active(target) || target.state === "pending" || target.quotaReached?.offer)) target.held = true;
  for (const attempt of target ? [target] : steps) {
    delete attempt.modelPickAt;
    if (attempt.agent && (active(attempt) || (attempt.state === "pending" && ready(facts, steps, attempt) && !facts.restarting)) && attempt.state !== "collecting") {
      stopAgent(facts, attempt, given, jobs);
    } else if (attempt.state === "pending" && ready(facts, steps, attempt) && !facts.restarting) {
      attempt.state = "stopped";
      delete attempt.nextTryAt;
      if (attempt.resumeFrom) keep(attempt, now, jobs);
    } else if (attempt.state === "waiting_input") {
      attempt.state = "stopped";
      attempt.reason = "Stopped.";
    } else if (active(attempt) && !attempt.quiet && !attempt.stopRequested) {
      attempt.stopRequested = true;
      jobs.push({ do: "stop", attempt: attempt.id });
    }
  }
}

const changedTap = () => refuse("changed_meanwhile", "The run changed. Check it again before choosing an action.");

function tap(facts: RunFacts, event: Extract<RunEvent, { is: "tap" }>, given: Given, jobs: RunJob[]) {
  const stop = event.button === "stop_run" || event.button === "stop_step";
  const tryNow = event.button === "try_now";
  const quotaChanged = "The quota wait has changed or ended.";
  if (!stop && event.basis !== facts.basis) return changedTap();
  const steps = current(facts);
  const target = steps.find((attempt) => attempt.step === event.step);
  if (stop && ((event.button === "stop_run" && event.step === undefined) || (event.button === "stop_step" && target))) {
    requestStop(facts, steps, target, given, jobs);
    return ok(null);
  }
  const button = buttons(facts).find((button) => button.name === event.button && button.step === event.step);
  if (!button) return refuse("not_allowed", tryNow ? quotaChanged : "That action is no longer available.");
  if (event.button === "next_model" && target) {
    if (!event.nextModel || !modelIsOffered(target, event.nextModel) || (target.quotaReached?.until ?? 0) <= given.now) return refuse("changed_meanwhile", quotaChanged);
    changeModel(facts, target, event.nextModel, given, jobs);
    return ok(null);
  }
  if (tryNow && target) {
    if (target.modelPick && !target.modelPick.choice) {
      if (expireModelWait(facts, target, given, jobs)) return ok(null);
      queueModelPick(target, given.now, jobs);
      return ok(null);
    }
    if (given.now >= (target.agent?.quota?.deadline ?? Infinity) || !quotaWaits(target).some((wait) => given.now < wait.until)) return refuse("changed_meanwhile", quotaChanged);
    updateAgent(facts, target, { is: "try_quota_now" }, given, jobs);
    return ok(null);
  }
  if (button.needsSendAgain && event.sendAgain === undefined) return refuse("not_allowed", "Choose whether to send the answer again.");
  if (event.button === "continue_anyway" && target) target.toleratedBy = event.by;
  if (event.button === "restart_step" && target) {
    const toReset = affected(facts, steps, target.step);
    facts.restart = { step: target.step, resume: false, held: toReset.filter((attempt) => attempt.held).map((attempt) => attempt.step) };
    facts.wantStop = false;
    for (const attempt of toReset) attempt.held = false;
  }
  if (event.button === "resume_run" || event.button === "resume_step") {
    const targets = target ? [target] : resumeTargets(facts, steps);
    facts.wantStop = false;
    if (event.button === "resume_run") for (const attempt of steps) attempt.held = false;
    if (targets.length > 0 && targets.some((entry) => failed(entry) || entry.state === "stopped")) {
      const first = targets[0];
      if (first) {
        facts.restart = {
          step: first.step,
          ...(targets.length > 1 && { steps: targets.map((entry) => entry.step) }),
          resume: true,
          ...(event.sendAgain !== undefined && { sendAgain: event.sendAgain }),
        };
      }
    } else if (target) {
      target.held = false;
    }
  }
  return ok(null);
}

function addRepairRound(facts: RunFacts, { step, basis, repair: choice }: Extract<RunEvent, { is: "tap" }>, given: Given) {
  if (basis !== facts.basis) return changedTap();
  if (!choice?.agent) return refuse("invalid", "Choose an agent to fix this failure.");
  const repair = repairPlan(facts, step, choice);
  if (!repair.ok) return repair;
  const { compiled, fixer, tolerate } = repair.value;
  const existing = new Set(facts.compiled.steps.map(({ step }) => step.id));
  const attempts = facts.attempts.map((attempt) => ({ ...attempt }));
  const next: RunFacts = { ...facts, compiled, attempts, wantStop: false, restart: { step: fixer, resume: false } };
  const jobs: RunJob[] = [];
  for (const id of tolerate) {
    const attempt = attempts.findLast(({ step }) => step === id);
    if (!attempt) continue;
    attempt.toleratedBy = { service: "app", id: "continue_on_error" };
    const entry = entryOf(next, id);
    if (entry?.group && entry.step.type === "script" && entry.step.workspace === undefined && attempt.resumeUntil !== undefined && !attempt.files && !attempt.filesReleased && attempt.mayHaveRun) {
      attempt.publication = "publishing";
      attempt.publicationFile = fileId.parse(given.newId());
      jobs.push({ do: "publish", attempt: attempt.id });
    }
  }
  for (const { step } of compiled.steps) if (!existing.has(step.id)) attempts.push(fresh(step.id, given));
  return ok({ facts: next, jobs });
}

const savingRepairFiles = (facts: RunFacts) => facts.attempts.some((attempt) => attempt.state === "failed" && attempt.publication);

function publicationBusy(facts: RunFacts, roots: string | string[]) {
  return savingRepairFiles(facts) || affected(facts, current(facts), roots).some((attempt) => attempt.state === "collecting");
}

function beginRestart(facts: RunFacts, given: Given, jobs: RunJob[]) {
  const request = facts.restart;
  if (!request) return false;
  const newRoots = restartRoots(request);
  if (publicationBusy(facts, newRoots)) return false;
  const steps = current(facts);
  const newAffected = affected(facts, steps, newRoots);
  const newAffectedSteps = new Set(newAffected.map((entry) => entry.step));
  const mergedRoots = [...restartingRoots(facts).filter((root) => !newAffectedSteps.has(root)), ...newRoots];
  const rootSet = new Set(newRoots);
  delete facts.restart;
  facts.wantStop = false;
  facts.restarting = mergedRoots[0] ?? request.step;
  if (mergedRoots.length > 1) facts.restartingSteps = mergedRoots;
  else delete facts.restartingSteps;
  for (const old of newAffected) {
    const attempt = fresh(old.step, given, old.epoch + 1);
    attempt.epochConfirmed = false;
    const step = entryOf(facts, old.step)?.step;
    if (!request.resume && rootSet.has(old.step) && step?.type === "script" && step.reuse) attempt.refreshReuse = true;
    const resumes = request.resume && rootSet.has(old.step);
    if (resumes) {
      if (old.modelPick?.choice) attempt.modelPick = old.modelPick;
      if (old.agent) {
        attempt.agent = agentRules.resume(old.agent, request.sendAgain === true, given);
        for (const wait of attempt.agent.waits) {
          if (wait.ask)
            jobs.push({ do: "agent_open", attempt: attempt.id, launchVersion: 0, wait: { ...wait, ask: wait.ask } }, { do: "agent_time", attempt: attempt.id, launchVersion: 0, at: wait.until });
        }
        attempt.state = agentRules.state(attempt.agent);
      }
      attempt.resumeFrom = old.resumeFrom ?? (old.resumeUntil !== undefined && (old.mayHaveRun || old.keptFiles) ? old.id : undefined);
      if (attempt.resumeFrom) {
        delete old.resumeFrom;
        delete old.resumeUntil;
      }
    }
    if (old.agent && !resumes && (active(old) || old.state === "pending" || old.state === "lost")) {
      updateAgent(facts, old, { is: "end", ending: { state: "replaced", reason: "Replaced." } }, given, jobs);
    }
    if (active(old) && old.quiet) jobs.push({ do: "cleanup", attempt: old.id });
    if (active(old) || old.state === "pending") old.state = "replaced";
    facts.attempts.push(attempt);
    jobs.push({ do: "raise_epoch", attempt: attempt.id });
  }
  return true;
}

function pastFence(facts: RunFacts, steps: Attempt[]) {
  const roots = restartingRoots(facts);
  if (roots.length === 0) return false;
  return affected(facts, steps, roots).every((attempt) => attempt.epochConfirmed !== false && facts.attempts.every((old) => old.step !== attempt.step || old.epoch >= attempt.epoch || old.quiet));
}

function endRestart(facts: RunFacts, steps: Attempt[], now: number, jobs: RunJob[]) {
  const roots = restartingRoots(facts);
  if (roots.length === 0 || !pastFence(facts, steps)) return false;
  for (const attempt of affected(facts, steps, roots)) {
    for (const old of facts.attempts) {
      if (old.step === attempt.step && old.epoch < attempt.epoch && old.id !== attempt.resumeFrom) {
        if (old.mayHaveRun || old.keptFiles || old.resumeUntil !== undefined) release(old, jobs);
        releaseSource(facts, old, jobs);
      }
    }
  }
  for (const root of roots) {
    const target = steps.find((attempt) => attempt.step === root);
    if (target && (facts.wantStop || target.held)) {
      target.state = "stopped";
      if (target.resumeFrom) keep(target, now, jobs);
    }
  }
  delete facts.restarting;
  delete facts.restartingSteps;
  releaseDeferred(facts, jobs);
  return true;
}

function waitingToLaunch(facts: RunFacts, steps: Attempt[], now: number) {
  if (facts.wantStop || facts.restart || facts.restarting || savingRepairFiles(facts)) return undefined;
  const readySteps = steps.filter((attempt) => attempt.state === "pending" && !attempt.held && ready(facts, steps, attempt));
  const launchable = readySteps.filter((attempt) => attempt.modelPickAt === undefined);
  return launchable.find((attempt) => (attempt.nextTryAt ?? now) <= now) ?? launchable[0];
}

function knownValues(facts: RunFacts): Known {
  const known: Known = { inputs: facts.inputs, steps: {} };
  for (const old of current(facts)) {
    if (old.state === "succeeded" || old.state === "failed" || old.state === "lost" || old.state === "skipped") {
      known.steps[old.step] = { status: old.state, output: old.output ?? "", tolerated: old.toleratedBy !== undefined };
    }
  }
  return known;
}

function decideGroupWhen(facts: RunFacts, attempt: Attempt, groupId: string, jobs: RunJob[]): boolean {
  const group = groupOf(facts, groupId);
  if (!group?.when) return true;
  const saved = facts.groupWhen?.[groupId]?.[attempt.epoch];
  if (saved) {
    if (!saved.run && attempt.state === "pending") {
      attempt.when = { run: false, saw: saved.saw };
      attempt.state = saved.reason ? "failed" : "skipped";
      if (saved.reason) {
        attempt.reason = saved.reason;
        releaseSource(facts, attempt, jobs);
      }
    }
    return saved.run;
  }
  const members = new Set(membersOf(facts, groupId));
  const pending = current(facts).filter((item) => members.has(item.step) && item.epoch === attempt.epoch);
  const known = knownValues(facts);
  const match = pipelineText.matches(group.when, known);
  const saw = { inputs: { ...known.inputs }, steps: known.steps };
  const groupDecisions = { ...(facts.groupWhen?.[groupId] ?? {}) };
  if (!match.ok) {
    const reason = match.problems[0]?.text ?? "Could not check the group condition.";
    groupDecisions[attempt.epoch] = { run: false, saw, reason };
    facts.groupWhen = { ...(facts.groupWhen ?? {}), [groupId]: groupDecisions };
    for (const member of pending) {
      if (member.state !== "pending") continue;
      member.when = { run: false, saw };
      member.state = "failed";
      member.reason = reason;
      releaseSource(facts, member, jobs);
    }
    return false;
  }
  if (!match.value) {
    groupDecisions[attempt.epoch] = { run: false, saw };
    facts.groupWhen = { ...(facts.groupWhen ?? {}), [groupId]: groupDecisions };
    for (const member of pending) {
      if (member.state !== "pending") continue;
      member.when = { run: false, saw };
      member.state = "skipped";
    }
    return false;
  }
  groupDecisions[attempt.epoch] = { run: true, saw };
  facts.groupWhen = { ...(facts.groupWhen ?? {}), [groupId]: groupDecisions };
  for (const member of pending) {
    const memberStep = entryOf(facts, member.step)?.step;
    if (!memberStep?.when) member.when = { run: true, saw };
  }
  return true;
}

function queueModelPick(attempt: Attempt, at: number, jobs: RunJob[]) {
  attempt.modelPickAt = at;
  jobs.push({ do: "pick_model", attempt: attempt.id, at });
}

function expireModelWait(facts: RunFacts, attempt: Attempt, given: Given, jobs: RunJob[]) {
  if (attempt.state !== "waiting_input" || (attempt.modelPickDeadline ?? Infinity) > given.now) return false;
  delete attempt.modelPickAt;
  delete attempt.modelPickDeadline;
  finish(facts, attempt, "failed", "The usage limit wait expired.", given, jobs);
  return true;
}

function modelLoginReady(facts: RunFacts, id: Attempt["id"], given: Given, jobs: RunJob[]) {
  const steps = current(facts);
  const attempt = steps.find((one) => one.id === id);
  if (facts.wantStop || !attempt || attempt.held || attempt.state !== "waiting_input" || !attempt.modelPick || attempt.modelPick.choice || attempt.modelPick.quota) return;
  if (ready(facts, steps, attempt)) queueModelPick(attempt, given.now, jobs);
}

function modelPicked(facts: RunFacts, event: Extract<RunEvent, { is: "model_picked" }>, given: Given, jobs: RunJob[]) {
  if (facts.wantStop || facts.restart || facts.restarting || savingRepairFiles(facts)) return;
  const steps = current(facts);
  const attempt = steps.find(({ id }) => id === event.attempt);
  if (!attempt || attempt.held || attempt.modelPickAt !== event.at || event.at > given.now) return;
  if (attempt.state !== "pending" && attempt.state !== "waiting_input") return;
  if (expireModelWait(facts, attempt, given, jobs)) return;
  delete attempt.modelPickAt;
  if (!ready(facts, steps, attempt)) return;
  attempt.modelPick = event.pick;
  if (event.pick.choice) {
    delete attempt.reason;
    delete attempt.modelPickDeadline;
    start(facts, attempt, given, jobs);
    return;
  }
  attempt.state = "waiting_input";
  const reset = event.pick.retryAt;
  attempt.reason = event.pick.quota ? (reset === undefined ? "Waiting for usage to reset." : "Waiting for the next usage reset.") : "No model choice is available. Check the choices and try again.";
  if (event.pick.quota) {
    const step = entryOf(facts, attempt.step)?.step;
    if (attempt.modelPickDeadline === undefined) {
      attempt.modelPickDeadline = given.now + (parseDuration((step?.type === "agent" ? step.interaction?.timeout : undefined) ?? "7d") ?? 7 * 86_400_000);
      jobs.push({ do: "look_again", at: attempt.modelPickDeadline });
    }
    const next = Math.max(given.now + 1, reset ?? given.now + quotaDelay(0));
    if (next < attempt.modelPickDeadline) queueModelPick(attempt, next, jobs);
  } else delete attempt.modelPickDeadline;
}

function start(facts: RunFacts, attempt: Attempt, given: Given, jobs: RunJob[]) {
  const entry = entryOf(facts, attempt.step);
  const step = entry?.step;
  if (!step) {
    finish(facts, attempt, "failed", "The step is missing.", given, jobs);
    return;
  }
  if (entry?.group && !attempt.when && !decideGroupWhen(facts, attempt, entry.group, jobs)) return;
  if (step.when && !attempt.when) {
    const known = knownValues(facts);
    const match = pipelineText.matches(step.when, known);
    attempt.when = { run: match.ok && match.value, saw: { inputs: { ...known.inputs }, steps: known.steps } };
    if (!match.ok) {
      attempt.state = "failed";
      attempt.reason = match.problems[0]?.text ?? "Could not check the step condition.";
      releaseSource(facts, attempt, jobs);
      if (entry?.group) stopSiblings(facts, attempt, entry.group, given, jobs);
      return;
    }
    if (!match.value) {
      attempt.state = "skipped";
      return;
    }
  }
  if (step.type === "approval") {
    const known = knownValues(facts);
    const message = pipelineText.fill(step.message, known, "(empty)");
    const shown = step.show?.map((name) => ({ name, filled: pipelineText.fill(`\${{ ${name} }}`, known, "(empty)") })) ?? [];
    const problem = !message.ok ? message.problems[0]?.text : shown.find((item) => !item.filled.ok)?.filled;
    if (!message.ok || shown.some((item) => !item.filled.ok)) {
      finish(
        facts,
        attempt,
        "failed",
        typeof problem === "string" ? problem : problem && !problem.ok ? (problem.problems[0]?.text ?? "Could not fill in the approval.") : "Could not fill in the approval.",
        given,
        jobs,
      );
      return;
    }
    const timeout = parseDuration(step.interaction?.timeout ?? "7d");
    const until = given.now + (timeout ?? 7 * 86_400_000);
    attempt.approval = {
      message: message.value,
      shown: shown.map((item) => ({ name: item.name, value: item.filled.ok ? item.filled.value : "" })),
      until,
    };
    attempt.state = "waiting_input";
    jobs.push({ do: "expire_approval", attempt: attempt.id, at: until });
    return;
  }
  if (step.type === "agent" && !attempt.agent) {
    const prompt = pipelineText.fill(step.prompt ?? "", knownValues(facts));
    if (!prompt.ok || !prompt.value.trim()) {
      finish(facts, attempt, "failed", prompt.ok ? "The agent prompt is empty." : (prompt.problems[0]?.text ?? "Could not fill in the agent prompt."), given, jobs);
      return;
    }
    if (step.pick_from && !attempt.modelPick?.choice) {
      queueModelPick(attempt, given.now, jobs);
      return;
    }
    attempt.agent = agentRules.begin(step.output_schema ? `${prompt.value}\n\n${agentText("output", [JSON.stringify(step.output_schema)])}` : prompt.value, given);
  }
  attempt.state = "starting";
  if (attempt.mayHaveRun) attempt.ranBefore = true;
  attempt.mayHaveRun = true;
  attempt.quiet = false;
  attempt.launchVersion = (attempt.launchVersion ?? 0) + 1;
  delete attempt.nextTryAt;
  if (attempt.agent) updateAgent(facts, attempt, { is: "launch" }, given, jobs);
  jobs.push({ do: "launch", attempt: attempt.id, launchVersion: attempt.launchVersion });
}

function tick(facts: RunFacts, given: Given, jobs: RunJob[]) {
  const steps = current(facts);
  if (!facts.wantStop) for (const step of steps) if (!step.held && !willBeReplaced(facts, step)) expireModelWait(facts, step, given, jobs);
  if (beginRestart(facts, given, jobs)) return;
  if (endRestart(facts, steps, given.now, jobs)) return;
  const attempt = waitingToLaunch(facts, steps, given.now);
  if (!attempt) return;
  if (attempt.nextTryAt !== undefined && attempt.nextTryAt > given.now) jobs.push({ do: "look_again", at: attempt.nextTryAt });
  else start(facts, attempt, given, jobs);
}

export function canExpireRestartEarly(facts: RunFacts): boolean {
  return (
    !facts.restartsExpired &&
    isTerminal(state(facts)) &&
    current(facts).every((attempt) => attempt.state !== "lost") &&
    facts.attempts.every((attempt) => attempt.quiet && !active(attempt) && attempt.epochConfirmed !== false && !attempt.publication)
  );
}

function expireRestart(facts: RunFacts, now: number, jobs: RunJob[], freeSpace?: true) {
  if (freeSpace) {
    if (!canExpireRestartEarly(facts)) return;
    facts.restartsExpired = true;
    facts.spaceReleasedAt = now;
    // No attempt in this finished run can start again, including blocked pending steps.
    for (const attempt of facts.attempts) {
      delete attempt.resumeFrom;
      if (attempt.resumeUntil !== undefined || attempt.mayHaveRun || attempt.keptFiles) releaseCopy(facts, attempt, jobs, true);
    }
    return;
  }
  if (facts.restartsExpired || !isTerminal(state(facts))) return;
  if (facts.endedAt !== undefined && now < facts.endedAt + retention) return;
  facts.restartsExpired = true;
  for (const attempt of facts.attempts) {
    if (attempt.filesReleased) continue;
    if (attempt.mayHaveRun || attempt.keptFiles) {
      if (!needsFiles(facts, attempt)) {
        release(attempt, jobs);
        releaseSource(facts, attempt, jobs);
      } else {
        delete attempt.resumeUntil;
        attempt.releaseWhenUnused = true;
      }
    }
  }
}

function releaseCopy(facts: RunFacts, attempt: Attempt | undefined, jobs: RunJob[], expired = false) {
  if (!attempt || attempt.filesReleased || attempt.publication) return;
  if (expired) return release(attempt, jobs);
  if (!failed(attempt) && attempt.state !== "stopped") return;
  const resumedBy = facts.attempts.some((other) => other.resumeFrom === attempt.id && (other.state === "pending" || active(other) || !other.quiet));
  if (resumedBy || hasReader(facts, attempt)) return;
  const steps = current(facts);
  if (facts.restart && affected(facts, steps, restartRoots(facts.restart)).some((entry) => entry.step === attempt.step)) return;
  const rRoots = restartingRoots(facts);
  if (rRoots.length > 0 && affected(facts, steps, rRoots).some((entry) => entry.step === attempt.step)) return;
  release(attempt, jobs);
}

function agentSettings(step: AgentStep): AgentSettings {
  return {
    interactive: step.interactive === true,
    waitMs: parseDuration(step.interaction?.timeout ?? "7d") ?? 7 * 86_400_000,
    onTimeout: step.interaction?.on_timeout ?? "fail",
    callLimit: step.max_tool_calls,
    workMs: parseDuration(step.timeout ?? STEP_TIMEOUT) ?? undefined,
    checkOutput: step.output_schema !== undefined,
  };
}

function stopAgent(facts: RunFacts, attempt: Attempt, given: Given, jobs: RunJob[]) {
  updateAgent(facts, attempt, { is: "end", ending: { state: "stopped", reason: "Stopped." } }, given, jobs);
}

function updateAgent(facts: RunFacts, attempt: Attempt, event: AgentEvent, given: Given, jobs: RunJob[]) {
  const step = entryOf(facts, attempt.step)?.step;
  if (!attempt.agent || step?.type !== "agent" || attempt.state === "collecting" || good(attempt)) return;
  const before = attempt.state;
  const changed = agentRules.next(attempt.agent, event, agentSettings(step), given);
  attempt.agent = changed.facts;
  for (const job of changed.jobs) jobs.push({ ...job, attempt: attempt.id, launchVersion: attempt.launchVersion ?? 0 });
  attempt.quiet = changed.facts.box === "off";
  attempt.state = agentRules.state(changed.facts);
  if (attempt.state === "collecting" && changed.facts.result) {
    attempt.output = changed.facts.result.output;
    jobs.push({ do: "collect", attempt: attempt.id });
  }
  if ((attempt.state === "lost" || attempt.state === "failed" || attempt.state === "stopped") && before !== attempt.state) {
    finish(facts, attempt, attempt.state, changed.facts.ending?.reason ?? "The agent could not go on.", given, jobs, event.is === "gone" && event.filesUnsafe === true);
  }
  if (attempt.state === "replaced" && event.is === "gone") jobs.push({ do: "cleanup", attempt: attempt.id });
}

function observe(
  facts: RunFacts,
  event: Exclude<RunEvent, { is: "tap" | "time" | "model_picked" | "expire_restart" | "release_copy" | "quota_choices" | "quota_answer" }>,
  given: Given,
  jobs: RunJob[],
) {
  const attempt = facts.attempts.find((entry) => entry.id === event.attempt);
  if (!attempt) return;
  if (event.is === "agent") {
    if ("launchVersion" in event && event.launchVersion !== attempt.launchVersion) return;
    if (!("launchVersion" in event) && !current(facts).some((item) => item.id === attempt.id)) return;
    const agent = attempt.agent;
    const wasQuiet = attempt.quiet;
    const turn = event.event.is === "spool" ? event.event.event : undefined;
    const login = "quotaLogin" in event ? event.quotaLogin : undefined;
    const step = entryOf(facts, attempt.step)?.step;
    if (
      login &&
      step?.type === "agent" &&
      Array.isArray(step.pick_from) &&
      agent?.active &&
      !agent.ending &&
      turn?.is === "turn_ended" &&
      turn.how === "quota" &&
      turn.turn === agent.turn &&
      turn.number > agent.spool
    ) {
      const until = Math.min(turn.until ?? given.now + quotaDelay(agent.quota?.count ?? 0), given.now + agentSettings(step).waitMs);
      attempt.quotaReached = {
        login,
        until,
        launchVersion: attempt.launchVersion ?? 0,
        resetAt: turn.until,
        calls: turn.used ? (agent.usedBefore?.calls ?? 0) + turn.used.calls : turn.calls.total,
        summary: agent.lastWork ?? turn.calls.open[0],
      };
    }
    updateAgent(facts, attempt, event.event, given, jobs);
    if (turn?.is === "turn_ended" && turn.how === "quota" && attempt.quotaReached?.launchVersion === attempt.launchVersion) {
      const wait = attempt.agent?.waits.find(({ for: kind }) => kind === "quota");
      if (wait && attempt.quotaReached) attempt.quotaReached = { ...attempt.quotaReached, until: Math.min(wait.until, attempt.agent?.quota?.deadline ?? Infinity) };
    }
    if (!wasQuiet && attempt.quiet && canChangeModel(facts, attempt) && (attempt.quotaReached?.until ?? 0) > given.now)
      jobs.push({ do: "quota_pick", attempt: attempt.id, launchVersion: attempt.launchVersion ?? 0, at: given.now });
    return;
  }
  if (attempt.agent && attempt.state !== "collecting") {
    // The same agent attempt can have more than one execution. Only the launch refusal already carries a version.
    if (event.is === "refused") {
      if (event.launchVersion !== attempt.launchVersion) return;
      if (attempt.agent.box === "starting") attempt.mayHaveRun = attempt.ranBefore === true;
      updateAgent(facts, attempt, { is: "gone", spool: "read", ...(event.again ? { again: true } : { ending: { state: "failed", reason: event.reason } }) }, given, jobs);
      return;
    }
    if (event.is === "ended" || event.is === "never_started" || event.is === "quiet" || event.is === "started") return;
  }
  if (event.is === "approval_decided" || event.is === "approval_expired") {
    if (attempt.state !== "waiting_input" || !attempt.approval) return;
    const step = entryOf(facts, attempt.step)?.step;
    const expired = attempt.approval.until !== undefined && given.now >= attempt.approval.until;
    if (expired) {
      if (step?.type === "approval" && step.on_expire === "continue") {
        attempt.reason = "Expired.";
        attempt.output = JSON.stringify({ answer: "expired", at: given.now });
        attempt.state = "succeeded";
      } else finish(facts, attempt, "failed", "Expired.", given, jobs);
      return;
    }
    if (event.is === "approval_expired") return;
    const answer = event.approve ? "approved" : "rejected";
    attempt.approval = { ...attempt.approval, answer, by: event.by, at: given.now, ...(event.comment !== undefined && { comment: event.comment }) };
    attempt.output = JSON.stringify({ answer, comment: event.comment ?? "", by: "user" in event.by ? event.by.user : event.by.id, at: given.now });
    if (event.approve || (step?.type === "approval" && step.on_reject === "continue")) attempt.state = "succeeded";
    else finish(facts, attempt, "failed", "Rejected.", given, jobs);
    return;
  }
  if (event.is === "refused" && event.launchVersion !== undefined && event.launchVersion !== attempt.launchVersion) return;
  if (event.is === "resume_expired" && attempt.resumeUntil !== undefined && attempt.resumeUntil <= given.now && !(facts.restart?.resume && restartRoots(facts.restart).includes(attempt.step))) {
    delete attempt.resumeUntil;
    if (!needsFiles(facts, attempt)) {
      release(attempt, jobs);
      releaseSource(facts, attempt, jobs);
    } else {
      attempt.releaseWhenUnused = true;
    }
  }
  const job = (work: "collect" | "publish" | "take_back" | "cleanup") => jobs.push({ do: work, attempt: attempt.id });
  if (event.is === "epoch_confirmed" && attempt.epochConfirmed === false) attempt.epochConfirmed = true;
  if (event.is === "stop_confirmed" && !attempt.quiet) attempt.stopConfirmed = true;
  if (attempt.state === "replaced") {
    if (!attempt.quiet && (event.is === "quiet" || event.is === "ended" || event.is === "never_started" || event.is === "refused")) {
      attempt.quiet = true;
      job("cleanup");
    }
    return;
  }
  if (event.is === "started" && attempt.state === "starting") attempt.state = "running";
  if (event.is === "quiet" && active(attempt)) attempt.quiet = true;
  if (event.is === "never_started" && (attempt.state === "starting" || attempt.state === "running")) {
    attempt.mayHaveRun = false;
    attempt.quiet = true;
    job("cleanup");
    if (facts.wantStop || attempt.held || attempt.stopRequested) {
      attempt.state = "stopped";
      attempt.keptFiles = event.keepFiles;
      if (event.keepFiles || attempt.resumeFrom) keep(attempt, given.now, jobs);
    } else {
      const next = fresh(attempt.step, given, attempt.epoch, attempt.tries);
      next.resumeFrom = attempt.resumeFrom;
      next.when = attempt.when;
      if (attempt.refreshReuse) next.refreshReuse = true;
      next.neverStarted = Math.min((attempt.neverStarted ?? 0) + 1, 6);
      next.nextTryAt = given.now + next.neverStarted * 10_000;
      facts.attempts[facts.attempts.indexOf(attempt)] = next;
      jobs.push({ do: "look_again", at: next.nextTryAt });
    }
  }
  if (event.is === "refused" && attempt.state === "starting") {
    attempt.quiet = true;
    attempt.mayHaveRun = false;
    if (event.again && !facts.wantStop && !attempt.held && !attempt.stopRequested) {
      attempt.state = "pending";
      attempt.nextTryAt = given.now + 60_000;
      jobs.push({ do: "look_again", at: attempt.nextTryAt });
    } else finish(facts, attempt, facts.wantStop || attempt.held || attempt.stopRequested ? "stopped" : "failed", event.reason, given, jobs);
  }
  if (event.is === "ended" && (attempt.state === "starting" || attempt.state === "running")) {
    const { ending } = event;
    const stopping = facts.wantStop || attempt.held || attempt.stopRequested || attempt.stopConfirmed;
    attempt.quiet = true;
    if (event.powerCut || event.filesUnsafe || (!ending.known && !stopping)) finish(facts, attempt, "lost", "The step's result is unclear.", given, jobs, event.filesUnsafe);
    else if (!ending.known || (stopping && !ending.endedBeforeSignal)) finish(facts, attempt, "stopped", "Stopped.", given, jobs, event.filesUnsafe);
    else if (!ending.success) {
      if (event.words) attempt.words = event.words;
      const entry = entryOf(facts, attempt.step);
      const step = entry?.step;
      const limit = tryLimit(step?.type === "script" ? step : undefined);
      if (
        entry?.group &&
        step &&
        step.type !== "approval" &&
        step.continue_on_error &&
        step.workspace === undefined &&
        !event.filesUnsafe &&
        attempt.tries >= limit &&
        !stopping &&
        !willBeReplaced(facts, attempt)
      ) {
        attempt.failedAfterPublish = ending.reason ?? "The script failed.";
        attempt.state = "collecting";
        job("collect");
      } else finish(facts, attempt, "failed", ending.reason ?? "The script failed.", given, jobs, event.filesUnsafe);
    } else {
      attempt.state = "collecting";
      job("collect");
    }
  }
  // Manual fixes can publish the retained workspace of a step that has already ended.
  if (attempt.state === "failed" && attempt.publication) {
    if (event.is === "publish_failed" && attempt.publication === "publishing") {
      attempt.publication = "taking_back";
      job("take_back");
    }
    if ((event.is === "saved" && attempt.publication === "publishing" && event.files === attempt.publicationFile) || (event.is === "not_saved" && attempt.publication === "taking_back")) {
      if (event.is === "saved") attempt.files = event.files;
      delete attempt.publication;
      delete attempt.publicationFile;
      releaseDeferred(facts, jobs);
    }
    return;
  }
  if (attempt.state !== "collecting") return;
  if (event.is === "publishing" && !attempt.publication) {
    attempt.publication = "publishing";
    const step = entryOf(facts, attempt.step)?.step;
    if (step && step.type !== "approval" && step.workspace === undefined) attempt.publicationFile = fileId.parse(given.newId());
    job("publish");
  }
  if (event.is === "publish_failed" && attempt.publication === "publishing") {
    attempt.publication = "taking_back";
    attempt.reason = event.reason;
    job("take_back");
  }
  if (event.is === "not_saved" && attempt.publication !== "publishing") finish(facts, attempt, "failed", event.reason, given, jobs);
  if (event.is === "saved" && attempt.publication === "publishing" && event.files === attempt.publicationFile) {
    if (attempt.failedAfterPublish !== undefined) {
      attempt.files = event.files;
      finish(facts, attempt, "failed", attempt.failedAfterPublish, given, jobs);
      return;
    }
    attempt.state = "succeeded";
    attempt.output = event.output;
    if (event.note) attempt.reason = event.note;
    attempt.files = event.files;
    delete attempt.publication;
    delete attempt.publicationFile;
    job("cleanup");
    releaseSource(facts, attempt, jobs);
    releaseDeferred(facts, jobs);
  }
}

function schedule(facts: RunFacts, given: Given, jobs: RunJob[]) {
  const steps = current(facts);
  const pending = waitingToLaunch(facts, steps, given.now);
  if ((facts.restart && !publicationBusy(facts, restartRoots(facts.restart))) || pastFence(facts, steps) || (pending && (pending.nextTryAt ?? given.now) <= given.now)) {
    jobs.push({ do: "look_again", at: given.now });
  }
}

/** An open page stays valid while the buttons, their attempts and the quota waits stay the same. */
const meaning = (facts: RunFacts) => JSON.stringify([buttons(facts), current(facts).map((attempt) => [attempt.id, quotaWaits(attempt).map((wait) => wait.until)])]);

export const runRules: RunRules = {
  begin(id, compiled, inputs, given) {
    const facts: RunFacts = { id, compiled, inputs, state: "queued", wantStop: false, basis: 0, attempts: compiled.steps.map(({ step }) => fresh(step.id, given)) };
    const jobs: RunJob[] = [];
    schedule(facts, given, jobs);
    return { facts, jobs };
  },
  next(facts, event, given) {
    const repair = event.is === "tap" && event.button === "fix_failure" ? addRepairRound(facts, event, given) : undefined;
    if (repair && !repair.ok) return repair;
    const next: RunFacts = repair?.value.facts ?? { ...facts, attempts: facts.attempts.map((attempt) => ({ ...attempt })) };
    const jobs: RunJob[] = repair?.value.jobs ?? [];
    if (event.is === "tap") {
      if (!repair) {
        const result = tap(next, event, given, jobs);
        if (!result.ok) return result;
      }
    } else if (event.is === "time") tick(next, given, jobs);
    else if (event.is === "quota_choices") quotaChoices(next, event, given, jobs);
    else if (event.is === "quota_answer") {
      const result = answerQuota(next, event, given, jobs);
      if (!result.ok) return result;
    } else if (event.is === "model_login_ready") modelLoginReady(next, event.attempt, given, jobs);
    else if (event.is === "model_picked") modelPicked(next, event, given, jobs);
    else if (event.is === "expire_restart") expireRestart(next, given.now, jobs, event.freeSpace);
    else if (event.is === "release_copy")
      releaseCopy(
        next,
        next.attempts.find(({ id }) => id === event.attempt),
        jobs,
      );
    else observe(next, event, given, jobs);
    for (const attempt of next.attempts) {
      const offer = attempt.quotaReached?.offer;
      if (offer && (offer.until <= given.now || !canChangeModel(next, attempt) || hasPendingAnswer(attempt))) {
        closeQuotaOffer(attempt, offer.until <= given.now ? "expired" : "cancelled", jobs);
        failQuotaGroup(next, attempt, given, jobs);
      }
      if (attempt.quotaReached?.groupPending && (attempt.quotaReached.until <= given.now || !canChangeModel(next, attempt))) failQuotaGroup(next, attempt, given, jobs);
    }
    if (
      next.wantStop === facts.wantStop &&
      next.restart === facts.restart &&
      next.restarting === facts.restarting &&
      next.restartingSteps === facts.restartingSteps &&
      next.restartsExpired === facts.restartsExpired &&
      JSON.stringify(next.groupWhen) === JSON.stringify(facts.groupWhen) &&
      JSON.stringify(next.attempts) === JSON.stringify(facts.attempts)
    ) {
      return ok({ facts, jobs });
    }
    next.state = state(next);
    if (isTerminal(next.state)) {
      if (next.endedAt === undefined) next.endedAt = given.now;
    } else {
      delete next.endedAt;
      delete next.restartsExpired;
    }
    if (meaning(next) !== meaning(facts)) next.basis++;
    schedule(next, given, jobs);
    return ok({ facts: next, jobs });
  },
  buttons,
};
