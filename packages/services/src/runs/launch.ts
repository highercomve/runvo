import { type Attempt, envFits, type Known, ok, parseDuration, pipelineText, type Result, type RunFacts, refuse, type ScriptStep } from "@runvo/core";
import type { Backend, ReadTx, Row } from "@runvo/ports";
import { executionOf } from "./change";

type LaunchSpec = Parameters<Backend["launch"]>[0];
const LIMITS = { timeout: "2h", cpu: 2, memory: "4g", diskMb: 20_480, logMb: 200 };

/** "512m" or "2g". */
export function memoryMb(text: string): number | undefined {
  const [, count, unit] = /^(\d{1,6})(m|g)$/i.exec(text) ?? [];
  return Number(count) * (unit?.toLowerCase() === "g" ? 1024 : 1) || undefined;
}

function known(facts: RunFacts): Known {
  const steps: Known["steps"] = {};
  for (const { step, state, output = "", toleratedBy } of facts.attempts) {
    if (state === "succeeded" || state === "failed" || state === "lost" || state === "skipped") steps[step] = { status: state, output, tolerated: toleratedBy !== undefined };
    else delete steps[step];
  }
  return { inputs: facts.inputs, steps };
}

function environment(step: ScriptStep, facts: RunFacts): Result<Record<string, string>> {
  const env: Record<string, string> = {};
  const values = known(facts);
  for (const [name, text] of Object.entries(step.env ?? {})) {
    const filled = pipelineText.fill(text, values);
    if (!filled.ok) return refuse("invalid", `${name}: ${filled.problems[0]?.text ?? "can't be filled in."}`);
    env[name] = filled.value;
  }
  const fits = envFits(env);
  return fits.ok ? ok(env) : fits;
}

/** The files of the last step before this one that has any, or the run's checked-out repository. */
function filesBefore(facts: RunFacts, step: ScriptStep, checkoutFile?: LaunchSpec["files"]["from"]): LaunchSpec["files"]["from"] {
  if (step.workspace === "none") return "none";
  const names = facts.compiled.steps.map((entry) => entry.step.id);
  const before = names.slice(0, names.indexOf(step.id)).map((name) => facts.attempts.findLast((attempt) => attempt.step === name));
  return before.findLast((attempt) => attempt?.state === "succeeded" && attempt.files)?.files ?? checkoutFile ?? "empty";
}

/** What the runner is asked to start. Made only from saved facts, so it is the same each time. "wait": the image is still being fetched. */
export function launchSpec(tx: ReadTx, { facts, pipeline, version, startKey, checkoutFile }: Row<"runs">, attempt: Attempt, execution: Row<"executions">): Result<LaunchSpec> | "wait" {
  const step = facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
  if (step?.type !== "script") return refuse("invalid", "Only script steps can run here.");
  const image = tx.table("pipeline_versions").get(`${pipeline}/${version}`)?.images[step.image];
  if (!image) return refuse("not_found", `The image ${step.image} isn't part of this version.`);
  if (!image.digest) return image.problem ? refuse("unavailable", `The image ${step.image} can't be fetched: ${image.problem}`) : "wait";
  const env = environment(step, facts);
  if (!env.ok) return env;
  const goOnWith = executionOf(tx, attempt.resumeFrom)?.id;
  const memory = memoryMb(step.resources?.memory ?? LIMITS.memory);
  const milliseconds = parseDuration(step.timeout ?? LIMITS.timeout);
  if (!memory || !milliseconds) return refuse("invalid", "The limits of this step can't be read.");
  return ok({
    owner: `${facts.id}/${step.id}`,
    epoch: attempt.epoch,
    execution: execution.id,
    startKey,
    run: facts.id,
    attempt: attempt.id,
    generation: execution.generation,
    kind: "script",
    image: image.digest,
    script: step.run,
    env: env.value,
    secrets: [],
    tools: [],
    files: { from: filesBefore(facts, step, checkoutFile), ...(goOnWith && { goOnWith }), siblings: {} },
    hosts: step.network ?? "any_public",
    limits: { seconds: milliseconds / 1000, cpu: step.resources?.cpu ?? LIMITS.cpu, memoryMb: memory, diskMb: LIMITS.diskMb, logMb: LIMITS.logMb },
  });
}
