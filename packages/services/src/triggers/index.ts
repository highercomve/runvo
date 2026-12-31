import type { TriggerView } from "@runvo/api";
import {
  type Actor,
  type Caller,
  collectDueTimes,
  id,
  nextScheduleTime,
  ok,
  type PipelineId,
  type ProjectId,
  parseScheduleSettings,
  pipelineText,
  type Result,
  type RunId,
  reached,
  refuse,
  type ScheduleSettings,
  type Time,
  type TriggerId,
  type Value,
} from "@runvo/core";
import type { Clock, ReadTx, Row, Tx } from "@runvo/ports";
import type { Make, Services, Triggers } from "../interfaces";
import { ownerOf } from "../people";
import { savedInputsOf } from "../pipelines";
import { projectOf } from "../projects";
import { isRunQuiet } from "../queue";
import { startRun } from "../starts/request";
import { changed } from "../system";
import { makeHttp, webCalls } from "./http";
import { makeRecovery } from "./recovery";
import { makeRepositoryHooks, recoveryAfterEnable, repositoryHook } from "./repository";
import { runStarts, saveRunTrigger } from "./run";

const PAGE = 50;
const MISSED_GRACE_MS = 60_000;

const NOT_YET_KIND =
  "This trigger kind comes later. Web calls, GitHub, GitLab, schedules and run triggers are available.";

function formatClock(ms: Time, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(11, 16);
  }
}

function staleTrigger(who: Caller, row: Row<"triggers">, basedOn: number | undefined) {
  const revision = row.revision ?? 0;
  if ((who.key?.may === "use_everything" || basedOn !== undefined) && revision !== basedOn)
    return refuse(
      "changed_meanwhile",
      `This trigger is now at revision ${revision}. List it again.`,
    );
}

function triggerView(row: Row<"triggers">): TriggerView {
  return {
    id: row.id,
    project: row.project,
    pipeline: row.pipeline,
    kind: row.kind,
    on: row.on,
    settings: row.settings,
    revision: row.revision ?? 0,
    ...(row.nextAt !== undefined && { nextAt: row.nextAt }),
    ...(row.lastResult !== undefined && { lastResult: row.lastResult }),
    ...(row.problem !== undefined && { problem: row.problem }),
  };
}

/** The schedule that asked for a start. */
export const scheduleOf = (by: Actor): TriggerId | undefined =>
  "service" in by && by.service === "schedule" ? id<"trigger">().parse(by.id) : undefined;

export function scheduleJobKey(trigger: TriggerId, at: Time): string {
  return `schedule_due:${trigger}:${at}`;
}

/** Formats `startedBy` for runs, turning schedule actors into `schedule <name or time>`. */
export function formatStartedBy(tx: ReadTx, by: Row<"runs">["by"], begin: Time): string {
  if ("user" in by) return tx.table("users").get(by.user)?.name ?? "somebody who was removed";
  if (by.service === "main_agent") return "the main agent";
  if (by.service !== "schedule") return by.service;
  const trigger = tx.table("triggers").get(by.id as TriggerId);
  const name =
    typeof trigger?.settings.name === "string" && trigger.settings.name.trim()
      ? trigger.settings.name.trim()
      : undefined;
  if (name) return `schedule ${name}`;
  const tz = typeof trigger?.settings.timeZone === "string" ? trigger.settings.timeZone : "UTC";
  return `schedule ${formatClock(begin, tz)}`;
}

/**
 * Updates a schedule's `lastResult` when its deferred start request (e.g. repo check) finishes or
 * is refused.
 */
export function recordScheduleStartResult(
  tx: Tx,
  now: Time,
  req: Pick<Row<"start_requests">, "by" | "startKey">,
  result: { outcome: "started" | "skipped" | "failed"; reason: string; run?: RunId },
): void {
  const triggerId = scheduleOf(req.by);
  if (!triggerId) return;
  const row = tx.table("triggers").get(triggerId);
  if (!row || row.removedAt !== undefined) return;
  const tz = typeof row.settings.timeZone === "string" ? row.settings.timeZone : "UTC";
  const parts = req.startKey.split(":");
  const plannedAt = parts.length >= 3 ? Number(parts[2]) : undefined;
  const validPlanned =
    plannedAt !== undefined && Number.isFinite(plannedAt) ? plannedAt : undefined;
  if (
    validPlanned !== undefined &&
    row.lastResult?.plannedAt !== undefined &&
    validPlanned < row.lastResult.plannedAt
  ) {
    return;
  }
  const label = validPlanned !== undefined ? formatClock(validPlanned, tz) : undefined;
  const reason =
    result.outcome === "started"
      ? label
        ? `Started ${label}.`
        : result.reason
      : result.outcome === "skipped" && /paused/i.test(result.reason) && label
        ? `Skipped ${label}: Runvo was paused.`
        : result.reason;
  tx.table("triggers").replace(row, {
    ...row,
    lastAt: now,
    lastResult: {
      at: now,
      ...(validPlanned !== undefined && { plannedAt: validPlanned }),
      outcome: result.outcome,
      reason,
      ...(result.run && { run: result.run }),
    },
    ...(result.outcome === "failed" ? { problem: reason } : { problem: undefined }),
  });
  changed(tx, now, "triggers");
}

/** Marks all schedules of a deleted pipeline (or project) as removed and switched off. */
export function removeSchedulesForPipeline(tx: Tx, pipeline: PipelineId, now: Time): void {
  for (const row of tx.table("triggers").find({ pipeline })) {
    if (row.removedAt === undefined) {
      tx.table("triggers").replace(row, {
        ...row,
        on: false,
        nextAt: undefined,
        removedAt: now,
        problem: "The pipeline was deleted.",
      });
    }
  }
}

export function removeSchedulesForProject(tx: Tx, project: ProjectId, now: Time): void {
  for (const row of tx.table("triggers").find({ project })) {
    if (row.removedAt === undefined) {
      tx.table("triggers").replace(row, {
        ...row,
        on: false,
        nextAt: undefined,
        removedAt: now,
        problem: "The project was deleted.",
      });
    }
  }
}

function enqueueNext(tx: Tx, id: TriggerId, nextAt: Time | undefined): void {
  if (nextAt !== undefined) {
    tx.jobs.add({
      key: scheduleJobKey(id, nextAt),
      notBefore: nextAt,
      job: { do: "schedule_due", trigger: id, at: nextAt },
    });
  }
}

function hasOverlap(tx: ReadTx, triggerId: TriggerId): boolean {
  for (const state of ["checking", "held"] as const) {
    if (tx.table("start_requests").find({ scheduleId: triggerId, state }, { limit: 1 }).length > 0)
      return true;
  }
  for (const state of ["queued", "running", "waiting"] as const) {
    if (tx.table("runs").find({ scheduleId: triggerId, state }, { limit: 1 }).length > 0)
      return true;
  }
  // A run that is over may still have an unclear step at work.
  return tx
    .table("runs")
    .find({ scheduleId: triggerId }, { limit: PAGE })
    .some((run) => !isRunQuiet(tx, run));
}

function resolveInputs(
  tx: ReadTx,
  pipelineId: PipelineId,
  version: number,
  settings: ScheduleSettings,
): Result<Record<string, Value>> {
  const newest = tx.table("pipeline_versions").get(`${pipelineId}/${version}`);
  if (!newest) return refuse("not_found", "There is no such pipeline.");
  const merged = Object.create(null) as Record<string, Value>;
  if (settings.saved !== undefined) {
    const entry = savedInputsOf(tx, pipelineId).find((item) => item.name === settings.saved);
    if (!entry) return refuse("invalid", `Saved inputs "${settings.saved}" are missing.`);
    for (const [k, v] of Object.entries(entry.values)) merged[k] = v;
  }
  if (settings.inputs) {
    for (const [k, v] of Object.entries(settings.inputs)) merged[k] = v;
  }
  const checked = pipelineText.inputs(newest.compiled.pipeline, merged);
  if (!checked.ok) {
    if (settings.saved !== undefined)
      return refuse("invalid", `Saved inputs "${settings.saved}" are incomplete.`);
    return checked;
  }
  return ok(checked.value);
}

/**
 * Handles one schedule's due time inside an existing transaction. Returns true if it changed the
 * row.
 */
export function dueTriggerInTx(
  tx: Tx,
  clock: Clock,
  services: Services,
  triggerId: TriggerId,
  now: Time,
): boolean {
  const row = tx.table("triggers").get(triggerId);
  if (
    !row ||
    row.removedAt !== undefined ||
    row.kind !== "schedule" ||
    !row.on ||
    row.nextAt === undefined
  )
    return false;

  const parsed = parseScheduleSettings(row.settings);
  if (!parsed.ok) {
    const problem = parsed.problems[0]?.text ?? "Invalid schedule settings.";
    tx.table("triggers").replace(row, {
      ...row,
      on: false,
      nextAt: undefined,
      lastAt: now,
      lastResult: { at: now, plannedAt: row.nextAt, outcome: "failed", reason: problem },
      problem,
    });
    changed(tx, now, "triggers");
    return true;
  }

  const settings = parsed.value;
  // Clock moved backward: pull nextAt closer if a run from `now` comes before the saved `nextAt`.
  if (row.nextAt > now) {
    const pulled = nextScheduleTime(settings.cron, settings.timeZone, now);
    if (pulled.ok && pulled.value !== undefined && pulled.value < row.nextAt) {
      tx.table("triggers").replace(row, { ...row, nextAt: pulled.value });
      enqueueNext(tx, row.id, pulled.value);
      changed(tx, now, "triggers");
      return true;
    }
    enqueueNext(tx, row.id, row.nextAt);
    return false;
  }

  const firstDue = row.nextAt;
  const collected = collectDueTimes(settings.cron, settings.timeZone, firstDue, now);
  const nextFuture = nextScheduleTime(settings.cron, settings.timeZone, now);
  const nextAt = nextFuture.ok ? nextFuture.value : undefined;
  const countText = (n: number) => (collected.capped ? "more than 1000" : String(n));

  const finish = (
    lastResult: NonNullable<Row<"triggers">["lastResult"]>,
    problem?: string,
    extra?: Partial<Row<"triggers">>,
  ) => {
    tx.table("triggers").replace(row, {
      ...row,
      ...extra,
      nextAt,
      lastAt: now,
      lastResult,
      ...(problem !== undefined ? { problem } : { problem: undefined }),
    });
    enqueueNext(tx, row.id, nextAt);
    changed(tx, now, "triggers");
    return true;
  };

  const unpaused = collected.times.filter((t) => !services.system.pausedAt(row.project, t));
  const pausedCount = collected.times.length - unpaused.length;

  // Every due time in the newest window was paused: never catch up, even with `run_once`.
  if (unpaused.length === 0) {
    const lastPaused = collected.times.at(-1) ?? firstDue;
    const label = formatClock(lastPaused, settings.timeZone);
    const reason =
      collected.capped || pausedCount > 1
        ? `Skipped ${countText(pausedCount)} times (last ${label}): Runvo was paused.`
        : `Skipped ${label}: Runvo was paused.`;
    return finish({ at: now, plannedAt: lastPaused, outcome: "skipped", reason });
  }

  const chosenAt = unpaused.at(-1) ?? firstDue;
  const timeLabel = formatClock(chosenAt, settings.timeZone);
  const dueNow = now - chosenAt <= MISSED_GRACE_MS;
  const olderMissed = collected.capped ? 1000 : Math.max(0, collected.count - pausedCount - 1);

  if (!dueNow && settings.missed === "skip") {
    const total = collected.capped
      ? 1000
      : Math.max(unpaused.length, collected.count - pausedCount);
    const reason =
      collected.capped || total > 1
        ? `Skipped ${countText(total)} missed times (last ${timeLabel}): Runvo was off.`
        : `Skipped ${timeLabel}: Runvo was off.`;
    return finish({ at: now, plannedAt: chosenAt, outcome: "skipped", reason });
  }

  const pipeline = tx.table("pipelines").get(row.pipeline);
  if (!pipeline || pipeline.removedAt !== undefined) {
    tx.table("triggers").replace(row, {
      ...row,
      on: false,
      nextAt: undefined,
      removedAt: now,
      lastAt: now,
      lastResult: {
        at: now,
        plannedAt: chosenAt,
        outcome: "skipped",
        reason: "The pipeline was deleted.",
      },
      problem: "The pipeline was deleted.",
    });
    changed(tx, now, "triggers");
    return true;
  }
  if (!pipeline.on) {
    return finish({
      at: now,
      plannedAt: chosenAt,
      outcome: "skipped",
      reason: `Skipped ${timeLabel}: the pipeline is switched off.`,
    });
  }

  if (settings.overlap === "skip" && hasOverlap(tx, row.id)) {
    return finish({
      at: now,
      plannedAt: chosenAt,
      outcome: "skipped",
      reason: `Skipped ${timeLabel}: previous run still active.`,
    });
  }

  const resolved = resolveInputs(tx, row.pipeline, pipeline.version, settings);
  if (!resolved.ok) {
    const reason = resolved.problems[0]?.text ?? "The schedule inputs aren't valid.";
    return finish({ at: now, plannedAt: chosenAt, outcome: "failed", reason }, reason);
  }

  const startKey = `schedule:${row.id}:${chosenAt}`;
  const owner = ownerOf(tx);
  const setUpBy = owner?.id ?? ("user" in row.by ? row.by.user : undefined);
  const actor = { service: "schedule" as const, id: row.id, ...(setUpBy && { setUpBy }) };
  const started = startRun(tx, clock, services, {
    pipeline: row.pipeline,
    inputs: resolved.value,
    by: actor,
    startKey,
    origin: { starter: "owner", code: { none: true }, text: [] },
    tapped: false,
  });

  if (!started.ok) {
    const code = started.problems[0]?.code;
    const msg = started.problems[0]?.text ?? "Could not start the scheduled run.";
    if (code === "paused") {
      return finish({
        at: now,
        plannedAt: chosenAt,
        outcome: "skipped",
        reason: `Skipped ${timeLabel}: Runvo was paused.`,
      });
    }
    return finish(
      {
        at: now,
        plannedAt: chosenAt,
        outcome: code === "not_allowed" ? "skipped" : "failed",
        reason: `Skipped ${timeLabel}: ${msg}`,
      },
      msg,
    );
  }

  const run = started.value.run;
  const missedNote =
    olderMissed > 0 ? ` (${collected.capped ? "more than 1000" : olderMissed} missed)` : "";
  const reason = run
    ? `Started ${timeLabel}${missedNote}.`
    : `Checking code for ${timeLabel}${missedNote}.`;
  return finish({ at: now, plannedAt: chosenAt, outcome: "started", reason, ...(run && { run }) });
}

export const makeTriggers: Make<Triggers> = (ports, all) => {
  const { store, clock } = ports;
  const http = makeHttp(ports, all);
  const repository = makeRepositoryHooks(ports, all);
  const recovery = makeRecovery(ports, all, repository.recover);
  const view = (row: Row<"triggers">, tx?: ReadTx): TriggerView => {
    const address =
      repositoryHook(row.kind) && ports.publicHooksAddress
        ? ports.publicHooksAddress()
        : http.address;
    return {
      ...triggerView(row),
      ...((row.kind === "http" || repositoryHook(row.kind)) &&
        address && { address: `${address}/hooks/${row.id}` }),
      ...(tx && (row.kind === "http" || repositoryHook(row.kind)) && { calls: webCalls(tx, row) }),
      ...(tx && row.kind === "run" && { runStarts: runStarts(tx, row) }),
      ...(repositoryHook(row.kind) && {
        connected: row.githubConnected === true,
        recovery: recovery.status(row),
      }),
    };
  };

  const dueOne = (triggerId: TriggerId, now: Time): boolean => {
    const touched = store.change((tx) => dueTriggerInTx(tx, clock, all(), triggerId, now));
    if (touched) reached("server.schedule_saved");
    return touched;
  };

  return {
    saveRepositoryIn: (tx, who, input) =>
      repositoryHook(input.kind)
        ? repository.saveIn(tx, input.kind, who, input)
        : refuse("invalid", "Choose a repository trigger."),
    checkRepositoryHooks: recovery.tick,
    hasHttp: (id) =>
      store.read((tx) =>
        ["http", "github", "gitlab"].includes(tx.table("triggers").get(id)?.kind ?? ""),
      ),
    repositoryHook: (id) =>
      store.read((tx) => {
        const kind = tx.table("triggers").get(id)?.kind;
        return repositoryHook(kind) ? kind : undefined;
      }),
    "trigger.text_review": repository["trigger.text_review"],
    "trigger.decide_text": repository["trigger.decide_text"],
    repository: repository.arrive,
    dispatchGitHub: repository.dispatch,
    recheckTextStart: repository.recheckTextStart,
    expireGitHub: repository.expire,
    http: http.arrive,
    dispatchHttp: http.dispatch,
    expireHttp: http.expire,
    arrived: () => refuse("unavailable", NOT_YET_KIND),
    due(now, triggerId) {
      if (all().system.standby()) return;
      if (triggerId) {
        dueOne(triggerId, now);
        return;
      }
      const ids = store.read((tx) =>
        tx
          .table("triggers")
          .find({ kind: "schedule", on: true })
          .filter((row) => row.removedAt === undefined && row.nextAt !== undefined)
          .map((row) => row.id),
      );
      for (const id of ids) dueOne(id, now);
    },

    async "trigger.list"(who, { project, next, pipeline, kind }) {
      return ok(
        store.read((tx) => {
          const rows = tx
            .table("triggers")
            .find({ project, pipeline, kind })
            .filter((row) => row.removedAt === undefined && (!next || row.id < next));
          const items = rows
            .slice(0, PAGE)
            .map((row) =>
              view(
                row,
                who.entry === "main_agent" || who.key?.may === "use_everything" ? undefined : tx,
              ),
            );
          const last = rows.length > PAGE ? rows[PAGE - 1]?.id : undefined;
          return { items, ...(last && { next: last }) };
        }),
      );
    },

    async "trigger.save"(
      who,
      { id, basedOn, pipeline: pipelineId, kind, on, settings: rawSettings },
    ) {
      const before = id ? store.read((tx) => tx.table("triggers").get(id)) : undefined;
      if (
        id &&
        (!before ||
          before.removedAt !== undefined ||
          before.kind !== kind ||
          before.pipeline !== pipelineId)
      )
        return refuse("not_found", "There is no such trigger.");
      if (before) {
        const problem = staleTrigger(who, before, basedOn);
        if (problem) return problem;
      }
      if (
        who.key?.may === "use_everything" &&
        (kind === "http" || repositoryHook(kind)) &&
        (!before?.httpProof ||
          rawSettings.rotate === true ||
          (kind === "http" && (rawSettings.proof ?? "bearer") !== before.settings.proof))
      ) {
        const pipeline = store.read((tx) => tx.table("pipelines").get(pipelineId));
        if (!pipeline || pipeline.removedAt !== undefined)
          return refuse("not_found", "There is no such pipeline.");
        const query = encodeURIComponent(JSON.stringify({ kind, on, settings: rawSettings }));
        const url = `/projects/${pipeline.project}/pipelines/${pipelineId}?trigger=${id ?? kind}&draft=${query}#${id ? `trigger-${id}` : `pipeline-${kind}-trigger`}`;
        return refuse(
          "not_allowed",
          `The owner creates or replaces the trigger credential. Open ${url}.`,
        );
      }
      if ((on ?? !id) && all().system.standby())
        return refuse("paused", "This is a restored copy. Go live first.");
      if (kind === "http") {
        const saved = http.save(who, { id, pipeline: pipelineId, kind, on, settings: rawSettings });
        return saved.ok
          ? ok({
              ...view(saved.value.row),
              ...(saved.value.credential && { credential: saved.value.credential }),
            })
          : saved;
      }
      if (repositoryHook(kind)) {
        const saved = store.change((tx) =>
          repository.saveIn(tx, kind, who, {
            id,
            pipeline: pipelineId,
            kind,
            on,
            settings: rawSettings,
          }),
        );
        return saved.ok
          ? ok({
              ...view(saved.value.row),
              ...(saved.value.credential && { credential: saved.value.credential }),
            })
          : saved;
      }
      if (kind === "run")
        return store.change((tx) => {
          const result = saveRunTrigger(tx, clock, who, {
            id,
            pipeline: pipelineId,
            kind,
            on,
            settings: rawSettings,
          });
          return result.ok ? ok(view(result.value, tx)) : result;
        });
      if (kind !== "schedule") return refuse("unavailable", NOT_YET_KIND);
      const parsed = parseScheduleSettings(rawSettings);
      if (!parsed.ok) return parsed;
      const now = clock.now();
      const enabled = on ?? true;
      const next = enabled
        ? nextScheduleTime(parsed.value.cron, parsed.value.timeZone, now)
        : ok(undefined);
      if (!next.ok) return next;
      if (enabled && next.value === undefined)
        return refuse("invalid", "This schedule will never run.");

      return store.change((tx) => {
        const pipeline = tx.table("pipelines").get(pipelineId);
        if (!pipeline || pipeline.removedAt !== undefined || !projectOf(tx, pipeline.project)) {
          return refuse("not_found", "There is no such pipeline.");
        }
        const before = id ? tx.table("triggers").get(id) : undefined;
        if (id && (!before || before.removedAt !== undefined))
          return refuse("not_found", "There is no such schedule.");
        if (before && before.kind !== "schedule") return refuse("unavailable", NOT_YET_KIND);

        const inputsCheck = resolveInputs(tx, pipelineId, pipeline.version, parsed.value);
        if (!inputsCheck.ok) return inputsCheck;

        // Handle any already-due time before overwriting the schedule.
        if (before?.on && before.nextAt !== undefined && before.nextAt <= now) {
          dueTriggerInTx(tx, clock, all(), before.id, now);
        }
        const latest = before ? (tx.table("triggers").get(before.id) ?? before) : undefined;

        const triggerId = latest?.id ?? (clock.newId() as TriggerId);
        const row: Row<"triggers"> = {
          id: triggerId,
          project: pipeline.project,
          pipeline: pipelineId,
          kind: "schedule",
          revision: (latest?.revision ?? 0) + 1,
          on: enabled,
          settings: parsed.value,
          by: latest?.by ?? who.actor,
          ...(next.value !== undefined && { nextAt: next.value }),
          ...(latest?.lastAt !== undefined && { lastAt: latest.lastAt }),
          ...(latest?.lastResult !== undefined && { lastResult: latest.lastResult }),
        };
        if (latest) tx.table("triggers").replace(latest, row);
        else tx.table("triggers").add(row);
        enqueueNext(tx, triggerId, row.nextAt);
        changed(tx, now, "triggers", who.actor);
        return ok(triggerView(row));
      });
    },

    async "trigger.switch"(who, { id, on, basedOn }) {
      if (on && all().system.standby())
        return refuse("paused", "This is a restored copy. Go live first.");
      const now = clock.now();
      return store.change((tx) => {
        const row = tx.table("triggers").get(id);
        if (!row || row.removedAt !== undefined)
          return refuse("not_found", "This trigger no longer exists.");
        const problem = staleTrigger(who, row, basedOn);
        if (problem) return problem;
        if (row.kind === "http" || repositoryHook(row.kind) || row.kind === "run") {
          if (on && row.kind !== "run" && !row.httpProof)
            return refuse("invalid", "Make a new credential before switching on this trigger.");
          const updated = {
            ...row,
            revision: (row.revision ?? 0) + 1,
            on,
            ...(repositoryHook(row.kind) && {
              githubRevision: (row.githubRevision ?? 0) + 1,
              ...(on && { recovery: recoveryAfterEnable(row, now) }),
            }),
          };
          tx.table("triggers").replace(row, updated);
          changed(tx, now, "triggers", who.actor);
          return ok(view(updated, tx));
        }
        if (row.kind !== "schedule") return refuse("unavailable", NOT_YET_KIND);
        if (row.on && row.nextAt !== undefined && row.nextAt <= now) {
          dueTriggerInTx(tx, clock, all(), row.id, now);
        }
        const latest = tx.table("triggers").get(id) ?? row;
        let nextAt: Time | undefined;
        if (on) {
          const parsed = parseScheduleSettings(latest.settings);
          if (!parsed.ok) return parsed;
          const next = nextScheduleTime(parsed.value.cron, parsed.value.timeZone, now);
          if (!next.ok) return next;
          if (next.value === undefined) return refuse("invalid", "This schedule will never run.");
          nextAt = next.value;
        }
        const updated: Row<"triggers"> = {
          ...latest,
          revision: (latest.revision ?? 0) + 1,
          on,
          nextAt,
          problem: undefined,
        };
        tx.table("triggers").replace(latest, updated);
        enqueueNext(tx, id, nextAt);
        changed(tx, now, "triggers", who.actor);
        return ok(triggerView(updated));
      });
    },

    async "trigger.check"(_who, { id }) {
      const checked = await recovery.check(id);
      if (!checked.ok) return checked;
      const row = store.read((tx) => tx.table("triggers").get(id));
      return row && row.removedAt === undefined
        ? ok(view(row))
        : refuse("not_found", "This trigger no longer exists.");
    },

    async "trigger.ack_gap"(_who, { id, from, to }) {
      return recovery.acknowledge(id, from, to);
    },

    async "trigger.delete"(who, { id, basedOn }) {
      const now = clock.now();
      return store.change((tx) => {
        const row = tx.table("triggers").get(id);
        if (!row || row.removedAt !== undefined)
          return refuse("not_found", "This trigger no longer exists.");
        const problem = staleTrigger(who, row, basedOn);
        if (problem) return problem;
        tx.table("triggers").replace(row, { ...row, on: false, nextAt: undefined, removedAt: now });
        changed(tx, now, "triggers", who.actor);
        return ok(null);
      });
    },
  };
};
