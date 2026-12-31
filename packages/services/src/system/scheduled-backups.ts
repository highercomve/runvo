import type { BackupFile, BackupSettings, BackupView, Operations } from "@runvo/api";
import { type Caller, checkTimeZone, collectDueTimes, ok, refuse } from "@runvo/core";
import type { Ports } from "@runvo/ports";
import { backupNotification } from "../notifications";
import { ownerOf } from "../people";
import { beginBackupHold, isBackupHoldActive, STANDBY_REFUSAL, waitForRetention } from "./backup";
import { changed } from "./index";

const DAY = 86_400_000;
const SETTINGS = "backup_settings";
const STATUS = "backup_status";
const OWNER_ZONE = "owner_time_zone";
const CONFIRM = "Confirm a recovery key before making automatic backups.";
const OVERDUE = "The last good backup is overdue.";

type GoodBackup = Pick<BackupFile, "name" | "at">;
export type BackupFolder = Pick<
  BackupView,
  "files" | "totalBytes" | "automaticBytes" | "freeBytes"
> & {
  lastGood?: GoodBackup;
  published?: { slot: number; at: number }[];
  blocked?: string;
};
export type ScheduledBackupStorage = {
  timeZone: string;
  inspect(settings: BackupSettings, pruneAt?: number, checkWrite?: boolean): Promise<BackupFolder>;
  make(input: {
    at: number;
    automatic: boolean;
    slot?: number;
    settings: BackupSettings;
  }): Promise<BackupFile | undefined>;
};

type Status = {
  slot?: number;
  last?: NonNullable<BackupView["last"]>;
  checked?: GoodBackup & { checkedAt: number };
  failure?: string;
  failureFromManual?: boolean;
  inspectionFailure?: string;
  failureFree?: number;
  writeFailure?: boolean;
  problem?: string;
  notified?: boolean;
  desktopNotified?: boolean;
};

const emptyFolder: BackupFolder = { files: [], totalBytes: 0, automaticBytes: 0 };
const interval = (settings: BackupSettings) => (settings.frequency === "weekly" ? 7 * DAY : DAY);
const due = (settings: BackupSettings, at: number) =>
  collectDueTimes(
    `0 ${settings.hour} * * ${settings.frequency === "weekly" ? "1" : "*"}`,
    settings.timeZone,
    at - interval(settings) - DAY,
    at,
    1,
  ).times.at(-1);

export function scheduledBackups(
  { store, clock }: Pick<Ports, "store" | "clock">,
  storage: () => ScheduledBackupStorage | undefined,
) {
  let ticking = false;
  let running = false;
  let lastFolder: BackupFolder | undefined;
  function read() {
    return store.read((tx) => {
      const table = tx.table("settings");
      const zone = table.get(OWNER_ZONE)?.value;
      const saved = table.get(SETTINGS)?.value as BackupSettings | undefined;
      return {
        settings: saved ?? {
          frequency: "daily" as const,
          hour: 4,
          timeZone: typeof zone === "string" ? zone : (storage()?.timeZone ?? "UTC"),
          limitBytes: 2_000_000_000,
        },
        needsZone: Boolean(storage()) && !saved && typeof zone !== "string",
        status: (table.get(STATUS)?.value as Status | undefined) ?? {},
        standby: Boolean(table.get("standby")),
        inactive: Boolean(table.get("locked")) || table.get("update")?.value === true,
        confirmedAt: (table.get("recovery")?.value as { confirmedAt?: number } | undefined)
          ?.confirmedAt,
        owner: ownerOf(tx)?.id,
      };
    });
  }

  function problem(
    current: ReturnType<typeof read>,
    folder: BackupFolder | undefined,
    status: Status,
  ) {
    if (current.standby) return undefined;
    if (current.settings.frequency === "off")
      return status.failureFromManual ? status.failure : undefined;
    const last = folder?.lastGood;
    const checked = status.checked;
    const goodAt =
      last && checked && last.name === checked.name && last.at === checked.at
        ? checked.checkedAt
        : last?.at;
    const confirmedAt = current.confirmedAt;
    const stale =
      confirmedAt !== undefined &&
      (goodAt ?? confirmedAt) < clock.now() - 3 * interval(current.settings);
    return (
      status.inspectionFailure ?? folder?.blocked ?? status.failure ?? (stale ? OVERDUE : undefined)
    );
  }

  function saveStatus(
    patch: Partial<Status>,
    folder: BackupFolder | undefined,
    automaticFailure?: string,
  ) {
    const current = read();
    store.change((tx) => {
      const table = tx.table("settings");
      const old = table.get(STATUS);
      const next = { ...current.status, ...patch };
      next.problem = problem(current, folder, next);
      if (next.problem && current.owner && (!next.notified || !next.desktopNotified)) {
        const sent = backupNotification(tx, clock, current.owner, next.problem, {
          browser: !next.notified,
          desktop: !next.desktopNotified,
        });
        next.notified ||= sent.browser;
        if (sent.desktop) next.desktopNotified = true;
      }
      if (!next.problem) {
        next.notified = false;
        next.desktopNotified = undefined;
      }
      if (automaticFailure) {
        tx.table("audit").add({
          id: clock.newId(),
          at: clock.now(),
          by: { service: "app", id: "backup" },
          entry: "app",
          action: "system.backup_scheduled",
          about: automaticFailure,
          allowed: false,
        });
      }
      if (JSON.stringify(old?.value) === JSON.stringify(next)) return;
      const row = { id: STATUS, value: next };
      if (old) table.replace(old, row);
      else table.add(row);
      changed(tx, clock.now(), "system");
    });
  }

  async function attempt(automatic: boolean, settings: BackupSettings, slot?: number) {
    const disk = storage();
    if (!disk) return refuse("unavailable", "The backup folder is not configured.");
    if (isBackupHoldActive())
      return refuse("unavailable", "A backup is already running. Wait for it to finish.");
    const release = beginBackupHold();
    running = true;
    try {
      store.change((tx) => changed(tx, clock.now(), "system"));
      await waitForRetention();
      const current = read();
      if (
        automatic &&
        (current.standby ||
          current.inactive ||
          JSON.stringify(current.settings) !== JSON.stringify(settings))
      )
        return ok(null);
      if (automatic && current.confirmedAt === undefined) return refuse("not_allowed", CONFIRM);
      const at = clock.now();
      const result = await disk.make({ at, automatic, slot, settings });
      try {
        lastFolder = await disk.inspect(settings);
      } catch {
        // A later scan will report the folder problem. The archive was already published.
      }
      const file = result && !result.missing ? result : !result ? lastFolder?.lastGood : undefined;
      const checked = file && { name: file.name, at: file.at, checkedAt: at };
      const text = result?.missing
        ? `Backup saved with ${result.missing} missing files.`
        : result
          ? "Backup saved."
          : "Nothing changed since the last backup.";
      saveStatus(
        {
          ...(slot !== undefined && { slot }),
          last: { at, text },
          ...(checked && { checked }),
          ...(result?.missing
            ? {}
            : { failure: undefined, failureFree: undefined, writeFailure: undefined }),
          inspectionFailure: undefined,
        },
        lastFolder,
      );
      return ok(result ?? null);
    } catch (error) {
      const text = error instanceof Error ? error.message : "Could not make the backup.";
      const folder = lastFolder;
      saveStatus(
        {
          ...(slot !== undefined && { slot }),
          last: { at: clock.now(), text },
          failure: text,
          failureFromManual: !automatic,
          inspectionFailure: undefined,
          writeFailure: /not writable|permissions/i.test(text) || undefined,
          failureFree: /less than twice|space|disk ran out|disk is full/i.test(text)
            ? folder?.freeBytes
            : undefined,
        },
        folder,
        automatic ? text : undefined,
      );
      return refuse("unavailable", text);
    } finally {
      running = false;
      release();
      store.change((tx) => changed(tx, clock.now(), "system"));
    }
  }

  return {
    async tick() {
      const disk = storage();
      if (!disk || ticking || isBackupHoldActive()) return;
      const before = read();
      if (!before.owner || before.standby || before.inactive) return;
      ticking = true;
      try {
        const now = clock.now();
        const folder = await disk.inspect(before.settings, now, before.status.writeFailure);
        lastFolder = folder;
        const current = read();
        const { confirmedAt, settings, status } = current;
        if (
          current.standby ||
          current.inactive ||
          JSON.stringify(before.settings) !== JSON.stringify(settings) ||
          isBackupHoldActive()
        )
          return;
        const slot = settings.frequency === "off" ? undefined : due(settings, now);
        const publication = folder.published?.find((file) => file.slot === slot);
        const recoveredSpace =
          status.failureFree !== undefined &&
          folder.freeBytes !== undefined &&
          folder.freeBytes > status.failureFree &&
          folder.freeBytes >=
            2 * (folder.files.find((file) => file.name === folder.lastGood?.name)?.size ?? 0);
        const recoveredLimit = Boolean(
          status.failure?.includes("exceeds the backup limit") && !folder.blocked,
        );
        const recovered = Boolean(
          recoveredSpace || recoveredLimit || status.writeFailure || status.inspectionFailure,
        );
        if (
          slot !== undefined &&
          confirmedAt !== undefined &&
          slot >= confirmedAt &&
          (status.slot === undefined || status.slot < slot || recovered)
        ) {
          if (publication) {
            saveStatus(
              {
                slot,
                last: { at: publication.at, text: "Backup saved." },
                failure: undefined,
                failureFree: undefined,
                writeFailure: undefined,
                inspectionFailure: undefined,
              },
              folder,
            );
            return;
          }
          if (!folder.blocked) {
            if (status.inspectionFailure) saveStatus({ inspectionFailure: undefined }, folder);
            await attempt(true, settings, slot);
            return;
          }
        }
        saveStatus(
          {
            inspectionFailure: undefined,
            ...(recovered && {
              failure: undefined,
              failureFree: undefined,
              writeFailure: undefined,
            }),
          },
          folder,
        );
      } catch (error) {
        const text = error instanceof Error ? error.message : "Could not read the backup folder.";
        const first = read().status.inspectionFailure !== text;
        saveStatus(
          { inspectionFailure: text, ...(first && { last: { at: clock.now(), text } }) },
          undefined,
          first && before.settings.frequency !== "off" ? text : undefined,
        );
      } finally {
        ticking = false;
      }
    },
    async view() {
      const current = read();
      const { settings, status, standby, confirmedAt } = current;
      let folder: BackupFolder;
      let readProblem: string | undefined;
      try {
        folder =
          (running && lastFolder ? lastFolder : await storage()?.inspect(settings)) ?? emptyFolder;
        if (!storage()) readProblem = "The backup folder is not configured.";
      } catch (error) {
        folder = emptyFolder;
        readProblem = error instanceof Error ? error.message : "Could not read the backup folder.";
      }
      const { blocked: _blocked, lastGood: _lastGood, published: _published, ...usage } = folder;
      const text =
        readProblem ?? problem(current, folder, { ...status, inspectionFailure: undefined });
      return ok({
        ...usage,
        settings,
        ...(status.last && { last: status.last }),
        ...(text && { problem: text }),
        running,
        standby,
        recoveryRequired: confirmedAt === undefined,
      });
    },
    problem: () => read().status.problem,
    needsZone: () => read().needsZone,
    async settings(who: Caller, next: Operations["system.backup_settings"]["in"]) {
      const current = read();
      if (current.standby) return refuse("paused", STANDBY_REFUSAL);
      if (isBackupHoldActive())
        return refuse("unavailable", "Wait for the backup to finish before changing its settings.");
      const capture = "browserTimeZone" in next;
      if (capture && !current.needsZone) return ok(null);
      const zone = checkTimeZone(capture ? next.browserTimeZone : next.timeZone);
      if (!zone.ok) return zone;
      store.change((tx) => {
        const table = tx.table("settings");
        const id = capture ? OWNER_ZONE : SETTINGS;
        const old = table.get(id);
        const row = { id, value: capture ? zone.value : { ...next, timeZone: zone.value } };
        if (old) table.replace(old, row);
        else table.add(row);
        tx.table("audit").add({
          id: clock.newId(),
          at: clock.now(),
          by: who.actor,
          entry: who.entry,
          ...(who.key && { key: who.key.name }),
          action: "system.backup_settings",
          about: "",
          allowed: true,
        });
        changed(tx, clock.now(), "system");
      });
      if (!capture) {
        const reset = current.status.failure || current.status.inspectionFailure;
        const saved = { ...next, timeZone: zone.value };
        let folder: BackupFolder | undefined;
        let inspectionFailure: string | undefined;
        try {
          if (saved.frequency !== "off") folder = await storage()?.inspect(saved);
        } catch (error) {
          inspectionFailure =
            error instanceof Error ? error.message : "Could not read the backup folder.";
        }
        if (JSON.stringify(read().settings) === JSON.stringify(saved)) {
          saveStatus(
            {
              failure: undefined,
              failureFree: undefined,
              writeFailure: undefined,
              inspectionFailure,
              ...(reset && { slot: undefined }),
            },
            folder,
          );
        }
      }
      return ok(null);
    },
    async now() {
      return attempt(false, read().settings);
    },
  };
}
