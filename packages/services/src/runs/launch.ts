import {
  type AgentStep,
  type Attempt,
  agentLeft,
  type Compiled,
  envFits,
  type Known,
  ok,
  parseDuration,
  pipelineText,
  type Result,
  type RunFacts,
  refuse,
  type ScriptStep,
  STEP_TIMEOUT,
} from "@runvo/core";
import type { AgentCatalog, Backend, ReadTx, Row } from "@runvo/ports";
import { callLimitOf, modelOffered } from "../agents/steps";
import { executionOf, lastThatRan, loginOf } from "./change";

type LaunchSpec = Parameters<Backend["launch"]>[0];
const LIMITS = { timeout: STEP_TIMEOUT, cpu: 2, memory: "4g", diskMb: 20_480, logMb: 200 };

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

function environment(step: ScriptStep | AgentStep, facts: RunFacts): Result<Record<string, string>> {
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

/** Failed, and allowed to by `continue_on_error`; not by somebody's "Continue anyway". */
/** The group or script whose files and results the item at `index` gets: approvals in between have none. */
const workBefore = (items: Compiled["pipeline"]["steps"], index: number) =>
  items.slice(0, index).findLast((item) => ("parallel" in item ? item.parallel : [item]).some((step) => step.type !== "approval"));

const mayHaveFailed = (attempt: Attempt | undefined) =>
  attempt?.state === "failed" && attempt.toleratedBy !== undefined && "service" in attempt.toleratedBy && attempt.toleratedBy.id === "continue_on_error";

/** Computes `files.from` and `files.siblings` for a step, respecting parallel groups (CONTRACTS §4). */
export function filesForStep(facts: RunFacts, step: ScriptStep | AgentStep, checkoutFile?: LaunchSpec["files"]["from"]): Pick<LaunchSpec["files"], "from" | "siblings"> {
  if (step.workspace === "none") return { from: "none", siblings: {} };
  const items = facts.compiled.pipeline.steps;
  const itemIndex = items.findIndex((item) => ("parallel" in item ? item.parallel.some((member) => member.id === step.id) : item.id === step.id));
  const latest = (name: string) => facts.attempts.findLast((attempt) => attempt.step === name);
  const baseOf = (index: number): LaunchSpec["files"]["from"] => {
    for (let i = index - 1; i >= 0; i--) {
      const item = items[i];
      if (!item) continue;
      if ("parallel" in item) {
        const publisher = item.parallel.find((member) => "publish" in member && member.publish);
        if (publisher) {
          const attempt = latest(publisher.id);
          if (attempt?.state === "succeeded" && attempt.files) return attempt.files;
        }
        continue;
      }
      const attempt = latest(item.id);
      if (attempt?.state === "succeeded" && attempt.files) return attempt.files;
    }
    return checkoutFile ?? "empty";
  };
  const from = itemIndex < 0 ? (checkoutFile ?? "empty") : baseOf(itemIndex);
  const siblings: LaunchSpec["files"]["siblings"] = {};
  const previous = workBefore(items, itemIndex);
  if (previous && "parallel" in previous) {
    for (const member of previous.parallel) {
      const attempt = latest(member.id);
      if (!attempt?.files) continue;
      if (attempt.state === "succeeded" || (mayHaveFailed(attempt) && !attempt.filesReleased)) siblings[member.id] = attempt.files;
    }
  }
  return { from, siblings };
}

/** What differs between a script and an agent. */
function programOf(tx: ReadTx, { pipeline, version }: Row<"runs">, step: ScriptStep | AgentStep, attempt: Attempt, agents: AgentCatalog | undefined) {
  if (step.type === "script") {
    const image = tx.table("pipeline_versions").get(`${pipeline}/${version}`)?.images[step.image];
    if (!image) return refuse("not_found", `The image ${step.image} isn't part of this version.`);
    if (!image.digest) return image.problem ? refuse("unavailable", `The image ${step.image} can't be fetched: ${image.problem}`) : "wait";
    return ok({ kind: "script" as const, image: image.digest, script: step.run, hosts: step.network ?? ("any_public" as const) });
  }
  const { agent, model, effort } = step;
  if (!agent || !agents?.list().includes(agent)) return refuse("unavailable", `There is no agent "${agent}".`);
  const { name, hosts } = agents.facts(agent);
  const login = loginOf(tx, agent);
  const offered = login ? modelOffered(step, name, login) : ok(null);
  if (!offered.ok) return offered;
  const { session, sessionCheck } = attempt.agent ?? {};
  const callLimit = callLimitOf(step);
  return ok({
    kind: "agent" as const,
    image: "agent" as const,
    agent: {
      agent,
      ...(model && { model }),
      ...(effort && { effort }),
      ...(session && {
        session,
        ...(sessionCheck && { sessionCheck: { ...sessionCheck, turns: sessionCheck.turns.filter(({ message, ended }) => message !== undefined || ended) } }),
      }),
      permissions: step.interaction?.permissions ?? ("allow" as const),
      callLimit: attempt.agent ? Math.max(1, agentLeft(attempt.agent, { callLimit }).calls) : callLimit,
    },
    hosts: step.network ? [...new Set([...hosts.run, ...step.network])] : ("any_public" as const),
  });
}

/** What the runner is asked to start. Made only from saved facts, so it is the same each time. "wait": the image is still being fetched. */
export function launchSpec(tx: ReadTx, run: Row<"runs">, attempt: Attempt, execution: Row<"executions">, agents?: AgentCatalog): Result<LaunchSpec> | "wait" {
  const { facts, startKey, checkoutFile } = run;
  const step = facts.compiled.steps.find((entry) => entry.step.id === attempt.step)?.step;
  if (!step || step.type === "approval") return refuse("invalid", "Only scripts and agents can run here.");
  const program = programOf(tx, run, step, attempt, agents);
  if (program === "wait" || !program.ok) return program;
  const env = environment(step, facts);
  if (!env.ok) return env;
  delete env.value.RUNVO_FAILED_SIBLINGS;
  const items = facts.compiled.pipeline.steps;
  const group = workBefore(
    items,
    items.findIndex((item) => ("parallel" in item ? item.parallel.some((member) => member.id === step.id) : item.id === step.id)),
  );
  const failed = group && "parallel" in group ? group.parallel.filter(({ id }) => mayHaveFailed(facts.attempts.findLast((entry) => entry.step === id))) : [];
  if (failed.length > 0) env.value.RUNVO_FAILED_SIBLINGS = failed.map(({ id }) => id).join(",");
  const source = facts.attempts.find((entry) => entry.id === attempt.resumeFrom);
  // An agent that waited goes on with its own files and conversation.
  const own = step.type === "agent" ? lastThatRan(tx, attempt.id) : undefined;
  const resumeFile = own || source?.filesReleased ? undefined : source?.files;
  const goOnWith = resumeFile ? undefined : (own ?? (step.type === "agent" ? lastThatRan(tx, attempt.resumeFrom) : executionOf(tx, attempt.resumeFrom)))?.id;
  const memory = memoryMb(step.resources?.memory ?? LIMITS.memory);
  const milliseconds = parseDuration(step.timeout ?? LIMITS.timeout);
  if (!memory || !milliseconds) return refuse("invalid", "The limits of this step can't be read.");
  // An agent that goes on in a new container has only what is left. Only what waits to be finished may have nothing left.
  const left = attempt.agent ? Math.max(1000, agentLeft(attempt.agent, { workMs: milliseconds }).milliseconds) : milliseconds;
  return ok({
    owner: `${facts.id}/${step.id}`,
    epoch: attempt.epoch,
    execution: execution.id,
    startKey,
    run: facts.id,
    attempt: attempt.id,
    generation: execution.generation,
    ...program.value,
    env: env.value,
    secrets: [],
    tools: [],
    files: { ...filesForStep(facts, step, checkoutFile), ...(resumeFile ? { from: resumeFile } : goOnWith ? { goOnWith } : {}) },
    ...(execution.login && { login: execution.login }),
    limits: { seconds: left / 1000, cpu: step.resources?.cpu ?? LIMITS.cpu, memoryMb: memory, diskMb: LIMITS.diskMb, logMb: LIMITS.logMb },
  });
}
