export {
  BACKUP_FORMAT_VERSION,
  BACKUP_MAGIC,
  type BackupEntry,
  type BackupEntryKind,
  type BackupManifest,
  type CreateBackupOptions,
  type CreateBackupResult,
  cleanupBackupTemps,
  createBackup,
  prepareRestoredStore,
  type RestoreStoreOptions,
  type RestoreStoreResult,
  type VerifyBackupOptions,
  type VerifyBackupResult,
  verifyBackup,
} from "./backup";
export { openFiles } from "./files";
export { openLogs } from "./logs";
export { makeMask } from "./mask";
export {
  newRecoveryKey,
  type Recovery,
  readRecoveryKey,
  type SealedMaster,
  sealMaster,
} from "./recovery";
export { appVersion, migrateApp, snapshotStoppedStore, sqliteVersion, storeProblem } from "./store";
export { openVault } from "./vault";

import { createStore as create, openStore as open } from "./store";

export const createStore = (file: string, installation?: string, reserveBytes?: number): void =>
  create(file, installation, reserveBytes);

export const openStore = (file: string, installation?: string, reserveBytes?: number) =>
  open(file, reserveBytes, installation);
