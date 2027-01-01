import {
  type AgentStep,
  type Attempt,
  agentLeft,
  continuedOnError,
  envFits,
  type FileId,
  fixAnswer,
  knownValues,
  ok,
  parseDuration,
  pipelineText,
  type Result,
  type RunFacts,
  refuse,
  type ScriptStep,
  STEP_TIMEOUT,
  utf8Length,
} from "@runvo/core";
import type { AgentCatalog, Backend, ReadTx, Row } from "@runvo/ports";
import { callLimitOf, modelOffered } from "../agents/steps";
import { executionOf, lastThatRan, loginOf } from "./change";
import { canDisableWebSearch } from "./modelPick";

type LaunchSpec = Parameters<Backend["launch"]>[0];
const LIMITS = { timeout: STEP_TIMEOUT, cpu: 2, memory: "4g", diskMb: 20_480, logMb: 200 };

/** "512m" or "2g". */
export function memoryMb(text: string): number | undefined {
  const [, count, unit] = /^(\d{1,6})(m|g)$/i.exec(text) ?? [];
  return Number(count) * (unit?.toLowerCase() === "g" ? 1024 : 1) || undefined;
}

function environment(
  step: ScriptStep | AgentStep,
  facts: RunFacts,
): Result<Record<string, string>> {
  const env: Record<string, string> = {};
  const values = knownValues(facts);
  for (const [name, text] of Object.entries(step.env ?? {})) {
    const filled = pipelineText.fill(text, values);
    if (!filled.ok)
      return refuse("invalid", `${name}: ${filled.problems[0]?.text ?? "can't be filled in."}`);
    env[name] = filled.value;
  }
  return ok(env);
}

function savedArtifacts(tx: ReadTx, facts: RunFacts, requested: string) {
  const steps = new Set(requested.split(/\s+/));
  // One variable holds 100 KB.
  let room = 90_000;
  const current = new Map(
    facts.attempts.filter(({ step }) => steps.has(step)).map((attempt) => [attempt.step, attempt]),
  );
  return tx
    .table("artifacts")
    .find({ run: facts.id })
    .filter(({ step, execution, removedAt, size, name }) => {
      const attempt = current.get(step);
      return (
        attempt?.state === "succeeded" &&
        removedAt === undefined &&
        size > 0 &&
        name.length <= 100 &&
        tx.table("executions").get(execution)?.attempt === attempt.id
      );
    })
    .map(({ step, name }) => ({ step, name }))
    .filter((file) => {
      room -= utf8Length(JSON.stringify(file)) + 1;
      return room > 0;
    });
}

const mayHaveFailed = (attempt: Attempt | undefined) =>
  attempt?.state === "failed" && continuedOnError(attempt);

function stepFiles(
  facts: RunFacts,
  step: ScriptStep | AgentStep,
  checkoutFile?: LaunchSpec["files"]["from"],
) {
  const siblings: LaunchSpec["files"]["siblings"] = {};
  const failed: string[] = [];
  const { compiled, attempts } = facts;
  const items = compiled.pipeline.steps;
  const entries = new Map(compiled.steps.map((entry) => [entry.step.id, entry]));
  const latest = new Map(attempts.map((attempt) => [attempt.step, attempt]));
  const itemOf = (name: string) =>
    items.findIndex((item) =>
      "parallel" in item ? item.parallel.some(({ id }) => id === name) : item.id === name,
    );
  const index = itemOf(step.id);
  const { repair, recheck } = entries.get(step.id) ?? {};
  const firstCheck = recheck?.original ?? repair?.checks[0]?.split("|")[0];
  const checkEntry = firstCheck && entries.get(firstCheck);
  const original = checkEntry && (checkEntry.recheck?.original ?? checkEntry.step.id);
  const checkIndex = original ? itemOf(original) : -1;
  const before = items.slice(0, index < 0 ? 0 : index);
  const originalWork = (item: (typeof items)[number]) => {
    if ("parallel" in item)
      return item.parallel.some(({ id, type }) => type !== "approval" && !entries.get(id)?.recheck);
    const entry = entries.get(item.id);
    return item.type !== "approval" && !entry?.repair && !entry?.recheck && !entry?.fixResult;
  };
  const previous = before
    .slice(0, checkIndex < 0 ? before.length : checkIndex + (repair ? 1 : 0))
    .findLast(originalWork);
  const rounds = (name: string) =>
    before.flatMap((item) =>
      ("parallel" in item ? item.parallel : [item]).flatMap(({ id }) =>
        id === name || entries.get(id)?.recheck?.original === name ? [latest.get(id)] : [],
      ),
    );

  const fromAttempt = (attempt: Attempt | undefined) =>
    attempt?.state === "succeeded" && !attempt.filesReleased ? attempt.files : undefined;

  if (previous && "parallel" in previous) {
    const until = recheck ? checkIndex : index;
    for (const { id } of previous.parallel) {
      const attempt = rounds(id).findLast(
        (attempt) =>
          attempt &&
          itemOf(attempt.step) < until &&
          attempt.state !== "skipped" &&
          attempt.state !== "pending",
      );
      if (mayHaveFailed(attempt)) failed.push(id);
      const file =
        fromAttempt(attempt) ??
        (mayHaveFailed(attempt) && !attempt?.filesReleased ? attempt?.files : undefined);
      if (file && step.workspace !== "none") siblings[id] = file;
    }
  }

  let from: LaunchSpec["files"]["from"] =
    step.workspace === "none" ? "none" : (checkoutFile ?? "empty");
  if (step.workspace !== "none") {
    for (const item of before.toReversed()) {
      if ("parallel" in item) {
        // Whole-group repairs rerun the publisher. A member repair builds on any sibling's
        // publication.
        if (repair && repair.of !== original && itemOf(item.parallel[0]?.id ?? "") >= checkIndex)
          continue;
        const publisher = item.parallel.find((member) => "publish" in member && member.publish);
        const file = publisher && fromAttempt(latest.get(publisher.id));
        if (file) {
          from = file;
          break;
        }
        continue;
      }
      const entry = entries.get(item.id);
      const attempt = latest.get(item.id);
      if (entry?.fixResult || (entry?.repair && fixAnswer(attempt?.output)?.fixed !== true))
        continue;
      // A standalone recheck of a parallel member does not publish by itself.
      if (
        entry?.recheck &&
        entries.get(entry.recheck.original)?.group &&
        !("publish" in item && item.publish)
      )
        continue;
      if (repair && (item.id === original || entry?.recheck?.original === original)) continue;
      const file = fromAttempt(attempt);
      if (file) {
        from = file;
        break;
      }
    }
  }
  return {
    files: { from, siblings, ...(step.workspace === "read_only" && { readOnly: true }) },
    failed,
  };
}

export function filesForStep(
  facts: RunFacts,
  step: ScriptStep | AgentStep,
  checkoutFile?: LaunchSpec["files"]["from"],
) {
  return stepFiles(facts, step, checkoutFile).files;
}

/** What differs between a script and an agent. */
function programOf(
  tx: ReadTx,
  { pipeline, version, trust, approvedHosts }: Row<"runs">,
  step: ScriptStep | AgentStep,
  attempt: Attempt,
  agents: AgentCatalog | undefined,
) {
  const network =
    trust === "run_as_trusted"
      ? (approvedHosts ?? [])
      : trust === "untrusted"
        ? (step.network ?? [])
        : step.network;
  if (step.type === "script") {
    const image = tx.table("pipeline_versions").get(`${pipeline}/${version}`)?.images[step.image];
    if (!image) return refuse("not_found", `The image ${step.image} isn't part of this version.`);
    if (!image.digest)
      return image.problem
        ? refuse("unavailable", `The image ${step.image} can't be fetched: ${image.problem}`)
        : "wait";
    return ok({
      kind: "script" as const,
      image: image.digest,
      script: step.run,
      hosts: network ?? ("any_public" as const),
    });
  }
  const settings = attempt.modelPick?.choice ?? step;
  const { agent, model, effort } = settings;
  if (!agent || !agents?.list().includes(agent))
    return refuse("unavailable", `There is no agent "${agent}".`);
  const { name, hosts } = agents.facts(agent);
  if (network !== undefined && !canDisableWebSearch(agent))
    return refuse("unavailable", `${name} cannot disable provider web search.`);
  const login = loginOf(tx, agent);
  const offered = login ? modelOffered(settings, name, login) : ok(null);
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
        ...(sessionCheck && {
          sessionCheck: {
            ...sessionCheck,
            turns: sessionCheck.turns.filter(
              ({ message, ended }) => message !== undefined || ended,
            ),
          },
        }),
      }),
      ...(network !== undefined && { noProviderWebSearch: true as const }),
      permissions: step.interaction?.permissions ?? ("allow" as const),
      callLimit: attempt.agent
        ? Math.max(1, agentLeft(attempt.agent, { callLimit }).calls)
        : callLimit,
    },
    hosts: network ? [...new Set([...hosts.run, ...network])] : ("any_public" as const),
  });
}

export function reuseCandidates(
  tx: ReadTx,
  run: Row<"runs">,
  attempt: Attempt,
): Record<string, FileId> {
  return Object.fromEntries(
    attempt.refreshReuse
      ? []
      : tx
          .table("generations")
          .find({ step: attempt.step, state: "published" })
          .flatMap(({ id, reuse }) =>
            reuse && reuse.project === run.project && !reuse.retired ? [[reuse.key, id]] : [],
          ),
  );
}

function reuseFor(
  tx: ReadTx,
  run: Row<"runs">,
  step: ScriptStep,
  attempt: Attempt,
): LaunchSpec["reuse"] {
  if (run.trust === "untrusted" || !step.reuse || attempt.resumeFrom) return undefined;
  return {
    files: step.reuse.files,
    project: run.project,
    trusted: run.trust === "trusted",
    definition: JSON.stringify(step, (_key, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : value,
    ),
    candidates: reuseCandidates(tx, run, attempt),
  };
}

/** What the runner is asked to start. "wait": the image is still being fetched. */
export function launchSpec(
  tx: ReadTx,
  run: Row<"runs">,
  attempt: Attempt,
  execution: Row<"executions">,
  agents?: AgentCatalog,
): Result<LaunchSpec> | "wait" {
  const { facts, startKey, checkoutFile } = run;
  const entry = facts.compiled.steps.find(({ step }) => step.id === attempt.step);
  const step = entry?.step;
  if (!step || step.type === "approval")
    return refuse("invalid", "Only scripts and agents can run here.");
  if (
    run.trust === "untrusted" &&
    (step.type !== "script" || step.secrets?.length || step.tools?.length || execution.login)
  )
    return refuse("not_allowed", "This step cannot run from outside.");
  const program = programOf(tx, run, step, attempt, agents);
  if (program === "wait" || !program.ok) return program;
  const env = environment(step, facts);
  if (!env.ok) return env;
  // Supply the run's start time when requested. Other scripts keep their usual environment and reuse keys.
  if (step.type === "script") {
    if (Object.hasOwn(env.value, "RUNVO_RUN_BEGIN")) env.value.RUNVO_RUN_BEGIN = String(run.begin);
    if (Object.hasOwn(env.value, "RUNVO_RUN_ID")) env.value.RUNVO_RUN_ID = run.id;
    const checks = new Set(env.value.RUNVO_FAILURE_CHECKS?.split(/\s+/));
    delete env.value.RUNVO_FAILURE_EVIDENCE;
    if (checks.size) {
      const evidence = new Map<string, string>();
      for (const check of facts.attempts) {
        if (!checks.has(check.step)) continue;
        if (check.state === "failed" && !check.couldntCheck && check.failureLog)
          evidence.set(check.step, check.failureLog);
        else evidence.delete(check.step);
      }
      env.value.RUNVO_FAILURE_EVIDENCE = [...evidence]
        .map(([name, digest]) => `${name}:${digest}`)
        .join(" ");
    }
  }
  delete env.value.RUNVO_FAILED_SIBLINGS;
  if (step.type === "script") {
    const requested = env.value.RUNVO_ARTIFACT_STEPS;
    if (requested) {
      env.value.RUNVO_RUN_ARTIFACTS = JSON.stringify(savedArtifacts(tx, facts, requested));
      // Only here: a value of its own in every run would make each saved install useless.
      env.value.RUNVO_RUN_ID = run.id;
    }
  }
  const { files, failed } = stepFiles(facts, step, checkoutFile);
  if (failed.length > 0) env.value.RUNVO_FAILED_SIBLINGS = failed.join(",");
  const fits = envFits(env.value);
  if (!fits.ok) return fits;
  const source = facts.attempts.find((entry) => entry.id === attempt.resumeFrom);
  // An agent that waited goes on with its own files and conversation.
  const own = step.type === "agent" ? lastThatRan(tx, attempt.id) : undefined;
  const resumeFile = files.readOnly || own || source?.filesReleased ? undefined : source?.files;
  const goOnWith = resumeFile
    ? undefined
    : (
        own ??
        (step.type === "agent"
          ? lastThatRan(tx, attempt.resumeFrom)
          : executionOf(tx, attempt.resumeFrom))
      )?.id;
  const memory = memoryMb(step.resources?.memory ?? LIMITS.memory);
  const milliseconds = parseDuration(step.timeout ?? LIMITS.timeout);
  if (!memory || !milliseconds) return refuse("invalid", "The limits of this step can't be read.");
  // An agent that goes on in a new container has only what is left. Only what waits to be finished
  // may have nothing left.
  const left = attempt.agent
    ? Math.max(1000, agentLeft(attempt.agent, { workMs: milliseconds }).milliseconds)
    : milliseconds;
  const reuse = step.type === "script" ? reuseFor(tx, run, step, attempt) : undefined;
  return ok({
    ...(reuse && { reuse }),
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
    files: {
      ...files,
      ...(resumeFile ? { from: resumeFile } : goOnWith ? { goOnWith } : {}),
      ...(entry?.repair && !entry.repair.manual && { trackChanges: true }),
    },
    ...(execution.login && { login: execution.login }),
    limits: {
      seconds: left / 1000,
      cpu: step.resources?.cpu ?? LIMITS.cpu,
      memoryMb: memory,
      diskMb: LIMITS.diskMb,
      logMb: LIMITS.logMb,
    },
  });
}
