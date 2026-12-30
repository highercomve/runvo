import type { Attempt } from "../types";

export function ranInEpoch(attempts: Attempt[], step: string, epoch: number | undefined) {
  return attempts.some(
    (attempt) => attempt.step === step && attempt.epoch === epoch && attempt.mayHaveRun,
  );
}

export function continuedOnError(attempt: Attempt | undefined) {
  const actor = attempt?.toleratedBy;
  return (
    actor !== undefined &&
    "service" in actor &&
    actor.service === "app" &&
    actor.id === "continue_on_error"
  );
}
