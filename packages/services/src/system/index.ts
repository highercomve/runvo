import { API, type Operations, programSettings } from "@runvo/api";
import {
  type Actor,
  type ExecutionId,
  type FileId,
  id,
  nextScheduleTime,
  ok,
  type ProjectId,
  parseScheduleSettings,
  reached,
  refuse,
  type Time,
} from "@runvo/core";
import type { Ports, ReadTx, Row, Tx } from "@runvo/ports";
import type { Make, System } from "../interfaces";
import { resumeLearningSchedules, stopLearning } from "../knowledge/learner";
import { NOBODY_LINKED, nobodyLinked } from "../notifications/telegram/settings";
import { ownerOf } from "../people";
import { freeUpSpace, spaceToFree } from "../retention";
import { stopCheckingStarts } from "../starts/check";
import { endToolCheck } from "../tools";
import { toolImageCheckPrefix } from "../tools/definitions";
import { formatStartedBy } from "../triggers";
import { aboutRunvo } from "./about";
import {
  type BackupRuntimeOptions,
  beginBackupHold,
  isBackupHoldActive,
  type StandbyInfo,
  waitForRetention,
} from "./backup";
import { scheduledBackups } from "./scheduled-backups";

const PAGE = 50;
const MAX_PAUSE_HISTORY = 200;

const STOP_ALL_KEY = "stop_all";
const LAST_STOP = "last_stop_at";
type Pause = { since?: Time; until?: Time; note?: string };
type PauseEntry = Pause & { endedAt?: Time };

type StopAllRecord = {
  at: Time;
  attempts?: { run: string; attempt: string }[];
  checks?: string[];
  signIns?: string[];
  explainers?: ExecutionId[];
  learning?: ExecutionId[];
  chat?: ExecutionId[];
};

const pauseId = (project?: ProjectId): string => (project ? `pause:${project}` : "pause");

const pauseHistoryId = (project?: ProjectId): string =>
  project ? `pause_history:${project}` : "pause_history";

const isPauseActive = (entry: PauseEntry, at: Time): boolean =>
  (entry.since === undefined || at >= entry.since) &&
  (entry.until === undefined || at < entry.until) &&
  (entry.endedAt === undefined || at < entry.endedAt);

const isPauseClosed = (entry: PauseEntry, now: Time): boolean =>
  entry.endedAt !== undefined || (entry.until !== undefined && entry.until <= now);

export function globalPaused(tx: ReadTx, at: Time) {
  return scopePausedAt((key) => tx.table("settings").get(key)?.value, undefined, at);
}

function scopePausedAt(
  get: (key: string) => unknown,
  project: ProjectId | undefined,
  at: Time,
): boolean {
  const active = get(pauseId(project)) as Pause | undefined;
  if (active && isPauseActive(active, at)) return true;
  const history = get(pauseHistoryId(project)) as PauseEntry[] | undefined;
  return Boolean(history?.some((entry) => isPauseActive(entry, at)));
}

export function pausedIn(tx: ReadTx, project: ProjectId, at: Time): boolean {
  const get = (key: string) => tx.table("settings").get(key)?.value;
  return scopePausedAt(get, undefined, at) || scopePausedAt(get, project, at);
}

function liveAttemptsSnapshot(tx: ReadTx): { run: string; attempt: string }[] {
  const tracked: { run: string; attempt: string }[] = [];
  for (const run of tx.table("runs").find()) {
    for (const attempt of run.facts?.attempts ?? []) {
      if (
        !attempt.quiet &&
        (attempt.stopRequested ||
          attempt.state === "starting" ||
          attempt.state === "running" ||
          attempt.state === "collecting" ||
          attempt.state === "lost")
      ) {
        tracked.push({ run: run.id, attempt: attempt.id });
      } else if (attempt.epochConfirmed === false) {
        tracked.push({ run: run.id, attempt: attempt.id });
      }
    }
  }
  return tracked;
}

function liveCheck(req?: Row<"start_requests">): boolean {
  return (
    req?.state === "checking" ||
    (req?.state === "refused" &&
      !!req.stoppedBy &&
      req.checkStopping === true &&
      !!req.checkExecution)
  );
}

function liveChecksSnapshot(tx: ReadTx): string[] {
  const checks: string[] = [];
  for (const req of tx.table("start_requests").find()) {
    if (liveCheck(req)) checks.push(req.id);
  }
  return checks;
}

function countStoppingStatus(
  tx: ReadTx,
  record: StopAllRecord,
): { left: number; done: boolean; unclear: number } {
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
        if (
          !attempt.quiet &&
          (attempt.stopRequested ||
            attempt.state === "starting" ||
            attempt.state === "running" ||
            attempt.state === "collecting" ||
            attempt.state === "lost")
        ) {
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
      if (liveCheck(tx.table("start_requests").get(id))) left++;
    }
  } else {
    for (const req of tx.table("start_requests").find()) {
      if (req.at <= record.at && liveCheck(req)) left++;
    }
  }
  left += record.signIns?.length ?? 0;
  for (const id of record.explainers ?? []) {
    const execution = tx.table("executions").get(id);
    if (execution && !execution.cleaned) left++;
  }
  for (const id of record.learning ?? []) if (tx.table("learning_sessions").get(id)?.active) left++;
  const conversations = tx.table("conversations").find();
  for (const id of record.chat ?? []) if (conversations.some(({ box }) => box?.id === id)) left++;
  return { left, done: left === 0, unclear };
}

/** Tells open pages that a list has changed. */
export function changed(
  tx: Tx,
  at: Time,
  what: "projects" | "pipelines" | "agents" | "tools" | "triggers" | "system",
  by?: Actor,
) {
  tx.events.add({ at, about: {}, is: "changed", data: { what }, ...(by && { by }) });
}

function put(tx: Tx, id: string, value: unknown) {
  tx.table("settings").remove(id);
  tx.table("settings").add({ id, value });
}

/** Nothing of that sign-in runs any more, so "Stop everything" doesn't wait for it. */
export function signInEnded(tx: Tx, now: Time, folder: string) {
  const record = tx.table("settings").get(STOP_ALL_KEY)?.value as StopAllRecord | undefined;
  if (!record?.signIns?.includes(folder)) return;
  put(tx, STOP_ALL_KEY, { ...record, signIns: record.signIns.filter((entry) => entry !== folder) });
  changed(tx, now, "system");
}

const nameOf = (tx: ReadTx, by?: Actor): string => {
  if (!by) return "unknown";
  return "user" in by ? (tx.table("users").get(by.user)?.name ?? by.user) : by.service;
};

/**
 * Works on the job `lock_runner`. Throws if the runner can't be reached, so that the job is tried
 * again.
 */
export async function lockRunner({
  store,
  backend,
}: Pick<Ports, "store" | "backend">): Promise<void> {
  const reason = store.read((tx) => tx.table("settings").get("locked")?.value) as
    | string
    | undefined;
  if (reason !== undefined) await backend.lock(reason);
}

export const makeSystem: Make<System> = (
  { store, clock, backend, vault, about, telegram },
  all,
) => {
  // Only this module writes these settings. Kept in memory, because others ask in the middle of
  // their own transaction.
  const read = () =>
    new Map(store.read((tx) => tx.table("settings").find()).map((row) => [row.id, row.value]));
  let saved = read();
  let backupOptions: BackupRuntimeOptions | undefined;
  let liveClaimed = false;
  const backups = scheduledBackups({ store, clock }, () => backupOptions?.scheduled);
  const problems = new Map<string, string>();
  const change = (work: (tx: Tx) => void) => {
    store.change(work);
    saved = read();
  };

  const pause = (id: string, at: Time): Pause | undefined => {
    const found = saved.get(id) as Pause | undefined;
    return found && isPauseActive(found, at) ? found : undefined;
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

  const recordPauseOn = (
    tx: Tx,
    project: ProjectId | undefined,
    now: Time,
    until?: Time,
    note?: string,
  ) => {
    const history = readHistory(tx, project).map((entry) =>
      entry.endedAt === undefined &&
      (entry.until === undefined || entry.until > now) &&
      (entry.since === undefined || entry.since <= now)
        ? { ...entry, endedAt: now }
        : entry,
    );
    const next: Pause = {
      since: now,
      ...(until !== undefined && { until }),
      ...(note && { note }),
    };
    history.push(next);
    put(tx, pauseHistoryId(project), trimHistory(history, now));
    put(tx, pauseId(project), next);
  };

  const recordPauseOff = (tx: Tx, project: ProjectId | undefined, now: Time) => {
    const existing = readHistory(tx, project);
    if (existing.length > 0) {
      const updated = existing.map((entry) =>
        entry.endedAt === undefined && (entry.until === undefined || entry.until > now)
          ? { ...entry, endedAt: now }
          : entry,
      );
      put(tx, pauseHistoryId(project), trimHistory(updated, now));
    }
    tx.table("settings").remove(pauseId(project));
    if (!project) tx.table("settings").remove(STOP_ALL_KEY);
  };
  const locked = () => saved.get("locked") as string | undefined;
  const standby = () => saved.get("standby") as StandbyInfo | undefined;
  const originalsOf = (): string[] => {
    const raw = saved.get("originals");
    if (Array.isArray(raw) && raw.every((x) => typeof x === "string") && raw.length > 0) return raw;
    const sb = standby();
    if (sb && sb.originals.length > 0) return sb.originals;
    return backupOptions?.installation ? [backupOptions.installation] : [];
  };

  async function backup(hooksEnabled?: boolean) {
    if (!backupOptions) return refuse("unavailable", "Backups are not configured for this server.");
    if (isBackupHoldActive())
      return refuse("unavailable", "A backup is already running. Wait for it to finish.");
    const opts = backupOptions;
    const release = beginBackupHold();
    try {
      await waitForRetention();
      const now = clock.now();
      const fileId = `backup-${now}-${clock.newId().slice(0, 8)}` as never;
      const target = `${opts.backupsDir}/runvo-backup-${new Date(now).toISOString().replaceAll(":", "-")}.rvb`;
      const result = await opts.createBackup({ to: target, now, hooksEnabled });
      return ok({ file: fileId, path: result.path, size: result.size, sealed: result.sealed });
    } catch (error) {
      return refuse(
        "unavailable",
        error instanceof Error ? error.message : "Could not create the backup.",
      );
    } finally {
      release();
    }
  }

  return {
    pausedAt: (project, at) =>
      scopePausedAt((key) => saved.get(key), undefined, at) ||
      scopePausedAt((key) => saved.get(key), project, at),
    locked,
    standby,
    tickBackups: backups.tick,
    "system.backups": backups.view,
    "system.backup_settings": backups.settings,
    async "system.backup_now"() {
      const result = await backups.now();
      return result.ok ? ok(null) : result;
    },
    configureBackup(options: BackupRuntimeOptions) {
      backupOptions = options;
    },
    liveClaimed: () => !backupOptions?.installation || liveClaimed,
    async ensureLiveClaim() {
      if (!backupOptions?.installation) return true;
      if (standby()) return false;
      const storedOriginals = store.read((tx) => tx.table("settings").get("originals")?.value);
      const originals =
        Array.isArray(storedOriginals) &&
        storedOriginals.every((id) => typeof id === "string") &&
        storedOriginals.length > 0
          ? storedOriginals
          : originalsOf();
      const first = originals[0];
      if (!first) return false;
      const claim = await backend.claim_live(first, originals);
      liveClaimed = claim.ok;
      const reason = claim.ok
        ? undefined
        : (claim.problems[0]?.text ?? "Another copy is already live.");
      if (problems.get("live_claim") !== reason) {
        if (reason) problems.set("live_claim", reason);
        else problems.delete("live_claim");
        store.change((tx) => changed(tx, clock.now(), "system"));
      }
      return claim.ok;
    },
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
        all().chat.stopAll(tx);
        changed(tx, clock.now(), "system");
      });
      // At once if possible; if the runner can't be reached, the job tells it later.
      await lockRunner({ store, backend }).catch(() => {});
    },

    async "system.status"(who) {
      const { needsSetUp, updating } = store.read((tx) => {
        const settings = tx.table("settings");
        return {
          needsSetUp: !ownerOf(tx) && !settings.get("owner_set_up"),
          updating: settings.get("update")?.value === true,
        };
      });
      const signedIn = "user" in who.actor;
      const status: Operations["system.status"]["out"] = {
        version: signedIn ? (about?.build.version ?? "") : "",
        api: API,
        needsSetUp,
        signedIn,
        problems: [],
        recoveryConfirmed: false,
      };
      if (
        who.entry === "main_agent" &&
        "service" in who.actor &&
        who.actor.setUpBy === store.read(ownerOf)?.id &&
        who.actor.setUpBy
      ) {
        const paused = pause(pauseId(), clock.now());
        return ok({ ...status, signedIn: true, ...(paused && { paused }), locked: locked() });
      }
      // A stranger learns nothing about the state of the app, nor its version.
      if (!signedIn) return ok(status);
      if (who.key?.may === "use_everything" && who.key.projects !== "all")
        return ok({ ...status, ...(updating && { updating: true }) });
      const paused = pause(pauseId(), clock.now());
      const why = locked();
      const sb = standby();
      const currentProblems = [...problems.values()].map((text) => ({
        code: "unavailable" as const,
        text,
      }));
      const stopping = store.read((tx) => {
        const record = tx.table("settings").get(STOP_ALL_KEY)?.value as StopAllRecord | undefined;
        if (!record) return undefined;
        return countStoppingStatus(tx, record);
      });
      const lastStopAt = saved.get(LAST_STOP);
      const backupProblem = !who.key && !sb ? backups.problem() : undefined;
      const openChatCards =
        !who.key && (who.entry === "app" || who.entry === "public_app")
          ? all().chat.openCount()
          : 0;
      return ok({
        ...status,
        ...(openChatCards && { openChatCards }),
        ...(backupProblem && { backupProblem }),
        ...(!who.key &&
          !sb &&
          why === undefined &&
          backups.needsZone() && { backupTimeZoneNeeded: true }),
        ...(updating && { updating: true as const }),
        recoveryConfirmed: Boolean(
          (saved.get("recovery") as { confirmedAt?: Time } | undefined)?.confirmedAt,
        ),
        problems: [
          ...currentProblems,
          ...(store.read((tx) => nobodyLinked(tx, telegram))
            ? [{ code: "unavailable" as const, text: NOBODY_LINKED }]
            : []),
        ],
        ...(paused && { paused }),
        ...(stopping && { stopping }),
        ...(typeof lastStopAt === "number" && { lastStopAt }),
        ...(why !== undefined && { locked: why }),
        ...(sb && {
          standby: {
            ...(sb.backupAt !== undefined && { backupAt: sb.backupAt }),
            originals: sb.originals,
            ...(sb.recoveryMissing && { recoveryMissing: true }),
          },
        }),
      });
    },
    "system.about": aboutRunvo({ store, backend, about, clock }),
    async "system.pause"(who, { project, on, until, note }) {
      if (project) {
        const found = store.read((tx) => tx.table("projects").get(project));
        if (!found || found.removedAt !== undefined)
          return refuse("not_found", "There is no such project.");
      }
      const now = clock.now();
      if (on && until !== undefined && until <= now)
        return refuse("invalid", "The end time must be in the future.");
      change((tx) => {
        if (on) {
          recordPauseOn(tx, project, now, until, note);
          stopLearning(tx, clock, "Runvo was paused before learning started.", {
            project,
            pendingOnly: true,
          });
        } else recordPauseOff(tx, project, now);
        changed(tx, now, "system", who.actor);
        changed(tx, now, "projects", who.actor);
      });
      return ok(null);
    },
    async "system.stop_everything"(who) {
      const now = clock.now();
      let chatStopped = false;
      change((tx) => {
        recordPauseOn(tx, undefined, now);
        all().runs.stopAll(tx, who.actor);
        const chat = all().chat.stopAll(tx);
        chatStopped = chat.length > 0;
        stopLearning(tx, clock, "Learning was stopped.");
        stopCheckingStarts(tx, clock, { stoppedBy: formatStartedBy(tx, who.actor, now) });
        const earlier = tx.table("settings").get(STOP_ALL_KEY)?.value as StopAllRecord | undefined;
        const signIns = new Set([
          ...(earlier?.signIns ?? []),
          ...all().agents.stopSignIns(tx),
          ...all().tools.stopSignIns(tx),
        ]);
        for (const setting of tx.table("settings").find()) {
          if (!setting.id.startsWith(toolImageCheckPrefix)) continue;
          const execution = id<"execution">().parse(setting.value);
          endToolCheck(tx, execution, setting.id);
          tx.table("settings").remove(setting.id);
          signIns.add(setting.id);
        }
        for (const tool of tx
          .table("executions")
          .find({ cleaned: false })
          .flatMap(({ logOver, tools }) =>
            (tools ?? []).flatMap(({ check, renewalCheck }) => [
              !logOver ? check : undefined,
              renewalCheck,
            ]),
          )) {
          if (!tool) continue;
          const key = `tool-check/${tool}`;
          endToolCheck(tx, tool, key);
          signIns.add(key);
        }
        const explainers = tx
          .table("executions")
          .find({ logOver: false })
          .filter((row) => row.explanation)
          .map(({ id }) => id);
        const learning = tx
          .table("learning_sessions")
          .find({ active: true })
          .map(({ id }) => id);
        const record: StopAllRecord = {
          at: now,
          learning,
          chat,
          attempts: liveAttemptsSnapshot(tx),
          checks: liveChecksSnapshot(tx),
          signIns: [...signIns],
          explainers,
        };
        put(tx, STOP_ALL_KEY, record);
        put(tx, LAST_STOP, now);
        changed(tx, now, "system", who.actor);
        changed(tx, now, "projects", who.actor);
      });
      if (chatStopped) reached("server.chat_stop_saved");
      return ok(null);
    },
    async "system.space_to_free"(_who, { id }) {
      return store.read((tx) => spaceToFree(tx, clock.now(), id));
    },
    async "system.free_up_space"(who, { id, basis }) {
      return freeUpSpace(store, clock, who, basis, id);
    },
    async "system.settings"(who) {
      const app = (saved.get("app") ?? {}) as Record<string, unknown>;
      if (who.key?.may !== "use_everything") return ok(app);
      return ok(
        Object.fromEntries(
          Object.entries(app).filter(([key]) => Object.hasOwn(programSettings.shape, key)),
        ),
      );
    },
    async "system.save_settings"(who, input) {
      const limit = input.modelPickUsageLimit;
      if (
        limit !== undefined &&
        (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0 || limit > 100)
      )
        return refuse(
          "invalid",
          "Set the model pick usage limit to a percentage above 0 and at most 100.",
        );
      change((tx) => {
        put(tx, "app", {
          ...(tx.table("settings").get("app")?.value as object | undefined),
          ...input,
        });
        changed(tx, clock.now(), "system", who.actor);
      });
      return ok(null);
    },
    async "system.audit"(_who, { next }) {
      return ok(
        store.read((tx) => {
          const rows = tx.table("audit").find({}, { limit: PAGE + 1, ...(next && { next }) });
          const items = rows.slice(0, PAGE).map((row) => ({
            at: row.at,
            who:
              row.key !== undefined
                ? `${nameOf(tx, row.by)}, key "${row.key}"`
                : row.entry === "telegram"
                  ? `${nameOf(tx, row.by)} (Telegram)`
                  : nameOf(tx, row.by),
            action: row.action,
            about: row.about,
          }));
          const last = rows.length > PAGE ? rows[PAGE - 1]?.id : undefined;
          return { items, ...(last && { next: last }) };
        }),
      );
    },
    async "system.backup"() {
      if (!backupOptions?.scheduled) return backup();
      const result = await backups.now();
      if (!result.ok) return result;
      const file = result.value;
      return file
        ? ok({
            file: file.name as FileId,
            path: file.name,
            size: file.size,
            sealed: file.sealed === true,
          })
        : refuse("changed_meanwhile", "Nothing changed since the last backup.");
    },
    backupFromHost: backup,
    async "system.standby"() {
      const sb = standby();
      const now = clock.now();
      const missedSchedules = store.read((tx) => {
        const rows = tx
          .table("triggers")
          .find({ kind: "schedule", on: true })
          .filter(
            (row) => row.removedAt === undefined && row.nextAt !== undefined && row.nextAt < now,
          );
        return rows.map((row) => ({
          id: row.id,
          pipeline: row.pipeline,
          ...(typeof row.settings.name === "string" && row.settings.name.trim()
            ? { name: row.settings.name.trim() }
            : {}),
          nextAt: row.nextAt as Time,
        }));
      });
      const off = (table: "secrets" | "connections") =>
        store
          .read((tx) => tx.table(table).find())
          .filter((row) => !row.on && !row.removedAt)
          .map(({ id, name, problem }) => ({ id, name, ...(problem && { problem }) }));
      return ok({
        standby: sb !== undefined,
        ...(sb?.backupAt !== undefined && { backupAt: sb.backupAt }),
        originals: sb?.originals ?? originalsOf(),
        ...(sb?.recoveryMissing && { recoveryMissing: true }),
        missedSchedules,
        offSecrets: off("secrets"),
        offConnections: off("connections"),
      });
    },
    async "system.go_live"(who, { confirmOriginalOff }) {
      const sb = standby();
      if (!sb) return refuse("invalid", "This installation is already live.");
      if (!confirmOriginalOff)
        return refuse("invalid", "Confirm that the original installation is off for good.");
      const originals = originalsOf();
      const firstOriginal = originals[0];
      if (!firstOriginal)
        return refuse("unavailable", "This installation has no original id recorded.");
      const claim = await backend.claim_live(firstOriginal, originals);
      if (!claim.ok) return claim;
      liveClaimed = true;
      const now = clock.now();
      change((tx) => {
        tx.table("settings").remove("standby");
        resumeLearningSchedules(tx, now);
        const schedules = tx
          .table("triggers")
          .find({ kind: "schedule", on: true })
          .filter((row) => row.removedAt === undefined);
        for (const row of schedules) {
          const parsed = parseScheduleSettings(row.settings);
          if (!parsed.ok) continue;
          const next = nextScheduleTime(parsed.value.cron, parsed.value.timeZone, now);
          if (!next.ok) continue;
          tx.table("triggers").replace(row, {
            ...row,
            ...(next.value !== undefined ? { nextAt: next.value } : { nextAt: undefined }),
          });
          if (next.value !== undefined)
            tx.jobs.add({
              key: `schedule_due:${row.id}:${next.value}`,
              notBefore: next.value,
              job: { do: "schedule_due", trigger: row.id, at: next.value },
            });
        }
        changed(tx, now, "system", who.actor);
        changed(tx, now, "triggers", who.actor);
      });
      void all().runs.reconcile();
      return ok({ originals, claimed: claim.value.container });
    },
    async "system.recovery_make"(_who, { password }) {
      if (!vault) return refuse("unavailable", "The master key is unavailable.");
      const passwordCheck = await all().people.verifyPassword(password);
      if (!passwordCheck.ok) return passwordCheck;
      const made = vault.makeRecovery();
      change((tx) => {
        put(tx, "recovery_pending", { publicKey: made.publicKey, sealed: made.sealed });
        changed(tx, clock.now(), "system");
      });
      return ok({ key: made.key });
    },
    async "system.recovery_confirm"(_who, { password, key }) {
      if (!vault) return refuse("unavailable", "The master key is unavailable.");
      const passwordCheck = await all().people.verifyPassword(password);
      if (!passwordCheck.ok) return passwordCheck;
      const pending = saved.get("recovery_pending");
      if (
        typeof pending !== "object" ||
        pending === null ||
        !("publicKey" in pending) ||
        !("sealed" in pending) ||
        typeof pending.publicKey !== "string"
      )
        return refuse("not_found", "Make a recovery key first.");
      const sealed = pending.sealed;
      if (
        typeof sealed !== "object" ||
        sealed === null ||
        !("from" in sealed) ||
        !("nonce" in sealed) ||
        !("box" in sealed) ||
        typeof sealed.from !== "string" ||
        typeof sealed.nonce !== "string" ||
        typeof sealed.box !== "string"
      )
        return refuse("unavailable", "The recovery key cannot be checked.");
      const staged = vault.stageRecovery(
        { from: sealed.from, nonce: sealed.nonce, box: sealed.box },
        key,
      );
      if (!staged.ok) return staged;
      change((tx) => {
        put(tx, "recovery", {
          publicKey: pending.publicKey,
          sealed,
          version: 1,
          confirmedAt: clock.now(),
        });
        put(tx, "seal_hash", staged.value);
        tx.table("settings").remove("recovery_pending");
        changed(tx, clock.now(), "system");
      });
      vault.activateRecovery(staged.value);
      problems.delete("seal");
      return ok(null);
    },
  };
};
