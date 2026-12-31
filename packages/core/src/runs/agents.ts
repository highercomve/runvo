// Agent steps: what an agent reports, a usage limit it reached, and a launch that was refused. start.ts begins an agent.
// Every event of an agent goes through `updateAgent`. It is in ending.ts, because the end of one
// agent can stop the agents beside it.
import { quotaDelay } from "../agents";
import type { Attempt, Given, RunEvent, RunFacts, RunJob } from "../types";
import { agentSettings, updateAgent } from "./ending";
import { canChangeModel } from "./limits";
import { current, entryOf } from "./steps";

export function agentReported(
  facts: RunFacts,
  attempt: Attempt,
  event: Extract<RunEvent, { is: "agent" }>,
  given: Given,
  jobs: RunJob[],
) {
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
    const until = Math.min(
      turn.until ?? given.now + quotaDelay(agent.quota?.count ?? 0),
      given.now + agentSettings(step).waitMs,
    );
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
  if (
    turn?.is === "turn_ended" &&
    turn.how === "quota" &&
    attempt.quotaReached?.launchVersion === attempt.launchVersion
  ) {
    const wait = attempt.agent?.waits.find(({ for: kind }) => kind === "quota");
    if (wait && attempt.quotaReached)
      attempt.quotaReached = {
        ...attempt.quotaReached,
        until: Math.min(wait.until, attempt.agent?.quota?.deadline ?? Infinity),
      };
  }
  if (
    !wasQuiet &&
    attempt.quiet &&
    canChangeModel(facts, attempt) &&
    (attempt.quotaReached?.until ?? 0) > given.now
  )
    jobs.push({
      do: "quota_pick",
      attempt: attempt.id,
      launchVersion: attempt.launchVersion ?? 0,
      at: given.now,
    });
}

export function agentRefused(
  facts: RunFacts,
  attempt: Attempt,
  event: Extract<RunEvent, { is: "refused" }>,
  given: Given,
  jobs: RunJob[],
) {
  if (event.launchVersion !== attempt.launchVersion) return;
  if (attempt.agent?.box === "starting") attempt.mayHaveRun = attempt.ranBefore === true;
  updateAgent(
    facts,
    attempt,
    {
      is: "gone",
      spool: "read",
      ...(event.again
        ? { again: true, ...(event.couldntCheck && { checkReason: event.reason }) }
        : { ending: { state: "failed", reason: event.reason, couldntCheck: event.couldntCheck } }),
    },
    given,
    jobs,
  );
}
