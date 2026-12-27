import type { ExecutionId, FileId, RunFacts } from "@runvo/core";
import type { Ports, ReadTx, Row, Tx } from "@runvo/ports";

export const DAY_MS = 24 * 60 * 60 * 1000;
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

function stepIndex(facts: RunFacts, step: string): number {
  return facts.compiled.steps.findIndex((entry) => entry.step.id === step);
}

/** Single plug-in point for when ended runs stop offering Restart (another task adds that rule). */
export function canRestartLater(_run: Row<"runs">): boolean {
  return true;
}

/** Keeps `pins` in sync with what a run currently needs. Call inside the same transaction as the run/generation change. */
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
  for (const row of executions) executionByAttempt.set(row.attempt, row);

  // Publishing and resume pins on attempts/executions.
  for (const attempt of facts.attempts) {
    if (attempt.publication === "publishing" && attempt.publicationFile) {
      add(`pub:${attempt.id}`, { file: attempt.publicationFile, by: attempt.id, reason: "publishing" });
    }
    if (attempt.resumeUntil !== undefined && !attempt.filesReleased) {
      const execution = executionByAttempt.get(attempt.id);
      if (execution) add(`resume:${attempt.id}`, { file: execution.id, by: attempt.id, reason: "resume", until: attempt.resumeUntil });
    }
    if (attempt.resumeFrom) {
      const source = executionByAttempt.get(attempt.resumeFrom);
      if (source) add(`resumeFrom:${attempt.id}`, { file: source.id, by: attempt.id, reason: "resume" });
    }
  }

  // Pin `attempt.files` of the latest attempt with files for each step from the run's facts (never by date).
  const generations = tx.table("generations").find({ run: run.id });
  for (const generation of generations) {
    if (generation.state === "publishing") {
      add(`genpub:${generation.id}`, { file: generation.id, by: generation.execution, reason: "publishing" });
    }
  }
  if (run.checkoutFile) {
    const needsCheckout = facts.compiled.steps.some(({ step }, idx) => {
      if (step.type !== "script" || step.workspace === "none") return false;
      const before = facts.compiled.steps.slice(0, idx).map((entry) => facts.attempts.findLast((a) => a.step === entry.step.id));
      const hasEarlierFiles = before.some((a) => a?.state === "succeeded" && a.files !== undefined);
      if (hasEarlierFiles) return false;
      const cur = facts.attempts.findLast((a) => a.step === step.id);
      return canRestartLater(run) || !cur || cur.state === "pending" || cur.state === "starting" || cur.state === "running" || cur.state === "collecting";
    });
    if (needsCheckout) add(`checkout:${run.checkoutFile}`, { file: run.checkoutFile, by: "checkout", reason: "input" });
  }
  if (canRestartLater(run)) {
    const totalSteps = facts.compiled.steps.length;
    for (const { step } of facts.compiled.steps) {
      const idx = stepIndex(facts, step.id);
      if (idx < 0 || idx >= totalSteps - 1) continue;
      const latestWithFiles = facts.attempts.findLast((attempt) => attempt.step === step.id && attempt.files !== undefined);
      if (latestWithFiles?.files) {
        const nextStep = facts.compiled.steps[idx + 1]?.step.id ?? step.id;
        add(`input:${latestWithFiles.files}`, { file: latestWithFiles.files, by: nextStep, reason: "input" });
      }
    }
  }

  const existingById = new Map(existing.map((row) => [row.id, row]));
  for (const pin of existing) {
    if (!wanted.has(pin.id)) tx.table("pins").remove(pin.id);
  }
  for (const [id, pin] of wanted) {
    const old = existingById.get(id);
    if (!old) tx.table("pins").add(pin);
    else if (old.file !== pin.file || old.by !== pin.by || old.reason !== pin.reason || old.until !== pin.until) tx.table("pins").replace(old, pin);
  }
}

export function isPinned(tx: ReadTx, file: FileId | ExecutionId): boolean {
  return tx.table("pins").find({ file }, { limit: 1 }).length > 0;
}

/** Syncs pins for all runs in batches of 200 so no single transaction holds every run. */
function syncAllPins(store: Ports["store"]): void {
  let next: string | undefined;
  for (;;) {
    const last = store.change((tx) => {
      const runs = tx.table("runs").find({}, { limit: BATCH, ...(next && { next }) });
      for (const run of runs) syncPins(tx, run);
      return runs.length === BATCH ? runs.at(-1)?.id : undefined;
    });
    if (!last) break;
    next = last;
  }
}

/** Noted first, then deleted. Each kind runs independently so one failure does not block the others. */
export async function tidyUp(ports: Pick<Ports, "store" | "backend" | "files" | "logs" | "clock">): Promise<{
  generationsRemoved: number;
  artifactsRemoved: number;
  logsRemoved: number;
}> {
  const { store, backend, files, logs, clock } = ports;
  const now = clock.now();
  const errors: unknown[] = [];
  let generationsRemoved = 0;
  let artifactsRemoved = 0;
  let logsRemoved = 0;

  syncAllPins(store);

  // 1. Generations
  try {
    const generationIds = store.change((tx) => {
      const ids: FileId[] = [];
      for (const generation of tx.table("generations").find()) {
        if (generation.state === "removing") {
          ids.push(generation.id);
          continue;
        }
        if ((generation.state === "published" || generation.state === "taken_back") && (!tx.table("runs").get(generation.run) || !isPinned(tx, generation.id))) {
          tx.table("generations").replace(generation, { ...generation, state: "removing" });
          ids.push(generation.id);
        }
      }
      return ids;
    });
    if (generationIds.length > 0) {
      await backend.delete_files(generationIds);
      store.change((tx) => {
        for (const id of generationIds) {
          const row = tx.table("generations").get(id);
          if (row && row.state === "removing") tx.table("generations").replace(row, { ...row, state: "removed" });
        }
      });
    }
    generationsRemoved = generationIds.length;
  } catch (error) {
    errors.push(error);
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
        for (const id of artifactIds) {
          const row = tx.table("artifacts").get(id);
          if (row && row.removedAt !== undefined && !row.deleted) tx.table("artifacts").replace(row, { ...row, deleted: true });
        }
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
        if (execution.disposition !== undefined && (execution.end ?? execution.begin) <= logCutoff) {
          tx.table("executions").replace(execution, { ...execution, logMissing: LOG_RETENTION_REASON });
          ids.push(execution.id);
        }
      }
      return ids;
    });
    for (const id of logIds) {
      await logs.remove(id);
      store.change((tx) => {
        const row = tx.table("executions").get(id);
        if (row && row.logMissing === LOG_RETENTION_REASON && !row.logDeleted) tx.table("executions").replace(row, { ...row, logDeleted: true });
      });
    }
    logsRemoved = logIds.length;
  } catch (error) {
    errors.push(error);
  }

  if (errors.length > 0) throw errors[0];
  return { generationsRemoved, artifactsRemoved, logsRemoved };
}
