import { createHash } from "node:crypto";
import {
  type AttemptId,
  type Caller,
  canExpireRestartEarly,
  type ExecutionId,
  type FileId,
  ok,
  type RunId,
  refuse,
} from "@runvo/core";
import type { Ports, ReadTx, Row, SpaceCleanup, Tx } from "@runvo/ports";
import { ageFiles } from "../chat/files";
import { ageChat } from "../chat/state";
import { pruneOldSecrets } from "../connections";
import { unfinished } from "../projects";
import { apply } from "../runs/change";
import { filesForStep } from "../runs/launch";
import { beginRetentionHold, isBackupHoldActive } from "../system/backup";

import { DAY_MS, RESTART_DAYS, textRetentionEnded } from "./age";

export { DAY_MS } from "./age";
export const LOG_RETENTION_REASON = "removed by retention";
const BATCH = 200;

export type RetentionSettings = {
  artifactsDays: number;
  logsDays: number;
};

export const DEFAULT_RETENTION: RetentionSettings = {
  artifactsDays: 30,
  logsDays: 30,
};

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function retentionSettings(tx: ReadTx): RetentionSettings {
  const raw = tx.table("settings").get("app")?.value;
  if (!raw || typeof raw !== "object") return DEFAULT_RETENTION;
  const saved = raw as Record<string, unknown>;
  return {
    artifactsDays: positiveNumber(saved.artifactsDays, DEFAULT_RETENTION.artifactsDays),
    logsDays: positiveNumber(saved.logsDays, DEFAULT_RETENTION.logsDays),
  };
}

/**
 * Whether a step of this run may still begin and so needs its input: it isn't over, or Restart is
 * still offered.
 */
const mayBeginAgain = ({ state, facts }: Row<"runs">): boolean =>
  unfinished(state) || !facts.restartsExpired;

const KEPT_COPIES = 3;

/**
 * Takes away buttons whose files are too old, too many or, in an emergency, the oldest. The rules
 * release the files together with the button.
 */
function endOld(store: Ports["store"], clock: Ports["clock"], emergency: boolean): void {
  let oldest: { run: Row<"runs">["id"]; attempt: AttemptId; until: number } | undefined;
  eachRun(store, (tx, run) => {
    const now = clock.now();
    if (!unfinished(run.state) && textRetentionEnded(run, now)) {
      if (!run.facts.restartsExpired) apply(tx, clock, run.id, { is: "expire_restart" });
      const ended = tx.table("runs").get(run.id);
      if (
        ended?.facts.attempts.every(({ quiet }) => quiet) &&
        ended.facts.attempts.some(({ agent }) => agent?.messages.length)
      ) {
        const attempts = ended.facts.attempts.map((attempt) =>
          attempt.agent?.messages.length
            ? { ...attempt, agent: { ...attempt.agent, messages: [] } }
            : attempt,
        );
        tx.table("runs").replace(ended, { ...ended, facts: { ...ended.facts, attempts } });
        tx.events.add({
          at: now,
          about: { run: run.id, project: run.project },
          is: "run",
          data: null,
        });
      }
    }
    const kept = new Map<string, number>();
    for (const attempt of (tx.table("runs").get(run.id)?.facts.attempts ?? []).toReversed()) {
      if (attempt.resumeUntil === undefined || attempt.filesReleased) continue;
      const count = (kept.get(attempt.step) ?? 0) + 1;
      kept.set(attempt.step, count);
      if (count > KEPT_COPIES)
        apply(tx, clock, run.id, { is: "release_copy", attempt: attempt.id, reason: "retention" });
      else if (!unfinished(run.state) && (!oldest || attempt.resumeUntil < oldest.until))
        oldest = { run: run.id, attempt: attempt.id, until: attempt.resumeUntil };
    }
  });
  store.change((tx) => pruneOldSecrets(tx, clock.now()));
  const last = oldest;
  if (emergency && last)
    store.change((tx) =>
      apply(tx, clock, last.run, {
        is: "release_copy",
        attempt: last.attempt,
        reason: "disk_full",
      }),
    );
}

/**
 * Keeps `pins` in sync with what a run currently needs. Call inside the same transaction as the
 * run/generation change.
 */
export function syncPins(tx: Tx, run: Row<"runs">): void {
  const prefix = `${run.id}:`;
  const existing = tx.table("pins").find({ run: run.id });
  const wanted = new Map<string, Row<"pins">>();
  const add = (key: string, pin: Omit<Row<"pins">, "id" | "run">) => {
    const id = `${prefix}${key}`;
    wanted.set(id, { id, run: run.id, ...pin });
  };

  const { facts } = run;
  const executions = tx.table("executions").find({ run: run.id });
  const executionByAttempt = new Map<string, Row<"executions">>();
  // The newest one that worked has the files.
  for (const row of executions.toReversed())
    if (row.agent === undefined || (row.facts && row.facts.state !== "never_started"))
      executionByAttempt.set(row.attempt, row);
  for (const row of executions) {
    if (row.filesGone || row.facts?.state === "never_started") continue;
    for (const file of row.reuseCandidates ?? [])
      add(`reuse:${row.id}:${file}`, { file, by: row.id, reason: "input" });
  }

  // Publishing and resume pins on attempts/executions.
  for (const attempt of facts.attempts) {
    if (attempt.publication === "publishing" && attempt.publicationFile) {
      add(`pub:${attempt.id}`, {
        file: attempt.publicationFile,
        by: attempt.id,
        reason: "publishing",
      });
    }
    if (attempt.resumeUntil !== undefined && !attempt.filesReleased) {
      const execution = executionByAttempt.get(attempt.id);
      const file = attempt.files ?? execution?.id;
      if (file)
        add(`resume:${attempt.id}`, {
          file,
          by: attempt.id,
          reason: "resume",
          until: attempt.resumeUntil,
        });
    }
    if (attempt.resumeFrom) {
      const previous = facts.attempts.find((entry) => entry.id === attempt.resumeFrom);
      const source = executionByAttempt.get(attempt.resumeFrom);
      const file = previous?.filesReleased ? undefined : (previous?.files ?? source?.id);
      if (file) add(`resumeFrom:${attempt.id}`, { file, by: attempt.id, reason: "resume" });
    }
  }

  // Pin `attempt.files` of the latest attempt with files for each step from the run's facts (never
  // by date).
  const generations = tx.table("generations").find({ run: run.id });
  for (const generation of generations) {
    if (generation.state === "publishing") {
      add(`genpub:${generation.id}`, {
        file: generation.id,
        by: generation.execution,
        reason: "publishing",
      });
    }
  }
  for (const { step } of mayBeginAgain(run) ? facts.compiled.steps : []) {
    if (step.type === "approval" || step.workspace === "none") continue;
    const { from, siblings } = filesForStep(facts, step, run.checkoutFile);
    if (from !== "empty" && from !== "none") {
      if (from === run.checkoutFile)
        add(`checkout:${from}`, { file: from, by: "checkout", reason: "input" });
      else add(`input:${from}`, { file: from, by: step.id, reason: "input" });
    }
    for (const [siblingStep, file] of Object.entries(siblings)) {
      add(`sibling:${step.id}:${siblingStep}:${file}`, { file, by: step.id, reason: "sibling" });
    }
  }

  if (
    run.trust === "trusted" &&
    run.checkoutFile &&
    executions.some((row) => row.explanation && !row.cleaned)
  ) {
    add(`checkout:${run.checkoutFile}`, {
      file: run.checkoutFile,
      by: "checkout",
      reason: "input",
    });
  }

  const existingById = new Map(existing.map((row) => [row.id, row]));
  for (const pin of existing) {
    if (!wanted.has(pin.id)) tx.table("pins").remove(pin.id);
  }
  for (const [id, pin] of wanted) {
    const old = existingById.get(id);
    if (!old) tx.table("pins").add(pin);
    else if (
      old.file !== pin.file ||
      old.by !== pin.by ||
      old.reason !== pin.reason ||
      old.until !== pin.until
    )
      tx.table("pins").replace(old, pin);
  }
}

export function isPinned(tx: ReadTx, file: FileId | ExecutionId): boolean {
  return tx.table("pins").find({ file }, { limit: 1 }).length > 0;
}

function spaceSelection(tx: ReadTx, now: number, id?: RunId) {
  const run = id && tx.table("runs").get(id);
  const candidates = id ? (run ? [run] : []) : tx.table("runs").find();
  const executions = new Map<RunId, ExecutionId[]>();
  for (const candidate of candidates) {
    if (
      unfinished(candidate.state) ||
      candidate.state === "interrupted" ||
      !canExpireRestartEarly(candidate.facts)
    )
      continue;
    const rows = tx.table("executions").find({ run: candidate.id });
    if (rows.some((row) => row.explanation && !row.cleaned)) continue;
    const released = new Set<string>(
      candidate.facts.attempts
        .filter((attempt) => !attempt.filesReleased && (attempt.mayHaveRun || attempt.keptFiles))
        .map(({ id }) => id),
    );
    executions.set(
      candidate.id,
      rows
        .filter(
          (row) =>
            released.has(row.attempt) &&
            !row.filesGone &&
            (row.facts ? row.facts.state !== "never_started" : row.stopReason !== undefined),
        )
        .map(({ id }) => id),
    );
  }
  const scope = new Set(executions.keys());
  let selected: SpaceCleanup[] = [];
  let bytes: number | undefined;
  while (scope.size) {
    const before = scope.size;
    // Runs with no deletable files keep their pins, which can protect another candidate’s files.
    const { remove, pinned } = generationPlan(tx, now, false, scope);
    const generations = new Map<RunId, FileId[]>();
    for (const row of remove) {
      const files = generations.get(row.run) ?? [];
      files.push(row.id);
      generations.set(row.run, files);
    }
    selected = [];
    for (const run of scope) {
      const files = generations.get(run) ?? [];
      const work = (executions.get(run) ?? []).filter((execution) => !pinned.has(execution));
      if (files.length || work.length) selected.push({ run, generations: files, executions: work });
      else scope.delete(run);
    }
    if (scope.size === before) {
      if (
        selected.length &&
        selected.every(({ executions }) => !executions.length) &&
        remove.every(({ reuse }) => reuse !== undefined)
      ) {
        bytes = remove.reduce((sum, row) => sum + (row.reuse?.bytes ?? 0), 0);
      }
      break;
    }
  }
  const basis = createHash("sha256")
    .update(
      JSON.stringify(
        selected.map((target) => [target, tx.table("runs").get(target.run)?.facts.basis]),
      ),
    )
    .digest("hex");
  return { run, selected, basis, bytes };
}

export function spaceToFree(tx: ReadTx, now: number, id?: RunId) {
  const { run, selected, basis, bytes } = spaceSelection(tx, now, id);
  if (id && !run) return refuse("not_found", "There is no such run.");
  return ok({ runs: selected.length, basis, ...(bytes !== undefined && { bytes }) });
}

export function freeUpSpace(
  store: Ports["store"],
  clock: Ports["clock"],
  who: Caller,
  basis: string,
  id?: RunId,
) {
  const at = clock.now();
  const { run, selected, basis: current } = store.read((tx) => spaceSelection(tx, at, id));
  if (id && !run) return refuse("not_found", "There is no such run.");
  if (run?.facts.spaceReleasedAt !== undefined) return ok({ runs: 0 });
  if (run && !selected.length)
    return refuse(
      "not_allowed",
      "This run is still active or unclear, or it has no saved files to release.",
    );
  if (!selected.length) return ok({ runs: 0 });
  if (basis !== current)
    return refuse(
      "changed_meanwhile",
      "The runs changed. Check what can be freed and confirm again.",
    );
  const auditId = clock.newId();
  // Keep the confirmed selection in one turn, with a durable cleanup job for each committed batch.
  const batchSize = 25;
  for (let offset = 0; offset < selected.length; offset += batchSize) {
    const batch = selected.slice(offset, offset + batchSize);
    store.change((tx) => {
      for (const { run } of batch) {
        const expired = apply(tx, clock, run, { is: "expire_restart", freeSpace: true });
        if (!expired.ok || tx.table("runs").get(run)?.facts.spaceReleasedAt === undefined)
          throw new Error("A selected run must be finished.");
      }
      tx.jobs.add({
        key: `tidy_up:${auditId}:${offset}`,
        job: { do: "tidy_up", spaceCleanup: batch },
      });
      if (offset === 0)
        tx.table("audit").add({
          id: auditId,
          at,
          by: who.actor,
          entry: who.entry,
          ...(who.key && { key: who.key.name }),
          action: "system.free_up_space",
          about: id ?? "",
          allowed: true,
        });
    });
  }
  return ok({ runs: selected.length });
}

function generationPlan(
  tx: ReadTx,
  now: number,
  pressure: boolean,
  preview?: ReadonlySet<RunId>,
  releasedFiles?: ReadonlySet<FileId>,
) {
  const generations = tx.table("generations").find();
  const pinned = new Set(
    tx
      .table("pins")
      .find()
      .filter((pin) => {
        if (!tx.table("runs").get(pin.run)) return false;
        if (!preview?.has(pin.run)) return true;
        return (
          pin.id.startsWith(`${pin.run}:reuse:`) ||
          pin.reason === "checkpoint" ||
          pin.reason === "publishing"
        );
      })
      .map(({ file }) => file),
  );
  const byId = new Map<string, Row<"generations">>(
    generations.map((generation) => [generation.id, generation]),
  );
  for (const file of pinned) {
    const generation = byId.get(file);
    if (generation?.lower) pinned.add(generation.lower);
    if (generation?.layer) pinned.add(generation.layer);
  }
  const newer = new Map<string, number>();
  for (const { step, reuse } of generations) {
    if (!reuse || reuse.usedBy.length < 3) continue;
    const key = `${reuse.pipeline}/${step}`;
    newer.set(key, Math.max(newer.get(key) ?? -Infinity, reuse.savedAt));
  }
  const remove: Row<"generations">[] = [];
  const retire: Row<"generations">[] = [];
  for (const generation of generations) {
    if (
      (preview && !preview.has(generation.run)) ||
      (releasedFiles && !releasedFiles.has(generation.id))
    )
      continue;
    const { reuse, step, state, id } = generation;
    if (state === "removing") {
      if (!preview && (!releasedFiles || !pinned.has(id))) remove.push(generation);
      continue;
    }
    const needed = pinned.has(id);
    if (reuse && !reuse.retired) {
      if (
        reuse.lastUsed > now - RESTART_DAYS * DAY_MS &&
        (newer.get(`${reuse.pipeline}/${step}`) ?? -Infinity) <= reuse.savedAt &&
        (!pressure || needed)
      )
        continue;
      if (needed) {
        if (!preview && !releasedFiles) retire.push(generation);
        continue;
      }
    }
    if ((state === "published" || (!preview && state === "taken_back")) && !needed)
      remove.push(generation);
  }
  return { remove, retire, pinned };
}

/** In batches, so that no single transaction holds every run. */
function eachRun(store: Ports["store"], work: (tx: Tx, run: Row<"runs">) => void): void {
  let next: string | undefined;
  for (;;) {
    const last = store.change((tx) => {
      const runs = tx.table("runs").find({}, { limit: BATCH, ...(next && { next }) });
      for (const run of runs) work(tx, run);
      return runs.length === BATCH ? runs.at(-1)?.id : undefined;
    });
    if (!last) break;
    next = last;
  }
}

/**
 * Noted first, then deleted. Each kind runs independently so one failure does not block the others.
 */
export async function tidyUp(
  ports: Pick<Ports, "store" | "backend" | "files" | "logs" | "clock">,
  releasedFiles?: ReadonlySet<FileId>,
): Promise<{
  generationsRemoved: number;
  artifactsRemoved: number;
  logsRemoved: number;
}> {
  const { store, backend, files, logs, clock } = ports;
  if (isBackupHoldActive()) return { generationsRemoved: 0, artifactsRemoved: 0, logsRemoved: 0 };
  const releaseRetention = beginRetentionHold();
  try {
    const now = clock.now();
    const errors: unknown[] = [];
    let generationsRemoved = 0;
    let artifactsRemoved = 0;
    let logsRemoved = 0;

    const { disk } = releasedFiles
      ? { disk: undefined }
      : await backend.usage().catch(() => ({ disk: undefined }));
    if (!releasedFiles) {
      endOld(store, clock, disk === "emergency");
      store.change((tx) => {
        ageChat(tx, clock);
        ageFiles(tx, clock);
      });
      eachRun(store, syncPins);
    }

    // 1. Generations
    try {
      const { remove, retire } = store.read((tx) =>
        generationPlan(tx, now, disk === "low" || disk === "emergency", undefined, releasedFiles),
      );
      const generationIds = store.change((tx) => {
        const table = tx.table("generations");
        for (const row of retire)
          if (row.reuse) table.replace(row, { ...row, reuse: { ...row.reuse, retired: true } });
        for (const row of remove)
          if (row.state !== "removing") table.replace(row, { ...row, state: "removing" });
        return remove.map(({ id }) => id);
      });
      if (generationIds.length > 0) {
        await backend.delete_files(generationIds);
        store.change((tx) => {
          for (const id of generationIds) {
            const row = tx.table("generations").get(id);
            if (row && row.state === "removing")
              tx.table("generations").replace(row, { ...row, state: "removed" });
          }
        });
      }
      generationsRemoved = generationIds.length;
    } catch (error) {
      errors.push(error);
    }

    if (releasedFiles) {
      if (errors.length > 0) throw errors[0];
      return { generationsRemoved, artifactsRemoved, logsRemoved };
    }

    // 2. Artifacts (stored in both server `files` and runner `artifacts/`).
    try {
      const artifactIds = store.change((tx) => {
        const settings = retentionSettings(tx);
        const artifactCutoff = now - settings.artifactsDays * DAY_MS;
        const ids: FileId[] = [];
        for (const artifact of tx.table("artifacts").find()) {
          if (artifact.removedAt !== undefined) {
            if (!artifact.deleted) ids.push(artifact.id);
            continue;
          }
          if (artifact.at <= artifactCutoff) {
            tx.table("artifacts").replace(artifact, { ...artifact, removedAt: now });
            ids.push(artifact.id);
          }
        }
        return ids;
      });
      for (const id of artifactIds) {
        await files.remove(id);
      }
      if (artifactIds.length > 0) {
        await backend.delete_files(artifactIds);
        store.change((tx) => {
          const ideas = new Set<RunId>();
          for (const id of artifactIds) {
            const row = tx.table("artifacts").get(id);
            if (!row || row.removedAt === undefined || row.deleted) continue;
            tx.table("artifacts").replace(row, { ...row, deleted: true });
            if (tx.table("idea_runs").get(row.run)) ideas.add(row.run);
          }
          for (const run of ideas)
            tx.events.add({ at: now, about: { run }, is: "run", data: null });
        });
      }
      artifactsRemoved = artifactIds.length;
    } catch (error) {
      errors.push(error);
    }

    // 3. Logs (age-based retention only; LogStore does not expose byte sizes).
    // Only executions with a final disposition lose their log.
    try {
      const logIds = store.change((tx) => {
        const settings = retentionSettings(tx);
        const logCutoff = now - settings.logsDays * DAY_MS;
        const ids: ExecutionId[] = [];
        for (const execution of tx.table("executions").find({ logOver: true })) {
          if (execution.logMissing === LOG_RETENTION_REASON) {
            if (!execution.logDeleted) ids.push(execution.id);
            continue;
          }
          if (
            execution.disposition !== undefined &&
            (execution.end ?? execution.begin) <= logCutoff
          ) {
            tx.table("executions").replace(execution, {
              ...execution,
              logMissing: LOG_RETENTION_REASON,
            });
            ids.push(execution.id);
          }
        }
        return ids;
      });
      for (const id of logIds) {
        await logs.remove(id);
        store.change((tx) => {
          const row = tx.table("executions").get(id);
          if (row && row.logMissing === LOG_RETENTION_REASON && !row.logDeleted)
            tx.table("executions").replace(row, { ...row, logDeleted: true });
          // What an agent did goes with the last of its logs.
          const attempt =
            row?.agent !== undefined &&
            tx
              .table("runs")
              .get(row.run)
              ?.facts.attempts.find((entry) => entry.id === row.attempt)?.id;
          if (
            !attempt ||
            tx
              .table("executions")
              .find({ attempt })
              .some((other) => !other.logDeleted)
          )
            return;
          for (const { id } of tx.table("activities").find({ attempt }))
            tx.table("activities").remove(id);
        });
      }
      logsRemoved = logIds.length;
    } catch (error) {
      errors.push(error);
    }

    if (errors.length > 0) throw errors[0];
    return { generationsRemoved, artifactsRemoved, logsRemoved };
  } finally {
    releaseRetention();
  }
}
