import type { BackupAnswer, BackupLocation, BackupOperation } from "./backup-storage";

export function backupWorker(
  location: BackupLocation,
  snapshot: (to: string, budget?: number) => Promise<void>,
) {
  let worker: Worker | undefined;
  let queued: Promise<unknown> = Promise.resolve();
  function run<K extends BackupOperation["kind"]>(
    operation: Extract<BackupOperation, { kind: K }> & { kind: K },
  ) {
    const request = queued.then(
      () =>
        new Promise<BackupAnswer[K]>((resolve, reject) => {
          worker ??= new Worker(new URL("./backup-worker.ts", import.meta.url), { smol: true });
          const active = worker;
          active.onmessage = ({
            data,
          }: MessageEvent<
            | { value: BackupAnswer[K] }
            | { problem: string }
            | { snapshot: { to: string; budget?: number } }
          >) => {
            if ("snapshot" in data) {
              void snapshot(data.snapshot.to, data.snapshot.budget).then(
                () => active.postMessage({ snapshotDone: true }),
                (error) =>
                  active.postMessage({
                    snapshotDone: true,
                    problem: error instanceof Error ? error.message : "Could not take a snapshot.",
                  }),
              );
            } else if ("problem" in data) reject(new Error(data.problem));
            else resolve(data.value);
          };
          active.onerror = (event) => {
            event.preventDefault();
            worker = undefined;
            active.terminate();
            reject(new Error("The backup worker stopped. Try again."));
          };
          active.postMessage({ location, operation });
        }),
    );
    queued = request.catch(() => {});
    return request;
  }
  return { run, stop: () => worker?.terminate() };
}
