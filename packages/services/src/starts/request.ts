import {
  type Caller,
  type Compiled,
  deepEqual,
  ok,
  type PipelineId,
  parseRepoUrl,
  pipelineText,
  policyRules,
  queueRules,
  type RequestId,
  type Result,
  type RunId,
  refuse,
  trustRules,
  type Value,
} from "@runvo/core";
import type { Clock, ReadTx, Row, Tx } from "@runvo/ports";
import type { Services, StartRequest } from "../interfaces";
import { latestCheckedStart, queueKeyOf, queueLine } from "../queue";
import { memoryMb } from "../runs/launch";
import { changed } from "../system";
import { STANDBY_REFUSAL } from "../system/backup";
import { checkTools } from "../tools";
import { scheduleOf } from "../triggers";
import { providerOfStart } from "../triggers/provider";

/**
 * The start key of a request. Each key has its own, so that it never gets the start of another
 * caller.
 */
export const startKeyOf = (
  what: "page" | "again" | "idea",
  { key }: Caller,
  request: RequestId,
): string => `${what}:${key ? `${key.id}:` : ""}${request}`;

/**
 * A start by the person who asks, with nobody else's code or text. A key is a program and no tap: a
 * pause refuses it.
 */
export const byOwner = ({
  actor,
  key,
  chatStart,
  chatStops,
}: Caller): Pick<StartRequest, "by" | "origin" | "tapped" | "chatStops" | "keyName"> => ({
  keyName: key?.name,
  by:
    chatStart && "user" in actor
      ? { service: "main_agent", id: chatStart, setUpBy: actor.user }
      : actor,
  origin: { starter: "user" in actor ? "owner" : "authenticated", code: { none: true }, text: [] },
  tapped: !key && !chatStart,
  chatStops,
});

export function matchesWaitingStart(
  tx: ReadTx,
  pipeline: PipelineId,
  inputs: Record<string, Value>,
) {
  const starts = tx.table("start_requests");
  if (
    starts
      .find({ pipeline, state: "checking" })
      .some((row) => !row.checkStopping && !row.textCheck && deepEqual(row.inputs, inputs))
  )
    return true;
  return starts.find({ pipeline, state: "pending" }).some((row) => {
    // The provider still has to verify and map these deliveries.
    if (row.githubEvent) return false;
    const saved = tx.table("pipeline_versions").get(`${pipeline}/${row.version}`);
    if (!saved) return false;
    const normalized = pipelineText.inputs(saved.compiled.pipeline, row.inputs);
    return normalized.ok && deepEqual(normalized.value, inputs);
  });
}

export const matchingStart = () =>
  refuse("matching_start", "A start with the same inputs is waiting. Start another?");

export function recordTriggerTrust(
  tx: Tx,
  clock: Clock,
  row: Pick<Row<"start_requests">, "by" | "httpTrigger" | "runTrigger">,
  allowed: boolean,
): void {
  const trigger = row.httpTrigger ?? row.runTrigger;
  if (trigger)
    tx.table("audit").add({
      id: clock.newId(),
      by: row.by,
      entry: "service",
      action: "trigger.trust",
      about: trigger,
      allowed,
      at: clock.now(),
    });
}

/** What a pipeline may say, but the engine can't do yet. */
function notYet(compiled: Compiled): Result<null> {
  for (const { step } of compiled.steps) {
    if (step.type === "approval") continue;
    if (step.resources?.memory && !memoryMb(step.resources.memory))
      return refuse("invalid", 'Write the memory like "512m" or "2g".', {
        step: step.id,
        field: "resources.memory",
      });
  }
  return ok(null);
}

export function resolveWorkspace(
  compiled: Compiled,
  inputs: Record<string, Value>,
): Result<{ repo: string; ref: string } | undefined> {
  const workspace = compiled.pipeline.workspace;
  if (!workspace) return ok(undefined);
  const values = { inputs, steps: {} };
  const repo = pipelineText.fill(workspace.repo, values);
  if (!repo.ok)
    return refuse("invalid", `workspace.repo: ${repo.problems[0]?.text ?? "can't be filled in."}`);
  const ref = pipelineText.fill(workspace.ref, values);
  if (!ref.ok)
    return refuse("invalid", `workspace.ref: ${ref.problems[0]?.text ?? "can't be filled in."}`);
  const checked = parseRepoUrl(repo.value);
  if (!checked.ok) return checked;
  if (!ref.value.trim()) return refuse("invalid", "workspace.ref is empty.");
  return ok({ repo: checked.value.url, ref: ref.value.trim() });
}

/**
 * Checks a start and makes its run, in one transaction. Without a version it takes the newest. The
 * same start key always gives the same run.
 */
export function startRun(
  tx: Tx,
  clock: Clock,
  { runs, system, connections, agents }: Services,
  start: StartRequest,
  version?: number,
  mustBeVersion?: number,
): Result<{ run?: RunId; checking?: string }> {
  const { pipeline: id, by, startKey, origin, tapped } = start;
  const before = tx.table("start_requests").get(startKey);
  if (before?.run) return ok({ run: before.run });
  if (before?.state === "checking") return ok({ checking: before.id });
  if (before?.state === "held") return ok({ checking: before.id });
  if (before?.state === "refused")
    return refuse("unavailable", before.problem ?? "This start was refused.");
  if (before?.state === "skipped")
    return refuse(
      "not_allowed",
      before.problem ??
        "Skipped because another run with the same key is already running or waiting.",
    );

  const pipeline = tx.table("pipelines").get(id);
  const saved =
    pipeline?.removedAt === undefined
      ? tx.table("pipeline_versions").get(`${id}/${version ?? pipeline?.version}`)
      : undefined;
  if (!pipeline || !saved) return refuse("not_found", "There is no such pipeline.");
  if (mustBeVersion !== undefined && mustBeVersion !== pipeline.version)
    return refuse("changed_meanwhile", "This pipeline was changed meanwhile. Load it again.");
  if (!pipeline.on)
    return refuse("not_allowed", "The pipeline is switched off. Switch it on before starting it.");
  if (system.standby()) return refuse("paused", STANDBY_REFUSAL);
  if (!tapped && system.pausedAt(pipeline.project, clock.now()))
    return refuse("paused", "Runvo is paused.");
  const pending =
    before?.state === "pending" && (before.httpTrigger || before.runTrigger) ? before : undefined;
  const http = pending?.httpTrigger ? pending : undefined;
  if (!pending && (origin.starter !== "owner" || !("none" in origin.code) || origin.text.length))
    return refuse("unavailable", "Only you can start runs yet.");
  const trust = trustRules.of(origin);
  const outside =
    pending?.outsideApproved === true && !!pending.outside && !!pending.githubEvent && tapped;
  const runTrust = outside ? "untrusted" : "trusted";
  const workspaceConfig = saved.compiled.pipeline.workspace;
  const keep = (row: Row<"start_requests">) => {
    if (start.keyName) row.keyName = start.keyName;
    if (start.restartOf) row.restartOf = start.restartOf;
    if (start.idea) row.idea = start.idea;
    if (start.endedStates?.length) row.endedStates = start.endedStates;
    if (pending)
      tx.table("start_requests").replace(pending, {
        ...pending,
        untapped: undefined,
        reason: undefined,
        reasonSince: clock.now(),
        ...row,
        at: pending.at,
      });
    else tx.table("start_requests").add(row);
  };
  if (pending && trust.trust !== "trusted" && !outside) {
    recordTriggerTrust(tx, clock, pending, false);
    keep({
      id: startKey,
      startKey,
      pipeline: id,
      version: saved.version,
      inputs: start.inputs,
      by,
      origin,
      state: "held",
      reason: trust.because,
      at: clock.now(),
    });
    changed(tx, clock.now(), "triggers");
    return ok({ checking: startKey });
  }
  if (
    http &&
    !http.githubEvent &&
    workspaceConfig &&
    [workspaceConfig.repo, workspaceConfig.ref].some((value) => value.includes(`\${{`))
  )
    return refuse("invalid", "Web calls need a fixed workspace repository and ref.");
  if (trust.trust === "trusted")
    for (const able of [
      agents.check(saved.compiled),
      notYet(saved.compiled),
      checkTools(tx, saved.compiled, pipeline.project),
    ])
      if (!able.ok) return able;
  if (trust.trust === "trusted")
    for (const { step } of saved.compiled.steps) {
      if (step.type === "approval" || !step.secrets?.length) continue;
      const found = connections.forStep(tx, pipeline.project, step.secrets, "trusted");
      if (!found.ok)
        return refuse(
          "unavailable",
          `${step.id}: ${found.problems[0]?.text ?? "A secret is unavailable."}`,
        );
    }
  const inputs = pipelineText.inputs(saved.compiled.pipeline, start.inputs);
  if (!inputs.ok) return inputs;
  if (tapped && start.confirmWaiting === false && matchesWaitingStart(tx, id, inputs.value))
    return matchingStart();
  const workspace = resolveWorkspace(saved.compiled, inputs.value);
  if (!workspace.ok) return workspace;
  const eventCheckout = start.eventCheckout;
  if (eventCheckout && workspace.value) {
    const repo = parseRepoUrl(eventCheckout.repo);
    if (!repo.ok || repo.value.url !== workspace.value.repo)
      return refuse(
        "not_allowed",
        providerOfStart(startKey) === "gitlab"
          ? "The workspace repository must match the GitLab trigger project."
          : "The workspace repository must match the GitHub trigger repository.",
      );
    if (pending?.pullRef && outside) workspace.value.ref = pending.pullRef;
    else if (eventCheckout.commit) workspace.value.ref = eventCheckout.commit;
  }
  const connectionName = saved.compiled.pipeline.workspace?.connection;
  const connection =
    workspace.value && connectionName && connectionName !== "public"
      ? connections.forCheckout(tx, connectionName, new URL(workspace.value.repo).origin)
      : undefined;
  if (connection && !connection.ok) return connection;
  const broken = Object.entries(saved.images).find(([, image]) => !image.digest && image.problem);
  if (broken)
    return refuse("unavailable", `The image ${broken[0]} can't be fetched: ${broken[1].problem}`);
  // One that is still being fetched is fine: its step waits for the digest.
  const allowed = policyRules.check(saved.compiled, {
    project: pipeline.project,
    trust: runTrust,
    images: Object.keys(saved.images),
  });
  if (!allowed.ok) return allowed;

  const scheduleId = scheduleOf(by);
  if (workspace.value) {
    if (
      tapped &&
      "user" in by &&
      saved.compiled.pipeline.concurrency?.on_conflict === "cancel_previous"
    ) {
      const key = queueKeyOf(id, saved.compiled, inputs.value);
      if (!key.ok) return key;
      if (key.value !== undefined) {
        const settings = tx.table("settings");
        const marker = { id: latestCheckedStart(key.value), value: startKey };
        const earlier = settings.get(marker.id);
        if (earlier) settings.replace(earlier, marker);
        else settings.add(marker);
      }
    }
    keep({
      id: startKey,
      pipeline: id,
      version: saved.version,
      inputs: inputs.value,
      by,
      startKey,
      origin,
      ...(!tapped && { untapped: true as const }),
      ...(scheduleId !== undefined && { scheduleId }),
      state: "checking",
      repo: workspace.value.repo,
      ref: workspace.value.ref,
      chatStops: start.chatStops,
      githubRepositoryId: eventCheckout?.repositoryId,
      ...(connectionName &&
        connectionName !== "public" &&
        connection?.ok && {
          connection: connectionName,
          connectionId: connection.value.id,
          connectionVersion: connection.value.version,
        }),
      ...(!tapped && { untapped: true }),
      at: clock.now(),
    });
    tx.jobs.add({ key: `check_start:${startKey}`, job: { do: "check_start", start: startKey } });
    changed(tx, clock.now(), "triggers");
    return ok({ checking: startKey });
  }

  if (pending) recordTriggerTrust(tx, clock, pending, !outside);
  const queueKey = queueKeyOf(id, saved.compiled, inputs.value);
  if (!queueKey.ok) return queueKey;
  if (queueKey.value !== undefined && saved.compiled.pipeline.concurrency?.on_conflict === "skip") {
    const { holder, waiting } = queueLine(tx, queueKey.value);
    const decision = queueRules.arrive(
      "skip",
      holder?.id,
      waiting.map((run) => run.id),
      startKey as RunId,
    );
    if (decision.skip) {
      const problem =
        "Skipped because another run with the same key is already running or waiting.";
      keep({
        id: startKey,
        pipeline: id,
        version: saved.version,
        inputs: inputs.value,
        by,
        startKey,
        origin,
        state: "skipped",
        problem,
        at: clock.now(),
      });
      return refuse("not_allowed", problem);
    }
  }

  const request = {
    id: startKey,
    pipeline: id,
    version: saved.version,
    inputs: inputs.value,
    by,
    startKey,
    origin,
    ...(!tapped && { untapped: true as const }),
    ...(scheduleId !== undefined && { scheduleId }),
    state: "checking" as const,
    at: clock.now(),
  };
  keep(request);
  const run = runs.create(tx, { ...start, inputs: inputs.value }, saved.compiled, runTrust);
  if (outside && pending.commit) {
    const row = tx.table("runs").get(run);
    if (row) tx.table("runs").replace(row, { ...row, commit: pending.commit });
  }
  const current = tx.table("start_requests").get(startKey) ?? request;
  tx.table("start_requests").replace(current, {
    ...current,
    state: "started",
    ...(pending && { checkEndedAt: clock.now() }),
    run,
  });
  return ok({ run });
}
