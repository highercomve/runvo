import { pipelineText } from "../pipeline";
import { type Attempt, type Button, type Given, id, type Known, ok, type RunEvent, type RunFacts, type RunJob, type RunRules, refuse } from "../types";

const attemptId = id<"attempt">();
const fileId = id<"file">();
const retention = 14 * 24 * 60 * 60 * 1000;
const good = (attempt: Attempt) => attempt.state === "succeeded" || attempt.state === "skipped" || attempt.toleratedBy !== undefined;
const active = (attempt: Attempt) => attempt.state === "starting" || attempt.state === "running" || attempt.state === "collecting";
const failed = (attempt: Attempt) => attempt.state === "failed" || attempt.state === "lost";
const blocked = (attempt: Attempt) => !good(attempt) && (failed(attempt) || attempt.state === "stopped");
const current = (facts: RunFacts) =>
  facts.compiled.steps.flatMap(({ step }) => {
    const attempt = facts.attempts.findLast((entry) => entry.step === step.id);
    return attempt ? [attempt] : [];
  });
const suffix = (steps: Attempt[], step: string) => steps.slice(steps.findIndex((entry) => entry.step === step));
const fresh = (step: string, given: Given, epoch = 1, tries = 0): Attempt => ({
  id: attemptId.parse(given.newId()),
  step,
  epoch,
  tries,
  state: "pending",
  quiet: true,
  held: false,
});
const ready = (steps: Attempt[], attempt: Attempt) => steps.slice(0, steps.indexOf(attempt)).every((entry) => good(entry) && !entry.held);
const runningAgain = (steps: Attempt[], step: string) =>
  suffix(steps, step)
    .filter((entry) => entry.mayHaveRun)
    .map((entry) => entry.step);
const firstBlocked = (steps: Attempt[]) => steps.find(blocked);
const canResume = (attempt: Attempt) => attempt.resumeUntil !== undefined || (!attempt.mayHaveRun && !attempt.filesReleased);

function buttons(facts: RunFacts): Button[] {
  const steps = current(facts);
  const result: Button[] = [];
  const add = (name: Button["name"], attempt: Attempt | undefined, runsAgain: string[] = [], warning?: string) => {
    result.push({ name, ...(attempt && { step: attempt.step }), runsAgain, ...(warning && { warning }) });
  };
  const stoppable = (attempt: Attempt) =>
    active(attempt) || facts.restarting === attempt.step || facts.restart?.step === attempt.step || (attempt.state === "pending" && !facts.wantStop && ready(steps, attempt));
  if (!facts.wantStop && (facts.restart || steps.some(stoppable))) add("stop_run", undefined);

  const blocker = firstBlocked(steps);
  if (!facts.restart && !facts.restarting && !steps.some(active) && (facts.wantStop || blocker || steps.some((entry) => entry.held)) && (!blocker || canResume(blocker))) {
    add("resume_run", undefined, blocker ? runningAgain(steps, blocker.step) : [], blocker?.mayHaveRun ? "Runs again from the beginning on its saved files." : undefined);
  }
  for (const attempt of steps) {
    if (!attempt.held && stoppable(attempt)) add("stop_step", attempt);
    if (failed(attempt) && !attempt.toleratedBy && !attempt.held && !facts.wantStop && !facts.restart && !facts.restarting) add("continue_anyway", attempt);
    if (!facts.restart && attempt.state !== "pending" && ready(steps, attempt)) add("restart_step", attempt, runningAgain(steps, attempt.step));
    if (!facts.restart && !facts.restarting && (blocked(attempt) || (good(attempt) && attempt.held)) && ready(steps, attempt) && (good(attempt) || canResume(attempt))) {
      add("resume_step", attempt, blocked(attempt) ? runningAgain(steps, attempt.step) : [], attempt.mayHaveRun && blocked(attempt) ? "Runs again from the beginning on its saved files." : undefined);
    }
  }
  return result;
}

function state(facts: RunFacts): RunFacts["state"] {
  const steps = current(facts);
  if (facts.restart || facts.restarting || facts.attempts.some((attempt) => !attempt.quiet) || steps.some(active)) return "running";
  if (facts.wantStop || steps.some((attempt) => attempt.held || attempt.state === "stopped")) return "stopped";
  if (steps.some(blocked)) return "failed";
  return steps.every(good) ? "succeeded" : "running";
}

function release(attempt: Attempt, jobs: RunJob[]) {
  if (attempt.filesReleased) return;
  attempt.filesReleased = true;
  delete attempt.resumeUntil;
  jobs.push({ do: "release_files", attempt: attempt.id });
}

function keep(attempt: Attempt, now: number, jobs: RunJob[]) {
  attempt.resumeUntil = now + retention;
  jobs.push({ do: "expire_resume", attempt: attempt.id, at: attempt.resumeUntil });
}

function finish(facts: RunFacts, attempt: Attempt, outcome: "failed" | "lost" | "stopped", reason: string, given: Given, jobs: RunJob[]) {
  attempt.state = outcome;
  attempt.reason = reason;
  attempt.quiet = true;
  delete attempt.publication;
  delete attempt.publicationFile;
  const step = facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
  const replaySafe = step?.type === "script" && step.replay_safe;
  const limit = step?.type === "script" ? (step.retry ?? (replaySafe ? 2 : 0)) : 0;
  if (!facts.wantStop && !attempt.held && !attempt.stopRequested && !facts.restart && (outcome === "failed" || (outcome === "lost" && replaySafe)) && attempt.tries < limit) {
    release(attempt, jobs);
    facts.attempts.push(fresh(attempt.step, given, attempt.epoch, attempt.tries + 1));
  } else if (outcome === "failed" && step?.type === "script" && step.continue_on_error && !attempt.held && !facts.wantStop && !facts.restart) {
    attempt.toleratedBy = { service: "app", id: "continue_on_error" };
  } else if (attempt.mayHaveRun) keep(attempt, given.now, jobs);
  if (attempt.mayHaveRun) jobs.push({ do: "cleanup", attempt: attempt.id });
  const source = facts.attempts.find((entry) => entry.id === attempt.resumeFrom);
  if (source) release(source, jobs);
}

function requestStop(facts: RunFacts, steps: Attempt[], target: Attempt | undefined, jobs: RunJob[]) {
  if (!facts.restart && (target ? target.held : facts.wantStop)) return;
  const canceling = facts.restart !== undefined;
  delete facts.restart;
  if (!target) facts.wantStop = true;
  else if (
    active(target) ||
    target.state === "pending" ||
    (canceling &&
      good(target) &&
      suffix(steps, target.step)
        .slice(1)
        .every((entry) => entry.state === "pending"))
  )
    target.held = true;
  for (const attempt of target ? [target] : steps) {
    if (attempt.state === "pending" && ready(steps, attempt) && !facts.restarting) {
      attempt.state = "stopped";
      delete attempt.nextTryAt;
    } else if (active(attempt) && !attempt.quiet && !attempt.stopRequested) {
      attempt.stopRequested = true;
      jobs.push({ do: "stop", attempt: attempt.id });
    }
  }
}

function tap(facts: RunFacts, event: Extract<RunEvent, { is: "tap" }>, jobs: RunJob[]) {
  const stop = event.button === "stop_run" || event.button === "stop_step";
  if (!stop && event.basis !== facts.basis) return refuse("changed_meanwhile", "The run changed. Check it again before choosing an action.");
  const steps = current(facts);
  const target = steps.find((attempt) => attempt.step === event.step);
  if (stop && ((event.button === "stop_run" && event.step === undefined) || (event.button === "stop_step" && target))) {
    requestStop(facts, steps, target, jobs);
    return ok(null);
  }
  if (!buttons(facts).some((button) => button.name === event.button && button.step === event.step)) return refuse("not_allowed", "That action is no longer available.");
  if (event.button === "continue_anyway" && target) target.toleratedBy = event.by;
  if (event.button === "restart_step" && target) {
    facts.restart = { step: target.step, resume: false };
    for (const attempt of suffix(steps, target.step)) attempt.held = false;
  }
  if (event.button === "resume_run" || event.button === "resume_step") {
    const blocker = target ?? firstBlocked(steps);
    facts.wantStop = false;
    if (blocker && !good(blocker)) facts.restart = { step: blocker.step, resume: true };
    else for (const attempt of target ? [target] : steps) attempt.held = false;
  }
  return ok(null);
}

function publicationBusy(facts: RunFacts, step: string) {
  return suffix(current(facts), step).some((attempt) => attempt.state === "collecting");
}

function beginRestart(facts: RunFacts, given: Given, jobs: RunJob[]) {
  const request = facts.restart;
  if (!request || publicationBusy(facts, request.step)) return false;
  delete facts.restart;
  facts.wantStop = false;
  facts.restarting = request.step;
  for (const old of suffix(current(facts), request.step)) {
    const attempt = fresh(old.step, given, old.epoch + 1);
    attempt.epochConfirmed = false;
    if (request.resume && old.step === request.step) attempt.resumeFrom = old.resumeUntil !== undefined ? old.id : old.resumeFrom;
    if (active(old) || old.state === "pending") old.state = "replaced";
    if (old.id === attempt.resumeFrom) delete old.resumeUntil;
    facts.attempts.push(attempt);
    jobs.push({ do: "raise_epoch", attempt: attempt.id });
  }
  return true;
}

function pastFence(facts: RunFacts, steps: Attempt[]) {
  if (!facts.restarting) return false;
  return suffix(steps, facts.restarting).every((attempt) => attempt.epochConfirmed !== false && facts.attempts.every((old) => old.step !== attempt.step || old.epoch >= attempt.epoch || old.quiet));
}

function endRestart(facts: RunFacts, steps: Attempt[], jobs: RunJob[]) {
  const target = steps.find((attempt) => attempt.step === facts.restarting);
  if (!target || !pastFence(facts, steps)) return false;
  for (const attempt of suffix(steps, target.step)) {
    for (const old of facts.attempts) {
      if (old.step === attempt.step && old.epoch < attempt.epoch && old.id !== attempt.resumeFrom && (old.mayHaveRun || old.resumeUntil !== undefined)) release(old, jobs);
    }
  }
  if (facts.wantStop || target.held) target.state = "stopped";
  delete facts.restarting;
  return true;
}

function due(facts: RunFacts, steps: Attempt[], now: number) {
  if (facts.wantStop || facts.restart || facts.restarting) return undefined;
  return steps.find((attempt) => attempt.state === "pending" && !attempt.held && ready(steps, attempt) && (attempt.nextTryAt ?? now) <= now);
}

function start(facts: RunFacts, attempt: Attempt, given: Given, jobs: RunJob[]) {
  const step = facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
  if (step?.type !== "script") {
    finish(facts, attempt, "failed", "Only script steps can run here.", given, jobs);
    return;
  }
  if (step.when) {
    const known: Known = { inputs: facts.inputs, steps: {} };
    for (const old of current(facts)) {
      if (old.state === "succeeded" || old.state === "failed" || old.state === "lost" || old.state === "skipped") {
        known.steps[old.step] = { status: old.state, output: old.output ?? "", tolerated: old.toleratedBy !== undefined };
      }
    }
    const match = pipelineText.matches(step.when, known);
    if (!match.ok) return finish(facts, attempt, "failed", match.problems[0]?.text ?? "Could not check the step condition.", given, jobs);
    if (!match.value) {
      attempt.state = "skipped";
      return;
    }
  }
  attempt.state = "starting";
  attempt.mayHaveRun = true;
  attempt.quiet = false;
  delete attempt.nextTryAt;
  jobs.push({ do: "launch", attempt: attempt.id });
}

function tick(facts: RunFacts, given: Given, jobs: RunJob[]) {
  if (beginRestart(facts, given, jobs)) return;
  const steps = current(facts);
  if (endRestart(facts, steps, jobs)) return;
  const attempt = due(facts, steps, given.now);
  if (attempt) start(facts, attempt, given, jobs);
}

function observe(facts: RunFacts, event: Exclude<RunEvent, { is: "tap" | "time" }>, given: Given, jobs: RunJob[]) {
  const attempt = facts.attempts.find((entry) => entry.id === event.attempt);
  if (!attempt) return;
  if (event.is === "resume_expired" && attempt.resumeUntil !== undefined && attempt.resumeUntil <= given.now && !(facts.restart?.resume && facts.restart.step === attempt.step)) {
    release(attempt, jobs);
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
    attempt.state = facts.wantStop || attempt.held ? "stopped" : "replaced";
    job("cleanup");
    if (attempt.state === "stopped" && event.keepFiles) keep(attempt, given.now, jobs);
    if (attempt.state === "replaced") {
      const next = fresh(attempt.step, given, attempt.epoch, attempt.tries);
      next.resumeFrom = attempt.resumeFrom;
      facts.attempts.push(next);
    }
  }
  if (event.is === "refused" && attempt.state === "starting") {
    attempt.quiet = true;
    attempt.mayHaveRun = false;
    if (event.again && !facts.wantStop && !attempt.held) {
      attempt.state = "replaced";
      const next = fresh(attempt.step, given, attempt.epoch, attempt.tries);
      next.resumeFrom = attempt.resumeFrom;
      next.nextTryAt = given.now + 60_000;
      facts.attempts.push(next);
      jobs.push({ do: "look_again", at: next.nextTryAt });
    } else finish(facts, attempt, facts.wantStop || attempt.held ? "stopped" : "failed", event.reason, given, jobs);
  }
  if (event.is === "ended" && (attempt.state === "starting" || attempt.state === "running")) {
    const { ending } = event;
    const stopping = facts.wantStop || attempt.held || attempt.stopRequested || attempt.stopConfirmed;
    attempt.quiet = true;
    if (event.powerCut || (!ending.known && !stopping)) finish(facts, attempt, "lost", "The step's result is unclear.", given, jobs);
    else if (!ending.known || (stopping && !ending.endedBeforeSignal)) finish(facts, attempt, "stopped", "Stopped.", given, jobs);
    else if (!ending.success) finish(facts, attempt, "failed", ending.reason ?? "The script failed.", given, jobs);
    else {
      attempt.state = "collecting";
      job("collect");
    }
  }
  if (attempt.state !== "collecting") return;
  if (event.is === "publishing" && !attempt.publication) {
    attempt.publication = "publishing";
    const step = facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
    if (step?.type === "script" && step.workspace !== "none") attempt.publicationFile = fileId.parse(given.newId());
    job("publish");
  }
  if (event.is === "publish_failed" && attempt.publication === "publishing") {
    attempt.publication = "taking_back";
    attempt.reason = event.reason;
    job("take_back");
  }
  if (event.is === "not_saved" && attempt.publication !== "publishing") finish(facts, attempt, "failed", event.reason, given, jobs);
  if (event.is === "saved" && attempt.publication === "publishing" && event.files === attempt.publicationFile) {
    attempt.state = "succeeded";
    attempt.output = event.output;
    attempt.files = event.files;
    delete attempt.publication;
    delete attempt.publicationFile;
    job("cleanup");
    const source = facts.attempts.find((entry) => entry.id === attempt.resumeFrom);
    if (source) release(source, jobs);
  }
}

function schedule(facts: RunFacts, given: Given, jobs: RunJob[]) {
  const steps = current(facts);
  if ((facts.restart && !publicationBusy(facts, facts.restart.step)) || pastFence(facts, steps) || due(facts, steps, given.now)) {
    jobs.push({ do: "look_again", at: given.now });
  }
}

/** What a tap refers to: the buttons, and the attempts they are about. While this stays the same, an open page stays valid. */
const meaning = (facts: RunFacts) => JSON.stringify([buttons(facts), current(facts).map((attempt) => attempt.id)]);

export const runRules: RunRules = {
  begin(id, compiled, inputs, given) {
    const facts: RunFacts = { id, compiled, inputs, state: "queued", wantStop: false, basis: 0, attempts: compiled.steps.map(({ step }) => fresh(step.id, given)) };
    const jobs: RunJob[] = [];
    schedule(facts, given, jobs);
    return { facts, jobs };
  },
  next(facts, event, given) {
    const next: RunFacts = { ...facts, attempts: facts.attempts.map((attempt) => ({ ...attempt })) };
    const jobs: RunJob[] = [];
    if (event.is === "tap") {
      const result = tap(next, event, jobs);
      if (!result.ok) return result;
    } else if (event.is === "time") tick(next, given, jobs);
    else observe(next, event, given, jobs);
    if (next.wantStop === facts.wantStop && next.restart === facts.restart && next.restarting === facts.restarting && JSON.stringify(next.attempts) === JSON.stringify(facts.attempts)) {
      return ok({ facts, jobs });
    }
    next.state = state(next);
    if (meaning(next) !== meaning(facts)) next.basis++;
    schedule(next, given, jobs);
    return ok({ facts: next, jobs });
  },
  buttons,
};
