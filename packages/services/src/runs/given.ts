import type { Operations, StepGiven } from "@runvo/api";
import { type AgentMessage, type Attempt, ok, refuse, STEP_TIMEOUT } from "@runvo/core";
import type { ReadTx, Vault } from "@runvo/ports";
import { callLimitOf } from "../agents/steps";
import { maskRunText } from "../connections";

type Input = Operations["run.given"]["in"];

function delivered(message: AgentMessage, previous: AgentMessage | undefined): boolean {
  if (message.kind === "prompt" || message.state === "due") return false;
  if (!previous) return true;
  if (previous.state === "in_doubt") return message.state !== "withdrawn";
  if (previous.state !== "due") return false;
  // Resume retires these queued notices and creates new ones instead.
  return !["continue", "warning", "closed"].includes(message.kind);
}

function messagesOf(
  attempt: Attempt | undefined,
  attempts: Attempt[],
  mask: (text: string) => string,
) {
  // resumeFrom tracks files and can be cleared. Resume copies messages from the preceding attempt
  // of this step.
  const previous =
    attempt &&
    attempts.slice(0, attempts.indexOf(attempt)).findLast(({ step }) => step === attempt.step);
  const inherited = new Map((previous?.agent?.messages ?? []).map((item) => [item.id, item]));
  return (
    (attempt?.agent?.messages ?? [])
      .filter((item) => delivered(item, inherited.get(item.id)))
      // Resent messages keep their original IDs and are sent before the new messages.
      .sort(
        (a, b) =>
          Number(inherited.has(b.id)) - Number(inherited.has(a.id)) || a.id.localeCompare(b.id),
      )
      .map(({ id, kind, state, text }) => ({
        id,
        kind,
        text: mask(text),
        ...(state === "in_doubt" && { inDoubt: true as const }),
      }))
  );
}

export function stepGiven(tx: ReadTx, vault: Vault | undefined, input: Input) {
  const run = tx.table("runs").get(input.id);
  const attempt =
    "attempt" in input
      ? run?.facts.attempts.find(({ id }) => id === input.attempt)
      : run?.facts.attempts.findLast(({ step }) => step === input.step);
  const name = "step" in input ? input.step : attempt?.step;
  const entry = run?.facts.compiled.steps.find(({ step }) => step.id === name);
  const step = entry?.step;
  if (!run || !step || step.type === "approval")
    return refuse("not_found", "There is no such step or attempt.");
  const mask = maskRunText(tx, vault, run.id);
  if (step.type === "script")
    return ok<StepGiven>({
      type: "script",
      image: mask(step.image),
      command: mask(step.run),
      env: Object.keys(step.env ?? {}),
      secrets: step.secrets ?? [],
    });

  const agent = attempt?.agent;
  const prompt = agent?.messages.find(({ kind }) => kind === "prompt");
  const text: Extract<StepGiven, { type: "agent" }>["text"] =
    agent && !agent.messages.length
      ? { state: "removed" }
      : !prompt || prompt.state === "due"
        ? {
            state: attempt?.state === "skipped" ? "skipped" : "template",
            prompt: mask(step.prompt ?? ""),
          }
        : {
            state: "recorded",
            prompt: mask(prompt.text),
            messages: messagesOf(attempt, run.facts.attempts, mask),
          };
  const savedKey = entry.repair?.manual ? entry.repair.savedAgentOf : (entry.repair?.of ?? step.id);
  const saved =
    savedKey &&
    tx.table("pipeline_versions").get(`${run.pipeline}/${run.version}`)?.savedAgents?.[savedKey];
  const moreWork = attempt
    ? tx
        .table("asks")
        .find({ attempt: attempt.id, kind: "work_limit", state: "answered" })
        .filter(({ choices }) => !choices).length
    : 0;
  const settings = attempt?.modelPick?.choice ?? step;
  return ok<StepGiven>({
    type: "agent",
    ...(settings.agent && { agent: mask(settings.agent) }),
    ...(settings.model && { model: mask(settings.model) }),
    ...(settings.effort && { effort: mask(settings.effort) }),
    ...(attempt?.modelPick && {
      pickReasons: (attempt.modelPick.explanations ?? attempt.modelPick.reasons).map(mask),
    }),
    ...(agent?.model && { actualModel: agent.model }),
    ...(saved && { saved: { name: saved.name, version: saved.version.version } }),
    timeout: step.timeout ?? STEP_TIMEOUT,
    callLimit: callLimitOf(step) * (1 + moreWork),
    text,
  });
}
