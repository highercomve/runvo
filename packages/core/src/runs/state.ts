// The state of the whole run, worked out from its steps.
// A run isn't over while one of its steps can still begin by itself.
import type { Attempt, RunFacts } from "../types";
import { active, blocked, current, good, ready } from "./steps";

export const hasReadyPending = (facts: RunFacts, steps: Attempt[]) =>
  !facts.wantStop &&
  steps.some((entry) => entry.state === "pending" && !entry.held && ready(facts, steps, entry));

export function state(facts: RunFacts): RunFacts["state"] {
  const steps = current(facts);
  if (
    facts.restart ||
    facts.restarting ||
    facts.attempts.some(
      (attempt) => !attempt.quiet && (!attempt.agent || attempt.state !== "waiting_input"),
    ) ||
    steps.some((attempt) => active(attempt) && attempt.state !== "waiting_input")
  )
    return "running";
  // A step that starts next: the run must not count as over in between, or it would give its
  // concurrency key away.
  if (hasReadyPending(facts, steps)) return "running";
  if (steps.some((attempt) => attempt.state === "waiting_input")) return "waiting";
  if (facts.wantStop || steps.some((attempt) => attempt.held)) return "stopped";
  if (steps.some((attempt) => blocked(attempt) && attempt.state !== "stopped")) return "failed";
  if (steps.some((attempt) => attempt.state === "stopped")) return "stopped";
  return steps.every(good) ? "succeeded" : "running";
}

export const isTerminal = (runState: RunFacts["state"]) =>
  runState === "succeeded" ||
  runState === "failed" ||
  runState === "stopped" ||
  runState === "interrupted";
