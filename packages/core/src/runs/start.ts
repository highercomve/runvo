// What starts next, and with which model.
// Each look at the run starts at most one step. A run-wide Stop or Restart blocks all launches.
import { agentRules, agentText, quotaDelay } from "../agents";
import { parseDuration, pipelineText } from "../pipeline";
import type { Attempt, Given, RunEvent, RunFacts, RunJob } from "../types";
import { openApproval } from "./approval";
import { decideGroupWhen, decideStepWhen, knownValues } from "./conditions";
import { finish, updateAgent } from "./ending";
import { savingRepairFiles, stalledRepair } from "./repair";
import { beginRestart, endRestart, pastFence, publicationBusy } from "./restart";
import { current, entryOf, ready, restartRoots, willBeReplaced } from "./steps";

function waitingToLaunch(facts: RunFacts, steps: Attempt[], now: number) {
  if (facts.wantStop || facts.restart || facts.restarting || savingRepairFiles(facts))
    return undefined;
  // biome-ignore format: tests/models look for this exact text
  const readySteps = steps.filter((attempt) => attempt.state === "pending" && !attempt.held && ready(facts, steps, attempt));
  const launchable = readySteps.filter((attempt) => attempt.modelPickAt === undefined);
  return launchable.find((attempt) => (attempt.nextTryAt ?? now) <= now) ?? launchable[0];
}

export function queueModelPick(attempt: Attempt, at: number, jobs: RunJob[]) {
  attempt.modelPickAt = at;
  jobs.push({ do: "pick_model", attempt: attempt.id, at });
}

export function expireModelWait(facts: RunFacts, attempt: Attempt, given: Given, jobs: RunJob[]) {
  if (attempt.state !== "waiting_input" || (attempt.modelPickDeadline ?? Infinity) > given.now)
    return false;
  delete attempt.modelPickAt;
  delete attempt.modelPickDeadline;
  finish(facts, attempt, "failed", "The usage limit wait expired.", given, jobs);
  return true;
}

export function modelLoginReady(facts: RunFacts, id: Attempt["id"], given: Given, jobs: RunJob[]) {
  const steps = current(facts);
  const attempt = steps.find((one) => one.id === id);
  if (
    facts.wantStop ||
    !attempt ||
    attempt.held ||
    attempt.state !== "waiting_input" ||
    !attempt.modelPick ||
    attempt.modelPick.choice ||
    attempt.modelPick.quota
  )
    return;
  if (ready(facts, steps, attempt)) queueModelPick(attempt, given.now, jobs);
}

export function modelPicked(
  facts: RunFacts,
  event: Extract<RunEvent, { is: "model_picked" }>,
  given: Given,
  jobs: RunJob[],
) {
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
  attempt.reason = event.pick.quota
    ? reset === undefined
      ? "Waiting for usage to reset."
      : "Waiting for the next usage reset."
    : "No model choice is available. Check the choices and try again.";
  if (event.pick.quota) {
    const step = entryOf(facts, attempt.step)?.step;
    if (attempt.modelPickDeadline === undefined) {
      attempt.modelPickDeadline =
        given.now +
        (parseDuration((step?.type === "agent" ? step.interaction?.timeout : undefined) ?? "7d") ??
          7 * 86_400_000);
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
  if (
    step.when &&
    !attempt.when &&
    !decideStepWhen(facts, attempt, step.when, entry.group, given, jobs)
  )
    return;
  const repair = entry?.repair;
  const stalled = repair && !repair.manual && stalledRepair(facts, repair.of, repair.round - 1);
  if (stalled) {
    attempt.state = "skipped";
    attempt.reason = stalled;
    return;
  }
  if (step.type === "approval") {
    openApproval(facts, attempt, step, given, jobs);
    return;
  }
  if (step.type === "agent" && !attempt.agent) {
    const prompt = pipelineText.fill(step.prompt ?? "", knownValues(facts));
    if (!prompt.ok || !prompt.value.trim()) {
      finish(
        facts,
        attempt,
        "failed",
        prompt.ok
          ? "The agent prompt is empty."
          : (prompt.problems[0]?.text ?? "Could not fill in the agent prompt."),
        given,
        jobs,
      );
      return;
    }
    if (step.pick_from && !attempt.modelPick?.choice) {
      queueModelPick(attempt, given.now, jobs);
      return;
    }
    attempt.agent = agentRules.begin(
      step.output_schema
        ? `${prompt.value}\n\n${agentText("output", [JSON.stringify(step.output_schema)])}`
        : prompt.value,
      given,
    );
    attempt.agent.checkRetries = attempt.checkRetries;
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

export function tick(facts: RunFacts, given: Given, jobs: RunJob[]) {
  const steps = current(facts);
  if (!facts.wantStop)
    for (const step of steps)
      if (!step.held && !willBeReplaced(facts, step)) expireModelWait(facts, step, given, jobs);
  if (beginRestart(facts, given, jobs)) return;
  if (endRestart(facts, steps, given.now, jobs)) return;
  const attempt = waitingToLaunch(facts, steps, given.now);
  if (!attempt) return;
  if (attempt.nextTryAt !== undefined && attempt.nextTryAt > given.now)
    jobs.push({ do: "look_again", at: attempt.nextTryAt });
  else start(facts, attempt, given, jobs);
}

export function schedule(facts: RunFacts, given: Given, jobs: RunJob[]) {
  const steps = current(facts);
  const pending = waitingToLaunch(facts, steps, given.now);
  if (
    (facts.restart && !publicationBusy(facts, restartRoots(facts.restart))) ||
    pastFence(facts, steps) ||
    (pending && (pending.nextTryAt ?? given.now) <= given.now)
  ) {
    jobs.push({ do: "look_again", at: given.now });
  }
}
