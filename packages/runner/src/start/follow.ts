import type { ExecutionId } from "@runvo/core";
import { reached } from "@runvo/core";
import type { StepFiles } from "../interfaces";
import type { RunnerContainers } from "./containers";
import { type Entry, fenced, type Outcome, type RunnerJournal, written } from "./journal";

export const pause = (milliseconds: number): Promise<void> => new Promise((done) => setTimeout(done, milliseconds).unref());

export type FollowParts = { journal: RunnerJournal; containers: RunnerContainers; files: StepFiles; graceSeconds: number; createdSeconds: number };
/** Goes with an execution whose `start` was sent until it is over: the table "Journal, Docker, Action" of CONTRACTS 1. While Docker can't be reached nothing is decided. */
export function makeFollow({ journal, containers, files, graceSeconds, createdSeconds }: FollowParts): (execution: ExecutionId) => Promise<void> {
  const following = new Set<ExecutionId>();

  async function finish(row: Entry, outcome: Outcome): Promise<void> {
    let last: Outcome = outcome;
    for (let tries = 1; ; tries++) {
      try {
        await files.sync(row.execution);
        break;
      } catch {
        if (tries < 3) await pause(1000);
        else {
          if (outcome.ending?.known && outcome.ending.success) last = { ending: { known: false }, why: "Its files couldn't be saved safely.", log: outcome.log, result: "lost" };
          break;
        }
      }
    }
    // Read again: a Stop may have been noted meanwhile, and it stays noted.
    journal.write({ ...(journal.row(row.execution) ?? row), outcome: written(last) });
    await files.remove({ execution: row.execution, privateOnly: true }).catch(() => {});
  }
  /** It ends by what it was fenced for, or nobody knows how. */
  const forced = (row: Entry): Outcome["ending"] => (row.doubt ? { known: false } : { known: true, success: false, endedBeforeSignal: false, reason: row.reason });
  /** Its container is gone or never got going. */
  function without(row: Entry, why: string): Outcome {
    if (row.refused) return { ending: forced(row), why: row.reason, log: "complete", result: "none" };
    if (row.state !== "fenced_started" || row.doubt) return { ending: { known: false }, why, log: "lost", result: "lost" };
    return { ending: forced(row), why: "It may have run for a moment.", log: "lost", result: "none" };
  }

  async function ended(row: Entry, exit: number): Promise<void> {
    const log = "complete";
    if (row.signalled) return finish(row, { ending: forced(row), log, result: "none" });
    if ((await containers.witness()) !== row.witness) return finish(row, { ending: { known: false }, why: "Docker or the computer was restarted while it ran.", log, result: "lost" });
    if (exit !== 0) return finish(row, { ending: { known: true, success: false, endedBeforeSignal: true, reason: `exit code ${exit}` }, log, result: "none" });
    return finish(row, { ending: { known: true, success: true, endedBeforeSignal: true }, log, result: "complete" });
  }

  /** One look. Answers whether it is over. */
  async function look(execution: ExecutionId, seen: { createdSince?: number; killAt?: number }): Promise<boolean> {
    const id = journal.row(execution)?.containerId;
    if (id === undefined) return true;
    const facts = await containers.look(id);
    const witness = facts.state === "running" ? await containers.witness() : undefined;
    const row = journal.row(execution);
    if (!row || row.outcome !== undefined) return true;
    if (facts.state !== "created") seen.createdSince = undefined;
    switch (facts.state) {
      case "missing":
        await finish(row, without(row, "Its container has disappeared."));
        return true;
      case "exited":
        await ended(row, facts.exit ?? -1);
        return true;
      case "created":
        seen.createdSince ??= performance.now();
        if (row.state === "fenced_started") {
          await containers.remove(id);
          await finish(row, without(row, "Docker never said whether it started."));
          return true;
        }
        if (performance.now() - seen.createdSince > createdSeconds * 1000) journal.write({ ...fenced(row, "It didn't start."), doubt: true });
        return false;
      case "running":
        if (!row.ran || (witness !== undefined && witness !== row.witness)) journal.write({ ...row, ran: true, witness });
        if (row.state === "fenced_started") await end(execution, id, seen);
        else if (row.seconds !== undefined && Date.now() - (row.sentAt ?? 0) > row.seconds * 1000) journal.write(fenced(row, "timeout"));
        return false;
    }
  }
  async function end(execution: ExecutionId, id: string, seen: { killAt?: number }): Promise<void> {
    const row = journal.row(execution);
    if (!row) return;
    // Noted before the signal: if it is already over by then, its own result counts.
    if (!row.signalled) journal.write({ ...row, signalled: true });
    if (seen.killAt === undefined) {
      seen.killAt = performance.now() + graceSeconds * 1000;
      await containers.signal(id, "term");
      reached("runner.signal_sent");
    } else if (performance.now() > seen.killAt) await containers.signal(id, "kill");
  }

  return async (execution) => {
    if (following.has(execution)) return;
    following.add(execution);
    const seen = {};
    // An error is a Docker that can't be reached or a disk that is full: look again.
    while (!(await look(execution, seen).catch(() => false))) await pause(250);
    following.delete(execution);
  };
}
