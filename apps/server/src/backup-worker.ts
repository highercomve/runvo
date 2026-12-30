import { type BackupLocation, type BackupOperation, localBackups } from "./backup-storage";

declare const self: Worker;
let disk: ReturnType<typeof localBackups>;
let snapshotDone: ((problem?: string) => void) | undefined;

function snapshot(to: string, budget?: number) {
  return new Promise<void>((resolve, reject) => {
    snapshotDone = (problem) => (problem ? reject(new Error(problem)) : resolve());
    self.postMessage({ snapshot: { to, budget } });
  });
}

self.onmessage = async ({
  data,
}: MessageEvent<
  | { location: BackupLocation; operation: BackupOperation }
  | { snapshotDone: true; problem?: string }
>) => {
  if ("snapshotDone" in data) {
    snapshotDone?.(data.problem);
    snapshotDone = undefined;
    return;
  }
  try {
    disk ??= localBackups(data.location, snapshot);
    const operation = data.operation;
    const value =
      operation.kind === "inspect"
        ? disk.inspect(operation.settings, operation.pruneAt, operation.checkWrite)
        : operation.kind === "make"
          ? await disk.make(operation)
          : await disk.host(operation);
    self.postMessage({ value });
  } catch (error) {
    const text = error instanceof Error ? error.message : "Could not make the backup.";
    const problem = /ENOSPC/.test(text)
      ? "The disk ran out of space while making the backup."
      : /EACCES|EROFS|EPERM/.test(text)
        ? "The backup folder is not writable. Check its permissions on this computer."
        : text;
    self.postMessage({ problem });
  }
};
