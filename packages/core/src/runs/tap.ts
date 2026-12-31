// What a tap on a button does; the repair of a failure is in repair.ts.
// A Stop always counts. Every other tap counts only if the page showed the run as it is now.
import { type Given, ok, type RunEvent, type RunFacts, type RunJob, refuse } from "../types";
import { buttons, changedTap, resumeTargets } from "./buttons";
import { updateAgent } from "./ending";
import { quotaWaits } from "./limits";
import { changeModel, modelIsOffered } from "./modelChange";
import { expireModelWait, queueModelPick } from "./start";
import { affected, current, failed } from "./steps";
import { requestStop } from "./stop";

export function tap(
  facts: RunFacts,
  event: Extract<RunEvent, { is: "tap" }>,
  given: Given,
  jobs: RunJob[],
) {
  const stop = event.button === "stop_run" || event.button === "stop_step";
  const tryNow = event.button === "try_now";
  const quotaChanged = "The quota wait has changed or ended.";
  if (!stop && event.basis !== facts.basis) return changedTap();
  const steps = current(facts);
  const target = steps.find((attempt) => attempt.step === event.step);
  if (
    stop &&
    ((event.button === "stop_run" && event.step === undefined) ||
      (event.button === "stop_step" && target))
  ) {
    requestStop(facts, steps, target, given, jobs, {
      by: event.by,
      at: given.now,
      source: event.stopSource,
      reason: event.stopReason,
    });
    return ok(null);
  }
  const button = buttons(facts).find(
    (button) => button.name === event.button && button.step === event.step,
  );
  if (!button)
    return refuse("not_allowed", tryNow ? quotaChanged : "That action is no longer available.");
  if (event.button === "next_model" && target) {
    if (
      !event.nextModel ||
      !modelIsOffered(target, event.nextModel) ||
      (target.quotaReached?.until ?? 0) <= given.now
    )
      return refuse("changed_meanwhile", quotaChanged);
    changeModel(facts, target, event.nextModel, given, jobs);
    return ok(null);
  }
  if (tryNow && target) {
    if (target.modelPick && !target.modelPick.choice) {
      if (expireModelWait(facts, target, given, jobs)) return ok(null);
      queueModelPick(target, given.now, jobs);
      return ok(null);
    }
    if (
      given.now >= (target.agent?.quota?.deadline ?? Infinity) ||
      !quotaWaits(target).some((wait) => given.now < wait.until)
    )
      return refuse("changed_meanwhile", quotaChanged);
    updateAgent(facts, target, { is: "try_quota_now" }, given, jobs);
    return ok(null);
  }
  if (button.needsSendAgain && event.sendAgain === undefined)
    return refuse("not_allowed", "Choose whether to send the answer again.");
  if (event.button === "continue_anyway" && target) target.toleratedBy = event.by;
  if (event.button === "restart_step" && target) {
    const toReset = affected(facts, steps, target.step);
    facts.restart = {
      step: target.step,
      resume: false,
      held: toReset.filter((attempt) => attempt.held).map((attempt) => attempt.step),
    };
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
  if (!facts.wantStop)
    for (const attempt of steps)
      if (attempt.state === "pending" && !attempt.held) delete attempt.stoppedBy;
  return ok(null);
}
