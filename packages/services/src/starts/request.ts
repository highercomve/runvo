import { type Caller, type Compiled, ok, pipelineText, policyRules, type Result, type RunId, refuse } from "@runvo/core";
import type { Clock, Tx } from "@runvo/ports";
import type { Services, StartRequest } from "../interfaces";
import { memoryMb } from "../runs/launch";

/** A start by a tap of the person who asks, with nobody else's code or text. */
export const byOwner = ({ actor }: Caller): Pick<StartRequest, "by" | "origin" | "tapped"> => ({
  by: actor,
  origin: { starter: "user" in actor ? "owner" : "authenticated", code: { none: true }, text: [] },
  tapped: true,
});

/** What a pipeline may say, but the engine can't do yet. */
function notYet({ pipeline, steps }: Compiled): Result<null> {
  const no = (what: string, step?: string) => refuse("unavailable", `${what} can't run yet.`, step ? { step } : undefined);
  if (pipeline.workspace) return no("Pipelines that get code from a repository");
  if (pipeline.concurrency) return no('Pipelines with "concurrency"');
  for (const { step, group } of steps) {
    if (group) return no("Parallel steps", step.id);
    if (step.type !== "script") return no(step.type === "agent" ? "Agent steps" : "Approval steps", step.id);
    if (step.secrets?.length || step.tools?.length) return no("Steps with secrets or tools", step.id);
    if (step.resources?.memory && !memoryMb(step.resources.memory)) return refuse("invalid", 'Write the memory like "512m" or "2g".', { step: step.id, field: "resources.memory" });
  }
  return ok(null);
}

/** Checks a start and makes its run, in one transaction. Without a version it takes the newest. The same start key always gives the same run. */
export function startRun(tx: Tx, clock: Clock, { runs, system }: Services, start: StartRequest, version?: number): Result<{ run: RunId }> {
  const { pipeline: id, by, startKey, origin, tapped } = start;
  const before = tx.table("start_requests").get(startKey)?.run;
  if (before) return ok({ run: before });

  const pipeline = tx.table("pipelines").get(id);
  const saved = pipeline?.removedAt === undefined ? tx.table("pipeline_versions").get(`${id}/${version ?? pipeline?.version}`) : undefined;
  if (!pipeline || !saved) return refuse("not_found", "There is no such pipeline.");
  if (!tapped && system.pausedAt(pipeline.project, clock.now())) return refuse("paused", "Runvo is paused.");
  if (origin.starter !== "owner" || !("none" in origin.code) || origin.text.length) return refuse("unavailable", "Only you can start runs yet.");
  const able = notYet(saved.compiled);
  if (!able.ok) return able;
  const inputs = pipelineText.inputs(saved.compiled.pipeline, start.inputs);
  if (!inputs.ok) return inputs;
  const broken = Object.entries(saved.images).find(([, image]) => !image.digest && image.problem);
  if (broken) return refuse("unavailable", `The image ${broken[0]} can't be fetched: ${broken[1].problem}`);
  // One that is still being fetched is fine: its step waits for the digest.
  const allowed = policyRules.check(saved.compiled, { project: pipeline.project, trust: "trusted", images: Object.keys(saved.images) });
  if (!allowed.ok) return allowed;

  const request = { id: startKey, pipeline: id, version: saved.version, inputs: inputs.value, by, startKey, origin, state: "checking" as const, at: clock.now() };
  tx.table("start_requests").add(request);
  const run = runs.create(tx, { ...start, inputs: inputs.value }, saved.compiled, "trusted");
  tx.table("start_requests").replace(request, { ...request, state: "started", run });
  return ok({ run });
}
