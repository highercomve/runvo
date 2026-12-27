import type { Gate, RunnerParts } from "../interfaces";
import { fenced } from "./journal";

export function makeGate({ journal }: Pick<RunnerParts, "journal">): Gate {
  let last: Promise<unknown> = Promise.resolve();
  const through = <T>(work: () => Promise<T>): Promise<T> => {
    const mine = last.then(work);
    last = mine.catch(() => {});
    return mine;
  };
  return {
    through,
    /** Before any request. Whatever wasn't started before the crash never starts; `makeRunner` then goes on with the rest. */
    atBoot: () =>
      through(async () => {
        for (const row of journal.open()) if (row.state === "unknown" || row.state === "created") journal.write(fenced(row, "The runner was restarted before it could start."));
      }),
  };
}
