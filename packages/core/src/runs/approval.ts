// An approval step: opening it, and your answer or its time running out.
// Once its time is over an answer no longer counts, even if nothing has noticed yet that it ran
// out.
import { parseDuration, pipelineText } from "../pipeline";
import type { ApprovalStep, Attempt, Given, RunEvent, RunFacts, RunJob } from "../types";
import { knownValues } from "./conditions";
import { finish } from "./ending";
import { entryOf } from "./steps";

export function openApproval(
  facts: RunFacts,
  attempt: Attempt,
  step: ApprovalStep,
  given: Given,
  jobs: RunJob[],
) {
  const known = knownValues(facts);
  const message = pipelineText.fill(step.message, known, "(empty)");
  const shown =
    step.show?.map((name) => ({
      name,
      filled: pipelineText.fill(`\${{ ${name} }}`, known, "(empty)"),
    })) ?? [];
  const problem = !message.ok
    ? message.problems[0]?.text
    : shown.find((item) => !item.filled.ok)?.filled;
  if (!message.ok || shown.some((item) => !item.filled.ok)) {
    finish(
      facts,
      attempt,
      "failed",
      typeof problem === "string"
        ? problem
        : problem && !problem.ok
          ? (problem.problems[0]?.text ?? "Could not fill in the approval.")
          : "Could not fill in the approval.",
      given,
      jobs,
    );
    return;
  }
  const timeout = parseDuration(step.interaction?.timeout ?? "7d");
  const until = given.now + (timeout ?? 7 * 86_400_000);
  attempt.approval = {
    message: message.value,
    shown: shown.map((item) => ({
      name: item.name,
      value: item.filled.ok ? item.filled.value : "",
    })),
    until,
  };
  attempt.state = "waiting_input";
  jobs.push({ do: "expire_approval", attempt: attempt.id, at: until });
}

export function closeApproval(
  facts: RunFacts,
  attempt: Attempt,
  event: Extract<RunEvent, { is: "approval_decided" | "approval_expired" }>,
  given: Given,
  jobs: RunJob[],
) {
  if (attempt.state !== "waiting_input" || !attempt.approval) return;
  const step = entryOf(facts, attempt.step)?.step;
  const expired = attempt.approval.until !== undefined && given.now >= attempt.approval.until;
  if (expired) {
    if (step?.type === "approval" && step.on_expire === "continue") {
      attempt.reason = "Nobody answered the approval in time.";
      attempt.output = JSON.stringify({ answer: "expired", at: given.now });
      attempt.state = "succeeded";
    } else finish(facts, attempt, "failed", "Nobody answered the approval in time.", given, jobs);
    return;
  }
  if (event.is === "approval_expired") return;
  const answer = event.approve ? "approved" : "rejected";
  attempt.approval = {
    ...attempt.approval,
    answer,
    by: event.by,
    at: given.now,
    ...(event.comment !== undefined && { comment: event.comment }),
  };
  attempt.output = JSON.stringify({
    answer,
    comment: event.comment ?? "",
    by: "user" in event.by ? event.by.user : event.by.id,
    at: given.now,
  });
  if (event.approve || (step?.type === "approval" && step.on_reject === "continue"))
    attempt.state = "succeeded";
  else finish(facts, attempt, "failed", "Rejected.", given, jobs);
}
