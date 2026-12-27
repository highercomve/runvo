import type { Time } from "@runvo/core";

export const STANDBY_REFUSAL = "This is a restored copy. Go live first.";

export type StandbyInfo = {
  backupAt?: Time;
  originals: string[];
  recoveryMissing?: boolean;
};

export type BackupRuntimeOptions = {
  /** Destination directory for backups created via `system.backup`. */
  backupsDir: string;
  installation?: string;
  /** Performs the streaming backup (injected from `@runvo/db` by the server so `services` stays free of db). */
  createBackup: (options: { to: string; now: Time }) => Promise<{ path: string; size: number; sealed: boolean }>;
  /** Optional hook to read off secrets/connections (from tables owned by the secrets part). */
  readOffItems?: () => {
    secrets: { id: string; name: string; problem?: string }[];
    connections: { id: string; name: string; problem?: string }[];
  };
};

let activeBackupHolds = 0;
let activeRetention = 0;
const retentionWaiters = new Set<() => void>();

export function beginRetentionHold(): () => void {
  activeRetention++;
  return () => {
    activeRetention--;
    if (activeRetention === 0) {
      for (const done of retentionWaiters) done();
      retentionWaiters.clear();
    }
  };
}

export function waitForRetention(): Promise<void> {
  if (activeRetention === 0) return Promise.resolve();
  return new Promise((done) => retentionWaiters.add(done));
}

/** Marks an active backup so retention waits; a process crash automatically ends the hold. */
export function beginBackupHold(): () => void {
  activeBackupHolds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeBackupHolds = Math.max(0, activeBackupHolds - 1);
  };
}

export function isBackupHoldActive(): boolean {
  return activeBackupHolds > 0;
}
