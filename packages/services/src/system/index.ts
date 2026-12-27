import { API, type Operations } from "@runvo/api";
import { type Actor, ok, type ProjectId, refuse, type Time } from "@runvo/core";
import type { Ports, ReadTx, Tx } from "@runvo/ports";
import type { Make, System } from "../interfaces";
import { ownerOf } from "../people";
import { stopCheckingStarts } from "../starts/check";

const VERSION = "0.1.0";
const PAGE = 50;
const MAX_PAUSE_HISTORY = 200;
const STOP_ALL_KEY = "stop_all";
type Pause = { since?: Time; until?: Time; note?: string };
type PauseEntry = Pause & { endedAt?: Time };
type StopAllRecord = { at: Time; attempts?: { run: string; attempt: string }[]; checks?: string[] };
const pauseId = (project?: ProjectId): string => (project ? `pause:${project}` : "pause");
const pauseHistoryId = (project?: ProjectId): string => (project ? `pause_history:${project}` : "pause_history");

const isPauseActive = (entry: PauseEntry, at: Time): boolean =>
  (entry.since === undefined || at >= entry.since) && (entry.until === undefined || at < entry.until) && (entry.endedAt === undefined || at < entry.endedAt);

const isPauseClosed = (entry: PauseEntry, now: Time): boolean => entry.endedAt !== undefined || (entry.until !== undefined && entry.until <= now);

function liveAttemptsSnapshot(tx: ReadTx): { run: string; attempt: string }[] {
  const tracked: { run: string; attempt: string }[] = [];
  for (const run of tx.table("runs").find()) {
    for (const attempt of run.facts?.attempts ?? []) {
      if (!attempt.quiet && (attempt.stopRequested || attempt.state === "starting" || attempt.state === "running" || attempt.state === "collecting" || attempt.state === "lost")) {
        tracked.push({ run: run.id, attempt: attempt.id });
      } else if (attempt.epochConfirmed === false) {
        tracked.push({ run: run.id, attempt: attempt.id });
      }
    }
  }
  return tracked;
}

function liveChecksSnapshot(tx: ReadTx): string[] {
  const checks: string[] = [];
  for (const req of tx.table("start_requests").find()) {
    if (req.state === "checking") checks.push(req.id);
  }
  return checks;
}

function countStoppingStatus(tx: ReadTx, record: StopAllRecord): { left: number; done: boolean; unclear: number } {
  let left = 0;
  let unclear = 0;
  const attempts = record.attempts;
  if (attempts) {
    for (const item of attempts) {
      const run = tx.table("runs").get(item.run as never);
      const attempt = run?.facts?.attempts?.find((a) => a.id === item.attempt);
      if (!attempt) continue;
      if (attempt.state === "lost") unclear++;
      if (!attempt.quiet || attempt.epochConfirmed === false) left++;
    }
  } else {
    for (const run of tx.table("runs").find()) {
      if (run.begin > record.at) continue;
      for (const attempt of run.facts?.attempts ?? []) {
        if (attempt.state === "lost") unclear++;
        if (!attempt.quiet && (attempt.stopRequested || attempt.state === "starting" || attempt.state === "running" || attempt.state === "collecting" || attempt.state === "lost")) {
          left++;
        } else if (attempt.epochConfirmed === false) {
          left++;
        }
      }
    }
  }
  const checks = record.checks;
  if (checks) {
    for (const id of checks) {
      if (tx.table("start_requests").get(id)?.state === "checking") left++;
    }
  } else {
    for (const req of tx.table("start_requests").find()) {
      if (req.at <= record.at && req.state === "checking") left++;
    }
  }
  return { left, done: left === 0, unclear };
}

/** Tells open pages that a list has changed. */
export function changed(tx: Tx, at: Time, what: "projects" | "pipelines" | "triggers" | "system", by?: Actor) {
  tx.events.add({ at, about: {}, is: "changed", data: { what }, ...(by && { by }) });
}

function put(tx: Tx, id: string, value: unknown) {
  tx.table("settings").remove(id);
  tx.table("settings").add({ id, value });
}

const nameOf = (tx: ReadTx, by?: Actor): string => {
  if (!by) return "unknown";
  return "user" in by ? (tx.table("users").get(by.user)?.name ?? by.user) : by.service;
};

/** Works on the job `lock_runner`. Throws if the runner can't be reached, so that the job is tried again. */
export async function lockRunner({ store, backend }: Pick<Ports, "store" | "backend">): Promise<void> {
  const reason = store.read((tx) => tx.table("settings").get("locked")?.value) as string | undefined;
  if (reason !== undefined) await backend.lock(reason);
}

export const makeSystem: Make<System> = ({ store, clock, backend }, all) => {
  // Only this module writes these settings. Kept in memory, because others ask in the middle of their own transaction.
  const read = () => new Map(store.read((tx) => tx.table("settings").find()).map((row) => [row.id, row.value]));
  let saved = read();
  const problems = new Map<string, string>();
  const change = (work: (tx: Tx) => void) => {
    store.change(work);
    saved = read();
  };

  const pause = (id: string, at: Time): Pause | undefined => {
    const found = saved.get(id) as Pause | undefined;
    return found && isPauseActive(found, at) ? found : undefined;
  };
  const scopePausedAt = (project: ProjectId | undefined, at: Time): boolean => {
    const active = saved.get(pauseId(project)) as Pause | undefined;
    if (active && isPauseActive(active, at)) return true;
    const history = saved.get(pauseHistoryId(project)) as PauseEntry[] | undefined;
    return Boolean(history?.some((entry) => isPauseActive(entry, at)));
  };
  const readHistory = (tx: Tx, project?: ProjectId): PauseEntry[] => {
    const raw = tx.table("settings").get(pauseHistoryId(project))?.value;
    return Array.isArray(raw) ? (raw as PauseEntry[]) : [];
  };
  const trimHistory = (entries: PauseEntry[], now: Time): PauseEntry[] => {
    if (entries.length <= MAX_PAUSE_HISTORY) return entries;
    const open = entries.filter((entry) => !isPauseClosed(entry, now));
    const closed = entries.filter((entry) => isPauseClosed(entry, now));
    const keepClosed = Math.max(0, MAX_PAUSE_HISTORY - open.length);
    return [...closed.slice(-keepClosed), ...open];
  };
  const recordPauseOn = (tx: Tx, project: ProjectId | undefined, now: Time, until?: Time, note?: string) => {
    const history = readHistory(tx, project).map((entry) =>
      entry.endedAt === undefined && (entry.until === undefined || entry.until > now) && (entry.since === undefined || entry.since <= now) ? { ...entry, endedAt: now } : entry,
    );
    const next: Pause = { since: now, ...(until !== undefined && { until }), ...(note && { note }) };
    history.push(next);
    put(tx, pauseHistoryId(project), trimHistory(history, now));
    put(tx, pauseId(project), next);
  };
  const recordPauseOff = (tx: Tx, project: ProjectId | undefined, now: Time) => {
    const existing = readHistory(tx, project);
    if (existing.length > 0) {
      const updated = existing.map((entry) => (entry.endedAt === undefined && (entry.until === undefined || entry.until > now) ? { ...entry, endedAt: now } : entry));
      put(tx, pauseHistoryId(project), trimHistory(updated, now));
    }
    tx.table("settings").remove(pauseId(project));
    if (!project) tx.table("settings").remove(STOP_ALL_KEY);
  };
  const locked = () => saved.get("locked") as string | undefined;
  const notYet = async () => refuse("unavailable", "This isn't available yet.");

  return {
    pausedAt: (project, at) => scopePausedAt(undefined, at) || scopePausedAt(project, at),
    locked,
    problem(key, text) {
      if (problems.get(key) === text) return;
      if (text === undefined) problems.delete(key);
      else problems.set(key, text);
      store.change((tx) => changed(tx, clock.now(), "system"));
    },
    async lock(reason) {
      change((tx) => {
        tx.jobs.add({ key: "lock_runner", job: { do: "lock_runner" } });
        // The first reason stays: it is what went wrong.
        if (tx.table("settings").get("locked")) return;
        put(tx, "locked", reason);
        changed(tx, clock.now(), "system");
      });
      // At once if possible; if the runner can't be reached, the job tells it later.
      await lockRunner({ store, backend }).catch(() => {});
    },

    async "system.status"(who) {
      const needsSetUp = store.read((tx) => !ownerOf(tx) && !tx.table("settings").get("owner_set_up"));
      const signedIn = "user" in who.actor;
      const status: Operations["system.status"]["out"] = { version: VERSION, api: API, needsSetUp, signedIn, problems: [] };
      // A stranger learns nothing about the state of the app.
      if (!signedIn) return ok(status);
      const paused = pause(pauseId(), clock.now());
      const why = locked();
      const currentProblems = [...problems.values()].map((text) => ({ code: "unavailable" as const, text }));
      const stopping = store.read((tx) => {
        const record = tx.table("settings").get(STOP_ALL_KEY)?.value as StopAllRecord | undefined;
        if (!record) return undefined;
        return countStoppingStatus(tx, record);
      });
      return ok({ ...status, problems: currentProblems, ...(paused && { paused }), ...(stopping && { stopping }), ...(why !== undefined && { locked: why }) });
    },
    async "system.pause"(who, { project, on, until, note }) {
      if (project) {
        const found = store.read((tx) => tx.table("projects").get(project));
        if (!found || found.removedAt !== undefined) return refuse("not_found", "There is no such project.");
      }
      const now = clock.now();
      if (on && until !== undefined && until <= now) return refuse("invalid", "The end time must be in the future.");
      change((tx) => {
        if (on) recordPauseOn(tx, project, now, until, note);
        else recordPauseOff(tx, project, now);
        changed(tx, now, "system", who.actor);
        changed(tx, now, "projects", who.actor);
      });
      return ok(null);
    },
    async "system.stop_everything"(who) {
      const now = clock.now();
      change((tx) => {
        recordPauseOn(tx, undefined, now);
        all().runs.stopAll(tx);
        stopCheckingStarts(tx, clock);
        const record: StopAllRecord = { at: now, attempts: liveAttemptsSnapshot(tx), checks: liveChecksSnapshot(tx) };
        put(tx, STOP_ALL_KEY, record);
        changed(tx, now, "system", who.actor);
        changed(tx, now, "projects", who.actor);
      });
      return ok(null);
    },
    async "system.settings"() {
      return ok((saved.get("app") ?? {}) as Record<string, unknown>);
    },
    async "system.save_settings"(who, input) {
      change((tx) => {
        put(tx, "app", { ...(tx.table("settings").get("app")?.value as object | undefined), ...input });
        changed(tx, clock.now(), "system", who.actor);
      });
      return ok(null);
    },
    async "system.audit"(_who, { next }) {
      return ok(
        store.read((tx) => {
          const rows = tx.table("audit").find({}, { limit: PAGE + 1, ...(next && { next }) });
          const items = rows
            .slice(0, PAGE)
            .map((row) => ({ at: row.at, who: row.key === undefined ? nameOf(tx, row.by) : `${nameOf(tx, row.by)}, key "${row.key}"`, action: row.action, about: row.about }));
          const last = rows.length > PAGE ? rows[PAGE - 1]?.id : undefined;
          return { items, ...(last && { next: last }) };
        }),
      );
    },
    "system.backup": notYet,
  };
};
