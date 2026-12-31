import type { Gate } from "../interfaces";
import { fenced, type RunnerJournal } from "./journal";

export function makeGate({ journal }: { journal: RunnerJournal }): Gate {
  let last: Promise<unknown> = Promise.resolve();
  const through = <T>(work: () => Promise<T>): Promise<T> => {
    const mine = last.then(work);
    last = mine.catch(() => {});
    return mine;
  };
  return {
    through,
    /**
     * Before any request. Whatever wasn't started before the crash never starts; `makeRunner` then
     * goes on with the rest.
     */
    atBoot: () =>
      through(async () => {
        for (const row of journal.open()) {
          if (row.signIn) {
            const stopped = fenced(row, "The runner restarted during sign-in.");
            journal.write({
              ...stopped,
              ...(stopped.state === "fenced_never"
                ? { discardLogin: true }
                : { signInRestartedAt: row.signInRestartedAt ?? Date.now() }),
            });
          } else if (row.state === "unknown" || row.state === "created")
            journal.write(fenced(row, "The runner was restarted before it could start.", true));
        }
      }),
  };
}
